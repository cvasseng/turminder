import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * The chat's reply player (§33.6): the streamed WAV from `/api/voice` is cut
 * into Float32 pieces as bytes arrive. `ui/reply-audio.js` has no module
 * system by design, so the file boundary is the test seam (the `verdict.js`
 * precedent).
 */
const src = fs.readFileSync(
  path.resolve(import.meta.dirname, '..', 'ui', 'reply-audio.js'),
  'utf8',
);

interface Stream {
  format: { sampleRate: number; channels: number } | null;
  error: string | null;
  push(bytes: Uint8Array): Float32Array[];
  finish(): string | null;
}
const { ReplyWavStream, ReplyPlayer } = new Function(
  `${src}; return { ReplyWavStream, ReplyPlayer };`,
)() as {
  ReplyWavStream: new () => Stream;
  ReplyPlayer: new (ctx: unknown) => {
    play(s: Float32Array, f: { sampleRate: number; channels: number }): void;
    done(): Promise<void>;
    stop(): void;
  };
};

const ascii = (s: string): number[] => [...s].map((c) => c.charCodeAt(0));
const u32 = (n: number): number[] => [
  n & 255,
  (n >> 8) & 255,
  (n >> 16) & 255,
  (n >>> 24) & 255,
];
const u16 = (n: number): number[] => [n & 255, (n >> 8) & 255];

function header(opts: { extra?: number[]; rate?: number } = {}): Uint8Array {
  const rate = opts.rate ?? 24000;
  return Uint8Array.from([
    ...ascii('RIFF'),
    ...u32(0xffffffff),
    ...ascii('WAVE'),
    ...ascii('fmt '),
    ...u32(16),
    ...u16(1),
    ...u16(1),
    ...u32(rate),
    ...u32(rate * 2),
    ...u16(2),
    ...u16(16),
    ...(opts.extra ?? []),
    ...ascii('data'),
    ...u32(0xffffffff),
  ]);
}
const pcm = (...samples: number[]): Uint8Array =>
  Uint8Array.from(samples.flatMap((s) => u16(s & 0xffff)));
const cat = (...parts: Uint8Array[]): Uint8Array =>
  Uint8Array.from(parts.flatMap((p) => [...p]));
const flat = (pieces: Float32Array[]): number[] => pieces.flatMap((p) => [...p]);

describe('ReplyWavStream (§33.6)', () => {
  it('reads the format and yields samples scaled to -1..1', () => {
    const s = new ReplyWavStream();
    const out = s.push(cat(header(), pcm(0, 16383, -16384, -32768, 32767)));
    expect(s.format).toEqual({ sampleRate: 24000, channels: 1 });
    expect(flat(out)[0]).toBe(0);
    expect(flat(out)[3]).toBe(-1);
    expect(flat(out)[4]).toBe(1);
    expect(s.finish()).toBeNull();
  });

  it('finds data after a header split across chunks', () => {
    const bytes = cat(header(), pcm(100, 200));
    const s = new ReplyWavStream();
    const got: number[] = [];
    for (let i = 0; i < bytes.length; i += 5)
      got.push(...flat(s.push(bytes.subarray(i, i + 5))));
    expect(got).toHaveLength(2);
    expect(s.format?.sampleRate).toBe(24000);
    expect(s.error).toBeNull();
  });

  it('walks past a LIST chunk (odd-sized, padded) before data rather than assuming 44', () => {
    const list = Uint8Array.from([...ascii('LIST'), ...u32(5), 1, 2, 3, 4, 5, 0]);
    const s = new ReplyWavStream();
    const bytes = cat(header({ extra: [...list] }), pcm(1000, -1000, 3));
    const got: number[] = [];
    for (let i = 0; i < bytes.length; i += 7)
      got.push(...flat(s.push(bytes.subarray(i, i + 7))));
    expect(got).toHaveLength(3);
    expect(Math.round(got[0]! * 32767)).toBe(1000);
  });

  it('holds back an odd byte until the next chunk completes the sample', () => {
    const s = new ReplyWavStream();
    const first = s.push(cat(header(), pcm(500), Uint8Array.of(0x34)));
    expect(flat(first)).toHaveLength(1);
    const second = s.push(Uint8Array.of(0x12)); // 0x1234 little-endian
    expect(flat(second)).toHaveLength(1);
    expect(Math.round(flat(second)[0]! * 32767)).toBe(0x1234);
  });

  it('two pieces produce contiguous samples, none lost or repeated', () => {
    const all = [1, 2, 3, 4, 5, 6, 7];
    const bytes = cat(header(), pcm(...all));
    const s = new ReplyWavStream();
    const a = s.push(bytes.subarray(0, header().length + 5)); // 2 whole + a half
    const b = s.push(bytes.subarray(header().length + 5));
    const got = [...flat(a), ...flat(b)].map((x) => Math.round(x * 32767));
    expect(got).toEqual(all);
  });

  it('yields nothing from a body that is not WAV, and says so', () => {
    const s = new ReplyWavStream();
    expect(s.push(Uint8Array.from(ascii('{"error":"speech_failed"}  ')))).toEqual([]);
    expect(s.error).toBe('not_wav');
    expect(s.push(pcm(1, 2, 3))).toEqual([]);
    expect(s.finish()).toBe('not_wav');
  });

  it('refuses a format it cannot play, and a body that ends before any data', () => {
    const eight = header();
    eight[34] = 8; // bits per sample
    const s = new ReplyWavStream();
    expect(s.push(cat(eight, pcm(1)))).toEqual([]);
    expect(s.error).toBe('unsupported');
    const short = new ReplyWavStream();
    short.push(header().subarray(0, 30));
    expect(short.finish()).toBe('not_wav');
  });
});

describe('ReplyPlayer (§33.6)', () => {
  function fakeCtx() {
    const started: {
      at: number;
      duration: number;
      stopped: boolean;
      onended: (() => void) | null;
    }[] = [];
    const ctx = {
      currentTime: 1,
      destination: {},
      createBuffer: (channels: number, frames: number, rate: number) => ({
        duration: frames / rate,
        copyToChannel: () => undefined,
        channels,
      }),
      createBufferSource: () => {
        const rec = {
          at: -1,
          duration: 0,
          stopped: false,
          onended: null as (() => void) | null,
        };
        started.push(rec);
        return {
          buffer: null as { duration: number } | null,
          connect: () => undefined,
          get onended() {
            return rec.onended;
          },
          set onended(f: (() => void) | null) {
            rec.onended = f;
          },
          start(at: number) {
            rec.at = at;
            rec.duration = this.buffer!.duration;
          },
          stop() {
            rec.stopped = true;
          },
        };
      },
    };
    return { ctx, started };
  }
  const fmt = { sampleRate: 1000, channels: 1 };

  it('schedules each piece at max(now, end of the last)', () => {
    const { ctx, started } = fakeCtx();
    const p = new ReplyPlayer(ctx);
    p.play(new Float32Array(500), fmt); // 0.5 s from t=1
    p.play(new Float32Array(250), fmt); // queued behind it
    expect(started.map((s) => s.at)).toEqual([1, 1.5]);
    ctx.currentTime = 9; // a gap in the stream: never schedule in the past
    p.play(new Float32Array(100), fmt);
    expect(started[2]!.at).toBe(9);
  });

  it('stop cuts what plays, drops what comes after, and releases done()', async () => {
    const { ctx, started } = fakeCtx();
    const p = new ReplyPlayer(ctx);
    p.play(new Float32Array(500), fmt);
    const done = p.done();
    p.stop();
    await done;
    expect(started[0]!.stopped).toBe(true);
    p.play(new Float32Array(500), fmt);
    expect(started).toHaveLength(1);
  });

  it('done() resolves when the last piece ends', async () => {
    const { ctx, started } = fakeCtx();
    const p = new ReplyPlayer(ctx);
    p.play(new Float32Array(10), fmt);
    p.play(new Float32Array(10), fmt);
    let resolved = false;
    void p.done().then(() => (resolved = true));
    started[0]!.onended!();
    await Promise.resolve();
    expect(resolved).toBe(false);
    started[1]!.onended!();
    await Promise.resolve();
    expect(resolved).toBe(true);
  });
});
