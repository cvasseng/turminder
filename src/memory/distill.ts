import { z } from 'zod';
import { log } from '../core/logger.js';
import { errMessage } from '../core/errors.js';
import type { Config } from '../core/config.js';
import type { Repos } from '../db/repos/index.js';
import type { EventRecord } from '../db/repos/events.js';
import type { ModelGateway } from '../model/gateway.js';
import { runAgent } from '../model/agent-loop.js';
import { assembleSystemPrompt, excerpt, fenceUntrusted } from '../prompts/index.js';
import { nowIso } from '../core/time.js';
import type { MemoryAgent } from './agent.js';
import type { ChatStreamHub } from '../chat/stream.js';
import { HISTORY_SHARE } from '../chat/history.js';
import type { Turn } from '../db/repos/conversations.js';

const l = log('distill');

const DistillOutput = z.object({
  title: z.string(),
  memories: z
    .array(
      z.object({
        type: z.enum(['fact', 'preference', 'note', 'reference']),
        name: z.string(),
        description: z.string(),
        content: z.string(),
        project: z.string().nullable(),
      }),
    )
    .default([]),
});

/** App. H.4 output grammar. */
const DISTILL_SCHEMA = {
  name: 'distillation',
  schema: {
    type: 'object',
    properties: {
      title: {
        type: 'string',
        description: 'at most 60 characters, for the conversation list',
      },
      memories: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            type: { type: 'string', enum: ['fact', 'preference', 'note', 'reference'] },
            name: {
              type: 'string',
              description: 'short kebab-case identifier, at most 60 chars — never a sentence',
            },
            description: { type: 'string' },
            content: { type: 'string' },
            project: {
              type: ['string', 'null'],
              description: "one of the conversation's loaded islands, or null for general",
            },
          },
          required: ['type', 'name', 'description', 'content', 'project'],
          additionalProperties: false,
        },
      },
    },
    required: ['title', 'memories'],
    additionalProperties: false,
  },
};

export interface DistillDeps {
  repos: Repos;
  config: Config;
  gateway: ModelGateway;
  memory: MemoryAgent;
  stream: ChatStreamHub;
}

/**
 * The distillation pass (§8.2): when a conversation is archived or has gone
 * quiet, ask what — if anything — is worth keeping. Runs at `background`
 * priority, because nobody is waiting for it, and most conversations yield
 * nothing.
 */
export class DistillExecutor {
  constructor(private readonly deps: DistillDeps) {}

  async handle(event: EventRecord): Promise<void> {
    const { repos, gateway } = this.deps;
    const payload = z
      .object({
        conversation_id: z.string(),
        turn_count: z.number().optional(),
        // The delta boundary (§8.2, App. B). Optional so events queued before
        // the field existed still distil — once, over the whole transcript.
        since: z.string().nullable().optional(),
      })
      .parse(event.payload);

    const conversation = repos.conversations.get(payload.conversation_id);
    if (!conversation) return;
    const closed = conversation.status === 'closed';
    // The pass's view of "now". The mark is never set from the live column:
    // a turn written while the pass runs sorts after this, and is the next
    // pass's to read (§35.5.3).
    const snapshot = conversation.last_activity_at;
    /**
     * Delta-only (§8.2): a fact the distiller never re-sees is a fact it
     * cannot re-file, which is the duplication gate the dedupe pass is not.
     *
     * Where the delta starts (§35.5.3). Normally the trigger's frozen `since`.
     * A closed conversation whose mark sits below its last activity was left
     * part-way — a pass that stopped after a good batch, or an idle batch
     * whose conversation was closed under it — so its pass starts from that
     * mark: nothing it already filed is re-read, and nothing between the
     * mark and the close's claim is skipped.
     */
    const mark = conversation.distilled_at;
    const resumed = closed && mark !== null && mark < snapshot;
    const since = resumed ? mark : (payload.since ?? null);
    let pending = repos.conversations
      .allTurns(payload.conversation_id)
      .filter((t) => !since || t.created_at > since);
    if (pending.length === 0) return;

    const loaded = repos.conversations.loadedProjects(conversation.id);
    const window = distillWindow(gateway);
    // The last turn a successful batch read; the mark goes here on failure.
    let doneTo = since;
    let batched = false;
    /**
     * Forward, a batch at a time (§35.5.3). An open conversation gets one
     * batch: its remainder is the next idle sweep's, and the mark moves back
     * to the last turn read so that sweep finds it owed. A closed one is
     * revisited by no sweep, so it is read to the end here — each batch its
     * own model call under the same rules, the mark advancing after each.
     * Only a pass that moved the mark writes it; a single batch that read
     * everything leaves the trigger's claim alone.
     */
    for (;;) {
      const turns = readForward(pending, window);
      try {
        await this.batch(event, conversation.id, turns, loaded);
      } catch (e) {
        // A closed pass keeps what its earlier batches did; the event's
        // retry starts after them. An open pass changes nothing: the retry
        // reads the same delta, as before.
        if (closed && (batched || resumed)) {
          repos.conversations.markDistilledAt(conversation.id, doneTo);
        }
        throw e;
      }
      doneTo = turns.at(-1)!.created_at;
      pending = pending.slice(turns.length);
      if (pending.length === 0) {
        if (closed && (batched || resumed)) {
          repos.conversations.markDistilledAt(conversation.id, snapshot);
        }
        return;
      }
      batched = true;
      repos.conversations.markDistilledAt(conversation.id, doneTo);
      if (!closed) return;
    }
  }

  /** One batch: one model call over `turns`, its memories saved, its run recorded. */
  private async batch(
    event: EventRecord,
    conversationId: string,
    turns: readonly Turn[],
    loaded: string[],
  ): Promise<void> {
    const { repos, config, gateway, memory, stream } = this.deps;
    const runId = repos.runs.create({ kind: 'distill', eventId: event.id });
    const trace = repos.trace.sink({ eventId: event.id, runId });
    // The *display* transcript on purpose (§20.2): distillation is looking for
    // facts worth keeping, and the narration a run produced on its way to an
    // answer often carries them. This is not context reconstruction.
    const transcript = turns.map(transcriptLine).join('\n\n');

    // What is already remembered, in scope (§8.2): names and descriptions
    // only, never content — enough to recognise a repeat, too little to leak.
    // Re-read per batch, so a later batch sees what an earlier one kept.
    const known = memory
      .list()
      .filter((m) => m.project === null || loaded.includes(m.project))
      .map((m) => `- ${m.name}: ${m.description}`)
      .join('\n');
    const scopes = loaded.length
      ? `Loaded projects — the only valid \`project\` values besides null: ${loaded.join(', ')}.`
      : 'No projects are loaded: every memory must use `project: null`.';
    const remembered = known
      ? `Already remembered — do not propose these again:\n${known}`
      : 'Nothing is remembered yet.';

    try {
      const result = await runAgent(gateway, {
        // `distill` routes to `best` by default (§10.6): background priority
        // makes the latency free, and what-is-worth-keeping is the judgment
        // being paid for.
        selector: { purpose: 'distill', caps: ['json'] },
        priority: 'background',
        system: assembleSystemPrompt({
          kind: 'distill',
          identity: config.identity(),
          personality: config.personality(),
          now: nowIso(),
        }),
        messages: [
          {
            role: 'user',
            content: `A conversation has come to a rest. Decide what is worth remembering.\n\n${scopes}\n\n${remembered}\n\n${fenceUntrusted(
              'chat.conversation',
              transcript,
            )}`,
          },
        ],
        trace,
        budgets: { maxTurns: 1, timeoutS: 300 },
        jsonSchema: DISTILL_SCHEMA,
      });

      // The model call itself failed — an endpoint down, a refused
      // connection — never a JSON problem (X1c). Checked before parsing, so
      // an outage is never reported as "Unexpected end of JSON input": the
      // cause already rode the llm_call and agent-loop error trace rows
      // (X1a), and this event retries on its normal backoff either way
      // (ingress/queue.ts), same as any other thrown failure.
      if (result.stopReason === 'error') throw new Error('endpoint_error');
      // Any other run with no usable answer — a cut-off output, a rejected
      // marker, an empty reply — says why, before anything parses it
      // (§35.6.2). Empty text is what "Unexpected end of JSON input" was.
      if (result.stopReason !== 'stop' || !result.text.trim()) {
        throw new Error(`no_output: ${result.stopReason}`);
      }

      const parsed = DistillOutput.safeParse(JSON.parse(result.text.trim()));
      if (!parsed.success)
        throw new Error(`distillation output was not usable: ${result.text.slice(0, 200)}`);

      // Only name the unnamed. An idle pass runs on a conversation the user may
      // still have open in front of them; renaming it under them is worse than
      // keeping the title the opening exchange earned it. Re-read, because an
      // earlier batch of this pass may have named it.
      if (parsed.data.title && !repos.conversations.get(conversationId)?.title) {
        const title = parsed.data.title.slice(0, 60);
        repos.conversations.setTitle(conversationId, title);
        stream.titled({ conversationId, title });
      }
      // The model scopes each fact, the server keeps the authority (§31.5):
      // only an island this conversation actually loaded is honored, so a
      // transcript can suggest a tag but never mint one. An invalid name
      // falls back to the most recently loaded island — misfiles leak into
      // containment, never general-ward, because general is the one scope no
      // read filter can undo.
      const fallback = loaded.at(-1) ?? null;
      let saved = 0;
      for (const memoryInput of parsed.data.memories) {
        const project =
          memoryInput.project === null
            ? null
            : loaded.includes(memoryInput.project)
              ? memoryInput.project
              : fallback;
        await memory.save(
          {
            type: memoryInput.type,
            name: memoryInput.name,
            description: memoryInput.description,
            content: memoryInput.content,
            reason: `distilled from a conversation on ${nowIso().slice(0, 10)}`,
            project,
          },
          trace,
        );
        saved += 1;
      }
      repos.runs.finish(runId, {
        status: 'done',
        turns: result.turns,
        tokensIn: result.tokensIn,
        tokensOut: result.tokensOut,
        model: result.endpoint || null,
      });
      l.info(
        { conversation: conversationId, saved, turns: turns.length },
        'conversation distilled',
      );
    } catch (e) {
      repos.runs.finish(runId, { status: 'failed', error: errMessage(e) });
      trace.append('error', { message: errMessage(e) });
      throw e;
    }
  }
}

/** One turn as the distillation transcript shows it: the display text (§20.2). */
const transcriptLine = (t: Turn): string => `${t.role}: ${t.text}`;

/** §35.5.3: one batch reads at most this many turns. */
const DISTILL_MAX_TURNS = 200;
/** §35.5.1's per-row cost, applied to the text distillation sends. */
const DISTILL_CHARS_PER_TOKEN = 3;
/** Room for `excerpt`'s own `…[truncated, N more chars]` line. */
const EXCERPT_MARK_CHARS = 48;

/**
 * The window the pass budgets against (§35.5.1's `W`): the gateway's own
 * resolution for the endpoint `distill` routes to — observed, else configured.
 * Unknown when nothing says, and when routing fails: the run itself reports
 * that properly in a moment.
 */
function distillWindow(gateway: ModelGateway): number | undefined {
  try {
    return gateway.contextWindow(
      gateway.router.resolve({ purpose: 'distill', caps: ['json'] }).endpoint,
    );
  } catch {
    return undefined;
  }
}

/**
 * Which undistilled turns one batch reads (§35.5.3): the **oldest** first, at
 * most `DISTILL_MAX_TURNS`, and no more than history's token budget —
 * `floor(W × history_share)` — counted over what distillation actually sends,
 * the display text, at `ceil(chars / 3)` a turn. The newest-first read it
 * replaces dropped the oldest turns of a long delta. The first turn is always
 * read, so a pass always moves forward.
 */
export function readForward(pending: readonly Turn[], window: number | undefined): Turn[] {
  const budget =
    window !== undefined ? Math.floor(window * HISTORY_SHARE) : Number.POSITIVE_INFINITY;
  const read: Turn[] = [];
  let cost = 0;
  for (const turn of pending) {
    if (read.length >= DISTILL_MAX_TURNS) break;
    const c = Math.ceil(transcriptLine(turn).length / DISTILL_CHARS_PER_TOKEN);
    if (read.length && cost + c > budget) break;
    if (!read.length && c > budget) {
      // One turn larger than the whole budget is read as an excerpt cut to
      // it, marked as cut: sent whole it would fail `context_full` on every
      // pass, and the conversation's distillation would never move again.
      const room = budget * DISTILL_CHARS_PER_TOKEN - `${turn.role}: `.length;
      return [{ ...turn, text: excerpt(turn.text, Math.max(0, room - EXCERPT_MARK_CHARS)) }];
    }
    read.push(turn);
    cost += c;
  }
  return read;
}

export { DISTILL_SCHEMA };
