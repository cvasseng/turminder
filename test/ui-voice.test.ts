import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * The two voice-shaped things in the chat page (§33.5, §33.1), guarded from
 * the source — `ui/app.js` is a browser script with no build step and no
 * exports by design, so reading it is the only side a vitest suite reaches
 * (the `ui-usage` precedent).
 */
const root = path.resolve(import.meta.dirname, '..');
const js = fs.readFileSync(path.join(root, 'ui', 'app.js'), 'utf8');
const css = fs.readFileSync(path.join(root, 'ui', 'style.css'), 'utf8');

function functionSource(name: string): string {
  const start = js.indexOf(`function ${name}(`);
  if (start < 0) throw new Error(`ui/app.js should declare ${name}()`);
  const end = js.indexOf('\n}\n', start);
  if (end < 0) throw new Error(`${name}() should end at a top-level brace`);
  return js.slice(start, end + 2);
}

describe('the voice form field (D.5, §33.5)', () => {
  const preview = functionSource('voicePreviewButton');

  it('renders a `voice` field as a select with a play button', () => {
    // Same element as a select, so a surface that cannot play audio still
    // renders a usable field (D.5).
    expect(js).toContain("field.type === 'select' || field.type === 'voice'");
    expect(js).toContain(
      "if (field.type === 'voice') preview = voicePreviewButton(input, status)",
    );
  });

  it('fetches the preview route with the device token and plays what comes back', () => {
    expect(preview).toContain('/api/voice/preview?voice=');
    expect(preview).toContain('encodeURIComponent(select.value)');
    // The same bearer every other authenticated fetch in this page uses.
    expect(preview).toContain('authorization: `Bearer ${token()}`');
    expect(preview).toContain('URL.createObjectURL');
    expect(preview).toContain('new Audio(url)');
  });

  it('disables the button while it plays, and never leaves it stuck', () => {
    expect(preview).toContain('button.disabled = true');
    // Re-enabled on `ended`, on `error`, on a non-200, and on a throw — four
    // exits, because a button stuck disabled is worse than a silent preview.
    expect(preview.match(/button\.disabled = false/g)?.length).toBeGreaterThanOrEqual(3);
    expect(preview).toContain("audio.addEventListener('ended'");
    expect(preview).toContain("audio.addEventListener('error'");
  });

  it('revokes the object URL rather than leaking one per press', () => {
    expect(preview).toContain('URL.revokeObjectURL');
  });

  it('shows the server error message inline rather than a bare status', () => {
    expect(preview).toContain('body.message ||');
  });
});

describe('the voice conversation label (§33.1)', () => {
  it('marks a voice row with a mic glyph naming the device', () => {
    expect(js).toContain("if (c.mode === 'voice')");
    expect(js).toContain("iconSvg('mic')");
    expect(js).toContain('spoken from ${c.voice_device}');
    expect(css).toContain('.conv-mic');
  });
});

/**
 * The chat UI as a voice client (§33.6): a mic button in `#composer`. There
 * is no browser here, so these guard the source rather than an actual
 * recording — the two failures that would quietly break the feature are a
 * control shown where it cannot work, and a recording sent in a format the
 * server never accepts.
 */
const html = fs.readFileSync(path.join(root, 'ui', 'index.html'), 'utf8');

describe('the mic button exists only where it can work (§24.4, §33.6)', () => {
  it('is hidden in markup, not disabled', () => {
    const button = /<button[^>]*id="mic"[^>]*>/.exec(html)?.[0] ?? '';
    expect(button, 'index.html should carry #mic').not.toBe('');
    expect(button).toContain('hidden');
    expect(button).not.toContain('disabled');
    expect(button).toContain('data-icon="mic"');
  });

  it('is revealed only in a secure context with a microphone to ask for', () => {
    const guard = js.slice(js.indexOf('if (isSecureContext && navigator.mediaDevices'));
    const line = guard.slice(0, guard.indexOf('\n'));
    expect(line).toContain('isSecureContext');
    expect(line).toContain('navigator.mediaDevices');
    expect(line).toContain('window.MediaRecorder');
    const body = guard.slice(0, guard.indexOf('\n}'));
    expect(body).toContain("$('mic').hidden = false");
  });

  it('toggles recording on click rather than needing a press held down', () => {
    const guard = js.slice(js.indexOf('if (isSecureContext && navigator.mediaDevices'));
    const onclick = guard.slice(guard.indexOf('.onclick = () => {'));
    expect(onclick).toContain('if (state.voice.recorder) stopRecording()');
    expect(onclick).toContain('void startRecording()');
  });

  it('stays enabled while a reply is on its way, and a click stops it and records (§33.6)', () => {
    const guard = js.slice(js.indexOf('if (isSecureContext && navigator.mediaDevices'));
    const onclick = guard.slice(guard.indexOf('.onclick = () => {'), guard.indexOf('\n}'));
    // Interrupting is the same click that records — stop first, then start.
    expect(onclick).toMatch(
      /if \(state\.voice\.busy\) stopReply\(\);\s*void startRecording\(\)/,
    );
    expect(onclick).not.toMatch(/if \(state\.voice\.busy\) return/);
    expect(js).not.toContain("$('mic').disabled");
    // One context for the page, woken inside the click (iOS), never closed
    // per turn, and a context that will not run fails loudly.
    expect(onclick).toContain('wakeAudio()');
    expect(onclick.indexOf('wakeAudio()')).toBeLessThan(onclick.indexOf('startRecording'));
    expect(functionSource('sendRecording')).not.toContain('new AudioCtx');
    expect(functionSource('sendRecording')).not.toContain('ctx.close');
    expect(functionSource('sendRecording')).toContain("ctx.state === 'running'");
    expect(onclick).toContain('if (state.voice.opening) return');
    const mode = functionSource('setMicMode');
    expect(mode).toContain("'Stop and talk'");
    expect(mode).toContain('aria-label');
    expect(css).toContain("#mic[data-voice='reply']");
  });

  it('hangs up by aborting the request and cutting playback', () => {
    const stop = functionSource('stopReply');
    expect(stop).toContain('turn?.abort.abort()');
    expect(stop).toContain('turn?.player?.stop()');
    expect(functionSource('sendRecording')).toContain('signal: turn.abort.signal');
    expect(functionSource('sendRecording')).toContain("e?.name !== 'AbortError'");
  });
});

describe('a recording is re-encoded before it is sent (§33.2, §33.6)', () => {
  it("never sends what MediaRecorder actually produced — only 'audio/wav'", () => {
    expect(js).toContain(
      "headers: { authorization: `Bearer ${token()}`, 'content-type': 'audio/wav' }",
    );
    // `toVoiceWav` is what stands between the recording and the fetch: no
    // path posts `rawBlob` (the MediaRecorder output) directly.
    const send = functionSource('sendRecording');
    expect(send).toContain('await toVoiceWav(rawBlob)');
    expect(send).not.toMatch(/body:\s*rawBlob/);
  });

  it('decodes, downmixes and resamples to 16 kHz mono before writing a WAV header', () => {
    const toWav = functionSource('toVoiceWav');
    expect(toWav).toContain('decodeAudioData');
    expect(toWav).toContain('downmixToMono(audioBuffer)');
    expect(toWav).toContain('resampleLinear(mono, audioBuffer.sampleRate, 16000)');
    expect(toWav).toContain('encodeWav(');
  });

  it('writes a real RIFF/WAVE header, not a bare PCM dump', () => {
    const encode = functionSource('encodeWav');
    for (const chunk of ["'RIFF'", "'WAVE'", "'fmt '", "'data'"]) {
      expect(encode).toContain(chunk);
    }
    expect(encode).toContain("type: 'audio/wav'");
  });

  it("decodes on the page's one audio context and stops the mic tracks rather than leaking them", () => {
    // §33.6: one context for the page, woken by the click — a decode context
    // per turn is a second context WebKit counts against.
    const decode = functionSource('toVoiceWav');
    expect(decode).toContain('state.voice.ctx');
    expect(decode).not.toMatch(/new\s+\w*AudioC(on)?t(e)?x?\w*\(/);
    const start = functionSource('startRecording');
    expect(start).toContain('for (const track of stream.getTracks()) track.stop()');
  });
});

describe('every /api/voice status is a human sentence (App. E, §33.6)', () => {
  const mapper = functionSource('voiceErrorMessage');

  it('covers every error the route can answer', () => {
    for (const code of [
      'too_long',
      'unsupported_media_type',
      'nothing_heard',
      'speech_failed',
      'no_speech_endpoint',
    ]) {
      expect(mapper, code).toContain(`case '${code}':`);
    }
  });

  it("renders the server's reason after the stem, and the old text when it sent none (§33.2)", () => {
    const run = new Function(`${mapper}; return voiceErrorMessage;`)() as (
      s: number,
      b: unknown,
    ) => string;
    expect(run(422, { error: 'nothing_heard', message: 'that was only 90 ms of sound' })).toBe(
      "didn't catch that — that was only 90 ms of sound",
    );
    expect(run(422, { error: 'nothing_heard' })).toBe("didn't catch that — try again");
  });

  it('falls back to the server message, then the status, rather than going silent', () => {
    expect(mapper).toContain('body?.message || `voice request failed: HTTP ${status}`');
  });

  it('shows the mapped message as a transcript error, not a native alert', () => {
    const send = functionSource('sendRecording');
    expect(send).toContain(
      "addMessage('error', voiceErrorMessage(res.status, body, turn.peak), 'error')",
    );
    expect(send).not.toContain('alert(');
  });

  it('reports a network failure and a microphone refusal the same honest way', () => {
    const send = functionSource('sendRecording');
    expect(send).toMatch(/addMessage\('error', `voice request failed: \$\{e\.message\}`/);
    const start = functionSource('startRecording');
    expect(start).toContain(
      "addMessage('error', `couldn't reach the microphone: ${e.message}`",
    );
  });
});

describe('a reply lands in its conversation, not just in the speaker (§33.1, §33.6)', () => {
  it('reads both headers off the response before switching', () => {
    const send = functionSource('sendRecording');
    expect(send).toContain("res.headers.get('x-turminder-conversation')");
    expect(send).toContain("decodeRfc8187(res.headers.get('x-turminder-transcript'))");
  });

  it('switches conversation the same way an out-of-band chat.accepted already does', () => {
    const send = functionSource('sendRecording');
    expect(send).toContain('selectConversation(conversationId)');
    expect(send).toContain('refreshConversations()');
  });

  it('plays the reply as it arrives, never after the body ends (§33.6)', () => {
    const send = functionSource('sendRecording');
    expect(send).toContain('res.body.getReader()');
    expect(send).toContain('new ReplyWavStream()');
    expect(send).toContain('new ReplyPlayer(ctx)');
    expect(send).not.toContain('await res.blob()');
    expect(send).not.toContain('new Audio(');
    // A body that was not WAV is reported, not silently dropped.
    expect(send).toContain('stream.finish()');
    expect(html).toContain('<script src="/reply-audio.js"></script>');
  });

  it("appends the same form's speed to the voice preview (D.5)", () => {
    const preview = functionSource('voicePreviewButton');
    expect(preview).toContain("select.form?.elements?.namedItem('speed')?.value");
    expect(preview).toContain('&speed=${encodeURIComponent(speed)}');
  });
});

/**
 * The quiet-clip sentence and the desktop shell's mic button (§33.6, §28.6).
 * The functions are lifted out of the page's source and run against fakes.
 */
function lift<T>(names: string[], ret: string, env: Record<string, unknown> = {}): T {
  const keys = Object.keys(env);
  const body = names.map(functionSource).join('\n');
  return new Function(...keys, `${body}; return ${ret};`)(...keys.map((k) => env[k])) as T;
}

const QUIET =
  'The recording was nearly silent — check which microphone your browser is using for this site.';

describe('a nearly silent recording says so (§33.6, App. A)', () => {
  const consts = js.slice(
    js.indexOf('const VOICE_QUIET_PEAK'),
    js.indexOf('/** The loudest sample'),
  );
  const message = (status: number, body: unknown, peak?: number) =>
    new Function(
      `${consts}${functionSource('peakOf')}${functionSource('voiceErrorMessage')}; return voiceErrorMessage;`,
    )()(status, body, peak) as string;

  it('adds the sentence after the server message for nothing_heard under 0.02', () => {
    const said = message(
      422,
      { error: 'nothing_heard', message: 'only 90 ms of sound' },
      0.0199,
    );
    expect(said).toBe(`didn't catch that — only 90 ms of sound. ${QUIET}`);
  });

  it('adds nothing at the threshold or above, or with no measurement', () => {
    const plain = "didn't catch that — try again";
    expect(message(422, { error: 'nothing_heard' }, 0.02)).toBe(plain);
    expect(message(422, { error: 'nothing_heard' }, 0.5)).toBe(plain);
    expect(message(422, { error: 'nothing_heard' })).toBe(plain);
  });

  it('adds nothing to any other error, however quiet', () => {
    expect(message(502, { error: 'speech_failed' }, 0)).toBe(
      'the speech service failed — try again in a moment',
    );
    expect(message(503, { error: 'no_speech_endpoint' }, 0)).not.toContain('silent');
    expect(message(500, { message: 'boom' }, 0)).toBe('boom');
  });

  it('measures the peak as max |sample| on the mono samples already decoded, with no second decode', () => {
    const peakOf = lift<(s: Float32Array) => number>(['peakOf'], 'peakOf');
    expect(peakOf(new Float32Array([0.1, -0.5, 0.25]))).toBeCloseTo(0.5);
    expect(peakOf(new Float32Array([]))).toBe(0);
    const toWav = functionSource('toVoiceWav');
    expect(toWav.match(/decodeAudioData/g)).toHaveLength(1);
    expect(toWav).toContain('peak: peakOf(mono)');
    // Kept with the turn for the error path; the clip is sent regardless.
    const send = functionSource('sendRecording');
    expect(send).toContain('turn.peak = peak');
    expect(send).toContain('voiceErrorMessage(res.status, body, turn.peak)');
  });
});

describe("inside the desktop shell the mic button is the shell's (§33.6, §28.6)", () => {
  /** The page's shell functions run against a fake page. */
  function page(over: { busy?: boolean; recorder?: { stop: () => void } | null } = {}) {
    const loc = { href: '' };
    const mic: { hidden: boolean; onclick: (() => void) | null } = {
      hidden: true,
      onclick: null,
    };
    const calls = {
      getUserMedia: 0,
      stopReply: 0,
      modes: [] as string[],
      lines: [] as unknown[][],
    };
    const state = {
      voice: { recorder: over.recorder ?? null, busy: over.busy ?? false, shell: false },
    };
    const win: Record<string, unknown> = { location: loc };
    const names = ['window', 'state', '$', 'addMessage', 'setMicMode', 'stopReply'];
    const vals = [
      win,
      state,
      () => mic,
      (...a: unknown[]) => calls.lines.push(a),
      (m: string) => calls.modes.push(m),
      () => (calls.stopReply++, (state.voice.busy = false)),
    ];
    new Function(
      ...names,
      `let shellToken = null;
${functionSource('shellMicClick')}
${js.slice(js.indexOf('window.turminderShellVoice = '), js.indexOf('/** The stop button exists exactly'))}`,
    )(...vals);
    return {
      win,
      loc,
      mic,
      calls,
      state,
      here: win.turminderShellVoice as (a?: unknown, t?: unknown) => void,
    };
  }

  it('"here" unhides the button and re-wires it to the shell signal', () => {
    const p = page();
    p.here('here', 'tok');
    expect(p.mic.hidden).toBe(false);
    expect(typeof p.mic.onclick).toBe('function');
    expect(p.state.voice.shell).toBe(true);
    p.mic.onclick?.();
    expect(p.loc.href).toBe('turminder-shell://voice?k=tok');
    expect(p.calls.getUserMedia).toBe(0);
  });

  it('carries the issued token, encoded; a later "here" replaces it; it is not on window', () => {
    const p = page();
    p.here('here', 'a b&c/=');
    p.mic.onclick?.();
    expect(p.loc.href).toBe(`turminder-shell://voice?k=${encodeURIComponent('a b&c/=')}`);
    p.here('here', 'second');
    p.mic.onclick?.();
    expect(p.loc.href).toBe('turminder-shell://voice?k=second');
    expect(
      JSON.stringify(
        Object.entries(p.win).map(([k, v]) => [k, typeof v === 'string' ? v : '']),
      ),
    ).not.toContain('second');
    expect(Object.keys(p.win).sort()).toEqual(['location', 'turminderShellVoice']);
    expect(JSON.stringify(p.state)).not.toContain('second');
  });

  it('declares the token as a script-scoped `let`, never a `var` or a window property', () => {
    // A classic script's top-level `var` is a property of `window`; `let` is not.
    expect(js).toContain('\nlet shellToken = null;');
    expect(js).not.toMatch(/var\s+shellToken/);
    expect(js).not.toMatch(/window\.shellToken/);
  });

  it('ignores "here" without a non-empty string token', () => {
    const p = page({ busy: true });
    for (const bad of [undefined, '', 42, null, {}]) p.here('here', bad);
    p.here('here');
    expect(p.mic.hidden).toBe(true);
    expect(p.mic.onclick).toBeNull();
    expect(p.state.voice.shell).toBe(false);
    expect(p.calls.stopReply).toBe(0);
    expect(p.state.voice.busy).toBe(true);
  });

  it('says nothing when getUserMedia rejects after shell mode was entered', async () => {
    const lines: unknown[][] = [];
    const state = { voice: { shell: false, opening: false, recorder: null } };
    const start = new Function(
      'state',
      'navigator',
      'setMicMode',
      'addMessage',
      `async ${functionSource('startRecording')}; return startRecording;`,
    )(
      state,
      {
        mediaDevices: {
          getUserMedia: () => {
            state.voice.shell = true;
            return Promise.reject(new Error('denied'));
          },
        },
      },
      () => {},
      (...a: unknown[]) => lines.push(a),
    ) as () => Promise<void>;
    await start();
    expect(lines).toEqual([]);
    // Outside the shell the refusal is still said.
    state.voice.shell = false;
    const again = new Function(
      'state',
      'navigator',
      'setMicMode',
      'addMessage',
      `async ${functionSource('startRecording')}; return startRecording;`,
    )(
      state,
      { mediaDevices: { getUserMedia: () => Promise.reject(new Error('denied')) } },
      () => {},
      (...a: unknown[]) => lines.push(a),
    ) as () => Promise<void>;
    await again();
    expect(lines).toEqual([['error', "couldn't reach the microphone: denied", 'error']]);
  });

  it('is idempotent: a second "here" changes nothing', () => {
    const p = page();
    p.here('here', 'tok');
    const handler = p.mic.onclick;
    p.here('here', 'tok');
    expect(p.mic.onclick).toBe(handler);
    expect(p.mic.hidden).toBe(false);
    expect(p.calls.lines).toEqual([]);
  });

  it('stops a browser recording and a reply in flight, leaving no recorder', () => {
    let stopped = 0;
    const p = page({ recorder: { stop: () => stopped++ }, busy: true });
    p.here('here', 'tok');
    expect(stopped).toBe(1);
    expect(p.state.voice.recorder).toBeNull();
    expect(p.calls.stopReply).toBe(1);
    expect(p.calls.modes.at(-1)).toBe('idle');
  });

  it('after "here" nothing reaches getUserMedia, even with every browser capability present', async () => {
    const asked = { n: 0 };
    const state = { voice: { shell: true, opening: false, recorder: null } };
    const start = new Function(
      'state',
      'navigator',
      'setMicMode',
      'addMessage',
      'MediaRecorder',
      `async ${functionSource('startRecording')}; return startRecording;`,
    )(
      state,
      { mediaDevices: { getUserMedia: () => (asked.n++, Promise.reject(new Error('x'))) } },
      () => {},
      () => {},
      class {},
    ) as () => Promise<void>;
    await start();
    expect(asked.n).toBe(0);
    // The one other caller is the browser click handler, which "here" replaces.
    expect(js.match(/void startRecording\(\)/g)).toHaveLength(1);
    expect(js.match(/\$\('mic'\)\.onclick =/g)).toHaveLength(2);
    expect(functionSource('startRecording')).toContain('if (state.voice.shell) return');
  });

  it('lets go of a microphone the browser was still opening when "here" arrived', () => {
    const start = functionSource('startRecording');
    expect(start).toMatch(
      /if \(state\.voice\.shell\) \{\s*for \(const track of stream\.getTracks\(\)\) track\.stop\(\)/,
    );
  });

  it('keeps the browser path as it was: secure context, microphone, recorder, then ask', () => {
    const guard = js.slice(js.indexOf('if (isSecureContext && navigator.mediaDevices'));
    expect(guard.slice(0, guard.indexOf('\n'))).toContain('window.MediaRecorder');
    expect(guard.slice(0, guard.indexOf('\n}'))).toContain('void startRecording()');
    expect(functionSource('startRecording')).toContain('navigator.mediaDevices.getUserMedia');
    expect(js).not.toContain('TurminderShell/');
  });

  it('"off" says voice is off as an error line; anything else does nothing', () => {
    const p = page();
    p.here('x');
    p.here();
    p.here('OFF');
    expect(p.calls.lines).toEqual([]);
    expect(p.mic.hidden).toBe(true);
    p.here('off');
    expect(p.calls.lines).toEqual([
      ['error', 'voice is off in the app — turn it on from the tray menu', 'error'],
    ]);
  });
});
