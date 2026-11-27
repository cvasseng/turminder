import type { ModelMessage } from 'ai';
import {
  imageMarker,
  runRecordMarker,
  stripReservedMarkers,
  usedToolsMarker,
} from '../core/markers.js';
import type { Turn, TurnAttachment } from '../db/repos/conversations.js';

/**
 * How attachments enter a prompt (§26.3). `read` returns the bytes for an
 * image part; returning null (reaped, missing) degrades that one attachment to
 * its marker rather than failing the turn. `window` is how many of the most
 * recent user turns keep their image parts — older ones become markers, which
 * is §20.4-style monotonic elision: a function of turn age, so it never
 * flip-flops back and the prefix stays cache-stable from that point on.
 */
export interface ImageContext {
  read(attachment: TurnAttachment): Buffer | null;
  window: number;
}

/**
 * Conversation history as model context (§20.2). Composed at read time from
 * `contextText` — the final answer of each run — with one line before it: the
 * run record, `[[run: …]]`, saying how the run ended, what it changed (ids
 * whole) and which tools it otherwise used. Continuity without payloads: the
 * model knows it built something, or failed, without re-reading what came
 * back. The record was computed once when the turn was stored and is rendered
 * from that, so the line is the same bytes on every request (§20.5). Rows from
 * before the record keep `[[used tools: …]]`, exactly as they always had it.
 *
 * Both are in the system voice of §20.8, and that is the load-bearing detail.
 * The prose form this once used — `(used tools: …)` — read as something the
 * assistant could have written, so the model learned to write it: four turns narrated file appends it never called. Anything rendered
 * into history in the system's voice must look like the system's voice.
 *
 * `text` (the display transcript) is deliberately never rendered here. It holds
 * every "let me check…" the user watched stream, and re-feeding those is how a
 * conversation's prompt grows narration it will never need again.
 */
/** How one turn's attachments enter the prompt (§26.3). */
export type AttachmentMode =
  /** In the window, on a vision endpoint: the bytes ride as image parts. */
  | { kind: 'attach'; images: ImageContext }
  /** Older than the window: the picture is gone, the fact of it is not. */
  | { kind: 'elided' }
  /** No vision-capable endpoint at all: the model is told it cannot see. */
  | { kind: 'no_vision' };

export function toModelMessage(turn: Turn, mode?: AttachmentMode): ModelMessage {
  // Legacy sanitation (§20.2): turns persisted before the §20.8 guard can carry
  // a fabricated prefix inside their stored text. Poisoned history has to stop
  // teaching the pattern, so it is stripped on the way into the prompt — new
  // rows never need this, because persistence is fenced.
  if (turn.role === 'user') {
    const text = stripReservedMarkers(turn.text);
    if (!turn.attachments.length) return { role: 'user', content: text };
    return {
      role: 'user',
      content: userParts(text, turn.attachments, mode ?? { kind: 'no_vision' }),
    };
  }
  const body = stripReservedMarkers(turn.contextText);
  if (turn.record) {
    // A run that said nothing still leaves its record (§20.2): the line alone.
    const line = runRecordMarker(turn.record);
    return { role: 'assistant', content: line ? (body ? `${line}\n${body}` : line) : body };
  }
  // Legacy rows, byte for byte as they always rendered.
  const used = turn.toolsUsed.length ? `${usedToolsMarker(turn.toolsUsed)}\n` : '';
  return { role: 'assistant', content: `${used}${body}` };
}

/** The one system-voice line above an assistant turn, or null (§20.2). */
function recordLine(turn: Turn): string | null {
  if (turn.record) return runRecordMarker(turn.record);
  return turn.toolsUsed.length ? usedToolsMarker(turn.toolsUsed) : null;
}

type UserPart =
  { type: 'text'; text: string } | { type: 'image'; image: Buffer; mediaType: string };

/**
 * A user message carrying images. The bytes are read here, by the server, and
 * put in an image part — never described, never base64'd into text (§26: the
 * anti-telephone rule). What the model cannot see says so in a marker instead,
 * naming which of the two reasons applies, because "you had this and it
 * scrolled off" and "you cannot see pictures at all" call for different
 * behaviour from the model.
 */
function userParts(
  text: string,
  attachments: readonly TurnAttachment[],
  mode: AttachmentMode,
): UserPart[] {
  const parts: UserPart[] = [];
  const markers: string[] = [];
  for (const attachment of attachments) {
    const bytes = mode.kind === 'attach' ? mode.images.read(attachment) : null;
    if (bytes) {
      parts.push({ type: 'image', image: bytes, mediaType: attachment.mime });
      continue;
    }
    // A reaped or missing file in the window is "gone", not "no vision here".
    markers.push(
      imageMarker(attachment.name, mode.kind === 'no_vision' ? 'no_vision' : 'elided'),
    );
  }
  const body = [text, ...markers].filter((line) => line.trim()).join('\n');
  return [{ type: 'text', text: body }, ...parts];
}

/** §35.5 / App. A `history_block_rows`: the start moves only in blocks of this many rows. */
export const HISTORY_BLOCK_ROWS = 10;
/** §35.5 / App. A `history_share`: history may cost at most this share of the window. */
export const HISTORY_SHARE = 0.5;
/** §35.5: a row costs `ceil(chars / 3)` tokens — the same 3 as §20.11's starting ratio. */
const HISTORY_CHARS_PER_TOKEN = 3;

/**
 * What one stored row costs as history (§35.5.1): its context text exactly as
 * `toModelMessage` renders it — the run-record line included, the display
 * `text` never. A user turn's pictures are bytes, not characters, so only its
 * text part counts, rendered as it is once out of the image window (the
 * marker lines included): the cost must be a function of the row alone, or the
 * start would move whenever an endpoint's vision changed. A row
 * `toModelMessages` would drop costs nothing, because nothing of it is sent.
 */
export function historyRowCost(turn: Turn): number {
  const message = toModelMessage(turn, { kind: 'elided' });
  let chars = 0;
  if (typeof message.content === 'string') {
    if (turn.role === 'assistant' && !message.content.trim()) return 0;
    chars = message.content.length;
  } else if (Array.isArray(message.content)) {
    for (const part of message.content) if (part.type === 'text') chars += part.text.length;
  }
  return Math.ceil(chars / HISTORY_CHARS_PER_TOKEN);
}

/**
 * Where the history sent to the model begins (§35.5.1), as an index into the
 * conversation's rows in `seq` order, counted from its first row. The smallest
 * multiple of `HISTORY_BLOCK_ROWS` whose suffix is at most `maxRows` rows
 * (`chat_context_turns`) and at most `floor(window × HISTORY_SHARE)` tokens,
 * moved forward to the next user turn if it lands on an assistant one; when no
 * block fits, the last user turn, so the message being answered is always sent
 * and §20.11 deals with the rest.
 *
 * The point is the cache (§20.5): taking the newest N rows moved the first
 * history message on every run once a conversation passed N, and llama.cpp
 * re-read the whole prompt each time. Block-aligned, it moves once per block.
 * It is a pure function of the stored rows and `window` — nothing persisted —
 * so two runs over the same rows and window always agree. An unknown window
 * leaves only the row ceiling, as §20.11 skips its budget when `W` is unknown.
 */
export function historyStart(
  rows: readonly Turn[],
  opts: { maxRows: number; window?: number | undefined },
): number {
  const n = rows.length;
  if (!n) return 0;
  const budget =
    opts.window !== undefined
      ? Math.floor(opts.window * HISTORY_SHARE)
      : Number.POSITIVE_INFINITY;
  // suffix[i] = cost of rows[i..]
  const suffix = new Array<number>(n + 1).fill(0);
  for (let i = n - 1; i >= 0; i--) suffix[i] = suffix[i + 1]! + historyRowCost(rows[i]!);
  for (let start = 0; start < n; start += HISTORY_BLOCK_ROWS) {
    if (n - start > opts.maxRows || suffix[start]! > budget) continue;
    // A history that opens on an assistant turn confuses some chat templates.
    // With no user turn after it, the block is sent as it is.
    for (let i = start; i < n; i++) if (rows[i]!.role === 'user') return i;
    return start;
  }
  for (let i = n - 1; i >= 0; i--) if (rows[i]!.role === 'user') return i;
  return n - 1;
}

/** The rows sent as history (§35.5.1): `rows[historyStart(rows, opts)..]`. */
export function selectHistory(
  rows: readonly Turn[],
  opts: { maxRows: number; window?: number | undefined },
): Turn[] {
  return rows.slice(historyStart(rows, opts));
}

export function toModelMessages(turns: Turn[], images?: ImageContext | null): ModelMessage[] {
  // An assistant turn with nothing to say adds a blank message and confuses
  // some chat templates; drop it rather than feed an empty assistant turn.
  // The emptiness test runs on the sanitised text: a legacy turn whose whole
  // stored content was the fabricated line has nothing left to say.
  // Which user turns still carry their pictures: the last `window` **user
  // turns**, counted from the end — not the last `window` turns that happen to
  // have images (§26.3). Counting only image-bearing turns would keep a lone
  // screenshot in context forever, which is the opposite of the intent. The
  // window is a function of position, so a given turn only ever goes from
  // "image" to "marker" as the conversation grows: monotonic, cache-stable.
  const userTurns = turns.filter((t) => t.role === 'user');
  const keep = new Set(
    images ? userTurns.slice(-Math.max(0, images.window)).map((t) => t.seq) : [],
  );
  const modeFor = (turn: Turn): AttachmentMode => {
    if (!images) return { kind: 'no_vision' };
    return keep.has(turn.seq) ? { kind: 'attach', images } : { kind: 'elided' };
  };
  return turns
    .filter(
      (t) => t.role === 'user' || stripReservedMarkers(t.contextText).trim() || recordLine(t),
    )
    .map((t) => toModelMessage(t, modeFor(t)));
}
