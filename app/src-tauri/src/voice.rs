//! Talking to the assistant from the desk (§28.6, §33).
//!
//! One state machine and one worker thread. The machine is pure — it takes an
//! event and returns what to do — so the whole of the *policy* (what a press
//! does while already speaking; whether a wake word fires in quiet mode) is
//! testable without a sound card. The plumbing underneath it owns the
//! microphone, the speaker and the one HTTP request.
//!
//! **Nothing leaves the machine before a trigger fires** (§28.6): the
//! microphone is opened when the hotkey goes down and closed when it comes up,
//! the samples live in memory, and exactly one WAV is posted.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use crate::audio::{self, Speaker};
use crate::connect::Connection;
use crate::http;
use crate::voice_settings::{self, VoiceSettings};

/// Where a voice turn is (§28.6). `Quiet` is not a state — it is a flag on the
/// settings, because the hotkey works in quiet mode and a state would have to
/// remember what to go back to.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum State {
    Idle,
    Listening,
    Uploading,
    Speaking,
}

impl State {
    /// The tray icon variant for this state (§28.6). `quiet` wins over
    /// everything: a shell that shows "listening" while it is muted is lying
    /// about which of the two the user is looking at.
    pub fn icon(self, quiet: bool) -> &'static str {
        if quiet {
            return "quiet";
        }
        match self {
            State::Idle => "idle",
            State::Listening => "listening",
            State::Uploading => "thinking",
            State::Speaking => "speaking",
        }
    }
}

/// What happened. Everything that can move the machine, in one vocabulary.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Event {
    /// The push-to-talk key went down.
    HotkeyDown,
    /// …and came up. The release is the end of the utterance (§28.6): no
    /// silence detection, the fastest path.
    HotkeyUp,
    /// The wake word fired (V7). Mid-reply it is also the interruption
    /// (§28.6 *Saying the name interrupts*).
    WakeWord,
    /// "Talk to it" was clicked in the tray (§28.6). Push-to-talk without the
    /// key and the wake word without the name: the same turn, started
    /// deliberately, so it answers from quiet mode and with the wake word off.
    Summoned,
    /// Stop listening and send nothing — or, once the utterance is sent, stop
    /// the reply (§28.6 *Stopping a reply*). A click has no release to hold,
    /// so it needs a way out that is not "wait thirty seconds".
    Cancelled,
    /// The utterance was sent and the reply is arriving.
    ReplyStarted,
    /// The reply finished playing, or there was none.
    Finished,
}

/// What to do about it. The caller executes these; the machine never touches a
/// device, which is what makes the transitions testable.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Action {
    /// Chime (unless quiet) and open the microphone.
    StartListening,
    /// Close the microphone and post what was heard.
    SendUtterance,
    /// Close the microphone and throw it away.
    Discard,
    /// Cut playback and drop the response mid-read (a client hang-up); the
    /// follow-up window does not open. Nothing new starts.
    StopReply,
    /// `StopReply`, and a new end-pointed turn started in the same step: the
    /// name said over a reply (§28.6 *Saying the name interrupts*). The new
    /// turn opens like any wake-word turn — claim, chime, audio after it.
    StopAndListen,
    /// Nothing to do — the trigger arrived at a moment that has no meaning.
    Ignore,
}

/// The transitions of §28.6, and nothing else.
#[derive(Debug, Clone)]
pub struct Machine {
    state: State,
    /// Whether the turn now listening is end-pointed (wake word, *Talk to it*,
    /// a follow-up) rather than held: the overlay's hint and its click differ
    /// between the two (§28.6 *The overlay can be clicked*), and only the
    /// trigger knows which it was.
    end_pointed: bool,
    /// Wake word and spoken deliveries are silenced by quiet mode; the hotkey
    /// is not — pressing it is the opposite of being disturbed.
    pub quiet: bool,
    pub wake_word: bool,
    /// Voice itself. Off, nothing starts — and what was in flight is ended
    /// by the `Cancelled` that switching off sends (§28.6 *Switching voice
    /// off ends the turn in flight*). Here and not only in the caller, so a
    /// trigger already on its way when the switch flips is refused under the
    /// same lock that moved the machine.
    pub enabled: bool,
}

impl Machine {
    pub fn new(settings: &VoiceSettings) -> Self {
        Self {
            state: State::Idle,
            end_pointed: false,
            quiet: settings.quiet,
            wake_word: settings.wake_word,
            enabled: settings.enabled,
        }
    }

    pub fn state(&self) -> State {
        self.state
    }

    /// Was the turn that last started listening end-pointed? Meaningful while
    /// `Listening`; stale (and harmless) afterwards.
    pub fn end_pointed(&self) -> bool {
        self.end_pointed
    }

    pub fn handle(&mut self, event: Event) -> Action {
        match (self.state, event) {
            // Voice off: no trigger starts anything. Everything else —
            // cancelling, finishing — still moves, so a turn can be ended.
            (State::Idle, Event::HotkeyDown | Event::WakeWord | Event::Summoned)
                if !self.enabled =>
            {
                Action::Ignore
            }
            // The hotkey starts a turn from idle; while a reply is on its way
            // it stops it (below). It never starts a second turn over the
            // first: a press is how somebody says *stop*, and only the name
            // means "stop, and listen" (§28.6).
            (State::Idle, Event::HotkeyDown) => {
                self.state = State::Listening;
                self.end_pointed = false;
                Action::StartListening
            }
            (State::Listening, Event::HotkeyUp) => {
                self.state = State::Uploading;
                Action::SendUtterance
            }
            // Enabled, not quiet, and idle — three conditions, because a
            // detector firing at the television while the user is asleep is
            // the failure this mode exists to prevent (§28.6).
            (State::Idle, Event::WakeWord) if self.wake_word && !self.quiet => {
                self.state = State::Listening;
                self.end_pointed = true;
                Action::StartListening
            }
            // Summoning has none of those conditions but idleness: somebody
            // reached for the tray and chose this, which is the same argument
            // that lets the hotkey work in quiet mode. It is also the only way
            // in on an install that never enrolled a wake word.
            (State::Idle, Event::Summoned) => {
                self.state = State::Listening;
                self.end_pointed = true;
                Action::StartListening
            }
            (State::Listening, Event::Cancelled) => {
                self.state = State::Idle;
                Action::Discard
            }
            // Stopping a reply (§28.6): the press, *Stop* in the tray and a
            // click on the overlay all land here. Idle at once — the key-up
            // that follows the press then arrives in idle and is ignored, and
            // a reply already on its way is cut rather than waited out.
            (State::Uploading | State::Speaking, Event::HotkeyDown | Event::Cancelled) => {
                self.state = State::Idle;
                Action::StopReply
            }
            // Saying the name over a reply (§28.6): stopped as above, and a
            // new turn listening at once. The wake word's own conditions
            // still hold — quiet mode is exactly when a detector firing at
            // the room must not cut anything — and `enabled` too, because the
            // refusal above only guards idle.
            (State::Uploading | State::Speaking, Event::WakeWord)
                if self.enabled && self.wake_word && !self.quiet =>
            {
                self.state = State::Listening;
                self.end_pointed = true;
                Action::StopAndListen
            }
            (State::Uploading, Event::ReplyStarted) => {
                self.state = State::Speaking;
                Action::Ignore
            }
            (_, Event::Finished) => {
                self.state = State::Idle;
                Action::Ignore
            }
            // A key-up with no key-down (the shortcut plugin fires on both
            // edges and the app may have started with the key held, or the
            // press stopped a reply), a wake word mid-reply in quiet mode, a
            // summons while one is already happening: all no-ops, and
            // deliberately not errors.
            _ => Action::Ignore,
        }
    }

    /// Quiet mode arriving mid-turn does not cancel the turn: the user asked
    /// for this one. It silences what comes *next*.
    pub fn set_quiet(&mut self, quiet: bool) {
        self.quiet = quiet;
    }
}

/* ── The worker ──────────────────────────────────────────────────────────── */

/// What one utterance came back as, for the overlay and the log.
#[derive(Debug, Clone, serde::Serialize)]
pub struct Utterance {
    /// What the service heard, from `X-Turminder-Transcript` — the thing that
    /// tells the user they were understood (§28.6).
    pub transcript: Option<String>,
    pub conversation_id: Option<String>,
    /// A human sentence when something went wrong, `None` when it did not.
    pub problem: Option<String>,
    /// Bytes of audio played.
    pub spoken_bytes: usize,
    /// The request failed before any response arrived — refused,
    /// unreachable, timed out (§28.6 *A trigger with nowhere to send*).
    /// `problem` then says so in a person's words, not the socket's.
    pub unreachable: bool,
}

/// The overlay's event name — the window shows what was heard and hides itself.
pub const UTTERANCE_EVENT: &str = "voice://utterance";
/// Emitted whenever the state changes, so the tray icon and the overlay agree.
pub const STATE_EVENT: &str = "voice://state";
/// The microphone hearing, `{level}` in 0..1 (§28.6), while `listening` and
/// `followup` only.
pub const LEVEL_EVENT: &str = "voice://level";
/// App. A `voice_level_hz`: `voice://level` emits per second while listening.
pub const LEVEL_HZ: u32 = 15;

/// The problem a turn shows when it had nowhere to send (§28.6).
pub const NOT_CONNECTED: &str = "this shell is not connected to a service";
/// The problem a turn shows when the service did not answer at all (§28.6).
pub const UNREACHABLE: &str = "couldn't reach the service — is it running?";
/// The problem an end-pointed turn nobody spoke into shows (§28.6 `NoSpeech`).
pub const NOTHING_CAUGHT: &str = "Didn't catch anything";

/// The overlay's phase (§28.6 *The overlay's phases follow the turn*). The
/// shell's state and this move together; the transcript arriving is not a
/// phase change.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, serde::Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Phase {
    Listening,
    Thinking,
    Speaking,
    /// Playback finished and a follow-up window is open. An overlay phase and
    /// lib.rs state, never a machine state: the machine is idle during it, so
    /// a press in the window starts a turn exactly as it would without one.
    Followup,
    #[default]
    Idle,
}

/// What a click on the overlay does, as the page says it (§28.6).
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Hint {
    /// End the utterance and send it now — the same `HotkeyUp` a key gives.
    Done,
    /// Stop the reply.
    Stop,
    /// Hide the overlay and show the main window.
    Open,
}

/// §28.6's click table, as a function. A held key has its own way to finish —
/// letting go — so a click there would be a second, competing one: no hint,
/// no effect.
pub fn hint(phase: Phase, end_pointed: bool) -> Option<Hint> {
    match phase {
        Phase::Listening if end_pointed => Some(Hint::Done),
        Phase::Listening => None,
        Phase::Thinking | Phase::Speaking => Some(Hint::Stop),
        Phase::Followup | Phase::Idle => Some(Hint::Open),
    }
}

/// The overlay's size in logical pixels (§28.6 *The overlay's shape*).
pub const OVERLAY_SIZE: (f64, f64) = (420.0, 112.0);
/// How far above the work area's bottom edge it sits, in logical pixels.
pub const OVERLAY_LIFT: f64 = 48.0;

/// Where the overlay's top-left corner goes, in physical pixels: bottom
/// centre of `work_area` (physical), `OVERLAY_LIFT` up, kept inside it.
/// `size` is logical and `scale` is the monitor's own factor — a 2× screen
/// reports its work area in physical pixels and wants a window twice as big.
pub fn overlay_position(
    work_area: crate::quicknote::Rect,
    scale: f64,
    size: (f64, f64),
) -> crate::quicknote::Point {
    let (width, height) = (size.0 * scale, size.1 * scale);
    let wanted = crate::quicknote::Point {
        x: work_area.x + (work_area.width - width) / 2.0,
        y: work_area.y + work_area.height - height - OVERLAY_LIFT * scale,
    };
    // The quick-note box's clamp, reused rather than written twice: "a point,
    // kept entirely inside the work area" is the same rule for both windows.
    crate::quicknote::place_at_cursor(wanted, (width, height), work_area)
}

/// What one turn's reply is wired to, beyond the request itself.
pub struct ReplyHooks<'a> {
    /// Set when the reply is stopped (§28.6): nothing more is played, and the
    /// turn's worker leaves the shell alone afterwards.
    pub stop: &'a AtomicBool,
    /// Where the playing speaker is kept, so a stop on another thread can cut
    /// it mid-sentence.
    pub playing: &'a Mutex<Option<Arc<Speaker>>>,
    /// Told what was heard the moment the service says so — about a fifth of
    /// a second in, against seconds for the whole reply (§33.2). The point of
    /// showing a transcript is that it arrives before the answer does.
    pub heard: &'a mut dyn FnMut(&str),
    /// Told once, when the first piece of reply audio is handed to the
    /// speaker: that, and not the upload or the transcript, is when the turn
    /// starts *answering* (§28.6).
    pub started: &'a mut dyn FnMut(),
}

/// One utterance, end to end: microphone → `POST /api/voice` → speaker.
///
/// Blocking by construction, and called on a blocking thread. The reply is
/// played **as it arrives** — each decoded chunk is fed to the WAV splitter and
/// queued — because §33.2's whole latency argument is that the speaker starts
/// on the first sentence.
pub fn run_utterance(
    connection: &Connection,
    settings: &VoiceSettings,
    wav: Vec<u8>,
    hooks: ReplyHooks<'_>,
) -> Utterance {
    let ReplyHooks {
        stop,
        playing,
        heard,
        started,
    } = hooks;
    let mut result = Utterance {
        transcript: None,
        conversation_id: None,
        problem: None,
        spoken_bytes: 0,
        unreachable: false,
    };

    let speaker = match Speaker::open(settings.output_device.as_deref()) {
        Ok(speaker) => Some(Arc::new(speaker)),
        Err(message) => {
            // No speaker is not a reason to skip the turn: the transcript and
            // the conversation still happen, and the overlay says what broke.
            result.problem = Some(message);
            None
        }
    };
    *playing.lock().expect("speaker slot poisoned") = speaker.clone();

    let mut assembler = ReplyAudio::default();
    let mut played = 0usize;
    let mut announced = false;
    let reached = std::cell::Cell::new(false);
    let early: std::sync::Arc<std::sync::Mutex<Option<String>>> = Default::default();
    // Opening a speaker can take hundreds of milliseconds, and a stop — the
    // press, or voice switched off — may land in them. Nothing is posted
    // after that: audio heard while voice was on is never sent after it was
    // switched off (§28.6).
    if stop.load(Ordering::Acquire) {
        let_go(playing, speaker.as_ref());
        return result;
    }
    let response = {
        let mut sink = |bytes: &[u8]| -> bool {
            // A stopped reply is dropped mid-read: `false` ends the read and
            // closes the connection, which the server sees as a client
            // hang-up (§28.6 *Stopping a reply*, §33.2).
            if stop.load(Ordering::Acquire) {
                return false;
            }
            played += bytes.len();
            if let (Some(speaker), Some(piece)) = (speaker.as_ref(), assembler.push(bytes)) {
                if speaker.play_wav(&piece).is_ok() && !announced {
                    announced = true;
                    started();
                }
                // A stop that landed between the check above and this
                // append would otherwise un-stop the player (rodio restarts
                // a stopped player on append), so it is said once more.
                if stop.load(Ordering::Acquire) {
                    speaker.stop();
                }
            }
            !stop.load(Ordering::Acquire)
        };
        let seen = early.clone();
        let reached = &reached;
        let mut on_head = |r: &http::Response| {
            reached.set(true);
            if !(200..300).contains(&r.status) {
                return;
            }
            if let Some(raw) = r.header("x-turminder-transcript") {
                let text = decode_rfc8187(raw);
                heard(&text);
                *seen.lock().expect("transcript slot poisoned") = Some(text);
            }
        };
        http::post_watching_head(
            &format!("{}/api/voice", connection.base_url),
            Some(&connection.token),
            http::Body {
                content_type: "audio/wav",
                bytes: &wav,
            },
            std::time::Duration::from_secs(120),
            Some(&mut sink),
            &mut on_head,
        )
    };

    let response = match response {
        Ok(response) => response,
        Err(message) => {
            let_go(playing, speaker.as_ref());
            if reached.get() {
                result.problem = Some(message);
            } else {
                // Nothing answered. The socket's own words ("connection
                // refused (os error 111)") are for a log, not a room.
                eprintln!("voice: {message}");
                result.problem = Some(UNREACHABLE.into());
                result.unreachable = true;
            }
            return result;
        }
    };
    result.transcript = early
        .lock()
        .expect("transcript slot poisoned")
        .clone()
        .or_else(|| {
            response
                .header("x-turminder-transcript")
                .map(decode_rfc8187)
        });
    result.conversation_id = response
        .header("x-turminder-conversation")
        .map(str::to_string);
    result.spoken_bytes = played;

    if !(200..300).contains(&response.status) {
        let_go(playing, speaker.as_ref());
        result.problem = Some(explain(response.status, &response.text()));
        return result;
    }
    if !stop.load(Ordering::Acquire) {
        if let (Some(speaker), Some(tail)) = (speaker.as_ref(), assembler.flush()) {
            if speaker.play_wav(&tail).is_ok() && !announced {
                started();
            }
        }
        if let Some(speaker) = speaker.as_ref() {
            speaker.wait();
        }
    }
    let_go(playing, speaker.as_ref());
    result
}

/// Empty the speaker slot — if what is in it is still this turn's. A reply
/// that was stopped may finish its read after the next turn has put its own
/// speaker there, and taking that one would leave it unstoppable.
fn let_go(playing: &Mutex<Option<Arc<Speaker>>>, mine: Option<&Arc<Speaker>>) {
    let mut slot = playing.lock().expect("speaker slot poisoned");
    if let (Some(held), Some(mine)) = (slot.as_ref(), mine) {
        if Arc::ptr_eq(held, mine) {
            slot.take();
        }
    }
}

/// What a status code means to somebody standing in a room (App. E).
fn explain(status: u16, body: &str) -> String {
    match status {
        // Not an error the user needs a sentence about: the shell answers a
        // `nothing_heard` with a soft tone and no overlay text (§28.6).
        422 => String::new(),
        401 => "this shell's token was refused — reconnect it".into(),
        413 => "that was too long to send".into(),
        503 => "no speech endpoint configured — ask the assistant to connect one".into(),
        _ => {
            let detail = serde_json::from_str::<serde_json::Value>(body)
                .ok()
                .and_then(|v| {
                    v.get("message")
                        .or_else(|| v.get("error"))
                        .and_then(|m| m.as_str().map(str::to_string))
                })
                .unwrap_or_else(|| format!("the service answered {status}"));
            detail
        }
    }
}

/// `UTF-8''%C3%A5` back to `å` (RFC 8187, the header `/api/voice` sets).
pub fn decode_rfc8187(value: &str) -> String {
    let encoded = value.strip_prefix("UTF-8''").unwrap_or(value);
    let bytes = encoded.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let Ok(byte) = u8::from_str_radix(&encoded[i + 1..i + 3], 16) {
                out.push(byte);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// Cuts a streamed reply into playable pieces.
///
/// `/api/voice` answers with **one** WAV whose header declares an unknown
/// length and whose samples arrive sentence by sentence (§33.2). rodio wants
/// complete buffers, so this holds the format from the header and re-wraps each
/// arriving run of samples as its own small WAV — the speaker hears one
/// continuous reply, and the shell never waits for the last byte.
#[derive(Default)]
pub struct ReplyAudio {
    header: Option<audio::WavInfo>,
    /// Bytes not yet emitted: the header while it is still incomplete, then
    /// whatever is left of an odd-numbered sample.
    pending: Vec<u8>,
}

impl ReplyAudio {
    /// Feed decoded bytes; get back a playable WAV when there are samples.
    pub fn push(&mut self, bytes: &[u8]) -> Option<Vec<u8>> {
        self.pending.extend_from_slice(bytes);
        if self.header.is_none() {
            // Wait for the parser to actually find `data` rather than counting
            // to 44: a header carrying a `LIST` chunk is longer.
            let info = audio::read_wav_header(&self.pending)?;
            let offset = info.data_offset;
            self.header = Some(info);
            self.pending.drain(..offset);
        }
        self.emit()
    }

    /// Whatever is left when the stream ends.
    pub fn flush(&mut self) -> Option<Vec<u8>> {
        self.emit()
    }

    fn emit(&mut self) -> Option<Vec<u8>> {
        let info = self.header?;
        // 16-bit frames: an odd byte is the first half of a sample still in
        // flight, and playing it would be a click.
        let frame = 2 * info.channels as usize;
        let whole = self.pending.len() / frame * frame;
        if whole == 0 {
            return None;
        }
        let samples: Vec<i16> = self.pending[..whole]
            .chunks_exact(2)
            .map(|pair| i16::from_le_bytes([pair[0], pair[1]]))
            .collect();
        self.pending.drain(..whole);
        Some(audio::wav(&samples, info.sample_rate))
    }
}

/* ── Spoken deliveries (§33.3, §28.6, V8.2) ──────────────────────────────── */

/// Deliveries waiting to be read aloud.
///
/// A queue rather than a call per frame: a reminder that arrives mid-reply must
/// not talk over it, and two arriving together must not talk over each other.
/// Order is arrival order, which is also the order quiet mode releases them in.
#[derive(Default)]
pub struct SpokenQueue {
    pending: Mutex<std::collections::VecDeque<String>>,
    draining: std::sync::atomic::AtomicBool,
}

impl SpokenQueue {
    pub fn push(&self, delivery_id: String) {
        self.pending
            .lock()
            .expect("spoken queue poisoned")
            .push_back(delivery_id);
    }

    pub fn pop(&self) -> Option<String> {
        self.pending
            .lock()
            .expect("spoken queue poisoned")
            .pop_front()
    }

    pub fn len(&self) -> usize {
        self.pending.lock().expect("spoken queue poisoned").len()
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    /// Everything waiting, dropped — quiet mode arriving, or the shell losing
    /// its voice. What was queued was never spoken, and the notifications that
    /// went with them were already shown.
    pub fn clear(&self) {
        self.pending.lock().expect("spoken queue poisoned").clear();
    }

    /// Claim the right to drain. `false` means somebody else already has it —
    /// which is what keeps two workers from interleaving two sentences.
    pub fn claim(&self) -> bool {
        !self
            .draining
            .swap(true, std::sync::atomic::Ordering::AcqRel)
    }

    pub fn release(&self) {
        self.draining
            .store(false, std::sync::atomic::Ordering::Release);
    }
}

/* ── State shared with the tray and the overlay ──────────────────────────── */

/// One voice turn's plumbing (§28.6 *Keeping the tray cheap*).
///
/// The machine says *what* the turn is doing; this holds what it is doing it
/// *with*. The transition happens on whichever thread the trigger arrived on,
/// and the device work happens on a worker — so the two meet here, and a
/// worker that finds a different `id` here than the one it started with knows
/// its turn was cancelled or stopped and leaves everything alone.
///
/// Generic over the claim only so the bookkeeping can be tested without a
/// microphone; the shell's is always an `audio::Lease`.
pub struct Turn<L = audio::Lease> {
    /// Which turn this is. A new one on every start, stop and discard.
    pub id: u64,
    /// The claim on the microphone, once the open has completed.
    pub lease: Option<L>,
    /// A key-up that arrived while the microphone was still opening. The
    /// release still ends the utterance: the open sends as soon as it lands.
    pub release_pending: bool,
    /// Set when the reply is stopped; the reply's sink reads it per chunk.
    pub stop: Arc<AtomicBool>,
}

impl<L> Default for Turn<L> {
    fn default() -> Self {
        Self {
            id: 0,
            lease: None,
            release_pending: false,
            stop: Arc::default(),
        }
    }
}

impl<L> Turn<L> {
    /// Retire this turn for a fresh one, handing back what it held.
    fn next(&mut self, lease: Option<L>) -> Option<L> {
        let fresh = Turn {
            id: self.id + 1,
            lease,
            ..Default::default()
        };
        std::mem::replace(self, fresh).lease
    }
}

/// What one transition did, for the caller to carry out.
pub struct Transition<L> {
    pub action: Action,
    /// Whether the machine's state actually changed. A worker reporting
    /// `Finished` or `ReplyStarted` learns from this whether it still has a
    /// turn to speak for.
    pub moved: bool,
    pub end_pointed: bool,
    /// The turn in flight after the transition.
    pub id: u64,
    /// `SendUtterance`: the claim to send now (none while still opening).
    pub send: Option<L>,
    /// Claims that are nobody's any more. Dropping the last one closes the
    /// device, so the caller does it off the main thread.
    pub released: Vec<L>,
}

/// The machine and the turn moved together, as one step (§28.6).
///
/// Separately, a stop could land between a worker's "is my turn current?" and
/// its "finish the turn", and the worker would open a follow-up window after
/// the stop. Here the id bump, the stop flag and the transition are one
/// critical section. `guard` is the turn a worker speaks for: if it is no
/// longer the one in flight, nothing moves. `install` is a claim the start
/// should adopt — the follow-up window's (§28.6) — returned unused otherwise.
pub fn apply<L>(
    turn: &mut Turn<L>,
    machine: &mut Machine,
    event: Event,
    guard: Option<u64>,
    install: Option<L>,
) -> Option<Transition<L>> {
    if guard.is_some_and(|id| id != turn.id) {
        return None;
    }
    let before = machine.state();
    let action = machine.handle(event);
    let mut released = Vec::new();
    let mut install = install;
    let mut send = None;
    match action {
        Action::StartListening => released.extend(turn.next(install.take())),
        Action::Discard => released.extend(turn.next(None)),
        Action::StopReply => {
            turn.stop.store(true, Ordering::Release);
            released.extend(turn.next(None));
        }
        // The stop and the start, one retirement: the old turn's flag is set
        // before its id goes, and the id it goes to is the new turn's — so no
        // worker of the old one finds itself current again.
        Action::StopAndListen => {
            turn.stop.store(true, Ordering::Release);
            released.extend(turn.next(install.take()));
        }
        Action::SendUtterance => {
            send = turn.lease.take();
            turn.release_pending = send.is_none();
        }
        Action::Ignore => {}
    }
    released.extend(install);
    Some(Transition {
        action,
        moved: machine.state() != before,
        end_pointed: machine.end_pointed(),
        id: turn.id,
        send,
        released,
    })
}

/// Voice switched off (§28.6 *Switching voice off ends the turn in flight*),
/// as one step: the machine told, then `Cancelled` — which discards a
/// listening turn and stops a reply — and the turn retired **even from idle**,
/// so no worker that started before the switch (a reply finishing, a
/// follow-up about to open) still holds a current id afterwards.
pub fn switch_off<L>(turn: &mut Turn<L>, machine: &mut Machine) -> Transition<L> {
    machine.enabled = false;
    let mut done = apply(turn, machine, Event::Cancelled, None, None)
        .expect("an unguarded transition always applies");
    if done.action == Action::Ignore {
        done.released.extend(turn.next(None));
        done.id = turn.id;
    }
    done
}

/// `NoSpeech` for turn `id` (§28.6): the claim taken and the turn finished,
/// in one step — and only if the claim is still there. A click on *done*
/// may have taken it a moment earlier, and finishing that turn would leave
/// its upload running behind an idle machine that can no longer stop it.
pub fn abandon<L>(turn: &mut Turn<L>, machine: &mut Machine, id: u64) -> Option<L> {
    if turn.id != id {
        return None;
    }
    let lease = turn.lease.take()?;
    machine.handle(Event::Finished);
    Some(lease)
}

/// The running wake-word detector and the template it loaded (§28.6
/// *Re-enrolling replaces the live template*): the modification time is what
/// tells a re-trained file from the one this thread is listening with.
pub struct LiveDetector {
    pub thread: crate::wake::DetectorThread,
    pub loaded: Option<std::time::SystemTime>,
}

/// The live voice state, hung off the Tauri app the way `Devices` is.
#[derive(Default)]
pub struct Voice {
    pub machine: Mutex<Option<Machine>>,
    /// The turn in flight, if any — its lease, its held release, its stop.
    pub turn: Mutex<Turn>,
    /// The turn's reply speaker while it plays, so a stop can cut it.
    pub speaker: Mutex<Option<Arc<Speaker>>>,
    /// A spoken delivery's speaker while it plays, so quiet mode arriving can
    /// silence it mid-sentence (§28.6 *Stopping a reply*). Apart from the
    /// turn's, because quiet mode does not stop a reply somebody asked for.
    pub delivery_speaker: Mutex<Option<Arc<Speaker>>>,
    /// The wake-word thread, when this machine is listening for its name.
    pub detector: Mutex<Option<LiveDetector>>,
    /// After a reply, speech starts a new turn without the wake word (§28.6).
    /// Open is busy: a spoken delivery waits for it to close.
    pub follow_up: Mutex<Option<crate::wake::FollowUp>>,
    /// Deliveries waiting to be read aloud (§33.3).
    pub spoken: SpokenQueue,
}

impl Voice {
    /// Move the machine and the turn together (`apply`), under the turn lock
    /// and then the machine's — always in that order. A start also closes an
    /// open follow-up window in the same step, so a window can never open
    /// over a turn that began after it was decided.
    pub fn transition(
        &self,
        settings: &VoiceSettings,
        event: Event,
        guard: Option<u64>,
        install: Option<audio::Lease>,
    ) -> Option<Transition<audio::Lease>> {
        let mut turn = self.turn.lock().expect("turn poisoned");
        let mut slot = self.machine.lock().expect("voice machine poisoned");
        let machine = slot.get_or_insert_with(|| Machine::new(settings));
        let done = apply(&mut turn, machine, event, guard, install)?;
        if matches!(
            done.action,
            Action::StartListening | Action::Discard | Action::StopReply | Action::StopAndListen
        ) {
            self.follow_up.lock().expect("follow-up poisoned").take();
        }
        Some(done)
    }

    /// `switch_off`, on the live turn and machine; the follow-up window
    /// closes in the same step.
    pub fn switch_off(&self, settings: &VoiceSettings) -> Transition<audio::Lease> {
        let mut turn = self.turn.lock().expect("turn poisoned");
        let mut slot = self.machine.lock().expect("voice machine poisoned");
        let machine = slot.get_or_insert_with(|| Machine::new(settings));
        let done = switch_off(&mut turn, machine);
        self.follow_up.lock().expect("follow-up poisoned").take();
        done
    }

    /// `abandon`, on the live turn and machine.
    pub fn abandon(&self, settings: &VoiceSettings, id: u64) -> Option<audio::Lease> {
        let mut turn = self.turn.lock().expect("turn poisoned");
        let mut slot = self.machine.lock().expect("voice machine poisoned");
        let machine = slot.get_or_insert_with(|| Machine::new(settings));
        abandon(&mut turn, machine, id)
    }

    /// Open the follow-up window for turn `id` — if that turn is still the
    /// one in flight, and voice is still on. A press that started a new turn
    /// after the reply ended owns the shell now, and the window must not open
    /// over it; voice switched off retires the turn, and the second check is
    /// the belt to that pair of braces.
    pub fn open_follow_up(&self, id: u64, window: crate::wake::FollowUp) -> bool {
        let turn = self.turn.lock().expect("turn poisoned");
        if turn.id != id {
            return false;
        }
        let enabled = self
            .machine
            .lock()
            .expect("voice machine poisoned")
            .as_ref()
            .is_some_and(|m| m.enabled);
        if !enabled {
            return false;
        }
        *self.follow_up.lock().expect("follow-up poisoned") = Some(window);
        true
    }

    /// Where the machine is, without moving it.
    pub fn state(&self) -> State {
        self.machine
            .lock()
            .expect("voice machine poisoned")
            .as_ref()
            .map(|m| m.state())
            .unwrap_or(State::Idle)
    }

    pub fn end_pointed(&self) -> bool {
        self.machine
            .lock()
            .expect("voice machine poisoned")
            .as_ref()
            .is_some_and(|m| m.end_pointed())
    }
}

/// Re-read the settings and tell the machine what changed. Called from every
/// tray toggle, so the two cannot drift.
pub fn sync_settings(voice: &Voice, settings: &voice_settings::VoiceSettings) {
    let mut slot = voice.machine.lock().expect("voice machine poisoned");
    match slot.as_mut() {
        Some(machine) => {
            machine.quiet = settings.quiet;
            machine.wake_word = settings.wake_word;
            machine.enabled = settings.enabled;
        }
        None => *slot = Some(Machine::new(settings)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_spoken_queue_keeps_arrival_order_and_one_drainer() {
        let queue = SpokenQueue::default();
        queue.push("a".into());
        queue.push("b".into());
        assert_eq!(queue.len(), 2);
        // Two arriving together must not talk over each other.
        assert!(queue.claim(), "the first drainer takes it");
        assert!(!queue.claim(), "and the second is turned away");
        assert_eq!(queue.pop().as_deref(), Some("a"));
        assert_eq!(queue.pop().as_deref(), Some("b"));
        assert_eq!(queue.pop(), None);
        queue.release();
        assert!(queue.claim(), "released, so the next one can drain");
    }

    #[test]
    fn clearing_the_queue_leaves_nothing_to_say() {
        // Quiet mode arriving: the notifications were already shown, and what
        // was queued was never spoken.
        let queue = SpokenQueue::default();
        queue.push("a".into());
        queue.clear();
        assert!(queue.is_empty());
    }

    fn on() -> VoiceSettings {
        VoiceSettings {
            enabled: true,
            ..Default::default()
        }
    }

    #[test]
    fn push_to_talk_walks_idle_listening_uploading_speaking_idle() {
        let mut m = Machine::new(&on());
        assert_eq!(m.state(), State::Idle);
        assert_eq!(m.handle(Event::HotkeyDown), Action::StartListening);
        assert_eq!(m.state(), State::Listening);
        assert_eq!(m.handle(Event::HotkeyUp), Action::SendUtterance);
        assert_eq!(m.state(), State::Uploading);
        assert_eq!(m.handle(Event::ReplyStarted), Action::Ignore);
        assert_eq!(m.state(), State::Speaking);
        assert_eq!(m.handle(Event::Finished), Action::Ignore);
        assert_eq!(m.state(), State::Idle);
    }

    #[test]
    fn the_hotkey_still_works_in_quiet_mode() {
        // Pressing it is the opposite of being disturbed (§28.6).
        let mut m = Machine::new(&VoiceSettings {
            enabled: true,
            quiet: true,
            ..Default::default()
        });
        assert_eq!(m.handle(Event::HotkeyDown), Action::StartListening);
        assert_eq!(m.handle(Event::HotkeyUp), Action::SendUtterance);
    }

    #[test]
    fn the_wake_word_needs_enabling_and_silence() {
        let mut off = Machine::new(&on());
        assert_eq!(off.handle(Event::WakeWord), Action::Ignore);
        assert_eq!(off.state(), State::Idle);

        let mut quiet = Machine::new(&VoiceSettings {
            enabled: true,
            wake_word: true,
            quiet: true,
            ..Default::default()
        });
        assert_eq!(quiet.handle(Event::WakeWord), Action::Ignore);

        let mut live = Machine::new(&VoiceSettings {
            enabled: true,
            wake_word: true,
            ..Default::default()
        });
        assert_eq!(live.handle(Event::WakeWord), Action::StartListening);
        // And not a second time while that turn is still listening.
        assert_eq!(live.handle(Event::WakeWord), Action::Ignore);
        assert_eq!(live.state(), State::Listening);
    }

    #[test]
    fn summoning_works_where_the_wake_word_will_not() {
        // The point of the menu item: no name to say, nothing enrolled, and
        // quiet mode does not silence a turn somebody asked for.
        let mut quiet = Machine::new(&VoiceSettings {
            enabled: true,
            quiet: true,
            ..Default::default()
        });
        assert_eq!(quiet.handle(Event::WakeWord), Action::Ignore);
        assert_eq!(quiet.handle(Event::Summoned), Action::StartListening);
        assert_eq!(quiet.state(), State::Listening);
        // And it ends like any other turn.
        assert_eq!(quiet.handle(Event::HotkeyUp), Action::SendUtterance);
    }

    #[test]
    fn summoning_is_refused_once_something_is_already_happening() {
        // Same rule as every other trigger: one turn at a time, and no
        // barge-in (§16).
        let mut m = Machine::new(&on());
        m.handle(Event::Summoned);
        assert_eq!(m.handle(Event::Summoned), Action::Ignore);
        m.handle(Event::HotkeyUp);
        m.handle(Event::ReplyStarted);
        assert_eq!(m.state(), State::Speaking);
        assert_eq!(m.handle(Event::Summoned), Action::Ignore);
        assert_eq!(m.state(), State::Speaking);
    }

    #[test]
    fn cancelling_throws_the_utterance_away_rather_than_sending_it() {
        // A click has no release to let go of, so changing your mind has to be
        // a thing you can do — and it must not upload what was said first.
        let mut m = Machine::new(&on());
        m.handle(Event::Summoned);
        assert_eq!(m.handle(Event::Cancelled), Action::Discard);
        assert_eq!(m.state(), State::Idle);
        // Nothing to cancel is a no-op, not a state.
        assert_eq!(m.handle(Event::Cancelled), Action::Ignore);
        assert_eq!(m.state(), State::Idle);
        // Once the utterance is sent, cancelling is *Stop*: the reply is cut
        // and the shell is idle (§28.6 *Stopping a reply*).
        m.handle(Event::Summoned);
        m.handle(Event::HotkeyUp);
        assert_eq!(m.handle(Event::Cancelled), Action::StopReply);
        assert_eq!(m.state(), State::Idle);
    }

    #[test]
    fn the_hotkey_stops_a_reply_and_its_release_is_ignored() {
        // Thinking or speaking, the press stops it — it never starts a second
        // turn over the first, which would be barge-in (§16).
        for speaking in [false, true] {
            let mut m = Machine::new(&on());
            m.handle(Event::HotkeyDown);
            m.handle(Event::HotkeyUp);
            if speaking {
                m.handle(Event::ReplyStarted);
                assert_eq!(m.state(), State::Speaking);
            } else {
                assert_eq!(m.state(), State::Uploading);
            }
            assert_eq!(m.handle(Event::HotkeyDown), Action::StopReply);
            assert_eq!(m.state(), State::Idle);
            // The key-up of that same press arrives in idle: nothing to send.
            assert_eq!(m.handle(Event::HotkeyUp), Action::Ignore);
            assert_eq!(m.state(), State::Idle);
            // And the worker of the stopped reply cannot drag it back.
            assert_eq!(m.handle(Event::ReplyStarted), Action::Ignore);
            assert_eq!(m.state(), State::Idle);
        }
    }

    fn woken() -> VoiceSettings {
        VoiceSettings {
            enabled: true,
            wake_word: true,
            ..Default::default()
        }
    }

    #[test]
    fn a_summons_mid_reply_does_not_stop_it() {
        // *Talk to it* reads *Stop* then, and that is the click that stops;
        // the summons itself starts nothing over a reply.
        for speaking in [false, true] {
            let mut m = Machine::new(&woken());
            m.handle(Event::HotkeyDown);
            m.handle(Event::HotkeyUp);
            if speaking {
                m.handle(Event::ReplyStarted);
            }
            let before = m.state();
            assert_eq!(m.handle(Event::Summoned), Action::Ignore);
            assert_eq!(m.state(), before);
        }
    }

    #[test]
    fn the_name_mid_reply_stops_it_and_listens() {
        // §28.6 *Saying the name interrupts*: thinking or speaking, the wake
        // word stops the reply and starts an end-pointed turn, in one step.
        for speaking in [false, true] {
            let voice = Voice::default();
            let settings = woken();
            let old = voice
                .transition(&settings, Event::HotkeyDown, None, None)
                .unwrap()
                .id;
            voice.transition(&settings, Event::HotkeyUp, None, None);
            if speaking {
                voice
                    .transition(&settings, Event::ReplyStarted, Some(old), None)
                    .unwrap();
                assert_eq!(voice.state(), State::Speaking);
            }
            let stop = voice.turn.lock().unwrap().stop.clone();
            let cut = voice
                .transition(&settings, Event::WakeWord, None, None)
                .unwrap();
            assert_eq!(cut.action, Action::StopAndListen);
            assert!(cut.moved);
            assert!(cut.end_pointed, "the new turn end-points, as any wake word");
            assert!(
                stop.load(Ordering::Acquire),
                "the old reply's sink sees the stop"
            );
            assert_ne!(cut.id, old, "the new turn is the current one");
            assert!(
                !voice.turn.lock().unwrap().stop.load(Ordering::Acquire),
                "and its own reply is not born stopped"
            );
            assert_eq!(voice.state(), State::Listening);
        }
    }

    #[test]
    fn the_old_turn_cannot_act_after_the_name_cut_it() {
        // Its worker's Finished, ReplyStarted and follow-up window all speak
        // for a retired id: nothing moves, and the new turn keeps listening.
        let voice = Voice::default();
        let settings = woken();
        let old = voice
            .transition(&settings, Event::HotkeyDown, None, None)
            .unwrap()
            .id;
        voice.transition(&settings, Event::HotkeyUp, None, None);
        voice
            .transition(&settings, Event::ReplyStarted, Some(old), None)
            .unwrap();
        let new = voice
            .transition(&settings, Event::WakeWord, None, None)
            .unwrap()
            .id;
        assert!(voice
            .transition(&settings, Event::Finished, Some(old), None)
            .is_none());
        assert!(voice
            .transition(&settings, Event::ReplyStarted, Some(old), None)
            .is_none());
        assert!(!voice.open_follow_up(old, crate::wake::FollowUp::opening_now()));
        assert!(voice.follow_up.lock().unwrap().is_none());
        assert_eq!(voice.state(), State::Listening);
        assert_eq!(voice.turn.lock().unwrap().id, new);
        // The new turn ends the way any end-pointed one does.
        let sent = voice
            .transition(&settings, Event::HotkeyUp, Some(new), None)
            .unwrap();
        assert_eq!(sent.action, Action::SendUtterance);
    }

    #[test]
    fn the_name_mid_reply_is_ignored_where_the_wake_word_is() {
        // Quiet mode, the wake word off, voice off: the reply plays on.
        let refusing = [
            VoiceSettings {
                quiet: true,
                ..woken()
            },
            VoiceSettings {
                wake_word: false,
                ..woken()
            },
        ];
        for settings in refusing {
            let mut m = Machine::new(&settings);
            m.handle(Event::HotkeyDown);
            m.handle(Event::HotkeyUp);
            m.handle(Event::ReplyStarted);
            assert_eq!(m.handle(Event::WakeWord), Action::Ignore);
            assert_eq!(m.state(), State::Speaking);
        }
        let mut off = Machine::new(&woken());
        off.handle(Event::HotkeyDown);
        off.handle(Event::HotkeyUp);
        off.enabled = false;
        assert_eq!(off.handle(Event::WakeWord), Action::Ignore);
        assert_eq!(off.state(), State::Uploading);
    }

    #[test]
    fn a_press_mid_reply_still_only_stops() {
        // With the wake word on, the hotkey is still *stop*, never *stop and
        // listen*: only the name starts a turn over a reply.
        let mut turn = Turn::<u32>::default();
        let mut m = Machine::new(&woken());
        apply(&mut turn, &mut m, Event::HotkeyDown, None, None);
        apply(&mut turn, &mut m, Event::HotkeyUp, None, None);
        apply(&mut turn, &mut m, Event::ReplyStarted, None, None);
        let stopped = apply(&mut turn, &mut m, Event::HotkeyDown, None, None).unwrap();
        assert_eq!(stopped.action, Action::StopReply);
        assert_eq!(m.state(), State::Idle);
    }

    #[test]
    fn the_machine_remembers_which_trigger_started_listening() {
        let mut held = Machine::new(&on());
        held.handle(Event::HotkeyDown);
        assert!(!held.end_pointed());
        let mut summoned = Machine::new(&on());
        summoned.handle(Event::Summoned);
        assert!(summoned.end_pointed());
        let mut woken = Machine::new(&VoiceSettings {
            enabled: true,
            wake_word: true,
            ..Default::default()
        });
        woken.handle(Event::WakeWord);
        assert!(woken.end_pointed());
        // And a held turn after an end-pointed one is held again.
        woken.handle(Event::Cancelled);
        woken.handle(Event::HotkeyDown);
        assert!(!woken.end_pointed());
    }

    /// A turn listening with claim `lease`, as `apply` would leave it.
    fn listening(lease: u32) -> (Turn<u32>, Machine, u64) {
        let mut turn = Turn::<u32>::default();
        let mut m = Machine::new(&on());
        let started = apply(&mut turn, &mut m, Event::Summoned, None, None).unwrap();
        assert_eq!(started.action, Action::StartListening);
        turn.lease = Some(lease); // the open landed
        (turn, m, started.id)
    }

    #[test]
    fn a_start_is_a_new_turn_and_a_send_takes_its_claim() {
        let (mut turn, mut m, id) = listening(7);
        assert_eq!(id, 1);
        let sent = apply(&mut turn, &mut m, Event::HotkeyUp, None, None).unwrap();
        assert_eq!(sent.action, Action::SendUtterance);
        assert_eq!(sent.send, Some(7));
        assert_eq!(sent.id, id, "sending is the same turn");
        assert!(turn.lease.is_none());
    }

    #[test]
    fn a_key_up_before_the_open_lands_is_held_not_lost() {
        let mut turn = Turn::<u32>::default();
        let mut m = Machine::new(&on());
        apply(&mut turn, &mut m, Event::HotkeyDown, None, None);
        let up = apply(&mut turn, &mut m, Event::HotkeyUp, None, None).unwrap();
        assert_eq!(up.send, None);
        assert!(turn.release_pending, "the open sends when it lands");
    }

    #[test]
    fn a_stopped_reply_cannot_finish_or_follow_up() {
        // Scenario A: the reply ends just as the press stops it. The stop
        // retires the turn in the same step, so the worker's Finished finds
        // a different turn and moves nothing — and cannot open a window.
        let voice = Voice::default();
        let on = on();
        let start = voice
            .transition(&on, Event::HotkeyDown, None, None)
            .unwrap();
        voice.transition(&on, Event::HotkeyUp, None, None).unwrap();
        let worker = start.id;
        let stop = voice.turn.lock().unwrap().stop.clone();
        let stopped = voice
            .transition(&on, Event::HotkeyDown, None, None)
            .unwrap();
        assert_eq!(stopped.action, Action::StopReply);
        assert!(stop.load(Ordering::Acquire), "the sink sees the stop");
        assert_ne!(stopped.id, worker);
        assert!(voice
            .transition(&on, Event::Finished, Some(worker), None)
            .is_none());
        assert!(voice
            .transition(&on, Event::ReplyStarted, Some(worker), None)
            .is_none());
        assert!(!voice.open_follow_up(worker, crate::wake::FollowUp::opening_now()));
        assert!(voice.follow_up.lock().unwrap().is_none());
        assert_eq!(voice.state(), State::Idle);
    }

    #[test]
    fn a_reply_finished_before_the_next_press_still_yields_to_it() {
        // The other order: Finished lands first, then a press starts a new
        // turn before the worker opens its window. The window is refused,
        // and a window already open is closed by the start.
        let voice = Voice::default();
        let on = on();
        let first = voice
            .transition(&on, Event::HotkeyDown, None, None)
            .unwrap()
            .id;
        voice.transition(&on, Event::HotkeyUp, None, None);
        let done = voice
            .transition(&on, Event::Finished, Some(first), None)
            .unwrap();
        assert!(done.moved);
        assert!(voice.open_follow_up(first, crate::wake::FollowUp::opening_now()));
        let next = voice
            .transition(&on, Event::HotkeyDown, None, None)
            .unwrap();
        assert_eq!(next.action, Action::StartListening);
        assert!(
            voice.follow_up.lock().unwrap().is_none(),
            "the start closed it"
        );
        assert!(!voice.open_follow_up(first, crate::wake::FollowUp::opening_now()));
    }

    #[test]
    fn finishing_twice_says_the_second_one_moved_nothing() {
        let (mut turn, mut m, id) = listening(7);
        apply(&mut turn, &mut m, Event::HotkeyUp, None, None);
        let first = apply(&mut turn, &mut m, Event::Finished, Some(id), None).unwrap();
        assert!(first.moved);
        let again = apply(&mut turn, &mut m, Event::Finished, Some(id), None).unwrap();
        assert!(!again.moved);
    }

    #[test]
    fn no_speech_does_not_finish_a_turn_a_click_already_sent() {
        // Scenario B: *done* took the claim; the end-pointer's NoSpeech lands
        // after. Finishing then would idle a machine whose upload is running
        // and could no longer be stopped.
        let (mut turn, mut m, id) = listening(7);
        apply(&mut turn, &mut m, Event::HotkeyUp, None, None);
        assert_eq!(abandon(&mut turn, &mut m, id), None);
        assert_eq!(m.state(), State::Uploading);
        // While the claim is still there, it is taken and the turn finished.
        let (mut turn, mut m, id) = listening(9);
        assert_eq!(abandon(&mut turn, &mut m, id), Some(9));
        assert_eq!(m.state(), State::Idle);
        // And never for another turn.
        let (mut turn, mut m, id) = listening(9);
        assert_eq!(abandon(&mut turn, &mut m, id + 1), None);
        assert_eq!(turn.lease, Some(9));
    }

    #[test]
    fn switching_voice_off_releases_the_claim_and_sends_nothing_later() {
        // §28.6 *Switching voice off ends the turn in flight*: audio heard
        // while voice was on is never sent after it was switched off.
        let (mut turn, mut m, _) = listening(7);
        m.enabled = false;
        let ended = apply(&mut turn, &mut m, Event::Cancelled, None, None).unwrap();
        assert_eq!(ended.action, Action::Discard);
        assert_eq!(ended.released, vec![7], "the claim is let go");
        assert!(turn.lease.is_none());
        // Nothing starts while off, and a late key-up has nothing to send.
        let down = apply(&mut turn, &mut m, Event::HotkeyDown, None, None).unwrap();
        assert_eq!(down.action, Action::Ignore);
        let up = apply(&mut turn, &mut m, Event::HotkeyUp, None, None).unwrap();
        assert_eq!(up.action, Action::Ignore);
        assert_eq!(up.send, None);
        assert_eq!(
            apply(&mut turn, &mut m, Event::Summoned, None, None)
                .unwrap()
                .action,
            Action::Ignore
        );
        // A reply in flight is stopped by the same switch.
        let (mut turn, mut m, _) = listening(7);
        apply(&mut turn, &mut m, Event::HotkeyUp, None, None);
        m.enabled = false;
        let stop = turn.stop.clone();
        let ended = apply(&mut turn, &mut m, Event::Cancelled, None, None).unwrap();
        assert_eq!(ended.action, Action::StopReply);
        assert!(stop.load(Ordering::Acquire));
    }

    #[test]
    fn switching_off_retires_the_turn_even_from_idle() {
        // A reply that just finished: its worker is about to open the
        // follow-up window. Voice off retires that turn, so it cannot.
        let voice = Voice::default();
        let on = on();
        let id = voice
            .transition(&on, Event::HotkeyDown, None, None)
            .unwrap()
            .id;
        voice.transition(&on, Event::HotkeyUp, None, None);
        voice.transition(&on, Event::Finished, Some(id), None);
        assert_eq!(voice.state(), State::Idle);
        let off = voice.switch_off(&on);
        assert_eq!(off.action, Action::Ignore);
        assert_ne!(off.id, id, "retired from idle too");
        assert!(!voice.open_follow_up(id, crate::wake::FollowUp::opening_now()));
        assert!(voice
            .transition(&on, Event::Finished, Some(id), None)
            .is_none());
        // And a window already open closes with the switch.
        let voice = Voice::default();
        let id = voice
            .transition(&on, Event::HotkeyDown, None, None)
            .unwrap()
            .id;
        voice.transition(&on, Event::HotkeyUp, None, None);
        voice.transition(&on, Event::Finished, Some(id), None);
        assert!(voice.open_follow_up(id, crate::wake::FollowUp::opening_now()));
        voice.switch_off(&on);
        assert!(voice.follow_up.lock().unwrap().is_none());
    }

    #[test]
    fn switching_off_stops_an_upload_before_it_posts() {
        // Uploading: the stop flag the reply reads before posting is set.
        let (mut turn, mut m, _) = listening(7);
        apply(&mut turn, &mut m, Event::HotkeyUp, None, None);
        assert_eq!(m.state(), State::Uploading);
        let stop = turn.stop.clone();
        let off = switch_off(&mut turn, &mut m);
        assert_eq!(off.action, Action::StopReply);
        assert!(stop.load(Ordering::Acquire));
        assert!(!m.enabled);
    }

    #[test]
    fn no_follow_up_opens_with_voice_off_even_for_the_current_turn() {
        // The second line of defence: the id still matches, voice does not.
        let voice = Voice::default();
        let on = on();
        let id = voice
            .transition(&on, Event::HotkeyDown, None, None)
            .unwrap()
            .id;
        voice.transition(&on, Event::Cancelled, None, None);
        let current = voice.turn.lock().unwrap().id;
        assert_ne!(current, id);
        voice.machine.lock().unwrap().as_mut().unwrap().enabled = false;
        assert!(!voice.open_follow_up(current, crate::wake::FollowUp::opening_now()));
    }

    #[test]
    fn a_follow_up_claim_is_adopted_by_its_start_or_handed_back() {
        let mut turn = Turn::<u32>::default();
        let mut m = Machine::new(&VoiceSettings {
            enabled: true,
            wake_word: true,
            ..Default::default()
        });
        let started = apply(&mut turn, &mut m, Event::WakeWord, Some(0), Some(5)).unwrap();
        assert_eq!(started.action, Action::StartListening);
        assert_eq!(turn.lease, Some(5));
        assert!(started.released.is_empty());
        // Refused (already listening): the claim comes back to be dropped.
        let refused = apply(&mut turn, &mut m, Event::WakeWord, None, Some(6)).unwrap();
        assert_eq!(refused.action, Action::Ignore);
        assert_eq!(refused.released, vec![6]);
    }

    #[test]
    fn the_hint_follows_the_click_table() {
        // §28.6 *The overlay can be clicked*.
        assert_eq!(hint(Phase::Listening, true), Some(Hint::Done));
        assert_eq!(
            hint(Phase::Listening, false),
            None,
            "a held key has no hint"
        );
        assert_eq!(hint(Phase::Thinking, false), Some(Hint::Stop));
        assert_eq!(hint(Phase::Speaking, true), Some(Hint::Stop));
        assert_eq!(hint(Phase::Followup, true), Some(Hint::Open));
        assert_eq!(hint(Phase::Idle, false), Some(Hint::Open));
    }

    #[test]
    fn the_overlay_contract_serialises_as_the_page_reads_it() {
        assert_eq!(serde_json::to_value(Phase::Followup).unwrap(), "followup");
        assert_eq!(serde_json::to_value(Phase::Thinking).unwrap(), "thinking");
        assert_eq!(serde_json::to_value(Hint::Done).unwrap(), "done");
        assert_eq!(serde_json::to_value(Hint::Open).unwrap(), "open");
    }

    fn area(x: f64, y: f64, width: f64, height: f64) -> crate::quicknote::Rect {
        crate::quicknote::Rect {
            x,
            y,
            width,
            height,
        }
    }

    #[test]
    fn the_overlay_sits_bottom_centre_and_48_px_up() {
        // A 1920×1040 work area (a 40 px panel at the bottom) at 1×.
        let p = overlay_position(area(0.0, 0.0, 1920.0, 1040.0), 1.0, OVERLAY_SIZE);
        assert_eq!(p.x, (1920.0 - 420.0) / 2.0);
        assert_eq!(p.y, 1040.0 - 112.0 - 48.0);
        // A second monitor to the right, at 2×: physical arithmetic throughout.
        let p = overlay_position(area(1920.0, 0.0, 3840.0, 2160.0), 2.0, OVERLAY_SIZE);
        assert_eq!(p.x, 1920.0 + (3840.0 - 840.0) / 2.0);
        assert_eq!(p.y, 2160.0 - 224.0 - 96.0);
    }

    #[test]
    fn the_overlay_never_leaves_the_work_area() {
        // A work area shorter than the window plus its lift: pinned to the
        // top edge rather than pushed above it.
        let p = overlay_position(area(0.0, 100.0, 1000.0, 120.0), 1.0, OVERLAY_SIZE);
        assert!(p.y >= 100.0, "{p:?}");
        // Narrower than the window: pinned to the left edge.
        let p = overlay_position(area(50.0, 0.0, 300.0, 800.0), 1.0, OVERLAY_SIZE);
        assert_eq!(p.x, 50.0);
    }

    #[test]
    fn a_stray_edge_is_a_no_op_rather_than_a_state() {
        // The shortcut plugin fires on both edges and the app may start with
        // the key already held.
        let mut m = Machine::new(&on());
        assert_eq!(m.handle(Event::HotkeyUp), Action::Ignore);
        assert_eq!(m.state(), State::Idle);
        m.handle(Event::HotkeyDown);
        // A second press while already listening changes nothing.
        assert_eq!(m.handle(Event::HotkeyDown), Action::Ignore);
        assert_eq!(m.state(), State::Listening);
    }

    #[test]
    fn quiet_mode_arriving_mid_turn_does_not_cancel_the_turn() {
        let mut m = Machine::new(&on());
        m.handle(Event::HotkeyDown);
        m.set_quiet(true);
        // The user asked for this one; quiet silences what comes next.
        assert_eq!(m.handle(Event::HotkeyUp), Action::SendUtterance);
    }

    #[test]
    fn the_icon_says_quiet_over_everything_else() {
        assert_eq!(State::Idle.icon(false), "idle");
        assert_eq!(State::Listening.icon(false), "listening");
        assert_eq!(State::Uploading.icon(false), "thinking");
        assert_eq!(State::Speaking.icon(false), "speaking");
        assert_eq!(State::Listening.icon(true), "quiet");
    }

    #[test]
    fn the_reply_splitter_plays_one_header_as_many_buffers() {
        // The service sends one WAV with an unknown length and appends samples
        // sentence by sentence (§33.2); rodio wants complete buffers.
        let first = audio::wav(&[100i16; 400], 22_050);
        let mut streamed = first.clone();
        streamed[4..8].copy_from_slice(&0xffff_ffffu32.to_le_bytes());
        streamed[40..44].copy_from_slice(&0xffff_ffffu32.to_le_bytes());

        let mut assembler = ReplyAudio::default();
        // Header split across two reads, as a socket would deliver it.
        assert!(assembler.push(&streamed[..20]).is_none());
        let piece = assembler
            .push(&streamed[20..])
            .expect("samples after the header");
        let info = audio::read_wav_header(&piece).expect("each piece is a WAV");
        assert_eq!(info.sample_rate, 22_050);
        assert_eq!(info.data_bytes, 800);

        // A second sentence arrives as bare samples — no second header.
        let more = assembler.push(&[0u8; 200]).expect("a second piece");
        assert_eq!(read_len(&more), 200);
        assert!(assembler.flush().is_none());
    }

    #[test]
    fn the_reply_splitter_holds_a_half_sample_back() {
        // An odd byte is the first half of a sample still in flight; playing it
        // is a click.
        let streamed = audio::wav(&[1i16; 2], 22_050);
        let mut assembler = ReplyAudio::default();
        assembler.push(&streamed).expect("the first samples");
        assert!(
            assembler.push(&[0x01]).is_none(),
            "half a sample is not audio"
        );
        let piece = assembler
            .push(&[0x02])
            .expect("the other half completes it");
        assert_eq!(read_len(&piece), 2);
    }

    fn read_len(wav: &[u8]) -> usize {
        audio::read_wav_header(wav).expect("a WAV").data_bytes
    }

    #[test]
    fn decodes_the_transcript_header() {
        assert_eq!(
            decode_rfc8187("UTF-8''Hei%2C%20hva%20skjer%3F"),
            "Hei, hva skjer?"
        );
        // Norwegian, which is the whole reason the header is encoded at all.
        assert_eq!(decode_rfc8187("UTF-8''Sl%C3%A5%20p%C3%A5"), "Slå på");
        assert_eq!(decode_rfc8187("plain"), "plain");
    }

    #[test]
    fn nothing_heard_says_nothing() {
        // A `422` gets a soft tone and no overlay text (§28.6) — the shell must
        // not put "unprocessable entity" in front of somebody.
        assert_eq!(explain(422, r#"{"error":"nothing_heard"}"#), "");
        assert!(explain(503, "{}").contains("speech endpoint"));
        assert!(explain(401, "{}").contains("token"));
        assert_eq!(
            explain(500, r#"{"message":"the transcriber fell over"}"#),
            "the transcriber fell over"
        );
    }
}
