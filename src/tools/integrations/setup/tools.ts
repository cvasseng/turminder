import fs from 'node:fs';
import path from 'node:path';
import matter from 'gray-matter';
import { z } from 'zod';
import { log } from '../../../core/logger.js';
import { errMessage } from '../../../core/errors.js';
import { fallbackEffect } from '../../../core/markers.js';
import { validateWrite } from '../../validate-write.js';
import {
  declined,
  FormRejected,
  secretKeySlug,
  type FieldSpec,
  type FormBroker,
  type FormOutcome,
  type FormValues,
} from '../../../chat/forms.js';
import type { RevealBroker } from '../../../chat/reveals.js';
import { DEVICE_NAME, DEVICE_NAME_MAX, type DeviceTokens } from '../../../core/tokens.js';
import type { PairingBroker } from '../../../core/pairing.js';
import { ModelEffortSchema, type ModelClass } from '../../../core/config-schemas.js';
import type { ModelRouter } from '../../../model/router.js';
import { listVoices } from '../../../model/probe.js';
import { toolError, type ToolContext, type ToolDefinition } from '../../types.js';
import { parseRedirect } from '../../mcp/oauth.js';
import type { Grants } from '../../dispatcher.js';
import type { GrantStore } from '../../grants.js';
import { MANIFESTS, manifestFor } from '../registry.js';
import {
  LEVEL_CHOICES,
  accessForm,
  accessResult,
  matchAccess,
  offered,
  recordsFor,
} from './access.js';
import { activationFields, runActivation, runDeactivation } from './activate.js';
import { configureTool } from './configure.js';
import { recordFor, type ActivationContext } from './records.js';
import { runPrinterWizard } from './printers.js';
import { runSecretsBackend, secretsBackendEffect } from './secrets-backend.js';
import { reprobeEndpoint, staleEndpoints } from './reprobe.js';
import {
  TEMPLATES,
  TEMPLATE_NAMES,
  effectFailure,
  readRaw,
  templateFields,
  upsertByName,
  writeRaw,
  type TemplateContext,
  type TemplateName,
} from './templates.js';

const l = log('tool:setup');

/**
 * The two answers to "does this endpoint charge". A mistyped price must be
 * reversible, and §10.5's distinction between *free* and *unpriced* has to be
 * reachable from the surface that created it — otherwise the first number
 * anyone types is permanent.
 */
const PRICED_YES = 'yes, it charges';
const PRICED_NO = 'no — local or free';

/** G.2's cost block, validated where a human's typing enters (§10.5). */
const PriceSchema = z.strictObject({
  in_per_mtok: z.number().nonnegative().finite(),
  out_per_mtok: z.number().nonnegative().finite(),
  currency: z.string().regex(/^[A-Z]{3}$/),
});

interface PricedEndpoint {
  name: string;
  cost?: { in_per_mtok: number; out_per_mtok: number; currency: string };
}

export interface SetupDeps extends TemplateContext, ActivationContext {
  forms: FormBroker;
  /** Live, like `configTools`': the stack is rebuilt on every models.yaml
   *  reload, so a snapshot taken at construction goes stale (§33.5). */
  router: () => ModelRouter | null;
  /** Where a minted token value goes — and the only place it ever exists (§24.2). */
  reveals: RevealBroker;
  /** The one door into channels.yaml (§24.1). */
  tokens: DeviceTokens;
  /** Devices waiting at their own gate for a yes (§24.4). */
  pairing: PairingBroker;
  /** Runtime tool access, and the store the approved answer is written to. */
  grants: GrantStore;
  /** The configured grant of the run asking — what it can already reach. */
  baseGrants: () => Grants;
  /** Wipe and re-derive every search index (§8.3) — memory, files, history. */
  rebuildIndexes: () => Promise<Record<string, { indexed: number; vectors: number }>>;
}

/**
 * The transcriber languages the form offers (§33.5). Whisper's common set,
 * spelled `"<code> — <Name>"` so the human reads names and the file gets
 * codes. `auto` first, because "let it work it out" is the honest default for
 * a household that switches languages mid-sentence.
 *
 * One exported constant, so `setup.voice` and its tests read the same list.
 */
export const STT_LANGUAGES: string[] = [
  'auto — let the transcriber detect',
  'nb — Norwegian Bokmål',
  'nn — Norwegian Nynorsk',
  'no — Norwegian',
  'sv — Swedish',
  'da — Danish',
  'fi — Finnish',
  'is — Icelandic',
  'en — English',
  'de — German',
  'nl — Dutch',
  'fr — French',
  'es — Spanish',
  'pt — Portuguese',
  'it — Italian',
  'pl — Polish',
  'cs — Czech',
  'ru — Russian',
  'uk — Ukrainian',
  'tr — Turkish',
  'ar — Arabic',
  'hi — Hindi',
  'zh — Chinese',
  'ja — Japanese',
  'ko — Korean',
];

/** What OpenAI's dialect defines, and therefore what an endpoint that lists
 *  nothing is assumed to take (§33.5). */
export const OPENAI_VOICES: string[] = ['alloy', 'echo', 'fable', 'onyx', 'nova', 'shimmer'];

/** The `model` select's first option (§33.5): spoken turns go wherever chat
 *  goes. Reported as `same_as_chat` in the result. */
export const VOICE_SAME_AS_CHAT = 'Same as chat';

/** The `model` select's class options (§33.5), each written as `{class}` and
 *  reported as `class:<name>` in the result. */
export const VOICE_CLASSES: Record<string, ModelClass> = {
  'Fast models': 'fast',
  'Best models': 'best',
};

/** The `reasoning` select's first option (§33.5): no configured level, so the
 *  §10.6 pin decides — `none` if declared, else the lowest declared level.
 *  Reported as `fastest` in the result. */
export const VOICE_FASTEST = 'Fastest available';

/**
 * Why the chosen model cannot run spoken turns at the chosen level, or null
 * when it can (§33.5). For *Same as chat* or a class, the endpoint asked is
 * the one that route resolves to for a tool-using turn — the `tools` cap
 * first, then without it, as the executor resolves a turn. The K-family
 * re-ask: the form stays open and says what is on offer, rather than writing
 * a level the endpoint would never be sent.
 */
function voiceLevelRefusal(
  router: ModelRouter,
  model: string,
  reasoning: string,
): string | null {
  if (reasoning === VOICE_FASTEST) return null;
  let endpoint;
  const cls = VOICE_CLASSES[model];
  if (model === VOICE_SAME_AS_CHAT || cls) {
    // A class route resolves exactly like a class pin — capability filter,
    // then config order — so the pin is how the class is asked about.
    const sel = cls
      ? { purpose: 'chat' as const, pin: { class: cls, by: 'frontmatter' as const } }
      : { purpose: 'chat' as const };
    try {
      try {
        endpoint = router.resolve({ ...sel, caps: ['tools'] }).endpoint;
      } catch {
        endpoint = router.resolve(sel).endpoint;
      }
    } catch (e) {
      return errMessage(e);
    }
  } else {
    endpoint = router.byName(model, 'chat');
    if (!endpoint) return `there is no chat endpoint named "${model}"`;
  }
  const offered = endpoint.efforts ?? [];
  if (offered.some((e) => e === reasoning)) return null;
  return (
    `${endpoint.name} does not offer ${reasoning}; it offers ` +
    (offered.length ? offered.join(', ') : 'no reasoning levels')
  );
}

/** The `speed` select's options (§33.5); `1.0` is the absence of the key. */
export const VOICE_SPEEDS: string[] = ['0.75', '1.0', '1.1', '1.25', '1.5'];

/** `"nb — Norwegian Bokmål"` → `nb`. */
function languageCode(option: string): string {
  return (option.split('—')[0] ?? option).trim() || 'auto';
}

/** The option a stored code corresponds to, so the form prefills with a value
 *  the select actually contains. An unknown code falls back to `auto`. */
function languageOption(code: string): string {
  return STT_LANGUAGES.find((o) => languageCode(o) === code) ?? STT_LANGUAGES[0]!;
}

/** The G.2 fields `setup.voice` reads and writes; everything else on the entry
 *  is carried through untouched. */
interface SpeechEntry {
  name: string;
  language?: string;
  voice?: string;
  speed?: number;
}

/** The subset of FieldSpec an agent may supply or override (App. F.9, D.5). */
const FieldSpecSchema = z.object({
  name: z.string().min(1),
  label: z.string().optional(),
  type: z.enum(['text', 'url', 'number', 'select', 'secret', 'choice', 'voice']).optional(),
  required: z.boolean().optional(),
  value: z.union([z.string(), z.number()]).optional(),
  options: z.array(z.string()).optional(),
  // The pattern stays — it is validation, not prose. What the key is *for*
  // lives in the connecting-services skill (§21.4).
  secret_key: z
    .string()
    .regex(/^[A-Za-z0-9_.-]+$/)
    .optional(),
});
type FieldOverride = z.infer<typeof FieldSpecSchema>;

/**
 * Merge the agent's field entries onto a template's fields by name (App. F.9:
 * "templates supply their own fields, `fields` entries then override prefills
 * by name"). Names the template does not know are appended — the shape a
 * generic, no-template form needs, since there `fields` *is* the form.
 */
export function mergeFields(base: FieldSpec[], overrides: FieldOverride[]): FieldSpec[] {
  const merged: FieldSpec[] = base.map((field) => {
    const patch = overrides.find((o) => o.name === field.name);
    if (!patch) return field;
    const { name: _name, ...rest } = patch;
    return { ...field, ...rest } as FieldSpec;
  });
  for (const patch of overrides) {
    if (merged.some((f) => f.name === patch.name)) continue;
    merged.push({
      label: patch.name,
      type: 'text',
      ...patch,
    } as FieldSpec);
  }
  return merged;
}

/**
 * The template/manifest version of the merge above (K5): a fixed field set is
 * not the model's to extend. Appending an unknown override there is how "url"
 * and "base_url" both ended up meaning the same thing to two different calls
 * — so an override naming a field the template does not have is refused,
 * rather than silently becoming a new one.
 */
export function applyTemplateOverrides(
  base: FieldSpec[],
  overrides: FieldOverride[],
): FieldSpec[] | { error: 'unknown_field'; fields: string[]; message: string } {
  const names = base.map((f) => f.name);
  const unknown = [
    ...new Set(overrides.filter((o) => !names.includes(o.name)).map((o) => o.name)),
  ];
  if (unknown.length) {
    return {
      error: 'unknown_field',
      fields: names,
      message: `this form has no field named ${unknown.join(', ')} — its fields are: ${names.join(', ')}`,
    };
  }
  return mergeFields(base, overrides);
}

/**
 * Re-present with what was already typed (K3): fixing one field should not
 * mean retyping the rest. Never a secret — the UI does not prefill those to
 * begin with (§19.2), and reflecting one back here would show the human their
 * own credential's `${secret:}` reference as if it were the value.
 */
function withValues(fields: FieldSpec[], values: FormValues): FieldSpec[] {
  return fields.map((f) => {
    if (f.type === 'secret') return f;
    const v = values[f.name];
    return v === undefined ? f : { ...f, value: v };
  });
}

/**
 * Every secret field needs somewhere to land. The agent can name the key; when
 * it does not, derive one — prefixed by the form's own `name` field, so the
 * second connector someone adds cannot overwrite the first one's credential.
 * `{name}` is resolved against the submitted values, not the prefill, because
 * the user may well rename the thing in front of them.
 */
export function fillSecretKeys(fields: FieldSpec[]): FieldSpec[] {
  const hasName = fields.some((f) => f.name === 'name' && f.type !== 'secret');
  return fields.map((f) => {
    if (f.type !== 'secret' || f.secret_key) return f;
    const suffix = secretKeySlug(f.name);
    return { ...f, secret_key: hasName ? `{name}_${suffix}` : suffix };
  });
}

/**
 * The shape App. F.9 promises the run, whichever way the form ended.
 * `attempts` rides along only once a retry actually happened (K3) — the
 * model sees the final outcome plus how many tries it took, never the
 * intermediate re-presentations themselves.
 */
function outcomeResult(
  outcome: FormOutcome,
  effect?: unknown,
  attempts?: number,
): Record<string, unknown> {
  if (!outcome.submitted && outcome.reason === 'form_pending') {
    return { error: 'form_pending', form_id: outcome.form_id, message: outcome.message };
  }
  if (!outcome.submitted) return declined(outcome);
  return {
    submitted: true,
    values: outcome.values,
    secrets: outcome.secrets,
    ...(effect === undefined ? {} : { effect }),
    ...(attempts && attempts > 1 ? { attempts } : {}),
  };
}

/**
 * The `effect` of a tool whose nothing-happened shape is its own rather than a
 * `NOOP_MARKERS` key (§35.4.3): null for that shape, and otherwise exactly the
 * phrase the dispatcher gives a tool that declares none.
 */
function effectUnless(
  tool: string,
  nothingHappened: (result: Record<string, unknown>) => boolean,
): (args: unknown, result: unknown) => string | null {
  return (args, result) =>
    nothingHappened((result ?? {}) as Record<string, unknown>)
      ? null
      : fallbackEffect(tool, args);
}

/**
 * `setup.activate` on an external MCP server that signs in with a browser
 * (§19.6 `activation: oauth`, extended to mcp.yaml). The first ask hands back a
 * link, the way Google's activation does, and does not wait on the browser.
 * An ask while that link is still out is the phone case: a loopback redirect
 * on a phone lands on the phone's own localhost, so the person gets a form to
 * paste the dead page's address into. The server takes `code` and `state` out
 * of it; the address itself is never in a result, so it never reaches the
 * model (D.5). The form closes itself if the callback lands first.
 */
async function signInMcpServer(
  server: string,
  deps: SetupDeps,
  ctx: ToolContext,
): Promise<Record<string, unknown>> {
  const hub = deps.tools();
  if (!hub) return { error: 'not_ready', message: 'the tool layer is not running yet' };
  const cfg = deps.config.mcp().servers.find((s) => s.name === server);
  if (cfg?.auth?.type !== 'oauth') {
    return {
      error: 'not_oauth',
      integration: server,
      message: `${server} does not sign in with a browser — a credential it takes is set by installing it again with setup.form`,
    };
  }
  const connected = (tools: string[]) => ({
    activated: true,
    integration: server,
    tools,
    // Connecting is not being allowed to use it (App. F.7) — same as install.
    granted: false,
    next_step: tools.length
      ? `You cannot call these yet. Ask the user with setup.request_access {tools: ["${server}.*"]}.`
      : 'The server connected but served no tools.',
  });
  const status = hub.serverStatus().find((s) => s.name === server);
  if (status?.connected) {
    return {
      error: 'already_active',
      integration: server,
      message: 'It is connected and signed in.',
    };
  }

  const linkWasOut = hub.hasPendingAuthorization(server);
  const begun = await hub.beginAuthorization(server);
  if ('error' in begun) return { integration: server, ...begun };
  if ('authorized' in begun) return connected(begun.tools);
  if (!linkWasOut || !ctx.conversationId || !ctx.runId) {
    return {
      pending: true,
      integration: server,
      auth_url: begun.auth_url,
      redirect_uri: begun.redirect_uri,
      message:
        'Give the user this link to sign in. Connecting finishes on its own when they approve — a notification follows; you will not be told here. ' +
        'If they say the page after approving would not load (on a phone, typically), call setup.activate for this server again: it shows them a form to paste that address into.',
    };
  }

  let finished: string[] | null = null;
  const done = new AbortController();
  const off = hub.onAuthorized((name, tools) => {
    if (name !== server) return false;
    finished = tools;
    done.abort();
    return true;
  });
  try {
    const outcome = await deps.forms.request({
      runId: ctx.runId,
      conversationId: ctx.conversationId,
      title: `Finish signing in to ${server}`,
      template: 'oauth_paste',
      description:
        'If the page you landed on after approving would not load, copy its whole address from the ' +
        "address bar and paste it here. This closes by itself if the sign-in finishes some other way. Haven't approved yet? " +
        `The sign-in link is: ${begun.auth_url}`,
      fields: [
        {
          name: 'redirected_to',
          label: 'The address of the page that would not load',
          type: 'url',
        },
      ],
      // Checked inside submit (K3): an address with no code in it keeps the
      // same form open, saying why, instead of ending the call.
      validate: (values) => {
        const parsed = parseRedirect(String(values.redirected_to ?? ''));
        if ('error' in parsed) throw new FormRejected(parsed.message);
      },
      signal: ctx.signal ? AbortSignal.any([ctx.signal, done.signal]) : done.signal,
    });
    if (finished) return connected(finished);
    if (!outcome.submitted) {
      return {
        ...outcomeResult(outcome),
        integration: server,
        auth_url: begun.auth_url,
        message:
          outcome.reason === 'no_form_surface'
            ? outcome.message
            : 'The sign-in link still works; connecting finishes on its own if they use it.',
      };
    }
    if (ctx.signal?.aborted) return { submitted: false, reason: 'abandoned' };
    const parsed = parseRedirect(String(outcome.values.redirected_to ?? ''));
    if ('error' in parsed) return { integration: server, ...parsed };
    // Heard here, as this call's own result — not as a second notification.
    const result = await hub.completeAuthorization(parsed, { announce: false });
    if (!result.ok) {
      return {
        activated: false,
        integration: server,
        error: result.error,
        message: result.message,
      };
    }
    return connected(result.tools);
  } finally {
    off();
  }
}

/**
 * The `setup` integration (App. F.9, §19). `setup.form` is the one way an agent
 * can ask the user for structured input — and the only way an MCP server gets
 * installed, because the human submitting the form, with the exact command in
 * front of them, is the install gate (§14.4.1).
 */
export function setupTools(deps: SetupDeps): ToolDefinition[] {
  return [
    {
      name: 'setup.form',
      description:
        'Ask the user for structured input with an inline form, and wait. The only way to take a credential — never as chat text. Templates install connectors on submit. choice = button row; embed_id previews an embed.',
      tier: 'se',
      // What a form changed is what its template wrote (§35.4.3): a generic
      // form writes nothing, and a template that failed or probed negative
      // left the install as it was.
      effect: effectUnless('setup.form', (r) => {
        const effect = r.effect;
        if (effect === undefined) return true;
        if (!effect || typeof effect !== 'object') return false;
        const installed = (effect as { installed?: unknown }).installed;
        // Written to mcp.yaml but not connected yet is still a change.
        return installed === false || ('error' in effect && installed !== true);
      }),
      // The human gets the whole form timeout, not the transport's two minutes
      // (App. A) — fetching a token from another tab is the ordinary case.
      awaitsHuman: () => deps.config.settings.formTimeoutS,
      args: z.object({
        title: z.string().min(1),
        template: z
          .enum(['mcp_stdio', 'mcp_http', 'model_endpoint', 'speech_endpoint'])
          .optional(),
        embed_id: z
          .string()
          .min(1)
          .max(64)
          .optional()
          .describe('preview this embed in the form'),
        fields: z
          .array(FieldSpecSchema)
          .optional()
          .describe('with a template: prefills by name'),
      }),
      async execute(
        args: {
          title: string;
          template?: TemplateName;
          embed_id?: string;
          fields?: FieldOverride[];
        },
        ctx: ToolContext,
      ) {
        if (!ctx.conversationId) {
          return {
            error: 'no_conversation',
            message: 'forms are rendered in a chat conversation; this run has none',
          };
        }
        if (!ctx.runId) return { error: 'no_run', message: 'no run to suspend' };

        const template = args.template ? TEMPLATES[args.template] : null;
        if (args.template && !template) {
          return toolError(
            'unknown_template',
            `no form template named "${args.template}"; use one of: ${TEMPLATE_NAMES.join(', ')}.`,
            { available: TEMPLATE_NAMES },
          );
        }

        const baseFields = template ? templateFields(template, deps) : [];
        // A template's fields are a fixed set the model does not get to
        // extend (K5) — a generic form has no fixed set to violate, so
        // `fields` there simply *is* the form, appended as always.
        const applied = template
          ? applyTemplateOverrides(baseFields, args.fields ?? [])
          : mergeFields(baseFields, args.fields ?? []);
        if (!Array.isArray(applied)) return applied;
        let liveFields = fillSecretKeys(applied);
        if (!liveFields.length) {
          return toolError(
            'invalid_arguments',
            'a form with no template needs at least one field',
          );
        }

        // Fixable effect failures get re-presented, all inside this one tool
        // call, bounded at 3 human answers total — the model sees only the
        // last of them plus `attempts` (K3, §19.3's widened exception).
        const MAX_FORM_ATTEMPTS = 3;
        let description: string | undefined;
        // A secret left blank on a re-presentation means "keep what I
        // already gave you", not "clear it" — the UI never prefills a secret
        // field (§19.2), so asking again would otherwise force retyping a
        // credential that was fine.
        let carriedSecrets: Record<string, string> = {};

        for (let attempts = 1; ; attempts++) {
          const outcome = await deps.forms.request({
            runId: ctx.runId,
            conversationId: ctx.conversationId,
            title: args.title,
            ...(description ? { description } : {}),
            ...(template ? { template: template.name } : {}),
            // Pass-through: an id the UI cannot resolve degrades to no
            // preview, which is the right failure for a cosmetic attachment.
            ...(args.embed_id ? { embedId: args.embed_id } : {}),
            fields: liveFields,
            ...(template
              ? { validate: (values: FormValues) => template?.validate?.(values) }
              : {}),
            ...(ctx.signal ? { signal: ctx.signal } : {}),
          });

          if (!outcome.submitted) return outcomeResult(outcome);
          if (!template) {
            // Not a template: nothing here owns writing these values (K5) —
            // say so, so the result is never mistaken for a way to persist
            // anything.
            return {
              ...outcomeResult(outcome),
              note:
                'a generic form has no template effect — these values were not written ' +
                'anywhere; use the tool that owns this setting if it needs to be saved',
            };
          }
          // Answered in the instant the call was given up on: the broker took
          // the submit, but nobody is left to hear what the effect did, so it
          // does not run (§19.1).
          if (ctx.signal?.aborted) return { submitted: false, reason: 'abandoned' };

          const secrets = { ...carriedSecrets, ...outcome.secrets };
          carriedSecrets = secrets;

          // Server-side effect: deterministic code, never the model (§19.3).
          let effect: unknown;
          try {
            effect = await template.effect(
              {
                values: outcome.values,
                secrets,
                // Which run to come back to, for a template that has one
                // more question (§10.2, §19.3) — the model select, or (K3)
                // the same form re-presented after a fixable failure.
                form: {
                  runId: ctx.runId,
                  conversationId: ctx.conversationId,
                  ...(ctx.signal ? { signal: ctx.signal } : {}),
                },
              },
              deps,
            );
          } catch (e) {
            effect = effectFailure(e);
            l.warn({ template: template.name, err: effect }, 'template effect failed');
          }

          const teaching = template.retryable?.(effect, { values: outcome.values, secrets });
          if (!teaching || attempts >= MAX_FORM_ATTEMPTS) {
            return outcomeResult(outcome, effect, attempts);
          }
          l.info(
            { template: template.name, attempt: attempts },
            're-presenting a form after a fixable failure',
          );
          description = teaching;
          liveFields = withValues(liveFields, outcome.values);
        }
      },
    },
    {
      name: 'setup.request_access',
      description:
        'Ask the user to grant you tools that exist but you cannot call. Reach for it the moment something is missing — before saying you cannot help. Connected is not granted.',
      tier: 'se',
      effect: effectUnless('setup.request_access', (r) => r.granted === false),
      awaitsHuman: () => deps.config.settings.formTimeoutS,
      args: z.object({
        tools: z.array(z.string().min(1)).min(1).describe('names or globs, e.g. ["github.*"]'),
        reason: z.string().min(1).describe('shown to the user verbatim'),
        description: z.string().optional().describe('what these tools do'),
      }),
      async execute(
        args: { tools: string[]; reason: string; description?: string },
        ctx: ToolContext,
      ) {
        const hub = deps.tools();
        if (!hub) return { error: 'not_ready', message: 'the tool layer is not running yet' };

        const request = {
          patterns: args.tools,
          reason: args.reason,
          ...(args.description ? { description: args.description } : {}),
        };
        const matched = matchAccess(request, hub.handles(), deps.baseGrants(), deps.grants);
        // What the user is asked about: the tools not yet reachable, and those
        // reachable only through an earlier approval, whose level this form
        // can change (§35.2.4).
        const asking = offered(matched);

        if (!asking.length) {
          // A model told a workspace's network "needs granting" looks here
          // first (F.9, seen live): both refusals point it at the form that
          // actually grants one.
          const codeHint = args.tools.some((t) => t.startsWith('code.'))
            ? " A code workspace's network is not a tool grant — code.request_network {workspace, hosts} asks for it."
            : '';
          // Nothing to ask for: either it is already reachable, or it does not
          // exist. Both are answers the agent should act on rather than retry.
          if (matched.already.length) {
            return {
              error: 'nothing_to_grant',
              already_granted: matched.already,
              message: `You can already call these. Try the call.${codeHint}`,
            };
          }
          return {
            error: 'unknown_tools',
            unmatched: matched.unmatched,
            message: `No tool in this process matches that. Check setup.list_integrations — you may need to connect or activate something first.${codeHint}`,
          };
        }
        if (!ctx.conversationId || !ctx.runId) {
          return {
            error: 'no_conversation',
            message:
              'granting access needs a form, and forms are rendered in a chat conversation',
          };
        }

        const form = accessForm(
          request,
          asking,
          new Map(matched.regrant.map((r) => [r.handle, r.level])),
        );
        const outcome = await deps.forms.request({
          runId: ctx.runId,
          conversationId: ctx.conversationId,
          title: form.title,
          description: form.description,
          template: 'grant_access',
          fields: form.fields,
          ...(ctx.signal ? { signal: ctx.signal } : {}),
        });
        if (!outcome.submitted) return accessResult(outcome, matched, null);
        // Answered in the instant the call was given up on: nobody is left to
        // hear what got granted, so nothing is (§19.1).
        if (ctx.signal?.aborted) {
          return accessResult({ submitted: false, reason: 'abandoned' }, matched, null);
        }

        const level = LEVEL_CHOICES[String(outcome.values.decision ?? '')];
        if (!level) return accessResult(outcome, matched, null);

        // One record per concrete tool, with its source (§35.2.4); a tool
        // already recorded has its record replaced, which is the level change.
        const records = recordsFor(asking, level, args.reason);
        const patterns = records.map((r) => r.pattern);
        const recorded = deps.grants.add(
          records,
          `setup: grant ${patterns.join(', ')} to chat`,
        );
        // The user said yes, but the file that would carry it does not load:
        // nothing was recorded, and claiming otherwise would be a grant that
        // vanishes on the first call (§35.1.2).
        if ('error' in recorded) return recorded;
        return accessResult(outcome, matched, {
          level,
          patterns,
          callable: patterns,
        });
      },
    },
    {
      name: 'setup.list_integrations',
      /**
       * The roster is the whole answer, so it must not arrive truncated
       * (§20.3, same reasoning as `docs.outline`). It grew past the default
       * 4000 the moment another integration shipped, and a half-listed
       * capability list is worse than none: the model concludes the missing
       * ones do not exist.
       */
      maxResultChars: 20_000,
      description:
        'What this assistant can connect to, and what is already connected: every bundled integration with its activation state, plus any external MCP servers. Use it whenever the user asks what you can do, what you are hooked up to, or before offering to set something up.',
      tier: 'ro',
      args: z.object({}),
      async execute() {
        const records = deps.config.integrations().integrations;
        const hub = deps.tools();
        const base = deps.baseGrants();
        /**
         * Connected is not callable (App. F.7). Reporting the difference is what
         * stops the agent reading a manual for instruments it cannot reach — and
         * points it at setup.request_access instead of at the user.
         */
        const handles = hub?.handles() ?? [];
        // By the server's own listing, never by `source` alone: a hand-written
        // entry named after a built-in shares its name, not its tools (§35.2.3).
        const callable = (server: { name: string; tools: string[] }) =>
          handles
            .filter(
              (t) =>
                t.source === server.name &&
                server.tools.includes(t.name) &&
                deps.grants.covers(base, t) !== null,
            )
            .map((t) => t.name);
        const stale = staleEndpoints(deps.config.modelsOrNull().models?.endpoints ?? []);

        return {
          integrations: MANIFESTS.map((manifest) => ({
            name: manifest.name,
            description: manifest.description,
            activation: manifest.activation,
            // Core facilities are always on; the rest follow their record.
            active:
              manifest.activation === 'none' ? true : records[manifest.name]?.active === true,
            ...(records[manifest.name]?.activated_at
              ? { activated_at: records[manifest.name]!.activated_at }
              : {}),
            provides: manifest.provides,
            // Only for integrations that declare any (§19.6): the keys
            // `setup.configure` takes, so the model need not guess them.
            ...(manifest.settings?.length
              ? { settings: manifest.settings.map((s) => s.key) }
              : {}),
          })),
          mcp_servers:
            hub?.serverStatus().map((s) => ({
              name: s.name,
              transport: s.transport,
              /** Alive, not "there is a config entry" (§11.6). */
              connected: s.connected,
              tools: s.tools,
              /** Of those, the ones you may actually call. */
              granted: callable(s),
              // Served, but not registered (§35.2.2): a built-in's name, a
              // reserved one, or another server's that came first.
              ...(s.refused_tools?.length ? { refused_tools: s.refused_tools } : {}),
              ...(s.error ? { error: s.error } : {}),
              // A dropped server's tools stay listed on purpose (§11.6) — so
              // say when it will be tried again, or "connected: false" reads
              // as "gone" when it means "reach for it and it will retry".
              ...(s.next_retry_at ? { next_retry_at: s.next_retry_at } : {}),
              // Down for want of a sign-in, not a network (§11.6): the answer
              // is setup.activate, and no amount of retrying will do.
              ...(s.needs_auth ? { needs_auth: true } : {}),
            })) ?? [],
          /** Everything in the process you cannot call yet, whatever serves it. */
          ungranted_tools: handles
            .filter((t) => deps.grants.covers(base, t) === null)
            .map((t) => t.name),
          /**
           * Endpoints whose capability tags were measured against a different
           * model than they now name (§10.2) — reported only when true, and as
           * a warning: the tags may still be right, and `setup.reprobe` is how
           * they are re-derived.
           */
          ...(stale.length ? { stale_model_tags: stale } : {}),
        };
      },
    },
    {
      name: 'setup.activate',
      description:
        'Turn on a bundled integration that needs a credential — it shows the user its activation form, validates what they enter, and starts using it. Also signs in to an MCP server that reports needs_auth. Ask setup.list_integrations first if you are not sure of the name. Prefill what the conversation already established.',
      tier: 'se',
      // A sign-in link was handed out and nothing is active yet (§35.4.3).
      effect: effectUnless('setup.activate', (r) => r.pending === true),
      awaitsHuman: () => deps.config.settings.formTimeoutS,
      args: z.object({
        integration: z.string().min(1).describe('the integration name, e.g. asana'),
        prefill: z
          .record(z.string(), z.union([z.string(), z.number()]))
          .optional()
          .describe('field values you already know, by field name'),
      }),
      async execute(
        args: { integration: string; prefill?: Record<string, string | number> },
        ctx: ToolContext,
      ) {
        const manifest = manifestFor(args.integration);
        // An external server in mcp.yaml that signs in with a browser (§19.6)
        // activates here too — "sign in to X again" has one door, not two.
        if (!manifest && deps.config.mcp().servers.some((s) => s.name === args.integration)) {
          return signInMcpServer(args.integration, deps, ctx);
        }
        if (!manifest) {
          return toolError(
            'unknown_integration',
            `no integration named "${args.integration}"; use one of: ${MANIFESTS.map((m) => m.name).join(', ')}.`,
            { available: MANIFESTS.map((m) => m.name) },
          );
        }
        if (manifest.activation === 'none') {
          return {
            error: 'always_on',
            message: `${manifest.name} is a core facility — it needs no activation`,
          };
        }
        // Activating google-calendar again is how a second account is added
        // (§19.6), so an active one is not refused.
        const accounts = manifest.name === 'google-calendar';
        if (!accounts && recordFor(deps.config, manifest.name)?.active) {
          return {
            error: 'already_active',
            integration: manifest.name,
            message: 'Deactivate it first if you mean to re-enter its credential.',
          };
        }
        if (!ctx.conversationId || !ctx.runId) {
          return {
            error: 'no_conversation',
            message: 'activation needs a form, and forms are rendered in a chat conversation',
          };
        }

        // The manifest's fields are a fixed set (K5) — a prefill naming one
        // it does not have is refused, not silently appended as a new field.
        const applied = applyTemplateOverrides(
          [...(manifest.fields ?? []), ...(accounts ? activationFields(deps.config) : [])],
          Object.entries(args.prefill ?? {}).map(([name, value]) => ({ name, value })),
        );
        if (!Array.isArray(applied)) return applied;
        const fields = fillSecretKeys(applied);
        const outcome = await deps.forms.request({
          runId: ctx.runId,
          conversationId: ctx.conversationId,
          title: `Set up ${manifest.name}`,
          template: `activate:${manifest.name}`,
          fields,
          ...(ctx.signal ? { signal: ctx.signal } : {}),
        });
        if (!outcome.submitted) return outcomeResult(outcome);
        // Answered in the instant the call was given up on: nobody is left to
        // hear what activation did, so it does not run (§19.1).
        if (ctx.signal?.aborted) return { submitted: false, reason: 'abandoned' };

        try {
          return {
            submitted: true,
            integration: manifest.name,
            ...(await runActivation(
              manifest,
              { values: outcome.values, secrets: outcome.secrets },
              deps,
            )),
          };
        } catch (e) {
          l.warn({ integration: manifest.name, err: errMessage(e) }, 'activation failed');
          return { submitted: true, integration: manifest.name, ...effectFailure(e) };
        }
      },
    },
    /*
     * Create-blind (§24.2): the model asks for a token, the server makes one,
     * and the value goes straight to the user's screen in a transient frame.
     * The result the model sees says only that it happened — asked later "what
     * was that token?", it cannot answer, because the value was never in its
     * context to begin with. That is the whole mechanism: not a rule the model
     * follows, a shape it cannot escape.
     */
    {
      name: 'setup.token_create',
      description:
        'Create a gateway access token for a new device and show it to the user once, with a QR code to scan. You never see the value.',
      tier: 'se',
      args: z.object({
        device: z
          .string()
          .min(1)
          .max(64)
          .regex(/^[A-Za-z0-9][A-Za-z0-9_.-]*$/, 'device names are slug-shaped'),
        label: z.string().min(1).max(120).optional(),
      }),
      async execute(args: { device: string; label?: string }, ctx: ToolContext) {
        if (deps.tokens.has(args.device)) {
          return {
            error: 'device_exists',
            message: `a device named ${args.device} already has a token — revoke it first, or pick another name`,
          };
        }
        // Audience first: a token nobody saw is a liability, not a credential,
        // so no row is written when there is nowhere to reveal it (§24.2).
        if (!deps.reveals.audience) {
          return {
            error: 'no_reveal_target',
            message:
              'no connected chat device could receive the token, so none was created — ask the user to open the chat UI and try again',
          };
        }

        const created = deps.tokens.create(args.device, {
          ...(args.label ? { label: args.label } : {}),
          ...(ctx.runId ? { runId: ctx.runId } : {}),
        });
        if ('error' in created) return created;

        await deps.reveals.revealToken(deps.config.settings, created);
        // Note what is absent: the value, the URL that carries it, and the QR
        // that encodes it. The model learns that it worked, nothing more.
        return {
          device: created.device,
          label: created.label ?? null,
          created: true,
          revealed_to_user: true,
        };
      },
    },
    /*
     * The same create-blindness, arriving from the other direction (§24.4):
     * the device asked first, from a page that holds no token, and the value
     * goes back to it down the channel it is already waiting on. There is no
     * reveal to render and no QR to scan — and, unlike token_create, no
     * moment where the value is on anybody's screen.
     *
     * Note what this tool cannot do: find out what is waiting. There is no
     * `setup.pair_list`, deliberately (§24.4) — the code has to come from the
     * user, or approving stops being consent and becomes a formality the
     * model can perform on its own.
     */
    {
      name: 'setup.pair_approve',
      description:
        'Approve a device that is waiting at its own login screen, using the code it is showing. ' +
        'Ask the user for the code and for what to call the device. You never see the token.',
      tier: 'se',
      args: z.object({
        code: z.string().min(1).max(32),
        // Same rule the broker enforces at the door (G.4) — this one only
        // exists so the model hears about it before it spends a call.
        device: z
          .string()
          .min(1)
          .max(DEVICE_NAME_MAX)
          .regex(DEVICE_NAME, 'device names are slug-shaped'),
        label: z.string().min(1).max(120).optional(),
      }),
      async execute(args: { code: string; device: string; label?: string }) {
        return deps.pairing.approve(args.code, args.device, args.label);
      },
    },
    {
      name: 'setup.deactivate',
      description:
        'Turn off an integration: its poller stops and its tools disappear. The stored credential is kept, so turning it back on later is one confirmation.',
      tier: 'se',
      args: z.object({
        integration: z.string().min(1),
        account: z.string().min(1).optional().describe('google-calendar: remove one account'),
      }),
      async execute(args: { integration: string; account?: string }) {
        const manifest = manifestFor(args.integration);
        if (!manifest) {
          return toolError(
            'unknown_integration',
            `no integration named "${args.integration}"; use one of: ${MANIFESTS.map((m) => m.name).join(', ')}.`,
            { available: MANIFESTS.map((m) => m.name) },
          );
        }
        if (manifest.activation === 'none') {
          return {
            error: 'always_on',
            message: `${manifest.name} is a core facility — it cannot be switched off`,
          };
        }
        try {
          return await runDeactivation(manifest, deps, args.account);
        } catch (e) {
          return effectFailure(e);
        }
      },
    },
    {
      name: 'setup.rebuild_index',
      description:
        'Discard and rebuild the semantic search indexes (memory, files, history) from ' +
        'their source data. Use after the embedding endpoint or model changes, or when ' +
        'search results look stale. The user confirms via a form before anything is ' +
        'discarded; searches degrade to lexical while the rebuild runs.',
      tier: 'se',
      effect: effectUnless('setup.rebuild_index', (r) => r.rebuilt === false),
      awaitsHuman: () => deps.config.settings.formTimeoutS,
      args: z.strictObject({}),
      async execute(_args: Record<string, never>, ctx: ToolContext) {
        if (!ctx.conversationId) {
          return {
            error: 'no_conversation',
            message: 'the confirmation form renders in a chat conversation; this run has none',
          };
        }
        if (!ctx.runId) return { error: 'no_run', message: 'no run to suspend' };

        const outcome = await deps.forms.request({
          runId: ctx.runId,
          conversationId: ctx.conversationId,
          title:
            'Rebuild the search indexes? Existing vectors for memory, files and ' +
            'history are discarded and re-derived from source.',
          fields: [
            {
              name: 'confirm',
              label: 'Rebuild memory, files and history indexes',
              type: 'choice',
              options: ['Rebuild', 'Cancel'],
            },
          ],
          ...(ctx.signal ? { signal: ctx.signal } : {}),
        });

        if (!outcome.submitted) return declined(outcome);
        // Answered in the instant the call was given up on: nobody is left to
        // see the rebuild finish, so it does not start (§19.1).
        if (ctx.signal?.aborted) return { submitted: false, reason: 'abandoned' };
        if (outcome.values.confirm !== 'Rebuild') {
          return { submitted: true, rebuilt: false, reason: 'declined' };
        }
        // Deterministic server-side effect after human approval (§19.3's shape):
        // the model asked, the user clicked, the code rebuilds.
        const stats = await deps.rebuildIndexes();
        return { submitted: true, rebuilt: true, indexes: stats };
      },
    },
    {
      name: 'setup.pricing',
      description:
        'Set or clear what an endpoint charges, so cost estimates and the usage summary ' +
        'have numbers to work from. Opens a form with the current prices filled in — the ' +
        'user types the figures, not you. Use when asked what something costs, or told a ' +
        'price. Prices apply to calls made from now on; past runs keep what they ran at.',
      tier: 'se',
      awaitsHuman: () => deps.config.settings.formTimeoutS,
      args: z.strictObject({
        endpoint: z
          .string()
          .min(1)
          .optional()
          .describe('Which endpoint to price. Omit it and the form offers the choice.'),
      }),
      async execute(args: { endpoint?: string }, ctx: ToolContext) {
        if (!ctx.conversationId) {
          return {
            error: 'no_conversation',
            message: 'the pricing form renders in a chat conversation; this run has none',
          };
        }
        if (!ctx.runId) return { error: 'no_run', message: 'no run to suspend' };

        const file = deps.home.path('config', 'models.yaml');
        const doc = readRaw(file);
        const endpoints = Array.isArray(doc.endpoints)
          ? (doc.endpoints as PricedEndpoint[])
          : [];
        if (!endpoints.length) {
          return {
            error: 'no_endpoints',
            message: 'config/models.yaml has no endpoints to price yet',
          };
        }
        const names = endpoints.map((e) => e.name);
        if (args.endpoint && !names.includes(args.endpoint)) {
          // Named and wrong is a different answer from not named: say which
          // exist rather than opening a form about the wrong thing.
          return {
            error: 'unknown_endpoint',
            message: `no endpoint named "${args.endpoint}"; configured: ${names.join(', ')}`,
          };
        }
        const chosen = args.endpoint ?? (names.length === 1 ? names[0]! : null);
        const current = endpoints.find((e) => e.name === chosen)?.cost;

        const outcome = await deps.forms.request({
          runId: ctx.runId,
          conversationId: ctx.conversationId,
          // The consequence belongs where the decision is made (§10.5): cost is
          // stamped at call time, so this prices the future and nothing else.
          title:
            'What does this endpoint charge? Prices are per million tokens and apply ' +
            'to calls made from now on — past runs keep what they ran at.',
          fields: [
            ...(chosen
              ? []
              : [
                  {
                    name: 'endpoint',
                    label: 'Endpoint',
                    type: 'select' as const,
                    options: names,
                    value: names[0]!,
                  },
                ]),
            {
              name: 'priced',
              label: 'Does this endpoint charge?',
              type: 'select',
              options: [PRICED_YES, PRICED_NO],
              value: current ? PRICED_YES : PRICED_NO,
            },
            {
              name: 'in_per_mtok',
              label: 'Input, per million tokens',
              type: 'number',
              required: false,
              ...(current ? { value: String(current.in_per_mtok) } : {}),
            },
            {
              name: 'out_per_mtok',
              label: 'Output, per million tokens',
              type: 'number',
              required: false,
              ...(current ? { value: String(current.out_per_mtok) } : {}),
            },
            {
              name: 'currency',
              label: 'Currency, three letters',
              type: 'text',
              required: false,
              value: current?.currency ?? 'USD',
            },
          ],
          ...(ctx.signal ? { signal: ctx.signal } : {}),
        });

        if (!outcome.submitted) return declined(outcome);
        // Answered in the instant the call was given up on: nobody is left to
        // hear what got priced, so nothing is written (§19.1).
        if (ctx.signal?.aborted) return { submitted: false, reason: 'abandoned' };
        const name = chosen ?? String(outcome.values.endpoint ?? '');
        const target = endpoints.find((e) => e.name === name);
        if (!target) {
          return {
            error: 'unknown_endpoint',
            message: `no endpoint named "${name}"; configured: ${names.join(', ')}`,
          };
        }

        // Deterministic effect after the human typed the numbers (§19.3): the
        // model asked, the user answered, this code writes G.2.
        const priced = outcome.values.priced !== PRICED_NO;
        let cost: PricedEndpoint['cost'];
        if (priced) {
          const parsed = PriceSchema.safeParse({
            in_per_mtok: Number(outcome.values.in_per_mtok),
            out_per_mtok: Number(outcome.values.out_per_mtok),
            currency: String(outcome.values.currency ?? '').toUpperCase(),
          });
          if (!parsed.success) {
            return {
              submitted: true,
              priced: false,
              error: 'bad_price',
              message:
                'prices must be numbers of zero or more and the currency three letters, ' +
                'e.g. 3 in, 15 out, USD',
            };
          }
          cost = parsed.data;
        }

        const next = { ...target, ...(cost ? { cost } : {}) };
        if (!cost) delete (next as { cost?: unknown }).cost;
        const committed = writeRaw(
          deps.home,
          'config/models.yaml',
          { ...doc, endpoints: upsertByName(endpoints, next) },
          cost
            ? `setup: price ${name} at ${cost.in_per_mtok}/${cost.out_per_mtok} ${cost.currency} per Mtok`
            : `setup: clear pricing for ${name}`,
        );
        const loaded = deps.reloadModels();
        l.info({ endpoint: name, priced: Boolean(cost), loaded }, 'endpoint pricing written');
        return {
          submitted: true,
          endpoint: name,
          ...(cost ? { cost } : { cost: null }),
          committed,
          models_loaded: loaded,
          note: cost
            ? 'applies to calls from now on; earlier runs keep the price they ran at'
            : 'this endpoint is costless by declaration again, reported as local rather than 0.00',
        };
      },
    },
    configureTool(deps),
    {
      name: 'setup.reprobe',
      description:
        "Re-derive an endpoint's capability tags by testing the model it currently serves. " +
        'Use after the model behind an endpoint changed, or when tools, JSON or vision are ' +
        'reported unavailable on a model that has them. Rewrites the tags only, never the ' +
        "endpoint's settings.",
      tier: 'se',
      args: z.strictObject({
        endpoint: z.string().min(1).describe('the endpoint name, as in models.yaml'),
      }),
      async execute(args: { endpoint: string }) {
        try {
          return await reprobeEndpoint(deps, args.endpoint);
        } catch (e) {
          return effectFailure(e);
        }
      },
    },
    {
      name: 'setup.voice',
      description:
        'Set the language the assistant listens for, the voice it speaks with, how fast it ' +
        'speaks, and the model and reasoning level spoken turns use. Opens one form: the user picks, and can hear ' +
        'each candidate voice before choosing. Use when asked to speak a different language, ' +
        'sound different, or answer out loud faster or with another model.',
      tier: 'se',
      awaitsHuman: () => deps.config.settings.formTimeoutS,
      args: z.strictObject({}),
      async execute(_args: Record<string, never>, ctx: ToolContext) {
        if (!ctx.conversationId) {
          return {
            error: 'no_conversation',
            message: 'the voice form renders in a chat conversation; this run has none',
          };
        }
        if (!ctx.runId) return { error: 'no_run', message: 'no run to suspend' };

        const router = deps.router();
        const stt = router?.speech('stt') ?? null;
        const tts = router?.speech('tts') ?? null;
        for (const [kind, endpoint] of [
          ['stt', stt],
          ['tts', tts],
        ] as const) {
          if (endpoint) continue;
          // The fix is a different form, so name it rather than opening this
          // one over a config that has nothing to configure (§10.9).
          return {
            error: 'no_speech_endpoint',
            kind,
            message:
              `there is no ${kind} endpoint to configure — connect one first with ` +
              `setup.form, template speech_endpoint`,
          };
        }

        const file = deps.home.path('config', 'models.yaml');
        const doc = readRaw(file);
        const endpoints = Array.isArray(doc.endpoints) ? (doc.endpoints as SpeechEntry[]) : [];
        const sttEntry = endpoints.find((e) => e.name === stt!.name);
        const ttsEntry = endpoints.find((e) => e.name === tts!.name);
        if (!sttEntry || !ttsEntry) {
          return {
            error: 'no_speech_endpoint',
            kind: sttEntry ? 'tts' : 'stt',
            message: 'the resolved speech endpoint is not in config/models.yaml',
          };
        }

        // Absent means the identity locale (§10.9), so that is what the form
        // shows — the prefill is the behaviour, not a guess about it.
        const locale = deps.config.identity()?.frontmatter.locale;
        const currentLanguage = sttEntry.language ?? locale ?? 'auto';
        const listed = await listVoices(tts!, {
          ...(deps.fetch ? { fetch: deps.fetch } : {}),
        });
        const configured = ttsEntry.voice;
        const offered = listed ?? OPENAI_VOICES;
        // A configured voice the endpoint does not list is a leftover from a
        // synthesiser this endpoint no longer is — swapping openedai-speech for
        // Speaches leaves `voice: alloy` behind, and Kokoro has no `alloy`
        // (Christer, 2026-08-31). It stays *reachable*, because a listing can
        // be incomplete and nothing should become unpickable; it does not stay
        // the default, because the default is what submitting without touching
        // anything writes back.
        const stale = configured !== undefined && !offered.includes(configured);
        const currentVoice = stale ? (offered[0] ?? configured) : (configured ?? offered[0]!);
        const voices = stale
          ? [...new Set([...offered, configured])]
          : [...new Set([currentVoice, ...offered])];
        const name = deps.config.identity()?.frontmatter.instance_name ?? 'Turminder';

        // What spoken turns run on (§33.5): prefilled from `routes.voice`, else
        // *Same as chat* and *Fastest available* — the behaviour with no route.
        const routes =
          doc.routes && typeof doc.routes === 'object' && !Array.isArray(doc.routes)
            ? (doc.routes as Record<string, unknown>)
            : undefined;
        const voiceRoute = routes?.voice as
          { class?: string; endpoint?: string; effort?: string } | undefined;
        const chatRoute = routes?.chat as { class?: string; endpoint?: string } | undefined;
        const models = [
          VOICE_SAME_AS_CHAT,
          ...Object.keys(VOICE_CLASSES),
          ...router!.chatEndpoints().map((e) => e.name),
        ];
        const levels: string[] = [VOICE_FASTEST, ...ModelEffortSchema.options];
        // Every route the form can write it can also show (§33.5), so an
        // untouched submit writes back what was there: the effort set aside,
        // a copy of `routes.chat` *with an effort* (or no route at all) is
        // *Same as chat*; any other class is that class, any other endpoint
        // is that endpoint — a bare copy of chat's route reads as itself.
        const sameAsChat =
          !voiceRoute ||
          (voiceRoute.effort !== undefined &&
            voiceRoute.class === chatRoute?.class &&
            voiceRoute.endpoint === chatRoute?.endpoint);
        const classOption = Object.keys(VOICE_CLASSES).find(
          (k) => VOICE_CLASSES[k] === voiceRoute?.class,
        );
        const currentModel = sameAsChat
          ? VOICE_SAME_AS_CHAT
          : voiceRoute?.endpoint && models.includes(voiceRoute.endpoint)
            ? voiceRoute.endpoint
            : (classOption ?? VOICE_SAME_AS_CHAT);
        const currentReasoning =
          voiceRoute?.effort && levels.includes(voiceRoute.effort)
            ? voiceRoute.effort
            : VOICE_FASTEST;

        // An off-list speed already in the file stays pickable, so an untouched
        // submit does not rewrite it.
        // Matched by value, not by spelling: YAML reads `speed: 1.0` as the
        // number 1, and "1" beside "1.0" would be one speed offered twice.
        const listedSpeed = VOICE_SPEEDS.find((v) => Number(v) === (ttsEntry.speed ?? 1));
        const speedNow = listedSpeed ?? String(ttsEntry.speed);
        const speeds = listedSpeed ? VOICE_SPEEDS : [...VOICE_SPEEDS, speedNow];

        const outcome = await deps.forms.request({
          runId: ctx.runId,
          conversationId: ctx.conversationId,
          title: `How should ${name} listen and speak?`,
          fields: [
            {
              name: 'language',
              label: 'Language to transcribe',
              type: 'select',
              options: STT_LANGUAGES,
              value: languageOption(currentLanguage),
            },
            {
              name: 'voice',
              label: 'Voice to speak with',
              type: 'voice',
              options: voices,
              value: currentVoice,
            },
            {
              name: 'speed',
              label: 'Speaking speed',
              type: 'select',
              options: speeds,
              value: speedNow,
            },
            {
              name: 'model',
              label: 'Model for spoken answers',
              type: 'select',
              options: models,
              value: currentModel,
            },
            {
              name: 'reasoning',
              label: 'Reasoning for spoken answers',
              type: 'select',
              options: levels,
              value: currentReasoning,
            },
          ],
          // Checked inside submit (K3): a level the model does not offer keeps
          // the same form open, saying what it does offer, and writes nothing.
          validate: (values) => {
            const refusal = voiceLevelRefusal(
              router!,
              String(values.model ?? VOICE_SAME_AS_CHAT),
              String(values.reasoning ?? VOICE_FASTEST),
            );
            if (refusal) throw new FormRejected(refusal);
          },
          ...(ctx.signal ? { signal: ctx.signal } : {}),
        });
        if (!outcome.submitted) return declined(outcome);
        // Answered in the instant the call was given up on: nobody is left to
        // hear the result, so nothing is written (§19.1).
        if (ctx.signal?.aborted) return { submitted: false, reason: 'abandoned' };

        const language = languageCode(String(outcome.values.language ?? ''));
        const voice = String(outcome.values.voice ?? '').trim() || currentVoice;
        const nextStt: SpeechEntry = { ...sttEntry };
        // `auto` is the absence of a pin, not a value to write: G.2 says an
        // absent `language` means the locale, and `auto` means detect — the
        // transcriber is asked for neither.
        if (language === 'auto') delete nextStt.language;
        else nextStt.language = language;
        const speed = Number(outcome.values.speed ?? speedNow);
        const nextTts: SpeechEntry = { ...ttsEntry, voice };
        if (speed === 1 || !Number.isFinite(speed)) delete nextTts.speed;
        else nextTts.speed = speed;

        // The combinations of §33.5. *Same as chat* with *Fastest* is no route
        // at all; *Same as chat* with a level copies `routes.chat` (or the
        // `best` it defaults to), so the model still follows chat's choice as
        // it stands today; a class is a class route; a named model is an
        // endpoint route.
        const chosenModel = String(outcome.values.model ?? VOICE_SAME_AS_CHAT);
        const chosenLevel = String(outcome.values.reasoning ?? VOICE_FASTEST);
        const chosenClass = VOICE_CLASSES[chosenModel];
        const model =
          chosenModel === VOICE_SAME_AS_CHAT
            ? 'same_as_chat'
            : chosenClass
              ? `class:${chosenClass}`
              : chosenModel;
        const reasoning = chosenLevel === VOICE_FASTEST ? 'fastest' : chosenLevel;
        const effortPart = reasoning === 'fastest' ? {} : { effort: reasoning };
        const nextRoutes: Record<string, unknown> = { ...(routes ?? {}) };
        if (model === 'same_as_chat' && reasoning === 'fastest') {
          delete nextRoutes.voice;
        } else if (model === 'same_as_chat') {
          nextRoutes.voice = { ...(chatRoute ?? { class: 'best' }), effort: reasoning };
        } else if (chosenClass) {
          nextRoutes.voice = { class: chosenClass, ...effortPart };
        } else {
          nextRoutes.voice = { endpoint: model, ...effortPart };
        }
        const nextDoc: Record<string, unknown> = {
          ...doc,
          endpoints: upsertByName(upsertByName(endpoints, nextStt), nextTts),
        };
        if (Object.keys(nextRoutes).length) nextDoc.routes = nextRoutes;
        else if (routes?.voice) delete nextDoc.routes;

        const committed = writeRaw(
          deps.home,
          'config/models.yaml',
          nextDoc,
          `setup: voice language ${language}, voice ${voice}, speed ${speed === 1 ? '1.0' : speed}, model ${model}, reasoning ${reasoning}`,
        );
        const loaded = deps.reloadModels();
        l.info(
          { language, voice, speed, model, reasoning, committed, loaded },
          'voice configuration written',
        );
        return {
          submitted: true,
          language,
          voice,
          speed,
          model,
          reasoning,
          committed,
          models_loaded: loaded,
        };
      },
    },
    /*
     * §34.6. In `setup.*` rather than `print.*` because before the first
     * device exists there is no `print.*` namespace to call — discovery would
     * be unreachable exactly when it is needed.
     */
    {
      name: 'setup.printers',
      description:
        'Add, change, switch off or remove a printer or scanner. It looks for machines on the network and shows the user a form to pick from — so "set up my printer", "the printer moved", and "forget the old one" all come here. It never writes anything the user did not confirm on the form.',
      tier: 'se',
      awaitsHuman: () => deps.config.settings.formTimeoutS,
      args: z.object({}),
      async execute(_args: Record<string, never>, ctx: ToolContext) {
        try {
          return await runPrinterWizard(deps, ctx);
        } catch (e) {
          l.warn({ err: errMessage(e) }, 'printer setup failed');
          return effectFailure(e);
        }
      },
    },
    {
      name: 'setup.secrets_backend',
      description:
        'Choose where passwords and keys are kept: the operating system vault, a gpg-encrypted ' +
        'file, or a plain file. Shows the user a form listing only what this machine can use, ' +
        'with what each costs, and moves every stored secret to their choice. Use when ' +
        'onboarding, or when asked to keep secrets more safely.',
      tier: 'se',
      awaitsHuman: () => deps.config.settings.formTimeoutS,
      args: z.strictObject({}),
      effect: secretsBackendEffect,
      execute: (_args: Record<string, never>, ctx: ToolContext) => runSecretsBackend(deps, ctx),
    },
    {
      name: 'setup.rename',
      description:
        'Rename yourself — this assistant instance. Rewrites config/identity.md in one ' +
        'committed step: the name always, and the self-description body when `story` is ' +
        'given (without it the old body keeps, old name swapped for new). The result lists ' +
        'files where the old name still appears; curate those yourself with memory.update ' +
        'and config.read/write where granted — they are prose, not find-and-replace.',
      tier: 'se',
      args: z.object({
        name: z.string().min(1).max(80).describe('the new instance name'),
        story: z
          .string()
          .max(4000)
          .optional()
          .describe(
            'a new identity body — who this name is and why it fits, the prose under the frontmatter',
          ),
      }),
      async execute(args: { name: string; story?: string }) {
        const identity = deps.config.identity();
        if (!identity) {
          return {
            error: 'not_onboarded',
            message: 'there is no identity yet — the first name is chosen during onboarding',
          };
        }
        const name = args.name.trim();
        if (!name) return { error: 'invalid_name', message: 'a name cannot be blank' };
        const previous = identity.frontmatter.instance_name;
        if (name === previous && args.story === undefined) {
          return { error: 'same_name', message: `this instance is already named ${previous}` };
        }

        // Whole-word, so renaming "Graf" leaves "Grafton" and file paths alone;
        // the story arg exists because prose about a new name usually wants
        // rewriting, not substitution. Two regexes on purpose: a `g` flag makes
        // `.test()` stateful across calls, and the scan below calls it per file.
        const oldNameAt = new RegExp(`\\b${escapeRegExp(previous)}\\b`);
        const everyOldName = new RegExp(oldNameAt, 'g');
        const body = args.story?.trim() ?? identity.body.replace(everyOldName, name).trim();
        const content = matter.stringify(body ? `\n${body}\n` : '', {
          ...identity.frontmatter,
          instance_name: name,
        });

        // The same one door every config write passes through (F.6): refuse
        // what the loader would reject, then write and commit.
        const check = validateWrite('config/identity.md', content);
        if (!check.ok) return { error: check.error, message: check.message };
        fs.writeFileSync(deps.home.path('config', 'identity.md'), content, 'utf8');
        const committed = deps.home.git.commit(`setup(rename): ${previous} → ${name}`, [
          'config/identity.md',
        ]);
        l.info({ previous, name, committed }, 'instance renamed');

        // Where the old name lives on: reported, never rewritten — memories and
        // personality prose are curated text, and curation is the model's job.
        const lingering: string[] = [];
        const personality = deps.home.path('config', 'personality.md');
        if (
          fs.existsSync(personality) &&
          oldNameAt.test(fs.readFileSync(personality, 'utf8'))
        ) {
          lingering.push('config/personality.md');
        }
        const memoryDir = deps.home.path('memory');
        if (fs.existsSync(memoryDir)) {
          for (const entry of fs.readdirSync(memoryDir).sort()) {
            if (!entry.endsWith('.md')) continue;
            if (oldNameAt.test(fs.readFileSync(path.join(memoryDir, entry), 'utf8'))) {
              lingering.push(`memory/${entry}`);
            }
          }
        }

        return {
          name,
          previous,
          updated: 'config/identity.md',
          committed,
          old_name_still_in: lingering,
          note: 'connected screens learn the name when they reconnect, not mid-session',
        };
      },
    },
  ];
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
