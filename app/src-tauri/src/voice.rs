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
    /// A *Talk to it* session is open (§28.6 *"Talk to it" opens a voice
    /// session*): the conversation outlives its turns, and only an ending —
    /// `end_session`, `switch_off`, quiet arriving — closes it. Here rather
    /// than in the caller so that the step which ends it is the step that
    /// retires the turn, under the same two locks.
    session: bool,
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
            session: false,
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

    /// Is a *Talk to it* session open?
    pub fn in_session(&self) -> bool {
        self.session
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
            // in on an install that never enrolled a wake word. And it opens
            // a session, or continues the one it is part of: the person who
            // reached for the tray meant a conversation, not one question
            // (§28.6 *"Talk to it" opens a voice session*).
            (State::Idle, Event::Summoned) => {
                self.state = State::Listening;
                self.end_pointed = true;
                self.session = true;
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
    /// The status the service refused with, when it refused (App. E).
    pub status: Option<u16>,
}

/// The overlay's event name — the window shows what was heard and hides itself.
pub const UTTERANCE_EVENT: &str = "voice://utterance";
/// Emitted whenever the state changes, so the tray icon and the overlay agree.
pub const STATE_EVENT: &str = "voice://state";
/// The microphone hearing, `{level}` in 0..1 (§28.6), while `listening` and
/// `followup` only.
pub const LEVEL_EVENT: &str = "voice://level";
/// App. A `voice_level_hz`: `voice://level` emits per second while listening,
/// and `voice://playhead` per second while speaking.
pub const LEVEL_HZ: u32 = 15;

/// App. A `voice_session_idle_s`: a *Talk to it* session with no speech for
/// this long ends itself (§28.6) — long enough to think between questions,
/// short enough that a session somebody walked away from does not keep the
/// microphone all afternoon.
pub const SESSION_IDLE_S: u32 = 120;

/// Has a session been silent long enough to end (§28.6)? `since` is when it
/// last heard anything or last began listening between questions. Instants
/// in, so the rule is tested without waiting two minutes.
pub fn session_idle(since: std::time::Instant, now: std::time::Instant) -> bool {
    now.saturating_duration_since(since) >= std::time::Duration::from_secs(SESSION_IDLE_S as u64)
}

/// How a turn ended short of a reply, as far as a session is concerned
/// (§28.6, the session's endings).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Shortfall {
    /// The service heard it and said so — `nothing_heard`, a 4xx or 5xx with
    /// a body, a reply with no audio. A session listens again.
    Answered,
    /// Nowhere to send, a service that could not be reached, a microphone
    /// that will not open: the next question would fail the same way, so a
    /// session ends with the problem on the card rather than looping on it.
    Unanswerable,
}

impl Shortfall {
    /// What one utterance's outcome was. A request nothing answered is
    /// unanswerable, and so are the two answers that will be the same for the
    /// next question: a refused token (401) and no speech endpoint (503) —
    /// asking again in a session would only be refused again (§28.6).
    pub fn of(outcome: &Utterance) -> Self {
        if outcome.unreachable || matches!(outcome.status, Some(401) | Some(503)) {
            Shortfall::Unanswerable
        } else {
            Shortfall::Answered
        }
    }

    /// Does a session survive a turn that ended this way?
    pub fn session_continues(self) -> bool {
        self == Shortfall::Answered
    }
}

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
    /// End the voice session: listening between questions, the card is the
    /// way out that is not waiting two minutes (§28.6).
    End,
}

/// §28.6's click table, as a function. A held key has its own way to finish —
/// letting go — so a click there would be a second, competing one: no hint,
/// no effect. Between a session's questions the click ends the session
/// rather than opening the window: *open* there would leave a microphone
/// listening behind a hidden card.
pub fn hint(phase: Phase, end_pointed: bool, session: bool) -> Option<Hint> {
    match phase {
        Phase::Listening if end_pointed => Some(Hint::Done),
        Phase::Listening => None,
        Phase::Thinking | Phase::Speaking => Some(Hint::Stop),
        Phase::Followup if session => Some(Hint::End),
        Phase::Followup | Phase::Idle => Some(Hint::Open),
    }
}

/// How long the overlay's bottom bar drains (§28.6): the follow-up window's
/// eight seconds, or a session's idle limit between questions; nothing
/// outside `followup`.
pub fn followup_s(phase: Phase, session: bool) -> Option<u32> {
    match phase {
        Phase::Followup if session => Some(SESSION_IDLE_S),
        Phase::Followup => Some(crate::wake::FOLLOWUP_S),
        _ => None,
    }
}

/// The overlay's size in logical pixels (§28.6 *The overlay's shape*).
pub const OVERLAY_SIZE: (f64, f64) = (420.0, 168.0);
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
    /// Told the conversation the response belongs to, from its head
    /// (`X-Turminder-Conversation`): the one whose `voice.said` frames are
    /// this turn's (§28.6 *The card shows what is said*).
    pub conversation: &'a mut dyn FnMut(&str),
    /// Every piece handed to the speaker is counted here, in the same breath
    /// as it is queued, so the playhead can be read off the speaker's own
    /// progress rather than a wall clock.
    pub clock: &'a Mutex<Playhead>,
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
        conversation,
        clock,
    } = hooks;
    let mut result = Utterance {
        transcript: None,
        conversation_id: None,
        problem: None,
        spoken_bytes: 0,
        unreachable: false,
        status: None,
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
                if queue_counted(speaker, clock, &piece) && !announced {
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
            if let Some(id) = r.header("x-turminder-conversation") {
                conversation(id);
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
        result.status = Some(response.status);
        return result;
    }
    if !stop.load(Ordering::Acquire) {
        if let (Some(speaker), Some(tail)) = (speaker.as_ref(), assembler.flush()) {
            if queue_counted(speaker, clock, &tail) && !announced {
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

/// Queue one piece and count it on the playhead, under the clock's lock: a
/// tick reading the speaker between the two would find a piece the clock
/// has never heard of, and put the reply's words a sentence behind.
fn queue_counted(speaker: &Speaker, clock: &Mutex<Playhead>, piece: &[u8]) -> bool {
    let mut clock = clock.lock().expect("playhead poisoned");
    let queued = speaker.play_wav(piece).is_ok();
    if queued {
        clock.queued(wav_ms(piece));
    }
    queued
}

/// How long a WAV runs, in ms, from its header and the samples present.
pub fn wav_ms(bytes: &[u8]) -> f64 {
    match audio::read_wav_header(bytes) {
        Some(info) if info.channels > 0 && info.sample_rate > 0 && info.bits_per_sample > 0 => {
            let frame = info.channels as usize * (info.bits_per_sample as usize / 8);
            (info.data_bytes / frame.max(1)) as f64 * 1000.0 / info.sample_rate as f64
        }
        _ => 0.0,
    }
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
        Some(audio::wav_of(&samples, info.sample_rate, info.channels))
    }
}

/* ── What is said, on the card (§28.6 *The card shows what is said*) ───── */

/// A `voice.said` frame's payload, forwarded to the overlay unchanged.
pub const SAID_EVENT: &str = "voice://said";
/// `{ms}`: how far into the reply's audio the speaker has played.
pub const PLAYHEAD_EVENT: &str = "voice://playhead";
/// Frames held while the response's head has not yet named its conversation.
/// The head is flushed before the first sentence is synthesised (§33.2), so
/// this is a race of two sockets rather than a backlog; a handful covers it.
const EARLY_SAID: usize = 16;

/// When word `i` of a sentence's `n` lights, in ms into the reply (§28.6):
/// sentence timing is exact, word timing within it is interpolated. The
/// page draws by the same formula (`overlay.html`, `litAt`).
pub fn word_lit_at(audio_offset_ms: f64, audio_ms: f64, i: usize, n: usize) -> f64 {
    if n == 0 {
        return audio_offset_ms;
    }
    audio_offset_ms + audio_ms * i as f64 / n as f64
}

/// Which `voice.said` frames reach the card (§28.6): those of the turn in
/// flight, for the conversation its response named — any other is somebody
/// else's words. A turn's route is made when it sends; a frame that beats
/// the response's head is held until the head says whose it is.
#[derive(Debug)]
pub struct SaidRoute {
    turn: u64,
    conversation: Option<String>,
    early: Vec<serde_json::Value>,
}

impl SaidRoute {
    pub fn new(turn: u64) -> Self {
        Self {
            turn,
            conversation: None,
            early: Vec::new(),
        }
    }

    pub fn turn(&self) -> u64 {
        self.turn
    }

    /// A frame's payload arrived while `current` is the turn in flight.
    /// Returns what to forward now — nothing for a stale route, a malformed
    /// payload or another conversation.
    pub fn offer(&mut self, current: u64, payload: serde_json::Value) -> Vec<serde_json::Value> {
        if self.turn != current || !well_formed(&payload) {
            return Vec::new();
        }
        match &self.conversation {
            None => {
                if self.early.len() < EARLY_SAID {
                    self.early.push(payload);
                }
                Vec::new()
            }
            Some(mine) if said_conversation(&payload) == Some(mine.as_str()) => vec![payload],
            Some(_) => Vec::new(),
        }
    }

    /// The response's head named the conversation: what was held for it is
    /// forwarded now, and the rest dropped.
    pub fn named(&mut self, conversation: &str) -> Vec<serde_json::Value> {
        self.conversation = Some(conversation.to_string());
        std::mem::take(&mut self.early)
            .into_iter()
            .filter(|p| said_conversation(p) == Some(conversation))
            .collect()
    }
}

fn said_conversation(payload: &serde_json::Value) -> Option<&str> {
    payload
        .get("conversation_id")
        .and_then(serde_json::Value::as_str)
}

/// The fields the card reads (App. D.2): a frame without them would draw
/// nothing or draw it nowhere, so it is not forwarded.
fn well_formed(payload: &serde_json::Value) -> bool {
    said_conversation(payload).is_some()
        && payload
            .get("text")
            .is_some_and(serde_json::Value::is_string)
        && payload
            .get("audio_offset_ms")
            .is_some_and(serde_json::Value::is_number)
        && payload
            .get("audio_ms")
            .is_some_and(serde_json::Value::is_number)
}

/// The speaker's played position in the reply (§28.6), from what rodio
/// reports: how many queued pieces are unfinished, and how far into the one
/// playing now. The pieces before it are summed from their own lengths —
/// never wall time, so a stall in the stream holds the words back with the
/// voice instead of running them ahead of it.
#[derive(Debug, Default)]
pub struct Playhead {
    /// Each queued piece's length, in ms, in queue order.
    pieces: Vec<f64>,
    /// What was last reported: the playhead never moves backwards.
    last: f64,
}

/// How close to a finished piece's end a position must be to be that end
/// still standing: rodio refreshes the position every 5 ms of samples.
const STALE_MS: f64 = 6.0;

impl Playhead {
    pub fn queued(&mut self, ms: f64) {
        self.pieces.push(ms.max(0.0));
    }

    /// Everything queued, in ms — where the playhead ends when the reply has
    /// played out.
    pub fn total_ms(&self) -> f64 {
        self.pieces.iter().sum()
    }

    /// The playhead, from the speaker's `progress()`.
    ///
    /// rodio leaves a finished piece's last position in place until the next
    /// piece plays its first sample — across a stall, or a queue that drained
    /// and refilled between two readings, however short. So a position at
    /// the previous piece's end is that end, not progress into this one; a
    /// genuine reading that happens to land there only holds the playhead for
    /// one tick, where the stale one would have run it a sentence ahead.
    pub fn at(&mut self, unfinished: usize, position: std::time::Duration) -> f64 {
        let finished = self.pieces.len().saturating_sub(unfinished);
        let base: f64 = self.pieces[..finished].iter().sum();
        let position = position.as_secs_f64() * 1000.0;
        let ended = finished
            .checked_sub(1)
            .map(|i| self.pieces[i])
            .is_some_and(|end| position >= end - STALE_MS && position <= end + 0.5);
        let into = if unfinished == 0 || ended {
            0.0
        } else {
            position
        };
        // Clamped to the piece playing: a position is only ever into it.
        let current = self.pieces.get(finished).copied().unwrap_or(0.0);
        let now = (base + into.min(current)).max(self.last);
        self.last = now;
        now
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
    /// Whether a *Talk to it* session is still open after it: a stopped or
    /// discarded turn inside one goes back to listening between questions
    /// rather than to idle (§28.6).
    pub session: bool,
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
        session: machine.in_session(),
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
///
/// A session goes with it: voice off is an ending (§28.6).
pub fn switch_off<L>(turn: &mut Turn<L>, machine: &mut Machine) -> Transition<L> {
    machine.enabled = false;
    machine.session = false;
    retire(turn, machine)
}

/// End the *Talk to it* session (§28.6), in the shape of `switch_off` and for
/// the same reason: `Cancelled` discards a listening turn or stops a reply,
/// and the turn is retired **even from idle** — between questions the
/// session's listener speaks for the last turn's id, and once that id is
/// gone it can open no window, start no turn and show no card. `guard` is
/// the turn an ending worker speaks for (the idle limit); a person ending it
/// passes `None`. `None` back means there was no session to end, or the
/// guard was stale — and nothing moved.
pub fn end_session<L>(
    turn: &mut Turn<L>,
    machine: &mut Machine,
    guard: Option<u64>,
) -> Option<Transition<L>> {
    if !machine.session || guard.is_some_and(|id| id != turn.id) {
        return None;
    }
    machine.session = false;
    Some(retire(turn, machine))
}

/// `Cancelled`, and the turn retired even when that moved nothing.
fn retire<L>(turn: &mut Turn<L>, machine: &mut Machine) -> Transition<L> {
    let mut done = apply(turn, machine, Event::Cancelled, None, None)
        .expect("an unguarded transition always applies");
    if done.action == Action::Ignore {
        done.released.extend(turn.next(None));
        done.id = turn.id;
    }
    done
}

/// Settings changed (`sync_settings`), on a pure turn and machine: the flags
/// copied, and quiet mode **arriving** ends a session (§28.6) in the same
/// step. Arriving, not being on: a session can be summoned from quiet mode,
/// and toggling the wake word inside one must not end it.
pub fn settle<L>(
    turn: &mut Turn<L>,
    machine: &mut Machine,
    settings: &VoiceSettings,
) -> Option<Transition<L>> {
    let quiet_arrived = settings.quiet && !machine.quiet;
    machine.quiet = settings.quiet;
    machine.wake_word = settings.wake_word;
    machine.enabled = settings.enabled;
    if quiet_arrived {
        end_session(turn, machine, None)
    } else {
        None
    }
}

/// `NoSpeech` for turn `id` (§28.6): the claim taken and the turn finished,
/// in one step — and only if the claim is still there. A click on *done*
/// may have taken it a moment earlier, and finishing that turn would leave
/// its upload running behind an idle machine that can no longer stop it.
///
/// The flag says whether a session is still open, read in the same step:
/// inside one, `NoSpeech` is not an ending, and the claim goes on listening
/// between questions instead of being dropped (§28.6).
pub fn abandon<L>(turn: &mut Turn<L>, machine: &mut Machine, id: u64) -> Option<(L, bool)> {
    if turn.id != id {
        return None;
    }
    let lease = turn.lease.take()?;
    machine.handle(Event::Finished);
    Some((lease, machine.in_session()))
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
    /// After a reply, speech starts a new turn without the wake word (§28.6)
    /// — for eight seconds after a wake-word reply, and between every
    /// question of a *Talk to it* session. Open is busy: a spoken delivery
    /// waits for it to close.
    pub follow_up: Mutex<Option<crate::wake::FollowUp>>,
    /// Deliveries waiting to be read aloud (§33.3).
    pub spoken: SpokenQueue,
    /// Whose `voice.said` frames the card shows: the last turn that sent.
    pub said: Mutex<Option<SaidRoute>>,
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

    /// `end_session`, on the live turn and machine; the window the session
    /// was listening in closes in the same step.
    pub fn end_session(
        &self,
        settings: &VoiceSettings,
        guard: Option<u64>,
    ) -> Option<Transition<audio::Lease>> {
        let mut turn = self.turn.lock().expect("turn poisoned");
        let mut slot = self.machine.lock().expect("voice machine poisoned");
        let machine = slot.get_or_insert_with(|| Machine::new(settings));
        let done = end_session(&mut turn, machine, guard)?;
        self.follow_up.lock().expect("follow-up poisoned").take();
        Some(done)
    }

    /// `abandon`, on the live turn and machine.
    pub fn abandon(&self, settings: &VoiceSettings, id: u64) -> Option<(audio::Lease, bool)> {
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

    pub fn in_session(&self) -> bool {
        self.machine
            .lock()
            .expect("voice machine poisoned")
            .as_ref()
            .is_some_and(|m| m.in_session())
    }
}

/// Re-read the settings and tell the machine what changed. Called from every
/// tray toggle, so the two cannot drift. Returns the ending of a session
/// that quiet mode arriving closed (`settle`), for the caller to carry out;
/// the window it was listening in is already shut.
pub fn sync_settings(
    voice: &Voice,
    settings: &voice_settings::VoiceSettings,
) -> Option<Transition<audio::Lease>> {
    let mut turn = voice.turn.lock().expect("turn poisoned");
    let mut slot = voice.machine.lock().expect("voice machine poisoned");
    let Some(machine) = slot.as_mut() else {
        *slot = Some(Machine::new(settings));
        return None;
    };
    let done = settle(&mut turn, machine, settings)?;
    voice.follow_up.lock().expect("follow-up poisoned").take();
    Some(done)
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
        assert_eq!(abandon(&mut turn, &mut m, id), Some((9, true)));
        assert_eq!(m.state(), State::Idle);
        // And never for another turn.
        let (mut turn, mut m, id) = listening(9);
        assert_eq!(abandon(&mut turn, &mut m, id + 1), None);
        assert_eq!(turn.lease, Some(9));
    }

    /* ── "Talk to it" sessions (§28.6) ── */

    #[test]
    fn talk_to_it_opens_a_session_and_the_other_triggers_do_not() {
        let mut summoned = Machine::new(&on());
        assert!(!summoned.in_session());
        summoned.handle(Event::Summoned);
        assert!(summoned.in_session());
        // A held key is a turn, not a conversation.
        let mut held = Machine::new(&on());
        held.handle(Event::HotkeyDown);
        assert!(!held.in_session());
        // And a wake-word turn keeps its eight-second window, not a session.
        let mut woken = Machine::new(&woken());
        woken.handle(Event::WakeWord);
        assert!(!woken.in_session());
        // A refused summons opens nothing.
        let mut off = Machine::new(&VoiceSettings::default());
        assert_eq!(off.handle(Event::Summoned), Action::Ignore);
        assert!(!off.in_session());
    }

    #[test]
    fn a_session_outlives_its_turns() {
        // Ask, hear the answer, ask again: the reply finishing is not an
        // ending, and the next question starts (as a follow-up does, by a
        // summons with the kept claim) inside the same session.
        let mut turn = Turn::<u32>::default();
        let mut m = Machine::new(&on());
        let first = apply(&mut turn, &mut m, Event::Summoned, None, None).unwrap();
        assert!(first.session);
        apply(&mut turn, &mut m, Event::HotkeyUp, None, None);
        apply(&mut turn, &mut m, Event::ReplyStarted, Some(first.id), None);
        let done = apply(&mut turn, &mut m, Event::Finished, Some(first.id), None).unwrap();
        assert!(done.moved && done.session, "finished, and still a session");
        assert_eq!(m.state(), State::Idle);
        let next = apply(&mut turn, &mut m, Event::Summoned, Some(first.id), Some(4)).unwrap();
        assert_eq!(next.action, Action::StartListening);
        assert!(next.session);
        assert_eq!(turn.lease, Some(4), "the claim that heard it is the turn's");
    }

    #[test]
    fn the_hotkey_inside_a_session_leaves_it_open() {
        // A press stops a reply as ever, and a held turn is a turn: the
        // session continues after both (§28.6).
        let mut turn = Turn::<u32>::default();
        let mut m = Machine::new(&on());
        apply(&mut turn, &mut m, Event::Summoned, None, None);
        apply(&mut turn, &mut m, Event::HotkeyUp, None, None);
        let stopped = apply(&mut turn, &mut m, Event::HotkeyDown, None, None).unwrap();
        assert_eq!(stopped.action, Action::StopReply);
        assert!(stopped.session, "a stopped reply goes back to listening");
        let held = apply(&mut turn, &mut m, Event::HotkeyDown, None, None).unwrap();
        assert_eq!(held.action, Action::StartListening);
        assert!(!m.end_pointed(), "held, as any press");
        assert!(held.session);
    }

    #[test]
    fn no_speech_inside_a_session_keeps_it() {
        // The claim comes back to go on listening, and the session is open;
        // outside one, the same NoSpeech is an ending.
        let (mut turn, mut m, id) = listening(3);
        let (claim, session) = abandon(&mut turn, &mut m, id).unwrap();
        assert_eq!(claim, 3);
        assert!(session);
        assert!(m.in_session());
        assert_eq!(m.state(), State::Idle);

        let mut turn = Turn::<u32>::default();
        let mut woken_m = Machine::new(&woken());
        let started = apply(&mut turn, &mut woken_m, Event::WakeWord, None, None).unwrap();
        turn.lease = Some(5);
        assert_eq!(
            abandon(&mut turn, &mut woken_m, started.id),
            Some((5, false))
        );
    }

    #[test]
    fn ending_a_session_retires_it_from_every_state() {
        // Listening, thinking, speaking, and between questions: each ending
        // leaves no worker of the session current, and no session.
        for at in [
            State::Listening,
            State::Uploading,
            State::Speaking,
            State::Idle,
        ] {
            let voice = Voice::default();
            let settings = on();
            let id = voice
                .transition(&settings, Event::Summoned, None, None)
                .unwrap()
                .id;
            if at != State::Listening {
                voice.transition(&settings, Event::HotkeyUp, Some(id), None);
            }
            if at == State::Speaking {
                voice.transition(&settings, Event::ReplyStarted, Some(id), None);
            }
            if at == State::Idle {
                voice.transition(&settings, Event::Finished, Some(id), None);
                assert!(voice.open_follow_up(id, crate::wake::FollowUp::opening_now()));
            }
            assert_eq!(voice.state(), at);
            let stop = voice.turn.lock().unwrap().stop.clone();

            let ended = voice.end_session(&settings, None).expect("a session");
            assert_eq!(
                ended.action,
                match at {
                    State::Listening => Action::Discard,
                    State::Uploading | State::Speaking => Action::StopReply,
                    State::Idle => Action::Ignore,
                },
                "{at:?}"
            );
            assert!(!ended.session);
            assert_ne!(ended.id, id, "{at:?}: the turn is retired");
            assert!(!voice.in_session());
            assert_eq!(voice.state(), State::Idle);
            if at != State::Listening && at != State::Idle {
                assert!(stop.load(Ordering::Acquire), "{at:?}: the sink sees it");
            }
            // The late worker: no window, no turn, no finish.
            assert!(voice.follow_up.lock().unwrap().is_none(), "{at:?}");
            assert!(!voice.open_follow_up(id, crate::wake::FollowUp::opening_now()));
            assert!(voice
                .transition(&settings, Event::Summoned, Some(id), None)
                .is_none());
            assert!(voice
                .transition(&settings, Event::Finished, Some(id), None)
                .is_none());
            // And ending again is nothing.
            assert!(voice.end_session(&settings, None).is_none());
        }
    }

    #[test]
    fn ending_needs_a_session_and_a_current_guard() {
        // No session: nothing moves, nothing is retired.
        let mut turn = Turn::<u32>::default();
        let mut m = Machine::new(&on());
        let held = apply(&mut turn, &mut m, Event::HotkeyDown, None, None).unwrap();
        assert!(end_session(&mut turn, &mut m, None).is_none());
        assert_eq!(turn.id, held.id);
        assert_eq!(m.state(), State::Listening);
        // The idle limit speaks for the turn it listened after: a stale one
        // cannot end the session a newer turn is part of.
        let (mut turn, mut m, id) = listening(1);
        assert!(end_session(&mut turn, &mut m, Some(id + 1)).is_none());
        assert!(m.in_session());
        let ended = end_session(&mut turn, &mut m, Some(id)).unwrap();
        assert_eq!(ended.released, vec![1], "the claim is let go");
        assert!(!m.in_session());
    }

    fn outcome(problem: Option<&str>, unreachable: bool) -> Utterance {
        Utterance {
            transcript: None,
            conversation_id: None,
            problem: problem.map(str::to_string),
            spoken_bytes: 0,
            unreachable,
            status: None,
        }
    }

    #[test]
    fn a_service_that_answered_keeps_the_session_and_one_that_did_not_ends_it() {
        // Answered: `nothing_heard` (the empty problem), a 5xx with a body,
        // a reply with no audio — the session listens again.
        for answered in [
            outcome(Some(""), false),
            outcome(Some("the transcriber fell over"), false),
            outcome(None, false),
        ] {
            assert_eq!(Shortfall::of(&answered), Shortfall::Answered);
            assert!(Shortfall::of(&answered).session_continues());
        }
        // Nothing answered: the session ends rather than asking a dead
        // service the same question every two minutes.
        let refused = outcome(Some(UNREACHABLE), true);
        assert_eq!(Shortfall::of(&refused), Shortfall::Unanswerable);
        // Nor do a refused token or a missing speech endpoint get better by
        // asking again; a 413 or a 500 might.
        for (status, ends) in [(401, true), (503, true), (413, false), (500, false)] {
            let answered = Utterance {
                status: Some(status),
                ..outcome(Some(&explain(status, "{}")), false)
            };
            assert_eq!(
                Shortfall::of(&answered) == Shortfall::Unanswerable,
                ends,
                "status {status}"
            );
        }
        assert!(!Shortfall::Unanswerable.session_continues());
    }

    #[test]
    fn two_silent_minutes_end_a_session() {
        let since = std::time::Instant::now();
        let at = |s: u64| since + std::time::Duration::from_secs(s);
        assert!(!session_idle(since, at(0)));
        assert!(!session_idle(since, at(119)));
        assert!(session_idle(since, at(120)));
        assert!(session_idle(since, at(600)));
    }

    #[test]
    fn quiet_arriving_ends_the_session_and_quiet_already_on_does_not() {
        let (mut turn, mut m, id) = listening(2);
        let quiet = VoiceSettings {
            quiet: true,
            ..on()
        };
        let ended = settle(&mut turn, &mut m, &quiet).expect("quiet arrived");
        assert_eq!(ended.action, Action::Discard);
        assert_ne!(ended.id, id);
        assert!(!m.in_session());
        // Summoned from quiet mode: a session; toggling the wake word
        // inside it changes nothing.
        let mut turn = Turn::<u32>::default();
        let mut m = Machine::new(&quiet);
        apply(&mut turn, &mut m, Event::Summoned, None, None);
        let woke = VoiceSettings {
            wake_word: true,
            ..quiet.clone()
        };
        assert!(settle(&mut turn, &mut m, &woke).is_none());
        assert!(m.in_session());
        assert!(m.wake_word, "the flags still copy");
        // Quiet with no session is just quiet.
        let mut turn = Turn::<u32>::default();
        let mut m = Machine::new(&on());
        assert!(settle(&mut turn, &mut m, &quiet).is_none());
        assert!(m.quiet);
    }

    #[test]
    fn voice_off_ends_the_session() {
        let voice = Voice::default();
        let settings = on();
        let id = voice
            .transition(&settings, Event::Summoned, None, None)
            .unwrap()
            .id;
        voice.transition(&settings, Event::HotkeyUp, Some(id), None);
        voice.transition(&settings, Event::Finished, Some(id), None);
        assert!(voice.in_session());
        let off = voice.switch_off(&settings);
        assert!(!off.session);
        assert!(!voice.in_session());
        assert!(!voice.open_follow_up(id, crate::wake::FollowUp::opening_now()));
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
        assert_eq!(hint(Phase::Listening, true, false), Some(Hint::Done));
        assert_eq!(
            hint(Phase::Listening, false, false),
            None,
            "a held key has no hint"
        );
        assert_eq!(hint(Phase::Thinking, false, false), Some(Hint::Stop));
        assert_eq!(hint(Phase::Speaking, true, false), Some(Hint::Stop));
        assert_eq!(hint(Phase::Followup, true, false), Some(Hint::Open));
        assert_eq!(hint(Phase::Idle, false, false), Some(Hint::Open));
    }

    #[test]
    fn inside_a_session_the_click_between_questions_ends_it() {
        // Hint `end` in `followup` only; a session's turns click as any
        // turn does, and a problem shown idle still opens the window.
        assert_eq!(hint(Phase::Followup, true, true), Some(Hint::End));
        assert_eq!(hint(Phase::Listening, true, true), Some(Hint::Done));
        assert_eq!(hint(Phase::Listening, false, true), None);
        assert_eq!(hint(Phase::Thinking, true, true), Some(Hint::Stop));
        assert_eq!(hint(Phase::Speaking, true, true), Some(Hint::Stop));
        assert_eq!(hint(Phase::Idle, true, true), Some(Hint::Open));
        assert_eq!(serde_json::to_value(Hint::End).unwrap(), "end");
    }

    #[test]
    fn the_bar_drains_over_the_window_or_the_session() {
        assert_eq!(followup_s(Phase::Followup, false), Some(8));
        assert_eq!(followup_s(Phase::Followup, true), Some(120));
        assert_eq!(followup_s(Phase::Listening, true), None);
        assert_eq!(followup_s(Phase::Idle, false), None);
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
        assert_eq!(p.y, 1040.0 - 168.0 - 48.0);
        // A second monitor to the right, at 2×: physical arithmetic throughout.
        let p = overlay_position(area(1920.0, 0.0, 3840.0, 2160.0), 2.0, OVERLAY_SIZE);
        assert_eq!(p.x, 1920.0 + (3840.0 - 840.0) / 2.0);
        assert_eq!(p.y, 2160.0 - 336.0 - 96.0);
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

    /* ── Karaoke (§28.6 *The card shows what is said*) ── */

    #[test]
    fn word_i_of_n_lights_at_its_share_of_the_sentence() {
        // A sentence 2 s long starting 1.5 s in, four words: the first lights
        // as the sentence starts, the rest at even shares of it.
        let at: Vec<f64> = (0..4).map(|i| word_lit_at(1500.0, 2000.0, i, 4)).collect();
        assert_eq!(at, vec![1500.0, 2000.0, 2500.0, 3000.0]);
        // Never past the sentence's own end, so the next sentence's first
        // word is never beaten by this one's last.
        assert!(word_lit_at(1500.0, 2000.0, 3, 4) < 1500.0 + 2000.0);
        // An empty sentence is just its offset, not a division by zero.
        assert_eq!(word_lit_at(700.0, 300.0, 0, 0), 700.0);
    }

    #[test]
    fn the_page_lights_words_by_the_same_formula() {
        // The page does the drawing; the formula is pinned here so the two
        // cannot drift apart unnoticed.
        let page = include_str!("../../dist/overlay.html");
        assert!(
            page.contains("s.audio_offset_ms + (s.audio_ms * i) / n"),
            "overlay.html's litAt no longer matches word_lit_at"
        );
    }

    fn said(conversation: &str, seq: u64) -> serde_json::Value {
        serde_json::json!({
            "conversation_id": conversation,
            "run_id": "r1",
            "seq": seq,
            "kind": "answer",
            "text": "Three things tomorrow.",
            "audio_offset_ms": 0,
            "audio_ms": 1200,
        })
    }

    #[test]
    fn only_the_turns_own_conversation_reaches_the_card() {
        let mut route = SaidRoute::new(7);
        assert!(route.named("c1").is_empty());
        assert_eq!(route.offer(7, said("c1", 0)), vec![said("c1", 0)]);
        // Another conversation's words — a chat on the same device, another
        // device's turn — are not this card's.
        assert!(route.offer(7, said("c2", 0)).is_empty());
    }

    #[test]
    fn a_stale_turns_frames_never_land_on_a_newer_card() {
        // The route belongs to turn 7; the shell has moved on to 8 (a press
        // stopped the reply, or the next question began).
        let mut route = SaidRoute::new(7);
        route.named("c1");
        assert!(route.offer(8, said("c1", 1)).is_empty());
        assert_eq!(route.turn(), 7);
    }

    #[test]
    fn frames_that_beat_the_head_wait_for_it() {
        let mut route = SaidRoute::new(3);
        // The WS frame arrived before the response head named the
        // conversation: held, not shown and not lost.
        assert!(route.offer(3, said("c1", 0)).is_empty());
        assert!(route.offer(3, said("other", 0)).is_empty());
        // The head arrives: only the turn's own goes through.
        assert_eq!(route.named("c1"), vec![said("c1", 0)]);
        assert!(
            route.named("c1").is_empty(),
            "held frames are forwarded once"
        );
        // A stale turn holds nothing either.
        let mut route = SaidRoute::new(3);
        assert!(route.offer(4, said("c1", 0)).is_empty());
        assert!(route.named("c1").is_empty());
        // And what is held is bounded.
        let mut route = SaidRoute::new(1);
        for seq in 0..100 {
            route.offer(1, said("c1", seq));
        }
        assert_eq!(route.named("c1").len(), EARLY_SAID);
    }

    #[test]
    fn a_malformed_said_frame_is_dropped() {
        let mut route = SaidRoute::new(1);
        route.named("c1");
        let mut no_text = said("c1", 0);
        no_text.as_object_mut().unwrap().remove("text");
        assert!(route.offer(1, no_text).is_empty());
        let mut bad_offset = said("c1", 0);
        bad_offset["audio_offset_ms"] = serde_json::json!("soon");
        assert!(route.offer(1, bad_offset).is_empty());
        assert!(route.offer(1, serde_json::json!(null)).is_empty());
    }

    fn ms(n: u64) -> std::time::Duration {
        std::time::Duration::from_millis(n)
    }

    #[test]
    fn the_playhead_is_the_finished_pieces_plus_the_current_position() {
        let mut clock = Playhead::default();
        clock.queued(1000.0);
        clock.queued(500.0);
        clock.queued(800.0);
        // Three queued, 250 ms into the first.
        assert_eq!(clock.at(3, ms(250)), 250.0);
        // The first finished: its length, plus 100 ms into the second.
        assert_eq!(clock.at(2, ms(100)), 1100.0);
        assert_eq!(clock.at(1, ms(400)), 1900.0);
        assert_eq!(clock.total_ms(), 2300.0);
    }

    #[test]
    fn the_playhead_never_runs_past_the_piece_or_backwards() {
        let mut clock = Playhead::default();
        clock.queued(1000.0);
        clock.queued(500.0);
        // A position past the piece it is in reads as the piece's end.
        assert_eq!(clock.at(2, ms(1400)), 1000.0);
        // A reading from just before is not a step back.
        assert_eq!(clock.at(2, ms(900)), 1000.0);
        // Everything played: the total, however stale the position.
        assert_eq!(clock.at(0, ms(480)), 1500.0);
    }

    #[test]
    fn a_stall_holds_the_playhead_rather_than_jumping_it() {
        // The stream stalled: everything queued has played and the speaker
        // sits on silence. rodio keeps reporting the finished piece's end.
        let mut clock = Playhead::default();
        clock.queued(1000.0);
        assert_eq!(clock.at(1, ms(600)), 600.0);
        assert_eq!(clock.at(0, ms(995)), 1000.0);
        // The next sentence arrives; before its first sample the position is
        // still the old piece's end — not 995 ms into the new one.
        clock.queued(2000.0);
        assert_eq!(clock.at(1, ms(995)), 1000.0);
        // Then it really plays.
        assert_eq!(clock.at(1, ms(300)), 1300.0);
    }

    #[test]
    fn a_queue_that_drains_and_refills_between_ticks_does_not_jump() {
        // No tick saw the queue empty: the first piece ended, the next was
        // queued, and the reading still holds the first one's end.
        let mut clock = Playhead::default();
        clock.queued(1000.0);
        assert_eq!(clock.at(1, ms(600)), 600.0);
        clock.queued(2000.0);
        assert_eq!(clock.at(1, ms(997)), 1000.0);
        assert_eq!(clock.at(1, ms(250)), 1250.0);
    }

    #[test]
    fn a_reading_at_the_last_pieces_end_holds_rather_than_jumps() {
        // Back to back, 998 ms into the second piece is indistinguishable
        // from the first's stale end: held for a tick, never run ahead.
        let mut clock = Playhead::default();
        clock.queued(1000.0);
        clock.queued(2000.0);
        assert_eq!(clock.at(1, ms(998)), 1000.0);
        assert_eq!(clock.at(1, ms(1100)), 2100.0);
    }

    #[test]
    fn a_pieces_length_comes_from_its_header() {
        // One second of 16 kHz mono is 16 000 samples.
        assert_eq!(wav_ms(&audio::wav(&vec![0i16; 16_000], 16_000)), 1000.0);
        assert_eq!(wav_ms(&audio::wav(&vec![0i16; 4_000], 16_000)), 250.0);
        assert_eq!(wav_ms(b"not a wav"), 0.0);
        // Stereo: 32 000 interleaved samples are one second, not two.
        assert_eq!(
            wav_ms(&audio::wav_of(&vec![0i16; 32_000], 16_000, 2)),
            1000.0
        );
    }

    #[test]
    fn a_stereo_reply_is_replayed_as_stereo() {
        // The pieces keep the reply's channel count: wrapped as mono, stereo
        // plays at half speed an octave down, and every length is doubled
        // against the service's offsets.
        let mut assembler = ReplyAudio::default();
        let piece = assembler
            .push(&audio::wav_of(&[7i16; 800], 22_050, 2))
            .expect("a piece");
        let info = audio::read_wav_header(&piece).expect("a WAV");
        assert_eq!(info.channels, 2);
        assert_eq!(info.sample_rate, 22_050);
        assert_eq!(info.data_bytes, 1600);
    }
}
