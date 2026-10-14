/**
 * The chat's half of "play as it arrives" (§33.6, §28.6) — the reply to
 * `/api/voice` is one streamed WAV (§33.2), and the browser plays each run of
 * samples as it lands rather than after the body ends. On its own file so the
 * byte-level part is directly testable, the same argument that gave
 * `verdict.js` and `preview.js` theirs.
 *
 * `ReplyWavStream` takes byte chunks of any size and yields Float32 PCM. It
 * finds the `data` chunk by walking the RIFF chunks (a `LIST` or `fact` chunk
 * before it moves it off offset 44), and it never yields a part of a frame: a
 * trailing half sample waits for the chunk that completes it. A streamed WAV
 * does not know its length, so the `data` size field is ignored — the body
 * ending is the end.
 *
 * `ReplyPlayer` schedules each piece on one `AudioContext`, back to back at
 * `max(ctx.currentTime, endOfLast)`.
 */
class ReplyWavStream {
  constructor() {
    /** `{sampleRate, channels}` once the `fmt ` chunk has been read. */
    this.format = null;
    /** `'not_wav'` | `'unsupported'` once the body proved unusable; then
     *  `push` yields nothing for good. */
    this.error = null;
    this.phase = 'riff'; // riff -> chunks -> data
    this.buf = new Uint8Array(0);
    this.skip = 0;
  }

  /** @param {Uint8Array} bytes @returns {Float32Array[]} */
  push(bytes) {
    if (this.error) return [];
    let b = this.buf.length ? concat(this.buf, bytes) : bytes;
    this.buf = new Uint8Array(0);
    const out = [];
    for (;;) {
      if (this.phase === 'riff') {
        if (b.length < 12) break;
        if (ascii(b, 0) !== 'RIFF' || ascii(b, 8) !== 'WAVE') return this.fail('not_wav');
        b = b.subarray(12);
        this.phase = 'chunks';
      } else if (this.phase === 'chunks') {
        if (this.skip > 0) {
          const n = Math.min(this.skip, b.length);
          this.skip -= n;
          b = b.subarray(n);
          if (this.skip > 0) break;
        }
        if (b.length < 8) break;
        const id = ascii(b, 0);
        const size = new DataView(b.buffer, b.byteOffset, b.byteLength).getUint32(4, true);
        if (id === 'data') {
          if (!this.format) return this.fail('not_wav');
          b = b.subarray(8);
          this.phase = 'data';
        } else if (id === 'fmt ') {
          if (size < 16) return this.fail('not_wav');
          if (b.length < 8 + size) break;
          const v = new DataView(b.buffer, b.byteOffset + 8, size);
          const tag = v.getUint16(0, true);
          const channels = v.getUint16(2, true);
          const bits = v.getUint16(14, true);
          // 0xFFFE is WAVE_FORMAT_EXTENSIBLE; the server only ever writes PCM.
          if ((tag !== 1 && tag !== 0xfffe) || bits !== 16 || channels < 1) {
            return this.fail('unsupported');
          }
          this.format = { sampleRate: v.getUint32(4, true), channels };
          this.skip = size & 1;
          b = b.subarray(8 + size);
        } else {
          this.skip = size + (size & 1);
          b = b.subarray(8);
        }
      } else {
        const frame = 2 * this.format.channels;
        const usable = b.length - (b.length % frame);
        if (usable > 0) out.push(toFloat(b, usable));
        this.buf = b.slice(usable);
        return out;
      }
    }
    this.buf = b.slice();
    return out;
  }

  /** What is wrong with the body once it has ended, or null: a body that
   *  stopped before any `data` is as unusable as one that was never WAV. */
  finish() {
    if (this.error) return this.error;
    return this.phase === 'data' ? null : 'not_wav';
  }

  fail(code) {
    this.error = code;
    this.buf = new Uint8Array(0);
    return [];
  }
}

function concat(a, b) {
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

function ascii(b, at) {
  return String.fromCharCode(b[at], b[at + 1], b[at + 2], b[at + 3]);
}

/** 16-bit little-endian PCM to floats in -1..1, the scale `encodeWav` uses. */
function toFloat(b, length) {
  const v = new DataView(b.buffer, b.byteOffset, length);
  const out = new Float32Array(length / 2);
  for (let i = 0; i < out.length; i++) {
    const s = v.getInt16(i * 2, true);
    out[i] = s < 0 ? s / 0x8000 : s / 0x7fff;
  }
  return out;
}

class ReplyPlayer {
  /** @param ctx an `AudioContext` (or anything shaped like one) */
  constructor(ctx) {
    this.ctx = ctx;
    this.endsAt = 0;
    this.sources = new Set();
    this.waiters = [];
    this.stopped = false;
  }

  /** Queue one piece of interleaved samples behind everything already queued. */
  play(samples, format) {
    if (this.stopped || !samples.length) return;
    const channels = format.channels;
    const frames = samples.length / channels;
    const buffer = this.ctx.createBuffer(channels, frames, format.sampleRate);
    for (let c = 0; c < channels; c++) {
      const lane = new Float32Array(frames);
      for (let i = 0; i < frames; i++) lane[i] = samples[i * channels + c];
      buffer.copyToChannel(lane, c);
    }
    const source = this.ctx.createBufferSource();
    source.buffer = buffer;
    source.connect(this.ctx.destination);
    const at = Math.max(this.ctx.currentTime, this.endsAt);
    source.onended = () => {
      this.sources.delete(source);
      this.settle();
    };
    this.sources.add(source);
    source.start(at);
    this.endsAt = at + buffer.duration;
  }

  /** Resolves when everything queued has played, or the player was stopped. */
  done() {
    if (this.stopped || !this.sources.size) return Promise.resolve();
    return new Promise((resolve) => this.waiters.push(resolve));
  }

  /** Cut whatever is playing and drop whatever is queued. */
  stop() {
    this.stopped = true;
    for (const source of this.sources) {
      source.onended = null;
      try {
        source.stop();
      } catch {
        // never started, or already over
      }
    }
    this.sources.clear();
    this.settle();
  }

  settle() {
    if (this.sources.size && !this.stopped) return;
    for (const resolve of this.waiters.splice(0)) resolve();
  }
}
