import { afterEach, describe, expect, it } from 'vitest';
import {
  HISTORY_BLOCK_ROWS,
  historyRowCost,
  historyStart,
  selectHistory,
  toModelMessages,
} from '../src/chat/history.js';
import type { Turn } from '../src/db/repos/conversations.js';
import { bootService, type ServiceHarness } from './service-harness.js';

/**
 * §35.5.1: history is a budget with a stable start. The start is the smallest
 * multiple of `history_block_rows` that fits `chat_context_turns` rows and
 * half the window in tokens, moved on to a user turn, else the last user turn.
 */

function turn(i: number, role: 'user' | 'assistant', text = `row ${i}`): Turn {
  return {
    seq: i + 1,
    conversation_id: 'c1',
    role,
    text,
    contextText: text,
    toolsUsed: [],
    attachments: [],
    event_id: null,
    run_id: null,
    created_at: '2026-11-27T12:00:00.000Z',
  };
}

/** `n` small rows alternating user/assistant, starting with a user turn at 0. */
function conversation(n: number, first: 'user' | 'assistant' = 'user'): Turn[] {
  const other = first === 'user' ? 'assistant' : 'user';
  return Array.from({ length: n }, (_, i) => turn(i, i % 2 === 0 ? first : other));
}

/** A row whose sent text, user or assistant, is `chars` long. */
const sized = (t: Turn, chars: number): Turn => ({
  ...t,
  text: 'x'.repeat(chars),
  contextText: 'x'.repeat(chars),
});

const firstMessage = (rows: Turn[], opts: { maxRows: number; window?: number }) =>
  JSON.stringify(toModelMessages(selectHistory(rows, opts))[0]);

describe('history selection (§35.5.1)', () => {
  it('holds the start at 10 for 41, 45 and 50 rows, and moves it to 20 at 51', () => {
    const opts = { maxRows: 40, window: 32768 };
    expect(historyStart(conversation(41), opts)).toBe(10);
    expect(historyStart(conversation(45), opts)).toBe(10);
    expect(historyStart(conversation(50), opts)).toBe(10);
    expect(historyStart(conversation(51), opts)).toBe(20);

    const at41 = firstMessage(conversation(41), opts);
    expect(firstMessage(conversation(45), opts)).toBe(at41);
    expect(firstMessage(conversation(50), opts)).toBe(at41);
    expect(firstMessage(conversation(51), opts)).not.toBe(at41);
  });

  it('starts at the first row while the whole conversation fits', () => {
    expect(historyStart(conversation(40), { maxRows: 40, window: 32768 })).toBe(0);
    expect(selectHistory(conversation(7), { maxRows: 40, window: 32768 })).toHaveLength(7);
    expect(historyStart([], { maxRows: 40, window: 32768 })).toBe(0);
  });

  it('only ever starts on a block boundary or the user turn after one', () => {
    for (let n = 1; n <= 120; n++) {
      const start = historyStart(conversation(n), { maxRows: 40, window: 32768 });
      expect(start % HISTORY_BLOCK_ROWS).toBe(0);
      expect(n - start).toBeLessThanOrEqual(40);
    }
  });

  it('selects a later block when the rows exceed the token budget, rather than failing', () => {
    // 300 chars = 100 tokens a row; W = 2000 → a 1000-token budget → 10 rows.
    const rows = conversation(30).map((t) => sized(t, 300));
    expect(historyRowCost(rows[0]!)).toBe(100);
    expect(historyStart(rows, { maxRows: 40, window: 2000 })).toBe(20);
    // One token over at a block boundary is over: the next block is taken.
    const tight = rows.map((t, i) => (i === 25 ? sized(t, 301) : t));
    expect(historyStart(tight, { maxRows: 40, window: 2000 })).toBe(tight.length - 2);
  });

  it('floors the budget at half the window', () => {
    // 10 rows of 100 tokens = 1000. floor(1999 × 0.5) = 999 does not fit them.
    const rows = conversation(10).map((t) => sized(t, 300));
    expect(historyStart(rows, { maxRows: 40, window: 2000 })).toBe(0);
    expect(historyStart(rows, { maxRows: 40, window: 1999 })).toBe(8);
  });

  it('advances a start that lands on an assistant row to the next user row', () => {
    // An assistant turn opens the conversation, so every even row is one.
    const rows = conversation(45, 'assistant');
    expect(rows[10]!.role).toBe('assistant');
    expect(historyStart(rows, { maxRows: 40, window: 32768 })).toBe(11);
    expect(toModelMessages(selectHistory(rows, { maxRows: 40, window: 32768 }))[0]!.role).toBe(
      'user',
    );
  });

  it('still sends one enormous last message on its own', () => {
    const rows = conversation(41);
    rows[40] = turn(40, 'user', 'y'.repeat(1_000_000));
    const selected = selectHistory(rows, { maxRows: 40, window: 32768 });
    expect(selected).toHaveLength(1);
    expect(selected[0]!.text).toHaveLength(1_000_000);
  });

  it('falls back to the last user turn, not the last row, when no block fits', () => {
    const rows = [...conversation(14), turn(14, 'assistant', 'z'.repeat(100_000))];
    expect(historyStart(rows, { maxRows: 40, window: 1000 })).toBe(12);
  });

  it('applies only the row ceiling when the window is unknown', () => {
    const rows = conversation(45).map((t) => sized(t, 30_000));
    expect(historyStart(rows, { maxRows: 40 })).toBe(10);
  });

  it('is a pure function of the rows and the window', () => {
    const rows = conversation(57);
    const a = historyStart(rows, { maxRows: 40, window: 4096 });
    const b = historyStart(
      rows.map((t) => ({ ...t })),
      { maxRows: 40, window: 4096 },
    );
    expect(a).toBe(b);
  });
});

describe('history row cost (§35.5.1)', () => {
  it('costs the context text, never the display text', () => {
    const row = { ...turn(1, 'assistant'), text: 'n'.repeat(9000), contextText: 'abcdef' };
    expect(historyRowCost(row)).toBe(2);
  });

  it('counts the run record line that is sent above an answer', () => {
    const row: Turn = {
      ...turn(1, 'assistant'),
      contextText: 'ok',
      record: { outcome: 'done', effects: [], used: ['web.search'] },
    };
    const sent = toModelMessages([row])[0]!.content as string;
    expect(sent.length).toBeGreaterThan(2);
    expect(historyRowCost(row)).toBe(Math.ceil(sent.length / 3));
  });

  it('costs nothing for an assistant row that is never sent', () => {
    const row = { ...turn(1, 'assistant'), text: 'narration', contextText: '  ' };
    expect(toModelMessages([row])).toHaveLength(0);
    expect(historyRowCost(row)).toBe(0);
  });

  it('counts a picture as its text, not its bytes', () => {
    const row: Turn = {
      ...turn(0, 'user', 'look'),
      attachments: [{ upload_id: 'u1', name: 'a.png', mime: 'image/png', bytes: 5_000_000 }],
    };
    expect(historyRowCost(row)).toBeGreaterThan(0);
    expect(historyRowCost(row)).toBeLessThan(100);
  });
});

describe('history prefix across consecutive runs (§35.5.2)', () => {
  let h: ServiceHarness;
  afterEach(async () => {
    await h?.cleanup();
  });

  it('sends a byte-identical prefix on twelve runs in a 60-row conversation, but at block crossings', async () => {
    h = await bootService({ onboarded: true });
    h.fake.always({ text: 'Noted.', usage: { prompt: 500, completion: 2 } });
    const conv = h.service.repos.conversations.create({});
    for (let i = 0; i < 60; i++) {
      h.service.repos.conversations.addTurn({
        conversationId: conv.id,
        role: i % 2 === 0 ? 'user' : 'assistant',
        text: `seeded row ${i}`,
      });
    }

    const sent: unknown[][] = [];
    const rowsAtRun: number[] = [];
    for (let run = 0; run < 12; run++) {
      h.fake.requests.length = 0;
      h.service.chat.send({ conversationId: conv.id, text: `message ${run}` });
      await h.service.queue.drain();
      // The chat call, not the title call that follows the first exchange.
      const call = h.fake.requests.find(
        (r) =>
          r.path.endsWith('/chat/completions') &&
          r.body.messages?.at(-1)?.content === `message ${run}`,
      );
      expect(call).toBeDefined();
      sent.push(call!.body.messages as unknown[]);
      rowsAtRun.push(h.service.repos.conversations.turnCount(conv.id) - 1);
    }

    // Rows at selection run 61, 63, … 83: starts 30 ×5, 40 ×5, 50 ×2.
    const starts = rowsAtRun.map((n) => Math.ceil((n - 40) / 10) * 10);
    expect(starts).toEqual([30, 30, 30, 30, 30, 40, 40, 40, 40, 40, 50, 50]);
    let crossings = 0;
    for (let run = 1; run < 12; run++) {
      const prev = sent[run - 1]!;
      const curr = sent[run]!;
      // Everything the previous run sent before its `<now>` tail and its
      // user message is what the cache holds.
      const stable = JSON.stringify(prev.slice(0, prev.length - 2));
      const prefix = JSON.stringify(curr.slice(0, prev.length - 2));
      if (starts[run] === starts[run - 1]) {
        expect(prefix).toBe(stable);
      } else {
        crossings += 1;
        expect(prefix).not.toBe(stable);
      }
    }
    expect(crossings).toBe(2);
  });
});
