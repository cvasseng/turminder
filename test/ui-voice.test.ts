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
    expect(send).toContain("addMessage('error', voiceErrorMessage(res.status, body), 'error')");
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
