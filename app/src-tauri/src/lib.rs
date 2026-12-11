//! The Turminder desktop shell (§28).
//!
//! To the service this is just another App. D device holding a device token
//! (§24); to the person using it, it is the whole product. The shell owns a
//! window, a tray icon, a stored connection, its own notification channel —
//! and, in bundled mode, the service process itself. Everything the window
//! *shows* is the service's own UI, served over HTTP from whichever box is
//! answering, which is what keeps this tier from growing a second
//! implementation of anything (§28.3).
//!
//! §28.1's two modes, both live:
//!
//! - **Bundled** — the shell spawns the pinned Node runtime on a free
//!   localhost port against its own XDG data dir, and supervises it
//!   (`sidecar.rs` for the plumbing, `supervisor.rs` for the policy).
//! - **Connect** — no sidecar; the shell points at a service running
//!   elsewhere, given the §24.3 connect URL.
//!
//! Mode is shell state, not service config: the service is never told which
//! one it is running under.

pub mod audio;
pub mod connect;
pub mod device;
pub mod filesync;
pub mod http;
pub mod mode;
pub mod page_signal;
pub mod platform;
pub mod quicknote;
pub mod sidecar;
pub mod store;
pub mod supervisor;
pub mod tray;
pub mod voice;
pub mod voice_settings;
pub mod wake;

use std::sync::atomic::Ordering;
use std::sync::Mutex;

use tauri::{
    tray::{TrayIconBuilder, TrayIconEvent},
    Emitter, Manager, WindowEvent,
};
use tauri_plugin_autostart::MacosLauncher;
use tauri_plugin_global_shortcut::{Shortcut, ShortcutState};

use connect::{parse_connect_url, window_url, Connection};
use mode::Mode;
use sidecar::Sidecar;
use voice::{Action, Event as VoiceEvent, Voice};

/// The device name the bundled shell registers under (§28.2, `token create app`).
const BUNDLED_DEVICE: &str = "app";

/// What the first screen asks the shell about itself.
#[derive(serde::Serialize)]
pub struct Status {
    /// `None` is first run: nobody has picked a mode, so the chooser shows.
    mode: Option<Mode>,
    connected: bool,
    base_url: Option<String>,
    device: Option<String>,
    /// Can this shell actually reach an assistant (§28.1)?
    ///
    /// A mode on its own is not enough: connect mode whose stored connection
    /// is gone — a cleared vault, a `forget`, an app closed before the link was
    /// pasted — is as unconfigured as a fresh install, and the honest screen is
    /// the welcome, not a paste box for the half that was picked once.
    configured: bool,
}

/// The URL the window started on — the shell's **own** asset origin.
///
/// Captured at setup because after `open_service_window` the document is the
/// service's, and a relative `index.html` from there resolves to the service's
/// chat page: the tray's "Connect to another instance…" then looks exactly like
/// a menu item that does nothing (§28.1). Absolute navigation is the fix, and
/// this is the only place the address is knowable — it is `tauri://localhost`
/// on macOS and `http://tauri.localhost` on Linux and Windows.
#[derive(Default)]
struct HomeUrl(Mutex<Option<url::Url>>);

/// The shell's live device socket (§28.2), if it has one.
///
/// Managed state rather than a module static: the socket belongs to this run of
/// the app, and `connect_to`, `choose_bundled` and `forget` all replace it.
#[derive(Default)]
struct Devices(Mutex<Option<device::DeviceClient>>);

/// The supervised service, in bundled mode.
#[derive(Default)]
struct Sidecars(Mutex<Option<Sidecar>>);

/// The tray icon's own rectangle, last reported on a click (§28.7). macOS and
/// Windows hand this over with every `TrayIconEvent::Click`; a Linux
/// StatusNotifierItem never emits the event at all, so this stays `None`
/// there forever and the quick-note box falls back to the cursor.
#[derive(Default)]
struct LastTrayRect(Mutex<Option<quicknote::Rect>>);

/// Where the boot got to, for a window that loaded after it started.
#[tauri::command]
fn boot_state(app: tauri::AppHandle) -> Option<sidecar::State> {
    app.state::<sidecar::LastState>()
        .0
        .lock()
        .expect("boot state poisoned")
        .clone()
}

/// Point the shell's notification socket at `connection` — or, with `None`, at
/// nothing — replacing whatever socket it had.
///
/// Called from every path that changes which service the shell is talking to.
/// The `connect_to` case is the one that bites: a freshly connected shell that
/// only becomes a device on the *next* launch is a shell that silently misses
/// every notification until you restart it.
///
/// The files folder rides along in connect mode (§28.8) — bundled mode's store
/// is already on this disk — and stops with the socket it belongs to.
fn set_device(app: &tauri::AppHandle, connection: Option<&Connection>) {
    let devices = app.state::<Devices>();
    let mut slot = devices.0.lock().expect("device slot poisoned");
    if let Some(previous) = slot.take() {
        previous.stop();
    }
    let connect_mode = mode::load(app) == Some(Mode::Connect);
    *slot = connection.map(|c| {
        let files = connect_mode.then(|| filesync::start(c.clone())).flatten();
        device::spawn(app.clone(), c.clone(), files)
    });
}

#[tauri::command]
fn status(app: tauri::AppHandle) -> Status {
    let stored = store::load();
    let mode = mode::load(&app);
    Status {
        configured: is_configured(mode, stored.is_some(), bundled_data_dir_exists()),
        mode,
        connected: stored.is_some(),
        base_url: stored.as_ref().map(|c| c.base_url.clone()),
        device: stored.map(|c| c.device),
    }
}

/// Has the bundled install got a data dir? Checked rather than assumed, because
/// deleting it is what a person does to start over (§28.1).
fn bundled_data_dir_exists() -> bool {
    platform::data_dir().map(|d| d.exists()).unwrap_or(false)
}

/// §28.1: a mode with nothing behind it is not a configured install.
///
/// Connect mode is a URL somebody typed, and without it there is nothing to
/// point at. Bundled mode's "behind it" is the data dir — and deleting that is
/// exactly what somebody does to start over, so a bundled shell whose data dir
/// is gone is a shell asking to be set up again, not one that should quietly
/// scaffold a fresh empty install and drop the user on a model form.
///
/// Note the asymmetry with a *first* run, where the dir is also absent: there
/// the mode is absent too, so both roads lead to the welcome.
fn is_configured(mode: Option<Mode>, has_connection: bool, has_data_dir: bool) -> bool {
    match mode {
        Some(Mode::Bundled) => has_data_dir,
        Some(Mode::Connect) => has_connection,
        None => false,
    }
}

/// Run the service on this computer (§28.1, bundled mode).
///
/// Returns as soon as the choice is recorded; booting a service is slow enough
/// to need progress, so the work happens on a background thread and reports
/// through `sidecar::STATE_EVENT`.
#[tauri::command]
fn choose_bundled(app: tauri::AppHandle) -> Result<(), String> {
    // Already here, with a service up: this is somebody who opened the tray's
    // connect screen, changed their mind, and pressed "Run it here instead".
    // Restarting a healthy assistant to answer that would be a bounce nobody
    // asked for — put the window back on it instead.
    if mode::load(&app) == Some(Mode::Bundled) {
        if let Some(connection) = current_connection(&app) {
            return open_service_window(&app, &connection);
        }
    }
    // Whatever was running stops first (§28.1, V6.1). Switching from connect
    // mode leaves the vault entry alone — `forget` is what wipes it, and coming
    // back to a server you already paired with should not mean pasting the QR
    // again — but the live socket has to go, or the shell holds two.
    stop_sidecar(&app);
    set_device(&app, None);
    mode::save(&app, Mode::Bundled)?;
    start_bundled(app);
    Ok(())
}

/// Point the shell at a service running elsewhere (§28.1, connect mode).
#[tauri::command]
fn choose_connect(app: tauri::AppHandle) -> Result<(), String> {
    mode::save(&app, Mode::Connect)
}

/// Take a connect URL, prove it works, keep it, and go.
///
/// Verifying before storing is the difference between "connected" and "typed
/// something": `/api/whoami` (App. E) answers only for a token this service
/// actually knows, so a stale QR fails here rather than as a blank window.
/// What connecting produced — the device it authenticated as, and whether the
/// connection will still be here tomorrow (§28.2).
#[derive(serde::Serialize)]
pub struct Connected {
    device: String,
    /// `false` when the vault would not take it and this run is holding it in
    /// memory instead. Not an error — the app works — but the user has to be
    /// told, or they will be surprised at the next launch.
    persisted: bool,
    /// The sentence explaining that, when there is one.
    warning: Option<String>,
}

#[tauri::command]
async fn connect_to(app: tauri::AppHandle, url: String) -> Result<Connected, String> {
    let connection = parse_connect_url(&url).map_err(|e| e.to_string())?;
    let device = verify(&connection).await?;
    // Never fails: a machine with no password store keeps the connection for
    // this run rather than refusing to connect at all (§28.2).
    let saved = store::save(&connection);
    mode::save(&app, Mode::Connect)?;
    set_device(&app, Some(&connection));
    open_service_window(&app, &connection)?;
    // *Quick note…* is greyed on whether this shell has somewhere to send it
    // (§28.7), and this just gave it somewhere.
    announce_voice(&app, None);
    Ok(Connected {
        device,
        persisted: saved.persisted,
        warning: saved.problem.as_deref().map(store::explain),
    })
}

/// Back to the first screen: forget the connection, the mode, and the sidecar.
#[tauri::command]
fn forget(app: tauri::AppHandle) -> Result<(), String> {
    store::clear();
    mode::clear(&app);
    set_device(&app, None);
    stop_sidecar(&app);
    go_home(&app, None);
    // This shell has nowhere to send a quick note until something is chosen
    // again (§28.7).
    announce_voice(&app, None);
    Ok(())
}

/// Put the window back on the shell's own welcome screen (§28.1).
///
/// `pane` names which one to open on arrival, as a fragment the page reads —
/// no new command for what is a routing hint. Absolute, from `HomeUrl`: a
/// relative navigation from a loaded service page goes to the *service's*
/// index.html, which is the bug this function exists to not have.
fn go_home(app: &tauri::AppHandle, pane: Option<&str>) {
    let Some(window) = app.get_webview_window("main") else {
        return;
    };
    let home = app
        .state::<HomeUrl>()
        .0
        .lock()
        .expect("home url poisoned")
        .clone();
    let Some(mut url) = home else {
        // Nothing was captured, which means the window never loaded the app's
        // own page. Relative is wrong but it is all there is, and it is right
        // in the one case that can produce this.
        let _ = window.eval("window.location.replace('index.html')");
        return;
    };
    url.set_fragment(pane);
    let _ = window.navigate(url);
    let _ = window.show();
    let _ = window.set_focus();
}

#[tauri::command]
fn set_autostart(app: tauri::AppHandle, enabled: bool) -> Result<(), String> {
    use tauri_plugin_autostart::ManagerExt;
    let manager = app.autolaunch();
    if enabled {
        manager.enable().map_err(|e| e.to_string())
    } else {
        manager.disable().map_err(|e| e.to_string())
    }
}

#[tauri::command]
fn autostart_enabled(app: tauri::AppHandle) -> bool {
    use tauri_plugin_autostart::ManagerExt;
    app.autolaunch().is_enabled().unwrap_or(false)
}

/* ── Voice (§28.6) ───────────────────────────────────────────────────────── */

/// The connection whichever mode this shell is in gives it.
///
/// Voice works identically in bundled and connect mode (§28.6): the routes are
/// the service's and the token is the shell's, and neither half cares which
/// box the service is on.
fn current_connection(app: &tauri::AppHandle) -> Option<Connection> {
    // Mode decides, not "whichever exists" (V6.1): an install that used to be
    // in connect mode still has the old URL in its vault, and preferring it
    // would send this shell's voice to a service it is no longer showing.
    let sidecar = || {
        let sidecars = app.state::<Sidecars>();
        let slot = sidecars.0.lock().expect("sidecar slot poisoned");
        slot.as_ref().map(|s| Connection {
            base_url: s.base_url(),
            token: s.token.clone(),
            device: BUNDLED_DEVICE.to_string(),
        })
    };
    match mode::load(app) {
        Some(Mode::Bundled) => sidecar(),
        Some(Mode::Connect) => store::load(),
        // Before anyone has chosen there is nothing to talk to; after `forget`
        // the same. Falling through to either would be a guess.
        None => None,
    }
}

/// Is there a trained wake-word template on disk?
fn enrolled(app: &tauri::AppHandle) -> bool {
    voice_settings::wakeword_path(app)
        .map(|p| p.exists())
        .unwrap_or(false)
}

/// What the tray menu is drawn from, as it is now. Every one of these is a
/// file read, a vault lookup or a lock — which is why a state change does not
/// come through here (§28.6 *Keeping the tray cheap*). The device lists are
/// the cache; nothing here enumerates.
fn menu_inputs(app: &tauri::AppHandle) -> tray::MenuInputs {
    tray::MenuInputs {
        settings: voice_settings::load(app),
        connected: current_connection(app).is_some(),
        has_mode: mode::load(app).is_some(),
        enrolled: enrolled(app),
        inputs: audio::list_inputs(),
        outputs: audio::list_outputs(),
    }
}

/// Redraw the tray and tell the window what the shell is doing.
///
/// Also the one place that decides whether *Quick note…* is clickable
/// (§28.7): every voice switch already funnels through here to redraw the
/// tray, so this is where a connection change joins it rather than a second
/// redraw path with its own chance to drift from the first. The menu itself
/// is rebuilt only if what it is drawn from changed.
///
/// The inputs are gathered here (file reads, the vault), the drawing happens
/// on the main thread with the state read there, for the reason
/// `show_voice_state` gives.
fn announce_voice(app: &tauri::AppHandle, note: Option<&str>) {
    let inputs = menu_inputs(app);
    let quiet = inputs.settings.quiet;
    let handle = app.clone();
    let note = note.map(str::to_string);
    let _ = app.run_on_main_thread(move || {
        let (state, _, session) = machine_view(&handle);
        tray::refresh(&handle, state, session, inputs, note.as_deref());
        emit_state(&handle, state, quiet);
    });
}

/// A state change, told cheaply: the icon, the tooltip and *Talk to it* in
/// place, and the window. This sits between a key press and an open
/// microphone, so it reads nothing from disk (§28.6).
///
/// The state is read **on the main thread**, when the redraw runs, not when
/// it was asked for: workers and the main thread both ask, and a worker's
/// queued "Stop listening" landing after the main thread drew "Talk to it"
/// would leave the tray describing a turn that is over. Read at draw time,
/// the last redraw always says what is true.
fn show_voice_state(app: &tauri::AppHandle, note: Option<&str>) {
    let handle = app.clone();
    let note = note.map(str::to_string);
    let _ = app.run_on_main_thread(move || {
        let (state, quiet, session) = machine_view(&handle);
        tray::show_state(&handle, state, session, note.as_deref());
        emit_state(&handle, state, quiet);
    });
}

/// The machine's state, quiet mode, and whether a session is open — read in
/// one lock, so the tray never draws a state from one moment beside a
/// session from another.
fn machine_view(app: &tauri::AppHandle) -> (voice::State, bool, bool) {
    app.state::<Voice>()
        .machine
        .lock()
        .expect("voice machine poisoned")
        .as_ref()
        .map(|m| (m.state(), m.quiet, m.in_session()))
        .unwrap_or((voice::State::Idle, false, false))
}

fn emit_state(app: &tauri::AppHandle, state: voice::State, quiet: bool) {
    let _ = app.emit(
        voice::STATE_EVENT,
        serde_json::json!({ "state": format!("{state:?}").to_lowercase(), "quiet": quiet }),
    );
}

/// Enumerate the audio devices again, off the main thread, and redraw the
/// menu from the new lists (§28.6: at startup, when voice is switched on, and
/// on *Rescan devices* — never between a key press and a microphone).
fn rescan_devices(app: &tauri::AppHandle) {
    let handle = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        audio::rescan_devices();
        announce_voice(&handle, None);
    });
}

/// Make a sound on the chosen speaker without waiting for it (§28.6).
fn play_cue(app: &tauri::AppHandle, wav: Vec<u8>) {
    let settings = voice_settings::load(app);
    if !settings.may_chime() {
        return;
    }
    tauri::async_runtime::spawn_blocking(move || {
        if let Ok(speaker) = audio::Speaker::open(settings.output_device.as_deref()) {
            if speaker.play_wav(&wav).is_ok() {
                speaker.wait();
            }
        }
    });
}

/// One trigger, whichever edge or detector produced it.
///
/// The transition happens here, on whatever thread the trigger arrived on —
/// it is a pure function — and everything that touches a device or the
/// network goes to a worker (§28.6 *no trigger blocks the thread it arrives
/// on*): the hotkey and the tray deliver on the main thread, and a main
/// thread opening an ALSA device is a menu that will not close.
fn on_voice_event(app: &tauri::AppHandle, event: VoiceEvent) {
    let settings = voice_settings::load(app);
    if !settings.enabled {
        return;
    }
    dispatch(app, &settings, event, None);
}

/// Move the machine and the turn as one step, then carry out the action.
///
/// `guard` is the turn a worker speaks for; a worker whose turn was stopped,
/// discarded or replaced moves nothing. Returns whether the machine's state
/// actually changed — a worker's `Finished` that changed nothing is a worker
/// with no turn left to finish.
fn dispatch(
    app: &tauri::AppHandle,
    settings: &voice_settings::VoiceSettings,
    event: VoiceEvent,
    guard: Option<u64>,
) -> bool {
    let voice = app.state::<Voice>();
    let Some(done) = voice.transition(settings, event, guard, None) else {
        return false;
    };
    carry_out(app, done)
}

/// Do what a transition said: the device and network work on a worker, the
/// sound stopped, the overlay and the tray told. Returns whether it moved.
fn carry_out(app: &tauri::AppHandle, done: voice::Transition<audio::Lease>) -> bool {
    let voice = app.state::<Voice>();
    show_voice_state(app, None);
    let released = done.released;
    if !released.is_empty() {
        // The last claim out closes the device; not on the main thread.
        tauri::async_runtime::spawn_blocking(move || drop(released));
    }
    let id = done.id;
    // §28.6 *Stopping a reply*: the stop flag is already set and the turn
    // retired (in the same step as the transition); what is left is the
    // sound itself. The name said over a reply stops it the same way.
    if matches!(done.action, Action::StopReply | Action::StopAndListen) {
        if let Some(speaker) = voice.speaker.lock().expect("speaker slot poisoned").take() {
            speaker.stop();
        }
    }
    match done.action {
        // A start, or the start half of the name cutting a reply (§28.6
        // *Saying the name interrupts*): the new turn claims, chimes and
        // listens like any other, and the overlay moves to it once the claim
        // exists. The detector is left running — it is what heard the name.
        Action::StartListening | Action::StopAndListen => {
            let handle = app.clone();
            let end_pointed = done.end_pointed;
            tauri::async_runtime::spawn_blocking(move || open_turn(&handle, id, end_pointed));
        }
        Action::SendUtterance => {
            if let Some(lease) = done.send {
                let handle = app.clone();
                tauri::async_runtime::spawn_blocking(move || send_turn(&handle, id, lease));
            }
            // Still opening: the open sends when it lands (`release_pending`).
        }
        // Inside a session the turn is over and the conversation is not
        // (§28.6): a stopped reply or a dropped utterance goes back to
        // listening between questions, on a worker, for the turn this step
        // retired to — so an ending that lands first leaves it nothing to do.
        Action::Discard | Action::StopReply if done.session => {
            let handle = app.clone();
            tauri::async_runtime::spawn_blocking(move || {
                listen_between_questions(&handle, id, None, None)
            });
        }
        // The microphone closes with the claim; nothing is sent and nothing
        // is written. The detector comes back, because this turn is over as
        // surely as a completed one is.
        Action::Discard => {
            overlay_for(app, id, |state| {
                state.phase = voice::Phase::Idle;
                state.transcript = None;
                state.problem = None;
            });
            sync_wake_word(app);
        }
        // Stopped and nothing new: saying so.
        Action::StopReply => {
            overlay_for(app, id, |state| {
                state.phase = voice::Phase::Idle;
                state.problem = None;
            });
            sync_wake_word(app);
        }
        Action::Ignore => {}
    }
    done.moved
}

/// Voice switched off (§28.6 *Switching voice off ends the turn in flight*):
/// a listening turn discarded, a reply stopped, the follow-up window closed,
/// the claim released, and the overlay gone. The machine is told voice is
/// off in the same step, so nothing new can start while this runs.
fn end_turn_for_voice_off(app: &tauri::AppHandle) {
    let settings = voice_settings::load(app);
    // Discard or stop, retire the turn even from idle, close the window —
    // one step (`voice::switch_off`).
    let done = app.state::<Voice>().switch_off(&settings);
    carry_out(app, done);
    // And the overlay with it: a follow-up window's *Still listening* is
    // never timed by the page, so nobody else would take it down.
    hide_overlay(app, None);
}

/// Tell the machine the settings changed, and carry out the session ending
/// that quiet mode arriving makes (§28.6) — so every toggle that syncs also
/// ends, and none can forget to.
fn sync_voice_settings(app: &tauri::AppHandle, settings: &voice_settings::VoiceSettings) {
    if let Some(done) = voice::sync_settings(&app.state::<Voice>(), settings) {
        close_session(app, done);
    }
}

/// End the *Talk to it* session (§28.6): *End conversation*, a click on the
/// card between questions, or two silent minutes. The ending is one locked
/// step (`Voice::end_session`, in `switch_off`'s shape), so no worker of the
/// session can reopen listening, show the card or post afterwards. `guard`
/// is the turn an ending worker speaks for; a person ending it passes
/// `None`.
fn end_voice_session(app: &tauri::AppHandle, guard: Option<u64>) {
    let settings = voice_settings::load(app);
    if let Some(done) = app.state::<Voice>().end_session(&settings, guard) {
        close_session(app, done);
    }
}

/// Carry out a session's ending: the turn in it discarded or stopped, the
/// claim released, the soft tone (not in quiet mode — `play_cue` asks), and
/// the card hidden now rather than after a dwell, since there is nothing
/// left on it to read.
fn close_session(app: &tauri::AppHandle, done: voice::Transition<audio::Lease>) {
    let id = done.id;
    carry_out(app, done);
    play_cue(app, audio::soft_tone());
    hide_overlay(app, Some(id));
}

/// End turn `id`'s session because the next question would fail the same
/// way — nowhere to send, no service answering, no microphone (§28.6): the
/// ending as `close_session` does it, except the card stays up for the
/// problem's dwell instead of hiding, because a tray reading *End
/// conversation* over a dead service or a dead microphone is lying, and a
/// card that vanished would not say why. Returns whether there was a
/// session (of this turn) to end; outside one the caller ends the turn its
/// usual way.
fn end_session_on_problem(app: &tauri::AppHandle, id: u64, problem: String) -> bool {
    let settings = voice_settings::load(app);
    let Some(done) = app.state::<Voice>().end_session(&settings, Some(id)) else {
        return false;
    };
    let now = done.id;
    carry_out(app, done);
    play_cue(app, audio::soft_tone());
    show_voice_state(app, Some(&problem));
    overlay_for(app, now, |state| {
        state.phase = voice::Phase::Idle;
        state.problem = Some(problem);
    });
    true
}

/// What arrived on turn `id`'s claim since it last asked; `None` once the
/// turn has no claim — sent, cancelled, or replaced.
fn read_turn(app: &tauri::AppHandle, id: u64) -> Option<Vec<i16>> {
    let voice = app.state::<Voice>();
    let mut turn = voice.turn.lock().expect("turn poisoned");
    if turn.id != id {
        return None;
    }
    turn.lease.as_mut().map(|lease| lease.since())
}

/// How often the listening loops read the claim: `voice_level_hz` (App. A),
/// so each read is exactly one `voice://level` emit.
fn level_interval() -> std::time::Duration {
    std::time::Duration::from_millis(1000 / voice::LEVEL_HZ as u64)
}

/// The microphone hearing, for the overlay's bar (§28.6), from the samples
/// the loop just read — "the frames since the last emit".
fn emit_level(app: &tauri::AppHandle, samples: &[i16]) {
    if let Some(window) = app.get_webview_window("overlay") {
        let _ = window.emit(
            voice::LEVEL_EVENT,
            serde_json::json!({ "level": audio::level(samples) }),
        );
    }
}

/// The worker half of a start: claim the microphone, chime, then listen.
fn open_turn(app: &tauri::AppHandle, id: u64, end_pointed: bool) {
    let settings = voice_settings::load(app);
    // A claim on the one open microphone, not a second capture: the detector
    // may already be holding it and two opens on one ALSA device is an
    // argument nobody wins (§28.6).
    let mut lease = match audio::listen(settings.input_device.as_deref()) {
        Ok(lease) => lease,
        Err(message) => {
            // Inside a session a microphone that will not open ends it
            // (§28.6): there would be nothing to listen between questions
            // with.
            if end_session_on_problem(app, id, message.clone()) {
                return;
            }
            // Back to idle rather than stuck listening to a microphone that
            // never opened — and said out loud, because the tray tooltip is
            // not somewhere anybody looks (Christer, 2026-08-30: "listening
            // is not working").
            if dispatch(app, &settings, VoiceEvent::Finished, Some(id)) {
                show_voice_state(app, Some(&message));
                overlay_for(app, id, |state| {
                    state.phase = voice::Phase::Idle;
                    state.problem = Some(message.clone());
                });
            }
            return;
        }
    };
    let note = lease.fell_back.then(|| {
        format!(
            "{} is not available — listening on {} instead",
            settings.input_device.as_deref().unwrap_or("that device"),
            lease.opened
        )
    });
    // Up the moment the claim exists, not at the end: the whole job of this
    // window is telling somebody the machine is listening to them right now.
    // And only if this is still the turn — cancelled while the device opened,
    // the claim simply drops here.
    let current = overlay_for(app, id, |state| {
        state.phase = voice::Phase::Listening;
        state.transcript = None;
        state.problem = note.clone();
    });
    if !current {
        return;
    }
    show_voice_state(app, note.as_deref());
    if settings.may_chime() {
        chime_then_skip(&settings, &mut lease);
    }
    // The claim joins the turn — unless the key came up while it opened, in
    // which case the release still ends the utterance, now.
    let held = {
        let voice = app.state::<Voice>();
        let mut turn = voice.turn.lock().expect("turn poisoned");
        if turn.id != id {
            Err(lease)
        } else if turn.release_pending {
            Ok(Some(lease))
        } else {
            turn.lease = Some(lease);
            Ok(None)
        }
    };
    match held {
        Err(stale) => drop(stale),
        Ok(Some(lease)) => send_turn(app, id, lease),
        Ok(None) if end_pointed => end_point(app, id),
        Ok(None) => meter(app, id),
    }
}

/// The chime, played once the claim exists, and the turn's audio moved to
/// the sample after it (§28.6 *The chime means "speak now"*).
///
/// The mark is taken as the chime is queued, not when the claim was taken: a
/// speaker that took a moment to open would otherwise leave the chime's tail
/// in the utterance, and the chime is not part of what was said.
fn chime_then_skip(settings: &voice_settings::VoiceSettings, lease: &mut audio::Lease) {
    let Ok(speaker) = audio::Speaker::open(settings.output_device.as_deref()) else {
        return;
    };
    let mark = lease.position();
    if speaker.play_wav(&audio::chime()).is_err() {
        return;
    }
    speaker.wait();
    if let Some(per_ms) = audio::raw_per_ms() {
        lease.rewind_to(mark + (audio::chime_ms() as f64 * per_ms).ceil() as usize);
    }
}

/// Listen until the speaker stops, then send it (§28.6 *End-pointing*).
///
/// The wake word's half of push-to-talk: nobody says the assistant's name and
/// then presses a key, so something has to decide the sentence ended. Runs on
/// the turn's worker and finishes by feeding the machine the same `HotkeyUp` a
/// released key would — or, when nobody spoke at all, by sending nothing.
fn end_point(app: &tauri::AppHandle, id: u64) {
    let mut pointer = wake::EndPointer::new(audio::CAPTURE_RATE);
    loop {
        std::thread::sleep(level_interval());
        let Some(fresh) = read_turn(app, id) else {
            return; // sent by a click, cancelled, or stopped
        };
        if fresh.is_empty() {
            continue;
        }
        emit_level(app, &fresh);
        match pointer.push(&fresh) {
            None => {}
            Some(wake::Ending::NoSpeech) => {
                nothing_caught(app, id);
                return;
            }
            Some(wake::Ending::Silence | wake::Ending::TooLong) => {
                let settings = voice_settings::load(app);
                dispatch(app, &settings, VoiceEvent::HotkeyUp, Some(id));
                return;
            }
        }
    }
}

/// `NoSpeech` (§28.6): a summoned turn nobody spoke into is a mis-click, not
/// thirty seconds of room tone for a transcriber to invent a sentence from.
/// Nothing is sent; a soft tone and a problem say so.
fn nothing_caught(app: &tauri::AppHandle, id: u64) {
    let settings = voice_settings::load(app);
    // Taken and finished in one step, and only if the claim is still there
    // (`voice::abandon`); dropping it is what releases the microphone.
    let Some((lease, session)) = app.state::<Voice>().abandon(&settings, id) else {
        return;
    };
    if session {
        // Inside a session NoSpeech is not an ending (§28.6): the claim goes
        // on listening between questions behind a fresh end-pointer, with no
        // tone and no chime — nobody has been let down yet.
        show_voice_state(app, None);
        listen_between_questions(app, id, Some(lease), None);
        return;
    }
    drop(lease);
    show_voice_state(app, None);
    play_cue(app, audio::soft_tone());
    overlay_for(app, id, |state| {
        state.phase = voice::Phase::Idle;
        state.problem = Some(voice::NOTHING_CAUGHT.into());
    });
    sync_wake_word(app);
}

/// A held key's turn has no end-pointer, but the overlay's bar still wants
/// the microphone (§28.6): a reader that only measures, until the key-up
/// takes the claim.
fn meter(app: &tauri::AppHandle, id: u64) {
    while let Some(fresh) = read_turn(app, id) {
        if !fresh.is_empty() {
            emit_level(app, &fresh);
        }
        std::thread::sleep(level_interval());
    }
}

/// End turn `id` without a reply to play: idle, and the problem if there is
/// one; the soft tone when `tone`. Never a follow-up window (§28.6). Inside
/// a session, `shortfall` decides: a service that answered leaves it
/// listening again, one that could not be reached ends it.
fn end_quietly(
    app: &tauri::AppHandle,
    id: u64,
    problem: Option<String>,
    tone: bool,
    shortfall: voice::Shortfall,
) {
    if !shortfall.session_continues() {
        let reason = problem.clone().unwrap_or_default();
        if end_session_on_problem(app, id, reason) {
            return;
        }
    }
    let settings = voice_settings::load(app);
    if !dispatch(app, &settings, VoiceEvent::Finished, Some(id)) {
        return;
    }
    if tone {
        play_cue(app, audio::soft_tone());
    }
    // A turn the service answered short of a reply is not the session
    // ending (§28.6): it listens again, the problem still on the card.
    if app.state::<Voice>().in_session() {
        listen_between_questions(app, id, None, problem);
        return;
    }
    overlay_for(app, id, |state| {
        state.phase = voice::Phase::Idle;
        state.problem = problem;
    });
    sync_wake_word(app);
}

/// One utterance sent and answered, on a worker (§28.6, §33.2).
fn send_turn(app: &tauri::AppHandle, id: u64, lease: audio::Lease) {
    // *Working on it* from the end of the utterance, through the transcript
    // and any tools, until there is something to hear (§28.6) — said before
    // the WAV is cut, and only for a turn that is still this one.
    if !overlay_for(app, id, |state| state.phase = voice::Phase::Thinking) {
        return;
    }
    // Read before the lease drops; dropping it is what closes the microphone
    // when nothing else is listening.
    let wav = lease.wav();
    drop(lease);

    let Some(connection) = current_connection(app) else {
        // A trigger with nowhere to send (§28.6): idle, a soft tone, and the
        // reason — never left thinking.
        end_quietly(
            app,
            id,
            Some(voice::NOT_CONNECTED.into()),
            true,
            voice::Shortfall::Unanswerable,
        );
        return;
    };
    let stop = {
        let voice = app.state::<Voice>();
        let turn = voice.turn.lock().expect("turn poisoned");
        if turn.id != id {
            return;
        }
        turn.stop.clone()
    };

    let settings = voice_settings::load(app);
    let voice = app.state::<Voice>();
    // This turn's words, from now on: the last turn's route is replaced, so
    // nothing it said can reach the card again (§28.6).
    *voice.said.lock().expect("said route poisoned") = Some(voice::SaidRoute::new(id));
    let clock = std::sync::Arc::new(Mutex::new(voice::Playhead::default()));
    let finished = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    let mut ticker: Option<std::thread::JoinHandle<()>> = None;
    let played = std::cell::Cell::new(false);
    let mut heard = |text: &str| {
        // The transcript lands about a fifth of a second in, and the answer
        // takes seconds: this is the "I heard you" that makes the wait
        // bearable (Christer, 2026-08-30). It fills the heard line and moves
        // nothing — a turn calling tools is still *working on it*.
        let text = text.to_string();
        overlay_for(app, id, |state| state.transcript = Some(text));
    };
    let mut started = || {
        played.set(true);
        if dispatch(app, &settings, VoiceEvent::ReplyStarted, Some(id)) {
            overlay_for(app, id, |state| state.phase = voice::Phase::Speaking);
            ticker = Some(tick_playhead(app, id, clock.clone(), finished.clone()));
        }
    };
    let mut conversation = |conversation: &str| {
        let forward = match voice.said.lock().expect("said route poisoned").as_mut() {
            Some(route) if route.turn() == id => route.named(conversation),
            _ => Vec::new(),
        };
        for payload in forward {
            emit_for(app, id, voice::SAID_EVENT, &payload);
        }
    };
    let outcome = voice::run_utterance(
        &connection,
        &settings,
        wav,
        voice::ReplyHooks {
            stop: &stop,
            playing: &voice.speaker,
            heard: &mut heard,
            started: &mut started,
            conversation: &mut conversation,
            clock: &clock,
        },
    );
    // The ticker goes before anything else is said, so its last reading
    // cannot land after the final one below.
    finished.store(true, Ordering::Release);
    if let Some(ticker) = ticker {
        let _ = ticker.join();
    }
    // Stopped: the shell went idle the moment it was asked to, and there is
    // nothing left for this worker to say.
    if stop.load(Ordering::Acquire) {
        return;
    }
    if outcome.transcript.is_some() {
        overlay_for(app, id, |state| {
            state.transcript = outcome.transcript.clone()
        });
    }
    // Whether the service was there to answer: inside a session that, not
    // the problem's wording, decides whether it listens again (§28.6).
    let shortfall = voice::Shortfall::of(&outcome);
    match outcome.problem {
        // Nothing answered (§28.6): the same as nowhere to send.
        Some(problem) if outcome.unreachable => {
            end_quietly(app, id, Some(problem), true, shortfall)
        }
        // `422 nothing_heard` is the empty problem: a soft tone, nothing to read.
        Some(problem) => {
            let nothing_heard = problem.is_empty() && outcome.spoken_bytes == 0;
            end_quietly(
                app,
                id,
                Some(problem).filter(|p| !p.is_empty()),
                nothing_heard,
                shortfall,
            )
        }
        // A reply with no audio in it ends idle from *thinking* (§28.6) —
        // there was nothing to follow up on.
        None if !played.get() => end_quietly(app, id, None, false, voice::Shortfall::Answered),
        None => {
            // Played out: every word lit, whatever the last tick caught.
            let total = clock.lock().expect("playhead poisoned").total_ms();
            emit_for(
                app,
                id,
                voice::PLAYHEAD_EVENT,
                &serde_json::json!({ "ms": total.round() as u64 }),
            );
            if dispatch(app, &settings, VoiceEvent::Finished, Some(id)) {
                // The follow-up window, then the detector back on its feet.
                after_reply(app, id);
            }
        }
    }
}

/// The speaker's played position, about fifteen times a second while turn
/// `id` is answering (§28.6 *The card shows what is said*). Read off the
/// speaker, never a clock on the wall; stops when the reply has played out,
/// and the moment the turn is no longer current — a stopped reply's words
/// freeze where its voice did, because the stop retires the turn before it
/// silences the speaker.
fn tick_playhead(
    app: &tauri::AppHandle,
    id: u64,
    clock: std::sync::Arc<Mutex<voice::Playhead>>,
    finished: std::sync::Arc<std::sync::atomic::AtomicBool>,
) -> std::thread::JoinHandle<()> {
    let app = app.clone();
    let every = std::time::Duration::from_millis(1000 / voice::LEVEL_HZ as u64);
    std::thread::spawn(move || loop {
        std::thread::sleep(every);
        if finished.load(Ordering::Acquire) {
            return;
        }
        let speaker = app
            .state::<Voice>()
            .speaker
            .lock()
            .expect("speaker slot poisoned")
            .clone();
        let Some(speaker) = speaker else {
            continue;
        };
        // Read before the turn is checked: a stop retires the turn first and
        // cuts the speaker after, so a reading that finds its turn current
        // was taken from a speaker nobody had stopped yet.
        let ms = {
            let mut clock = clock.lock().expect("playhead poisoned");
            let (unfinished, position) = speaker.progress();
            clock.at(unfinished, position)
        };
        let payload = serde_json::json!({ "ms": ms.round() as u64 });
        if !emit_for(&app, id, voice::PLAYHEAD_EVENT, &payload) {
            return;
        }
    })
}

/// A `voice.said` frame from the device socket (App. D.2), forwarded to the
/// overlay as `voice://said` if it is the current turn's conversation, and
/// dropped otherwise (§28.6).
pub fn voice_said(app: &tauri::AppHandle, payload: serde_json::Value) {
    let voice = app.state::<Voice>();
    let current = voice.turn.lock().expect("turn poisoned").id;
    let forward = match voice.said.lock().expect("said route poisoned").as_mut() {
        Some(route) => route.offer(current, payload),
        None => Vec::new(),
    };
    for payload in forward {
        emit_for(app, current, voice::SAID_EVENT, &payload);
    }
}

/// Emit to the overlay on behalf of turn `id`, only while it is the turn in
/// flight — checked under the turn lock, like `overlay_for`, so a stale
/// turn's words or playhead never land on a newer card. Returns whether it
/// was still current.
fn emit_for(app: &tauri::AppHandle, id: u64, event: &str, payload: &serde_json::Value) -> bool {
    let voice = app.state::<Voice>();
    let turn = voice.turn.lock().expect("turn poisoned");
    if turn.id != id {
        return false;
    }
    if let Some(window) = app.get_webview_window("overlay") {
        let _ = window.emit(event, payload);
    }
    true
}

/// Read a delivery aloud, when this shell can and when it is not busy (§33.3).
///
/// An id, never text: the words are the server's composition, and a shell that
/// composed its own would be a second implementation of D.3. Queued rather than
/// spoken on the spot, because a reminder arriving mid-reply must not talk over
/// it — and the ack has already gone, on display, exactly as before.
pub fn speak_delivery(app: &tauri::AppHandle, delivery_id: &str) {
    let settings = voice_settings::load(app);
    if !settings.may_chime() {
        return;
    }
    app.state::<Voice>().spoken.push(delivery_id.to_string());
    drain_spoken(app);
}

/// One drainer at a time, waiting for the shell to stop talking first.
fn drain_spoken(app: &tauri::AppHandle) {
    if !app.state::<Voice>().spoken.claim() {
        return;
    }
    let handle = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        loop {
            let settings = voice_settings::load(&handle);
            let voice = handle.state::<Voice>();
            // Quiet mode arriving mid-queue silences the rest: the
            // notifications were shown, and nothing was spoken over.
            if !settings.may_chime() {
                voice.spoken.clear();
                break;
            }
            if voice_busy(&voice) {
                std::thread::sleep(std::time::Duration::from_millis(200));
                continue;
            }
            let Some(delivery_id) = voice.spoken.pop() else {
                break;
            };
            let Some(connection) = current_connection(&handle) else {
                voice.spoken.clear();
                break;
            };
            let body = serde_json::json!({ "delivery_id": delivery_id }).to_string();
            let response = http::post(
                &format!("{}/api/speak", connection.base_url),
                Some(&connection.token),
                http::Body {
                    content_type: "application/json",
                    bytes: body.as_bytes(),
                },
                std::time::Duration::from_secs(60),
                None,
            );
            match response {
                // 404 and 410 are ordinary — the delivery was reaped or its
                // moment passed while it sat in the queue (App. E).
                Ok(r) if (200..300).contains(&r.status) => {
                    // The fetch can take a while, and a turn may have started
                    // — or a follow-up window opened — while it did: busy is
                    // asked again right before the speaker, not only before
                    // the request.
                    while voice_busy(&voice) {
                        std::thread::sleep(std::time::Duration::from_millis(200));
                    }
                    if !voice_settings::load(&handle).may_chime() {
                        continue; // quiet arrived while it waited; the loop clears
                    }
                    if let Ok(speaker) = audio::Speaker::open(settings.output_device.as_deref()) {
                        // Held where quiet mode can reach it: switched on
                        // mid-sentence, it stops this the way a press stops
                        // a reply (§28.6).
                        let speaker = std::sync::Arc::new(speaker);
                        *voice
                            .delivery_speaker
                            .lock()
                            .expect("speaker slot poisoned") = Some(speaker.clone());
                        if speaker.play_wav(&r.body).is_ok() {
                            speaker.wait();
                        }
                        voice
                            .delivery_speaker
                            .lock()
                            .expect("speaker slot poisoned")
                            .take();
                    }
                }
                Ok(r) => eprintln!(
                    "not speaking {delivery_id}: the service answered {}",
                    r.status
                ),
                Err(message) => eprintln!("not speaking {delivery_id}: {message}"),
            }
        }
        handle.state::<Voice>().spoken.release();
    });
}

/// A turn in flight owns the speaker, and so does an open follow-up window:
/// the shell's own voice in it would open a turn (§28.6). A spoken delivery
/// waits both out rather than interleaving two voices.
fn voice_busy(voice: &Voice) -> bool {
    voice.state() != voice::State::Idle
        || voice
            .follow_up
            .lock()
            .expect("follow-up poisoned")
            .is_some()
}

/// Stop the detector thread, if one is running. Returns whether there was one.
fn stop_detector(app: &tauri::AppHandle) -> bool {
    let voice = app.state::<Voice>();
    let taken = voice
        .detector
        .lock()
        .expect("detector slot poisoned")
        .take();
    match taken {
        Some(live) => {
            live.thread.stop();
            true
        }
        None => false,
    }
}

/// The window after a reply in which speech starts a new turn without the wake
/// word (§28.6, `voice_followup_s`). Runs on the finished turn's worker.
///
/// Only for wake-word installs: a push-to-talk user has a key, and a shell that
/// listened for eight seconds after every answer would be listening most of the
/// time — which is the thing §28.6's containment paragraph exists to bound.
fn after_reply(app: &tauri::AppHandle, id: u64) {
    // A session listens again whatever the wake word is doing: it is the
    // person's own *Talk to it*, not the name, that asked for this (§28.6).
    if app.state::<Voice>().in_session() {
        listen_between_questions(app, id, None, None);
        return;
    }
    let settings = voice_settings::load(app);
    if !(settings.enabled && settings.wake_word && enrolled(app)) || settings.quiet {
        overlay_for(app, id, |state| state.phase = voice::Phase::Idle);
        sync_wake_word(app);
        return;
    }
    let window = wake::FollowUp::opening_now();
    let voice = app.state::<Voice>();
    // Only over the turn that just ended: a press that already started the
    // next one owns the shell, and the window does not open under it.
    if !voice.open_follow_up(id, window) {
        return;
    }
    overlay_for(app, id, |state| {
        state.phase = voice::Phase::Followup;
        state.problem = None;
    });
    // A wake-word window on a microphone that would not open is a window
    // that heard nothing: no session to end, and the turn already over.
    let heard = listen_for_speech(app, &settings, None, &|| window.open())
        .ok()
        .flatten();
    // Still ours only if nothing closed it from outside — a press, *Talk to
    // it* or *open* on the overlay — and whoever did owns the overlay now.
    let ours = voice
        .follow_up
        .lock()
        .expect("follow-up poisoned")
        .take()
        .is_some();
    match (ours, heard) {
        (true, Some(lease)) => follow_up_turn(app, id, lease, VoiceEvent::WakeWord),
        (true, None) => {
            hide_overlay(app, Some(id));
            sync_wake_word(app);
        }
        (false, _) => {}
    }
}

/// Between a session's questions (§28.6 *"Talk to it" opens a voice
/// session*): the follow-up window's mechanics — a claim, an end-pointer, the
/// speech that opens it rewound into the turn, no chime — with no window to
/// close. It listens until somebody speaks, and ends the session after
/// `voice_session_idle_s` of nobody doing so. Runs on a worker, for turn
/// `id`: the one that just ended, so a press, a summons or an ending that
/// moved on from it leaves this listener nothing to do.
///
/// `claim` is the turn's own when `NoSpeech` handed it over; `problem` is
/// why a turn ended short of a reply, still shown while the session listens.
fn listen_between_questions(
    app: &tauri::AppHandle,
    id: u64,
    claim: Option<audio::Lease>,
    problem: Option<String>,
) {
    let settings = voice_settings::load(app);
    let voice = app.state::<Voice>();
    // The follow-up slot is what makes the shell busy for deliveries and
    // what any start closes; its own eight seconds are not consulted here.
    if !voice.open_follow_up(id, wake::FollowUp::opening_now()) {
        return;
    }
    // Published as `followup` in a session: hint `end` and the bar draining
    // over the idle limit — a live microphone is never a hidden one.
    overlay_for(app, id, |state| {
        state.phase = voice::Phase::Followup;
        state.problem = problem;
    });
    let since = std::time::Instant::now();
    let heard = listen_for_speech(app, &settings, claim, &|| {
        !voice::session_idle(since, std::time::Instant::now())
    });
    let ours = voice
        .follow_up
        .lock()
        .expect("follow-up poisoned")
        .take()
        .is_some();
    match (ours, heard) {
        // Summoned, not woken: the next question is the session's, whatever
        // the wake word is set to.
        (true, Ok(Some(lease))) => follow_up_turn(app, id, lease, VoiceEvent::Summoned),
        // Two silent minutes end it, guarded by this turn, so a press that
        // just started one is left be.
        (true, Ok(None)) => end_voice_session(app, Some(id)),
        // A microphone that will not open ends it too — saying why, rather
        // than a tone and a card that vanished (§28.6).
        (true, Err(message)) => {
            end_session_on_problem(app, id, message);
        }
        (false, _) => {}
    }
}

/// Watch the microphone for the length of the window. On speech, the claim
/// that heard it comes back rewound to `voice_preroll_ms` before the first
/// speech frame (§28.6 *The follow-up window hands its audio to the turn*):
/// re-claiming at the moment of detection would drop exactly the words that
/// were detected.
///
/// `claim` is one to keep listening on rather than a fresh one (a session's
/// turn nobody spoke into); `open` is how long to listen — the window's
/// eight seconds, or a session's idle limit. `Ok(None)` is nobody speaking
/// before it closed; `Err` is a microphone that would not open, which a
/// session has to tell apart from silence (§28.6).
fn listen_for_speech(
    app: &tauri::AppHandle,
    settings: &voice_settings::VoiceSettings,
    claim: Option<audio::Lease>,
    open: &dyn Fn() -> bool,
) -> Result<Option<audio::Lease>, String> {
    let mut lease = match claim {
        // Forget the silence it already heard; the rewind below can still
        // reach back into it for the preroll.
        Some(mut lease) => {
            lease.restart();
            lease
        }
        None => audio::listen(settings.input_device.as_deref())?,
    };
    let origin = lease.position();
    let mut pointer = wake::EndPointer::new(audio::CAPTURE_RATE);
    // 16 kHz samples handed to pointers before this one. The window outlasts
    // `voice_no_speech_s`, and a pointer that has said `NoSpeech` has finished
    // for good — it will not hear speech that comes after — so it is
    // replaced, and its successor's onset counted from where it began.
    let mut fed = 0usize;
    let mut before = 0usize;
    let voice = app.state::<Voice>();
    while open()
        && voice
            .follow_up
            .lock()
            .expect("follow-up poisoned")
            .is_some()
    {
        std::thread::sleep(level_interval());
        let fresh = lease.since();
        if fresh.is_empty() {
            continue;
        }
        emit_level(app, &fresh);
        fed += fresh.len();
        let ending = pointer.push(&fresh);
        if let Some(onset) = pointer.first_speech_sample() {
            // Nothing holds the microphone only if it closed under us:
            // as good as a window that closed.
            let Some(per_ms) = audio::raw_per_ms() else {
                return Ok(None);
            };
            let per_16k = per_ms / (audio::CAPTURE_RATE as f64 / 1000.0);
            let onset_raw = origin + ((before + onset) as f64 * per_16k) as usize;
            let preroll = (wake::PREROLL_MS as f64 * per_ms) as usize;
            lease.rewind_to(onset_raw.saturating_sub(preroll));
            return Ok(Some(lease));
        }
        if ending.is_some() {
            pointer = wake::EndPointer::new(audio::CAPTURE_RATE);
            before = fed;
        }
    }
    Ok(None)
}

/// The follow-up's claim becomes the turn's: `Idle → Listening` with no
/// chime and no new claim, and end-pointing carries on from the preroll, so
/// the words that opened the window are in the utterance (§28.6).
///
/// `event` is what starts it: `WakeWord` after a wake-word reply, `Summoned`
/// inside a session (which needs no wake word, and continues the session).
fn follow_up_turn(app: &tauri::AppHandle, finished: u64, lease: audio::Lease, event: VoiceEvent) {
    let settings = voice_settings::load(app);
    let voice = app.state::<Voice>();
    // The claim is installed by the same step that starts the turn, guarded
    // by the turn that opened the window.
    let started = voice.transition(&settings, event, Some(finished), Some(lease));
    let Some(done) = started.filter(|d| d.action == Action::StartListening) else {
        // Something else got there first, or voice or the wake word was
        // switched off mid-window; an unused claim drops with `released`.
        sync_wake_word(app);
        return;
    };
    let id = done.id;
    drop(done.released);
    show_voice_state(app, None);
    overlay_for(app, id, |state| {
        state.phase = voice::Phase::Listening;
        state.transcript = None;
        state.problem = None;
    });
    end_point(app, id);
}

/// What the overlay is showing (§28.6) — the `voice://utterance` payload.
///
/// Held in state as well as pushed, because a window that is created and
/// emitted to in the same breath has no page yet to hear it — the exact race
/// `sidecar::LastState` exists for, and the reason the overlay used to sit on
/// "…" forever (Christer, 2026-08-30).
#[derive(Default, Clone, serde::Serialize)]
pub struct OverlayState {
    phase: voice::Phase,
    /// What was heard, as soon as the service says so — long before the reply.
    transcript: Option<String>,
    problem: Option<String>,
    /// What a click does, derived from the phase and the trigger.
    hint: Option<voice::Hint>,
    /// `voice_followup_s` in `followup`, for the draining bar; else `None`.
    followup_s: Option<u32>,
}

#[derive(Default)]
struct Overlay(Mutex<OverlayState>);

/// What the overlay should be showing right now. Asked for on load, because
/// the events that got it here were emitted before there was a page.
#[tauri::command]
fn overlay_state(app: tauri::AppHandle) -> OverlayState {
    app.state::<Overlay>()
        .0
        .lock()
        .expect("overlay poisoned")
        .clone()
}

/// A click anywhere on the overlay (§28.6 *The overlay can be clicked*). The
/// page sends nothing of its own; the shell decides from its own state, by
/// the same table the hint was drawn from.
#[tauri::command]
fn voice_overlay_click(app: tauri::AppHandle) {
    let phase = app
        .state::<Overlay>()
        .0
        .lock()
        .expect("overlay poisoned")
        .phase;
    let (end_pointed, session) = overlay_view(&app);
    match voice::hint(phase, end_pointed, session) {
        Some(voice::Hint::Done) => on_voice_event(&app, VoiceEvent::HotkeyUp),
        Some(voice::Hint::Stop) => on_voice_event(&app, VoiceEvent::Cancelled),
        Some(voice::Hint::End) => end_voice_session(&app, None),
        Some(voice::Hint::Open) => {
            // An open follow-up window closes with the overlay: a microphone
            // listening behind a hidden overlay is the one thing the
            // draining bar exists to show.
            app.state::<Voice>()
                .follow_up
                .lock()
                .expect("follow-up poisoned")
                .take();
            hide_overlay(&app, None);
            show_main_window(&app);
        }
        None => {}
    }
}

/// Update what the overlay shows, and make sure it is up. For the main
/// thread's own transitions and the shell's own messages; a worker speaking
/// for a turn uses `overlay_for`.
fn overlay(app: &tauri::AppHandle, change: impl FnOnce(&mut OverlayState)) {
    ensure_overlay(app);
    if publish(app, change) {
        reveal(app);
    }
}

/// `overlay`, on behalf of turn `id` — and only while it is the turn in
/// flight, checked under the turn lock and published before it is let go.
/// A worker that lost its turn (stopped, discarded, replaced) must not put
/// *Working on it · click to stop* back over an idle shell, or over the next
/// turn's *Listening*. Returns whether it was still current.
fn overlay_for(app: &tauri::AppHandle, id: u64, change: impl FnOnce(&mut OverlayState)) -> bool {
    // Built before the lock: building a window waits on the main thread, and
    // the main thread may be waiting on this lock.
    ensure_overlay(app);
    let shown = {
        let voice = app.state::<Voice>();
        let turn = voice.turn.lock().expect("turn poisoned");
        if turn.id != id {
            return false;
        }
        publish(app, change)
    };
    if shown {
        reveal(app);
    }
    true
}

/// Change the held state and emit it, in one critical section so emits
/// reach the page in the order the state changed. An emit is a message to
/// the event loop, not a wait on it, so it is safe under a lock. Returns
/// whether the window should be up.
fn publish(app: &tauri::AppHandle, change: impl FnOnce(&mut OverlayState)) -> bool {
    let (end_pointed, session) = overlay_view(app);
    let state = app.state::<Overlay>();
    let mut held = state.0.lock().expect("overlay poisoned");
    change(&mut held);
    held.hint = voice::hint(held.phase, end_pointed, session);
    held.followup_s = voice::followup_s(held.phase, session);
    if let Some(window) = app.get_webview_window("overlay") {
        let _ = window.emit(voice::UTTERANCE_EVENT, &*held);
    }
    // Idle with nothing to say: the page hides itself after a beat so the
    // last thing said stays readable.
    !(held.phase == voice::Phase::Idle && held.problem.is_none())
}

/// What the hint and the bar are derived from besides the phase: the trigger
/// that started listening, and whether a session is open — one lock, so the
/// two are from the same moment.
fn overlay_view(app: &tauri::AppHandle) -> (bool, bool) {
    app.state::<Voice>()
        .machine
        .lock()
        .expect("voice machine poisoned")
        .as_ref()
        .map(|m| (m.end_pointed(), m.in_session()))
        .unwrap_or((false, false))
}

/// Show the overlay where it belongs, if it is not up already. Outside every
/// lock: asking a window whether it is visible waits on the main thread.
fn reveal(app: &tauri::AppHandle) {
    if let Some(window) = app.get_webview_window("overlay") {
        if !window.is_visible().unwrap_or(false) {
            place_overlay(app, &window);
            let _ = window.show();
        }
    }
}

/// The overlay goes now, not after the idle dwell: the follow-up window
/// closed unheard and there was nothing new to read, or *open* put the main
/// window up instead (§28.6). With a `guard`, only while that turn is still
/// the one in flight.
fn hide_overlay(app: &tauri::AppHandle, guard: Option<u64>) {
    let idle = |state: &mut OverlayState| {
        state.phase = voice::Phase::Idle;
        state.problem = None;
    };
    let current = match guard {
        Some(id) => overlay_for(app, id, idle),
        None => {
            overlay(app, idle);
            true
        }
    };
    if current {
        if let Some(window) = app.get_webview_window("overlay") {
            let _ = window.hide();
        }
    }
}

/// Bottom centre of the work area of the monitor under the cursor, every time
/// it is shown (§28.6 *The overlay's shape*) — the screen being looked at,
/// found the way `open_quicknote` finds it. Left where it was if there is no
/// monitor to be found.
fn place_overlay(app: &tauri::AppHandle, window: &tauri::WebviewWindow) {
    let Ok(cursor) = app.cursor_position() else {
        return;
    };
    let Some(monitor) = app.monitor_from_point(cursor.x, cursor.y).ok().flatten() else {
        return;
    };
    let area = monitor.work_area();
    let point = voice::overlay_position(
        quicknote::Rect {
            x: area.position.x as f64,
            y: area.position.y as f64,
            width: area.size.width as f64,
            height: area.size.height as f64,
        },
        monitor.scale_factor(),
        voice::OVERLAY_SIZE,
    );
    let _ = window.set_position(tauri::Position::Physical(tauri::PhysicalPosition {
        x: point.x as i32,
        y: point.y as i32,
    }));
}

/// Create the overlay window if it is not there. Hidden until something shows
/// it, so building it costs nothing visible — and built when voice is
/// switched on, not on the first turn, so that turn does not wait for a
/// webview (§28.6).
///
/// Not transparent: the card is the window, edge to edge. A transparent
/// window is a platform feature WebKitGTK and macOS each grant differently,
/// and without it the margin around a rounded card renders as a box.
fn ensure_overlay(app: &tauri::AppHandle) {
    if app.get_webview_window("overlay").is_some() {
        return;
    }
    let _ = tauri::WebviewWindowBuilder::new(
        app,
        "overlay",
        tauri::WebviewUrl::App("overlay.html".into()),
    )
    .title("Turminder")
    .inner_size(voice::OVERLAY_SIZE.0, voice::OVERLAY_SIZE.1)
    .resizable(false)
    .decorations(false)
    .always_on_top(true)
    .skip_taskbar(true)
    .focused(false)
    .visible(false)
    .build();
}

/// Create the quick-note box if it is not there yet (§28.7), built exactly
/// like `ensure_overlay`: undecorated, always on top, absent from the
/// taskbar, and hidden until the tray item actually needs it. Nothing is
/// fetched from the service, so it opens instantly in either mode.
fn ensure_quicknote(app: &tauri::AppHandle) -> Option<tauri::WebviewWindow> {
    if let Some(window) = app.get_webview_window("quicknote") {
        return Some(window);
    }
    tauri::WebviewWindowBuilder::new(
        app,
        "quicknote",
        tauri::WebviewUrl::App("quicknote.html".into()),
    )
    .title("Quick note")
    .inner_size(360.0, 150.0)
    .resizable(false)
    .decorations(false)
    .always_on_top(true)
    .skip_taskbar(true)
    .focused(false)
    .visible(false)
    .build()
    .ok()
}

/// Open the quick-note box where the tray says to (§28.7): the last rect a
/// platform handed over on a tray click, or the cursor when the platform
/// never gives one at all.
fn open_quicknote(app: &tauri::AppHandle) {
    let Some(window) = ensure_quicknote(app) else {
        return;
    };
    let size = window
        .inner_size()
        .map(|s| (s.width as f64, s.height as f64))
        .unwrap_or((360.0, 150.0));
    let cursor = app
        .cursor_position()
        .map(|p| quicknote::Point { x: p.x, y: p.y })
        .unwrap_or(quicknote::Point { x: 0.0, y: 0.0 });
    let work_area = app
        .monitor_from_point(cursor.x, cursor.y)
        .ok()
        .flatten()
        .map(|m| {
            let area = m.work_area();
            quicknote::Rect {
                x: area.position.x as f64,
                y: area.position.y as f64,
                width: area.size.width as f64,
                height: area.size.height as f64,
            }
        })
        // No monitor found for the cursor's own point should not happen, but
        // a wide-open area beats refusing to show the box at all.
        .unwrap_or(quicknote::Rect {
            x: 0.0,
            y: 0.0,
            width: 1920.0,
            height: 1080.0,
        });
    let rect = *app
        .state::<LastTrayRect>()
        .0
        .lock()
        .expect("tray rect poisoned");
    let point = match rect {
        Some(r) => quicknote::place_below_or_above(r, size, work_area),
        None => quicknote::place_at_cursor(cursor, size, work_area),
    };
    let _ = window.set_position(tauri::Position::Physical(tauri::PhysicalPosition {
        x: point.x as i32,
        y: point.y as i32,
    }));
    let _ = window.show();
    let _ = window.set_focus();
}

/// `quicknote_send {text}` (§28.7): the page's only door to the service. The
/// text arrives from shell chrome no page or payload can reach, so it goes as
/// the one user-authored field — the vault token, the idempotency key and the
/// serialization key are all decided here, and the page never sees any of
/// them.
#[tauri::command]
fn quicknote_send(app: tauri::AppHandle, text: String) -> Result<(), String> {
    let Some(connection) = current_connection(&app) else {
        return Err("Couldn't reach Turminder — is it running? Your note is still here.".into());
    };
    let pending = &app.state::<quicknote::Pending>();
    let key = quicknote::key_for(pending, &text);
    let result = quicknote::send(&connection, &text, &key);
    if result.is_ok() {
        quicknote::clear(pending);
    }
    result
}

/// Boot the bundled service, then join the window and the socket to it.
///
/// Blocking work on a blocking thread: `sidecar::start` mints a token with one
/// child process and waits on `/healthz` with another, and neither belongs on
/// an async executor.
fn start_bundled(app: tauri::AppHandle) {
    tauri::async_runtime::spawn_blocking(move || match sidecar::start(&app) {
        Ok(started) => {
            let connection = Connection {
                base_url: started.base_url(),
                token: started.token.clone(),
                device: BUNDLED_DEVICE.to_string(),
            };
            set_device(&app, Some(&connection));
            let _ = open_service_window(&app, &connection);
            let sidecars = app.state::<Sidecars>();
            let mut slot = sidecars.0.lock().expect("sidecar slot poisoned");
            if let Some(previous) = slot.take() {
                previous.stop();
            }
            *slot = Some(started);
            drop(slot);
            // Nothing to send a quick note to until the sidecar answered
            // `/healthz` — this is the moment that stopped being true (§28.7).
            announce_voice(&app, None);
        }
        Err(message) => sidecar::announce(&app, "failed", message),
    });
}

fn stop_sidecar(app: &tauri::AppHandle) {
    let sidecars = app.state::<Sidecars>();
    let taken = sidecars.0.lock().expect("sidecar slot poisoned").take();
    if let Some(sidecar) = taken {
        sidecar.stop();
    }
}

/// `GET /api/whoami` — the pairing probe (§29.5), reused here for exactly what
/// it was built for: proving a token authenticates, and saying as what.
async fn verify(connection: &Connection) -> Result<String, String> {
    let url = format!("{}/api/whoami", connection.base_url);
    tauri::async_runtime::spawn_blocking({
        let token = connection.token.clone();
        move || whoami(&url, &token)
    })
    .await
    .map_err(|e| e.to_string())?
}

fn whoami(url: &str, token: &str) -> Result<String, String> {
    let response = http::get(url, Some(token), std::time::Duration::from_secs(10))?;
    if response.status == 401 {
        return Err("that token was refused — it may have been revoked".into());
    }
    if response.status != 200 {
        return Err(format!("the service answered {}", response.status));
    }
    Ok(serde_json::from_str::<serde_json::Value>(&response.text())
        .ok()
        .and_then(|v| v.get("device").and_then(|d| d.as_str().map(str::to_string)))
        .unwrap_or_else(|| "this device".to_string()))
}

fn open_service_window(app: &tauri::AppHandle, connection: &Connection) -> Result<(), String> {
    let window = app.get_webview_window("main").ok_or("no main window")?;
    // The page consumes the fragment and strips it (§24.3) — the same path a
    // scanned QR takes, so there is one flow in the UI rather than two.
    window
        .eval(format!(
            "window.location.replace({})",
            serde_json::to_string(&window_url(connection)).map_err(|e| e.to_string())?
        ))
        .map_err(|e| e.to_string())
}

/// The page's mic button (§28.6): the token handed to the current load of the
/// chat page, and whether a signal is being decided right now.
///
/// The token never leaves the process except in the one call into that page,
/// and is never logged.
#[derive(Default)]
struct PageSignal {
    token: Mutex<TokenSlot>,
    in_flight: std::sync::atomic::AtomicBool,
}

/// The current token, and which load it belongs to. Every load event bumps
/// `generation` and kills the token; a worker announcing to a load stores its
/// token only if no later load has happened since, and sends it after the lock
/// is released — so a call that lands late carries a token already dead.
#[derive(Default)]
struct TokenSlot {
    token: Option<String>,
    generation: u64,
}

/// Clears `in_flight` when the worker is done with it, however it ends — an
/// early return or a panic included — so one bad signal cannot jam the button.
struct InFlight(tauri::AppHandle);

impl Drop for InFlight {
    fn drop(&mut self) {
        self.0
            .state::<PageSignal>()
            .in_flight
            .store(false, Ordering::SeqCst);
    }
}

/// The main window asked to go somewhere (§28.6 *The page's mic button*).
///
/// Answered on the thread the navigation arrives on, from the target alone:
/// anything not the shell's own scheme goes ahead untouched, and everything
/// that is, is refused before the page could unload. Only a signal of exactly
/// the right shape carrying the current token gets further, and only when no
/// earlier one is still being decided — one press is one press, so nothing
/// that can navigate a frame can queue work here. Whether it is honoured also
/// needs the page's URL and the connection — and connect mode's connection is
/// in the OS vault, a DBus round trip — so that goes to a worker, like
/// everything a trigger does that is not a pure transition. Other windows are
/// the shell's own pages and are left alone.
fn on_main_navigation(webview: &tauri::Webview, target: &url::Url) -> bool {
    if webview.label() != "main" {
        return true;
    }
    if page_signal::decide(target, None, None, None) == page_signal::Decision::Allow {
        return true;
    }
    let state = webview.state::<PageSignal>();
    let current = state
        .token
        .lock()
        .expect("page token poisoned")
        .token
        .clone();
    if !page_signal::token_matches(target, current.as_deref()) {
        return false;
    }
    if state
        .in_flight
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_err()
    {
        return false;
    }
    let app = webview.app_handle().clone();
    let guard = InFlight(app.clone());
    let target = target.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = guard;
        page_mic_button(&app, &target);
    });
    false
}

/// The page's mic button, decided from the shell's own state.
///
/// Honoured only while the window shows the connected service's chat page, and
/// only with the current token;
/// then it is one press of *Talk to <name>* — the tray item's own path, so a
/// click while a reply is speaking stops it exactly as the tray's does — or,
/// with voice off, a call into the page so it can say so. Nothing from the
/// page reaches the trigger.
fn page_mic_button(app: &tauri::AppHandle, target: &url::Url) {
    let Some(window) = app.get_webview_window("main") else {
        return;
    };
    let current = window.url().ok();
    let service = current_connection(app).and_then(|c| url::Url::parse(&c.base_url).ok());
    let token = app
        .state::<PageSignal>()
        .token
        .lock()
        .expect("page token poisoned")
        .token
        .clone();
    if page_signal::decide(target, current.as_ref(), service.as_ref(), token.as_deref())
        != page_signal::Decision::Honour
    {
        return;
    }
    if !voice_settings::load(app).enabled {
        let _ = window.eval("window.turminderShellVoice?.(\"off\")");
        return;
    }
    on_tray_click(app, tray::ID_TALK);
}

/// A load event in the main window (§28.6, §33.6).
///
/// Tauri's `Started` is WebKit's *committed*, not the provisional start: by
/// then the new document has replaced the old one, so the token the old page
/// held ends there, as it does again at `Finished`. A finished load of the
/// connected service's chat page then gets a fresh token, with the call that
/// tells it it is in the shell — every finished load, because a reload or a
/// navigation within the service is a new page that knows nothing. The
/// connection may be in the OS vault, so that check runs on a worker, never on
/// the thread the load event arrives on.
fn on_main_page_load(webview: &tauri::Webview, payload: &tauri::webview::PageLoadPayload<'_>) {
    if webview.label() != "main" {
        return;
    }
    let generation = {
        let state = webview.state::<PageSignal>();
        let mut slot = state.token.lock().expect("page token poisoned");
        slot.token = None;
        slot.generation = slot.generation.wrapping_add(1);
        slot.generation
    };
    if payload.event() != tauri::webview::PageLoadEvent::Finished {
        return;
    }
    let app = webview.app_handle().clone();
    let loaded = payload.url().clone();
    tauri::async_runtime::spawn_blocking(move || tell_page_it_is_here(&app, &loaded, generation));
}

/// `turminderShellVoice("here", token)`, only into the chat page. The document
/// that finished loading must be the chat page, and so must the one the window
/// shows now — the call lands on whatever is there when it runs.
///
/// The token is stored under the lock only if `generation` is still the
/// current load, and the call is made after the lock is released: `eval` must
/// never run while holding it, because with Tauri's `tracing` feature it waits
/// for the main thread, and the main thread takes this lock on every load.
fn tell_page_it_is_here(app: &tauri::AppHandle, loaded: &url::Url, generation: u64) {
    let Some(window) = app.get_webview_window("main") else {
        return;
    };
    let service = current_connection(app).and_then(|c| url::Url::parse(&c.base_url).ok());
    let current = window.url().ok();
    if !page_signal::is_chat_page(loaded, service.as_ref())
        || !current.is_some_and(|c| page_signal::is_chat_page(&c, service.as_ref()))
    {
        return;
    }
    // The OS's CSPRNG; a failure is no token, so a button that does nothing.
    let Some(token) = page_signal::mint(|bytes| getrandom::fill(bytes).is_ok()) else {
        return;
    };
    {
        let state = app.state::<PageSignal>();
        let mut slot = state.token.lock().expect("page token poisoned");
        if slot.generation != generation {
            return;
        }
        slot.token = Some(token.clone());
    }
    let _ = window.eval(page_signal::here_script(&token));
}

/// One tray click. Every voice switch lives here (§33.5: shell settings are
/// not reachable from chat), so the list is the whole control surface.
fn on_tray_click(app: &tauri::AppHandle, id: &str) {
    match id {
        // Greyed with no connection (§28.7), so a real click here always has
        // somewhere to send the note.
        tray::ID_QUICKNOTE => open_quicknote(app),
        tray::ID_FILES => open_files_folder(app),
        tray::ID_SHOW => show_main_window(app),
        // Quit is the one exit that stops the service too: a sidecar outliving
        // its shell is an orphan holding the data dir's lock (§28.2).
        tray::ID_QUIT => {
            stop_sidecar(app);
            app.exit(0);
        }
        // Inside a session it reads *End conversation* whatever the turn in
        // it is doing, and that is what it does (§28.6).
        tray::ID_TALK if app.state::<Voice>().in_session() => end_voice_session(app, None),
        // Straight into a turn, or straight out of one — out of listening,
        // or *Stop* on a reply (§28.6). Which is decided by the machine's
        // state, not by the label that was drawn: a menu left open across a
        // state change would otherwise send the wrong one.
        tray::ID_TALK => {
            let idle = app.state::<Voice>().state() == voice::State::Idle;
            on_voice_event(
                app,
                if idle {
                    VoiceEvent::Summoned
                } else {
                    VoiceEvent::Cancelled
                },
            );
        }
        tray::ID_CONNECT => open_connect_screen(app),
        // Forget the mode and go back to the welcome — the discoverable reset
        // (§28.1). It stops the sidecar and drops the socket but **never
        // touches the data dir**: "where should this run" is not "throw my
        // assistant away", and the two must not be one button.
        tray::ID_RESET => {
            let _ = forget(app.clone());
        }
        tray::ID_ENROL => open_enrolment(app),
        // The device lists are a cache (§28.6 *Keeping the tray cheap*);
        // these are how a device plugged in since gets into it.
        tray::ID_RESCAN_INPUTS => rescan_devices(app),
        tray::ID_RESCAN_OUTPUTS => rescan_devices(app),
        tray::ID_VOICE => {
            let Ok(settings) = voice_settings::update(app, |s| s.enabled = !s.enabled) else {
                return;
            };
            // The machine first, so nothing new can start while what is in
            // flight is ended (§28.6 *Switching voice off ends the turn*).
            sync_voice_settings(app, &settings);
            if settings.enabled {
                register_hotkey(app, &settings.hotkey);
                voice_switched_on(app);
            } else {
                unregister_hotkey(app, &settings.hotkey);
                end_turn_for_voice_off(app);
            }
            // The `voice` hello capability follows the switch, so the socket
            // is rebuilt rather than left claiming the old answer (§28.6).
            reconnect_device(app);
            sync_wake_word(app);
            announce_voice(app, None);
        }
        tray::ID_WAKE => {
            let Ok(settings) = voice_settings::update(app, |s| s.wake_word = !s.wake_word) else {
                return;
            };
            sync_voice_settings(app, &settings);
            sync_wake_word(app);
            announce_voice(app, None);
        }
        tray::ID_QUIET => {
            let Ok(settings) = voice_settings::update(app, |s| s.quiet = !s.quiet) else {
                return;
            };
            sync_voice_settings(app, &settings);
            if settings.quiet {
                let voice = app.state::<Voice>();
                voice.spoken.clear();
                // A delivery being read aloud stops mid-sentence (§28.6); a
                // reply somebody asked for does not — quiet silences what
                // comes next, not what was just requested. A session is the
                // exception, and already ended above: quiet is one of its
                // endings, and an ending stops what is in flight.
                let playing = voice
                    .delivery_speaker
                    .lock()
                    .expect("speaker slot poisoned")
                    .take();
                if let Some(speaker) = playing {
                    speaker.stop();
                }
            }
            // Leaving quiet mode releases everything that was held (§28.6).
            if !settings.quiet {
                release_held(app);
            }
            // The wake word is inert in quiet mode (§28.6), so the detector
            // goes down with it rather than listening to a muted room.
            sync_wake_word(app);
            announce_voice(app, None);
        }
        other => {
            if let Some(choice) = tray::device_choice(other, tray::INPUT_PREFIX) {
                let _ = voice_settings::update(app, |s| s.input_device = choice);
            } else if let Some(choice) = tray::device_choice(other, tray::OUTPUT_PREFIX) {
                let _ = voice_settings::update(app, |s| s.output_device = choice);
            } else {
                return;
            }
            // Take effect now rather than "next time": the detector holds the
            // microphone open all day when the wake word is on, so without a
            // restart the new device would never be reached (§28.6).
            stop_detector(app);
            sync_wake_word(app);
            announce_voice(app, None);
        }
    }
}

/// *Show Turminder*, and the overlay's *open*.
fn show_main_window(app: &tauri::AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.set_focus();
    }
}

/// Voice switched on: the device lists enumerated afresh and the overlay
/// built hidden, both now rather than on the first turn (§28.6).
fn voice_switched_on(app: &tauri::AppHandle) {
    rescan_devices(app);
    ensure_overlay(app);
}

/// *Open files folder* (§28.8): `~/Turminder` in connect mode — created if it is
/// not there yet, so the file manager has something to open, and the next sync
/// cycle fills it — and the store itself, `<data dir>/files`, in bundled mode.
fn open_files_folder(app: &tauri::AppHandle) {
    let folder = match mode::load(app) {
        Some(Mode::Connect) => filesync::folder().and_then(|folder| {
            std::fs::create_dir_all(&folder).map_err(|e| e.to_string())?;
            Ok(folder)
        }),
        Some(Mode::Bundled) => platform::data_dir().map(|dir| dir.join("files")),
        None => return,
    };
    let opened = folder.and_then(|folder| {
        platform::open_in_file_manager(&folder)
            .map_err(|problem| format!("{problem}; the folder is {}", folder.display()))
    });
    if let Err(problem) = opened {
        // On the tray tooltip, where the menu's other failures already go:
        // there is no window this belongs in, and the shell raises no
        // notification about the files folder (§28.8). What happened, then
        // where the folder is, so it can be opened by hand (§28.2).
        announce_voice(
            app,
            Some(&format!("Couldn't open the files folder: {problem}")),
        );
    }
}

/// Back to the first screen without forgetting anything (§28.1).
///
/// The chooser and the connect form live in `dist/index.html`, which is what
/// the window shows before a mode is picked. Reaching it from the tray is what
/// makes connect mode findable on an install that chose bundled on day one —
/// the mode and the stored connection are left alone until something is
/// actually chosen.
fn open_connect_screen(app: &tauri::AppHandle) {
    go_home(app, Some("connect"));
}

/// The "say it five times" screen (§28.6, V7.2), in its own small window so it
/// does not replace whatever the main one is showing.
fn open_enrolment(app: &tauri::AppHandle) {
    // The detector owns the microphone; enrolment needs it.
    stop_detector(app);
    if app.get_webview_window("enroll").is_none() {
        let built = tauri::WebviewWindowBuilder::new(
            app,
            "enroll",
            tauri::WebviewUrl::App("enroll.html".into()),
        )
        .title("Teach Turminder its name")
        .inner_size(460.0, 420.0)
        .resizable(false)
        .build();
        if built.is_err() {
            return;
        }
    }
    if let Some(window) = app.get_webview_window("enroll") {
        let _ = window.show();
        let _ = window.set_focus();
    }
}

/// Rebuild the device socket so its `hello` carries the current capabilities.
fn reconnect_device(app: &tauri::AppHandle) {
    let connection = current_connection(app);
    set_device(app, connection.as_ref());
}

/// Render everything quiet mode held back (§28.6).
fn release_held(app: &tauri::AppHandle) {
    let devices = app.state::<Devices>();
    let slot = devices.0.lock().expect("device slot poisoned");
    if let Some(client) = slot.as_ref() {
        client.release_held();
    }
}

fn register_hotkey(app: &tauri::AppHandle, chord: &str) {
    use tauri_plugin_global_shortcut::GlobalShortcutExt;
    match chord.parse::<Shortcut>() {
        Ok(shortcut) => {
            if let Err(e) = app.global_shortcut().register(shortcut) {
                // A chord another app already owns is a real, common outcome —
                // and it must not stop the shell from starting.
                eprintln!("cannot register {chord}: {e}");
            }
        }
        Err(e) => eprintln!("{chord} is not a shortcut: {e}"),
    }
}

fn unregister_hotkey(app: &tauri::AppHandle, chord: &str) {
    use tauri_plugin_global_shortcut::GlobalShortcutExt;
    if let Ok(shortcut) = chord.parse::<Shortcut>() {
        let _ = app.global_shortcut().unregister(shortcut);
    }
}

/// What the window asks about voice — the overlay and the connect screen both
/// want to know whether the microphone is on.
#[tauri::command]
fn voice_status(app: tauri::AppHandle) -> voice_settings::VoiceSettings {
    voice_settings::load(&app)
}

#[tauri::command]
fn set_voice_enabled(app: tauri::AppHandle, enabled: bool) -> Result<(), String> {
    let settings = voice_settings::update(&app, |s| s.enabled = enabled)?;
    sync_voice_settings(&app, &settings);
    if settings.enabled {
        register_hotkey(&app, &settings.hotkey);
        voice_switched_on(&app);
    } else {
        unregister_hotkey(&app, &settings.hotkey);
        end_turn_for_voice_off(&app);
    }
    reconnect_device(&app);
    sync_wake_word(&app);
    announce_voice(&app, None);
    Ok(())
}

/* ── The wake word (§28.6, V7) ───────────────────────────────────────────── */

/// Start or stop the detector to match the settings.
///
/// Called from every switch that could change the answer, and idempotent, so
/// there is one place that decides whether this machine is listening — a
/// detector nobody remembered to stop is exactly what §28.6's containment
/// paragraph promises cannot happen.
fn sync_wake_word(app: &tauri::AppHandle) {
    let enrolling = app
        .get_webview_window("enroll")
        .is_some_and(|w| w.is_visible().unwrap_or(false));
    match_wake_word(app, enrolling);
}

/// `sync_wake_word`, told whether the enrolment window is open. While it is,
/// no detector runs (§28.6 *Re-enrolling replaces the live template*): the
/// check that follows training is the person saying the name, and a live
/// detector would answer it with a real turn.
fn match_wake_word(app: &tauri::AppHandle, enrolling: bool) {
    let settings = voice_settings::load(app);
    let path = voice_settings::wakeword_path(app).ok();
    let enrolled = path.as_ref().is_some_and(|p| p.exists());
    let template = path
        .as_ref()
        .and_then(|p| std::fs::metadata(p).ok())
        .and_then(|m| m.modified().ok());
    let want = settings.enabled && settings.wake_word && enrolled && !enrolling;
    let voice = app.state::<Voice>();
    let mut slot = voice.detector.lock().expect("detector slot poisoned");

    // Running with the template as it is now: nothing to do. Running with
    // one that has since been re-trained is as wrong as not running at all.
    if want && slot.as_ref().is_some_and(|live| live.loaded == template) {
        return;
    }
    if let Some(live) = slot.take() {
        live.thread.stop();
    }
    let Some(path) = path.filter(|_| want) else {
        return;
    };
    let handle = app.clone();
    match wake::DetectorThread::start(
        path.to_string_lossy().into_owned(),
        settings.sensitivity,
        settings.input_device.clone(),
        // Handed off rather than run on the detector's own thread: a turn
        // start redraws the tray, which waits on the main thread — and the
        // main thread may be here, joining this very detector.
        move || {
            let handle = handle.clone();
            tauri::async_runtime::spawn_blocking(move || {
                on_voice_event(&handle, VoiceEvent::WakeWord)
            });
        },
    ) {
        Ok(thread) => {
            *slot = Some(voice::LiveDetector {
                thread,
                loaded: template,
            })
        }
        Err(message) => eprintln!("wake word off: {message}"),
    }
}

/// Enrolment state: the takes, held in memory until they are trained (§28.6).
#[derive(Default)]
struct Enrolment(std::sync::Mutex<Vec<Vec<u8>>>);

/// The name to say. From `welcome` (D.2) when the socket has had one, and the
/// drone's own name before that (§12.1).
#[tauri::command]
fn instance_name(app: tauri::AppHandle) -> String {
    let devices = app.state::<Devices>();
    let slot = devices.0.lock().expect("device slot poisoned");
    slot.as_ref()
        .and_then(|client| client.instance_name())
        .unwrap_or_else(|| "Turminder".to_string())
}

/// Record one take of the phrase, end-pointed like a real utterance.
///
/// Returns how many takes are held. The buffer lives in memory and nothing is
/// written until `enrol_train` — the takes are recordings of a person, and only
/// the derived template ever reaches the disk (§28.6).
#[tauri::command]
async fn enrol_record(app: tauri::AppHandle) -> Result<usize, String> {
    let settings = voice_settings::load(&app);
    let wav = tauri::async_runtime::spawn_blocking(move || -> Result<Vec<u8>, String> {
        let mut lease = audio::listen(settings.input_device.as_deref())?;
        let mut pointer = wake::EndPointer::new(audio::CAPTURE_RATE);
        let deadline = std::time::Instant::now()
            + std::time::Duration::from_secs(wake::MAX_UTTERANCE_S as u64);
        loop {
            std::thread::sleep(std::time::Duration::from_millis(40));
            let fresh = lease.since();
            if !fresh.is_empty() && pointer.push(&fresh).is_some() {
                break;
            }
            if std::time::Instant::now() >= deadline {
                break;
            }
        }
        if !pointer.heard_speech() {
            return Err("nothing was said — try again, a little louder".into());
        }
        Ok(lease.wav())
    })
    .await
    .map_err(|e| e.to_string())??;

    let takes = app.state::<Enrolment>();
    let mut held = takes.0.lock().expect("enrolment poisoned");
    held.push(wav);
    Ok(held.len())
}

/// Train from the takes and keep the model. The takes go out of scope here.
#[tauri::command]
fn enrol_train(app: tauri::AppHandle) -> Result<(), String> {
    let name = instance_name(app.clone());
    let takes = {
        let state = app.state::<Enrolment>();
        let mut held = state.0.lock().expect("enrolment poisoned");
        std::mem::take(&mut *held)
    };
    let path = voice_settings::wakeword_path(&app)?;
    wake::train(&name, takes, &path.to_string_lossy())?;
    // Trained is not the same as on: the tray's checkbox is the switch, and
    // enrolling is what makes it clickable. The phrase is remembered so the
    // tray can say what it is listening for (§28.6, V7.4).
    let settings = voice_settings::update(&app, |s| {
        s.wake_word = true;
        s.wake_phrase = Some(name.clone());
    })?;
    // The machine has to hear it too, or the detector the window's close
    // starts would fire into an `(Idle, WakeWord)` it still thinks is off.
    sync_voice_settings(&app, &settings);
    // No detector yet: the verify take comes next, and it is the person
    // saying the name — a live detector would answer it with a real turn.
    // Closing the enrolment window starts one, on this template (§28.6).
    announce_voice(&app, None);
    Ok(())
}

/// One more take, checked against the model that was just written (§28.6).
///
/// A model that cannot hear the voice that trained it is worse than no model,
/// because the tray would say it was ready.
#[tauri::command]
async fn enrol_verify(app: tauri::AppHandle) -> Result<bool, String> {
    let settings = voice_settings::load(&app);
    let path = voice_settings::wakeword_path(&app)?;
    tauri::async_runtime::spawn_blocking(move || -> Result<bool, String> {
        let mut lease = audio::listen(settings.input_device.as_deref())?;
        let mut pointer = wake::EndPointer::new(audio::CAPTURE_RATE);
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
        loop {
            std::thread::sleep(std::time::Duration::from_millis(40));
            let fresh = lease.since();
            if !fresh.is_empty() && pointer.push(&fresh).is_some() {
                break;
            }
            if std::time::Instant::now() >= deadline {
                break;
            }
        }
        // The whole take, not the tail: the detector scores a phrase, and
        // handing it the last frame would score half a word.
        let heard = audio::wav_samples_of(&lease.wav());
        wake::verify(&path.to_string_lossy(), &heard, settings.sensitivity)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Throw the takes away and start over.
#[tauri::command]
fn enrol_reset(app: tauri::AppHandle) {
    app.state::<Enrolment>()
        .0
        .lock()
        .expect("enrolment poisoned")
        .clear();
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .manage(Devices::default())
        .manage(Sidecars::default())
        .manage(sidecar::LastState::default())
        .manage(Voice::default())
        .manage(Enrolment::default())
        .manage(HomeUrl::default())
        .manage(Overlay::default())
        .manage(LastTrayRect::default())
        .manage(PageSignal::default())
        .manage(tray::Live::default())
        .manage(quicknote::Pending::default())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_autostart::init(
            MacosLauncher::LaunchAgent,
            None,
        ))
        .plugin(
            tauri_plugin_global_shortcut::Builder::new()
                // Both edges: press starts listening, release ends the
                // utterance (§28.6). The plugin reports them separately, which
                // is exactly the shape push-to-talk wants.
                .with_handler(|app, _shortcut, event| {
                    let voice_event = match event.state() {
                        ShortcutState::Pressed => VoiceEvent::HotkeyDown,
                        ShortcutState::Released => VoiceEvent::HotkeyUp,
                    };
                    on_voice_event(app, voice_event);
                })
                .build(),
        )
        // The page's mic button (§28.6): a navigation hook and a call into the
        // page after it loads, not a command — the service's page gains no
        // channel to native code.
        .plugin(
            tauri::plugin::Builder::<tauri::Wry>::new("page-signal")
                .on_navigation(on_main_navigation)
                .on_page_load(on_main_page_load)
                .build(),
        )
        .invoke_handler(tauri::generate_handler![
            status,
            boot_state,
            choose_bundled,
            choose_connect,
            connect_to,
            forget,
            set_autostart,
            autostart_enabled,
            voice_status,
            set_voice_enabled,
            instance_name,
            enrol_record,
            enrol_train,
            enrol_verify,
            enrol_reset,
            overlay_state,
            voice_overlay_click,
            quicknote_send
        ])
        .setup(|app| {
            let handle = app.handle().clone();
            // Before anything navigates away: this is the only moment the
            // shell's own origin is on the window to be read (§28.1).
            if let Some(window) = app.get_webview_window("main") {
                if let Ok(url) = window.url() {
                    *app.state::<HomeUrl>().0.lock().expect("home url poisoned") = Some(url);
                }
            }
            // Tray first: closing the window must leave something to come back
            // to, and a shell with no tray and no window is a process nobody
            // can reach (§28.2).
            // The one enumeration a launch costs (§28.6): everything after
            // reads the cache, and only voice switched on or *Rescan devices*
            // pays for another.
            audio::rescan_devices();
            let inputs = menu_inputs(&handle);
            let settings = inputs.settings.clone();
            let (menu, talk) = tray::build(&handle, &inputs, voice::State::Idle, false)?;
            TrayIconBuilder::with_id(tray::TRAY_ID)
                .icon(app.default_window_icon().unwrap().clone())
                .tooltip("Turminder")
                .menu(&menu)
                .on_menu_event(move |app, event| on_tray_click(app, event.id.as_ref()))
                // macOS and Windows hand over the tray icon's own rectangle on
                // click; the shell keeps the last one for the quick-note box
                // to open against (§28.7). Linux's StatusNotifierItem never
                // emits this event at all — the box falls back to the cursor
                // there, which is why this is a "when we get one", not a
                // "wait for one".
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click { rect, .. } = event {
                        let app = tray.app_handle();
                        // A first pass at scale 1.0 just to find *which*
                        // monitor the icon is on, then the real conversion
                        // with that monitor's own scale factor.
                        let guess = rect.position.to_physical::<f64>(1.0);
                        let scale = app
                            .monitor_from_point(guess.x, guess.y)
                            .ok()
                            .flatten()
                            .map(|m| m.scale_factor())
                            .unwrap_or(1.0);
                        let position = rect.position.to_physical::<f64>(scale);
                        let size = rect.size.to_physical::<f64>(scale);
                        *app.state::<LastTrayRect>()
                            .0
                            .lock()
                            .expect("tray rect poisoned") = Some(quicknote::Rect {
                            x: position.x,
                            y: position.y,
                            width: size.width,
                            height: size.height,
                        });
                    }
                })
                .build(app)?;
            tray::remember(&handle, inputs, talk);
            // Registered only when voice is on: a global hotkey an install is
            // not using is a chord stolen from whatever else wanted it.
            if settings.enabled {
                register_hotkey(&handle, &settings.hotkey);
                ensure_overlay(&handle);
            }
            sync_wake_word(&handle);

            match mode::load(&handle) {
                // Checked here, before anything can recreate it: the sidecar
                // scaffolds a data dir on boot (§12.1), so asking later would
                // race with the very thing that hides the answer.
                Some(Mode::Bundled) if !bundled_data_dir_exists() => {
                    mode::clear(&handle);
                }
                Some(Mode::Bundled) => start_bundled(handle.clone()),
                Some(Mode::Connect) => {
                    if let Some(connection) = store::load() {
                        // Notifications are the shell's own job, so they arrive
                        // with the window closed (§28.2).
                        set_device(&handle, Some(&connection));
                        let _ = open_service_window(&handle, &connection);
                    }
                }
                // First run: the window shows the chooser and nothing starts
                // until someone decides what this install is.
                None => {}
            }
            Ok(())
        })
        .on_window_event(|window, event| {
            // Close is not quit (§28.2): a background assistant that dies when
            // you tidy your desktop is not a background assistant.
            if let WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                let _ = window.hide();
                // The enrolment window going is when the wake word comes
                // back, on whatever template is on disk now (§28.6
                // *Re-enrolling replaces the live template*).
                if window.label() == "enroll" {
                    match_wake_word(window.app_handle(), false);
                }
            }
        })
        .build(tauri::generate_context!())
        .expect("error while building the Turminder shell")
        .run(|app, event| {
            // Every other way out of the process still has to take the sidecar
            // with it — a SIGTERM'd shell that leaks a node process is a data
            // dir nobody else can open.
            if let tauri::RunEvent::Exit = event {
                stop_sidecar(app);
            }
        });
}

#[cfg(test)]
mod tests {
    use super::is_configured;

    /// §28.1: the welcome screen is for a shell that cannot reach an assistant,
    /// and "has a mode" is not the same question.
    #[test]
    fn a_mode_with_nothing_behind_it_is_not_configured() {
        use crate::mode::Mode;
        // Fresh install: no mode, no anything.
        assert!(!is_configured(None, false, false));
        // Bundled is configured by its data dir. Deleting that is what somebody
        // does to start over — and mode.json lives somewhere else entirely, so
        // without this the reset silently half-works and lands them on the
        // service's model form (Christer, 2026-08-30).
        assert!(is_configured(Some(Mode::Bundled), false, true));
        assert!(!is_configured(Some(Mode::Bundled), false, false));
        // Connect is a URL somebody typed. Without it there is nothing to point
        // at, however emphatically mode.json says "connect" — a cleared vault,
        // a `forget`, or an app closed before the link was pasted. Its data dir
        // is somebody else's machine and says nothing either way.
        assert!(!is_configured(Some(Mode::Connect), false, true));
        assert!(is_configured(Some(Mode::Connect), true, false));
    }

    /// The tray sends the window home with a pane name in the fragment, and the
    /// page has to know all of them. A renamed pane would route to nothing and
    /// show a blank window — the same silent-nothing failure as an unregistered
    /// command, which is why it is a test rather than a convention.
    #[test]
    fn every_pane_the_shell_asks_for_is_one_the_page_has() {
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR"));
        let screen = std::fs::read_to_string(root.join("../dist/index.html")).unwrap();
        let source = std::fs::read_to_string(root.join("src/lib.rs")).unwrap();
        let panes = screen
            .split("const PANES = [")
            .nth(1)
            .and_then(|rest| rest.split(']').next())
            .expect("the page's PANES list moved");
        for asked in source.split("go_home(app, Some(\"").skip(1) {
            let name = asked.split('"').next().expect("unterminated pane name");
            assert!(
                panes.contains(&format!("'{name}'")),
                "the shell asks for pane `{name}`, which index.html does not have ({panes})"
            );
        }
    }

    /// Every menu id the tray defines is handled in `on_tray_click`.
    ///
    /// Twice now the reported bug has been "this menu item does nothing"
    /// (Christer, 2026-08-30) — once because a navigation resolved against the
    /// wrong origin, once because an item was added to the menu and never
    /// wired to the dispatch. The second kind is catchable from the source and
    /// this catches it. Device submenu entries are excluded: their ids carry a
    /// device name and are matched by prefix in the fallthrough arm.
    #[test]
    fn every_tray_item_is_wired_to_something() {
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR"));
        let tray = std::fs::read_to_string(root.join("src/tray.rs")).unwrap();
        let dispatch = std::fs::read_to_string(root.join("src/lib.rs")).unwrap();
        let mut checked = 0;
        for line in tray.lines() {
            let Some(rest) = line.trim().strip_prefix("pub const ID_") else {
                continue;
            };
            let name = rest.split(':').next().expect("a const name").trim();
            checked += 1;
            assert!(
                dispatch.contains(&format!("tray::ID_{name} =>")),
                "tray::ID_{name} is in the menu and in no match arm — clicking it does nothing"
            );
        }
        assert!(
            checked >= 6,
            "only found {checked} menu ids; did the naming change?"
        );
    }

    /// The shell's own pages reach it through `window.__TAURI__`, which Tauri
    /// injects **only** when `app.withGlobalTauri` is set — and it defaults to
    /// off. Without it a page's very first statement throws, every handler
    /// below it goes unbound, and the buttons do nothing whatsoever, with no
    /// error anywhere a user can see. Two files have to agree and nothing at
    /// runtime says so, which is exactly the shape of bug a test is for.
    #[test]
    fn the_global_tauri_bridge_is_switched_on() {
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR"));
        let config = std::fs::read_to_string(root.join("tauri.conf.json")).unwrap();
        assert!(
            config.contains("\"withGlobalTauri\": true"),
            "every page in dist/ uses window.__TAURI__, so tauri.conf.json must set \
             app.withGlobalTauri — without it they are all inert"
        );
    }

    /// Every `invoke` name any of the shell's own pages calls must be a
    /// command the shell registered. A typo here is the same silent-nothing
    /// failure as above, one layer down — and the enrolment screen (§28.6) is
    /// a page nobody opens by accident, so a broken one could sit for months.
    #[test]
    fn every_command_the_screens_call_exists() {
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR"));
        let source = std::fs::read_to_string(root.join("src/lib.rs")).unwrap();
        let handler = source
            .split("generate_handler![")
            .nth(1)
            .and_then(|rest| rest.split(']').next())
            .expect("the invoke_handler list moved");
        let registered: Vec<&str> = handler
            .split(',')
            .map(str::trim)
            .filter(|name| !name.is_empty())
            .collect();
        let mut total = 0;
        for page in [
            "index.html",
            "enroll.html",
            "overlay.html",
            "quicknote.html",
        ] {
            let screen = std::fs::read_to_string(root.join("../dist").join(page)).unwrap();
            for piece in screen.split("invoke('").skip(1) {
                let name = piece.split('\'').next().expect("unterminated invoke name");
                total += 1;
                assert!(
                    registered.contains(&name),
                    "{page} invokes `{name}`, which is not in generate_handler! ({registered:?})"
                );
            }
        }
        assert!(total > 0, "the screens invoke nothing at all");
    }

    /// The overlay, the enrolment screen and the quick-note box reach the
    /// shell the same way the first screen does, and break the same way
    /// without it.
    #[test]
    fn every_screen_can_reach_the_shell() {
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR"));
        for page in [
            "index.html",
            "enroll.html",
            "overlay.html",
            "quicknote.html",
        ] {
            let screen = std::fs::read_to_string(root.join("../dist").join(page)).unwrap();
            assert!(
                screen.contains("__TAURI__"),
                "{page} must talk to the shell; if that changed, change this test"
            );
        }
    }
}
