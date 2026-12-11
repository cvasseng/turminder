/**
 * The whole chat client. Deliberately plain: one socket, one message list, no
 * build step. Streaming deltas are transient — history is refetched on connect.
 */
const $ = (id) => document.getElementById(id);

/**
 * Chrome is icons rather than labels. Inline SVG paths, drawn in currentColor,
 * so there is nothing to fetch and nothing to keep in sync with a font.
 */
const ICONS = {
  plus: '<path d="M12 5v14M5 12h14"/>',
  archive:
    '<rect x="3" y="4" width="18" height="4" rx="1"/><path d="M5 8v11a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V8"/><path d="M10 12h4"/>',
  eye: '<path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7-10-7-10-7Z"/><circle cx="12" cy="12" r="3"/>',
  'eye-off':
    '<path d="M9.9 4.24A9.1 9.1 0 0 1 12 4c6.4 0 10 8 10 8a18.5 18.5 0 0 1-2.2 3.2M6.6 6.6A18.5 18.5 0 0 0 2 12s3.6 8 10 8a9.1 9.1 0 0 0 4.2-1"/><path d="M9.9 9.9a3 3 0 0 0 4.2 4.2"/><path d="M2 2l20 20"/>',
  folder:
    '<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z"/>',
  key: '<circle cx="7.5" cy="15.5" r="4.5"/><path d="M10.7 12.3 21 2"/><path d="m16.5 6.5 3 3 2.5-2.5-3-3"/>',
  'panel-close':
    '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M9 4v16"/><path d="m16.5 15-3-3 3-3"/>',
  'panel-open':
    '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M9 4v16"/><path d="m13.5 9 3 3-3 3"/>',
  refresh: '<path d="M21 12a9 9 0 1 1-9-9c2.4 0 4.7 1 6.4 2.6L21 8"/><path d="M21 3v5h-5"/>',
  x: '<path d="M18 6 6 18M6 6l12 12"/>',
  pencil: '<path d="M12 20h9"/><path d="M16.4 3.6a2.1 2.1 0 0 1 3 3L7.5 18.5 3 20l1.5-4.5Z"/>',
  check: '<path d="M20 6 9 17l-5-5"/>',
  'arrow-left': '<path d="M19 12H5"/><path d="m12 19-7-7 7-7"/>',
  send: '<path d="M22 2 11 13"/><path d="M22 2l-7 20-4-9-9-4Z"/>',
  // Filled rather than outlined, and most of the 24px box: a stop control
  // reads at a glance or it has failed at its one job (§9.1).
  stop: '<rect x="5" y="5" width="14" height="14" rx="2" fill="currentColor"/>',
  trash:
    '<path d="M3 6h18"/><path d="M8 6V4h8v2"/><path d="M18.5 6 17.6 20a1 1 0 0 1-1 1H7.4a1 1 0 0 1-1-1L5.5 6"/><path d="M10 11v6M14 11v6"/>',
  chevron: '<path d="m9 18 6-6-6-6"/>',
  activity: '<path d="M3 12h4l3 8 4-16 3 8h4"/>',
  mic: '<rect x="9" y="2" width="6" height="11" rx="3"/><path d="M5 11a7 7 0 0 0 14 0"/><path d="M12 18v4"/>',
  calls: '<path d="M8 6h13M8 12h13M8 18h13"/><path d="M3 6h.01M3 12h.01M3 18h.01"/>',
  layout:
    '<rect x="3" y="3" width="18" height="18" rx="2"/><path d="M3 9h18"/><path d="M9 21V9"/>',
  expand:
    '<path d="M15 3h6v6"/><path d="M9 21H3v-6"/><path d="M21 3l-7 7"/><path d="M3 21l7-7"/>',
  collapse:
    '<path d="M4 14h6v6"/><path d="M20 10h-6V4"/><path d="M14 10l7-7"/><path d="M3 21l7-7"/>',
  paperclip:
    '<path d="M21.4 11.05 12.25 20.2a5.5 5.5 0 0 1-7.78-7.78l9.2-9.2a3.67 3.67 0 1 1 5.18 5.19l-9.2 9.19a1.83 1.83 0 1 1-2.6-2.6l8.5-8.48"/>',
  logout:
    '<path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><path d="m16 17 5-5-5-5"/><path d="M21 12H9"/>',
  // The strip's account overflow at phone width (§9.1) — three filled dots
  // read as "more" without a label the strip has no room for.
  more: '<circle cx="5" cy="12" r="1.8" fill="currentColor" stroke="none"/><circle cx="12" cy="12" r="1.8" fill="currentColor" stroke="none"/><circle cx="19" cy="12" r="1.8" fill="currentColor" stroke="none"/>',
  focus: '<circle cx="12" cy="12" r="3"/><path d="M12 3v3M12 18v3M3 12h3M18 12h3"/>',
  'external-link':
    '<path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/><path d="M15 3h6v6"/><path d="M10 14 21 3"/>',
  // Not a delete (§22.1) — a minus, not the trash can already in the map.
  unkeep: '<circle cx="12" cy="12" r="9"/><path d="M8 12h8"/>',
};

function iconSvg(name) {
  return (
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" ' +
    'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">' +
    (ICONS[name] || '') +
    '</svg>'
  );
}

function paintIcon(el, name) {
  el.dataset.icon = name;
  el.innerHTML = iconSvg(name);
}

/** Fill every [data-icon] placeholder in the page markup. */
function paintIcons() {
  for (const el of document.querySelectorAll('[data-icon]')) paintIcon(el, el.dataset.icon);
}

/* TOKEN_KEY and the fragment hand-off live in connect.js, which every page
   served at `/` loads — see the note there. */
const CONV_KEY = 'turminder.conversation';
const COLLAPSED_KEY = 'turminder.sidebarCollapsed';
const ARCHIVED_KEY = 'turminder.showArchived';
/** Which of the drawer's tabs is showing (§9.1); '' is closed. */
const DRAWER_KEY = 'turminder.drawer';
/** Folders the reader has closed in the file tree (§18.5) — see `folderOpen`. */
const FOLDERS_KEY = 'turminder.foldersClosed';
/** The two draggable column widths (§9.1). */
const WIDTH_KEYS = { sidebar: 'turminder.sidebarWidth', drawer: 'turminder.drawerWidth' };
/** Focus mode (§9.1), persisted the same way the sidebar's own collapse is. */
const FOCUS_KEY = 'turminder.focus';

/** App. A `pair_poll_interval_s` — the waiting gate's claim poll (§24.4). */
const PAIR_POLL_MS = 2000;

/** Frames this page needs the server to understand. */
const REQUIRED_FRAMES = [
  'event.list',
  'calls.list',
  'chat.send',
  'chat.stop',
  'chat.history',
  'conversation.list',
  'conversation.close',
  'conversation.delete',
  'form.submit',
  'form.cancel',
  'token.list',
  'token.create',
  'token.revoke',
  'models.list',
  'conversation.model',
];

/** Frames this page renders and would quietly miss if the server were older. */
const EXPECTED_FROM_SERVER = [
  'delivery.missed',
  'event.list.result',
  'event.status',
  'calls.list.result',
  'call.made',
  'chat.activity',
  'chat.retract',
  'chat.stopped',
  'chat.usage',
  'conversation.titled',
  'form.request',
  'token.list.result',
  'token.reveal',
];

function storedWidth(which, fallback) {
  const n = Number(localStorage.getItem(WIDTH_KEYS[which]));
  return Number.isFinite(n) && n > 0 ? Math.round(n) : fallback;
}

/**
 * A hand-edited or older store should cost the tree nothing: anything that is
 * not an array of strings reads as "nothing closed", which is the default the
 * whole scheme is built around.
 */
function readFoldersClosed() {
  try {
    const raw = JSON.parse(localStorage.getItem(FOLDERS_KEY) ?? '[]');
    return Array.isArray(raw) ? raw.filter((x) => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

const state = {
  socket: null,
  instanceName: 'assistant',
  // From `welcome`; null until onboarding has written an identity (§9).
  userName: null,
  // Last settled usage, plus a running estimate while tokens are streaming.
  usage: null,
  streamedChars: 0,
  /**
   * Reasoning is billed output the reader never sees stream (§20.1), and on a
   * thinking model it is most of it — measured at ~68% of billed output tokens
   * on the install this was written against. Counting only the visible deltas
   * made the live figure under-report by a factor of three and then jump when
   * the turn settled, which reads exactly like the counter being wrong.
   */
  reasoningChars: 0,
  turnTokensIn: 0,
  turnTokensOut: 0,
  // Cache accounting for the run in flight (§21.1), accumulated only over the
  // turns whose endpoint actually reported `timings`.
  runEvaluated: 0,
  runBilledTimed: 0,
  conversationId: localStorage.getItem(CONV_KEY) || null,
  mode: 'normal',
  streaming: null,
  /** Conversations with a run in flight — what the stop button acts on. */
  running: new Set(),
  // Set once the server answers a connection with welcome: proof the token is
  // good, and the difference between "reconnect" and "ask for a new token".
  authed: false,
  // Set once the socket opens at all. A refused upgrade never gets this far,
  // which is what separates a bad token from a server that went quiet.
  opened: false,
  greetTimer: null,
  // Sticky once a socket opens and is never greeted: without it the diagnosis
  // is overwritten by the retry a frame later and nobody ever reads it.
  ungreeted: false,
  // The activity block for the turn in flight: a collapsed header with every
  // tool call and the reasoning behind it.
  group: null,
  // Whether the transcript follows new output. True while the reader is at the
  // bottom; the scroll handler owns it, so our own jumps re-affirm it and a
  // scroll up turns it off (see scrollMessages).
  follow: true,
  /** Pending rAF for the scroll handler; one recompute per frame is plenty. */
  jumpTick: null,
  /** Pending rAF for the bottom-pinning loop (see keepPinned). */
  pinTick: null,
  /** When the reader last touched the transcript — wheel, drag, key, touch. */
  gestureAt: 0,
  /** Messages that arrived while the reader was reading something else. */
  unseen: 0,
  conversations: [],
  // form_id -> the rendered element, so a re-sent form replaces rather than stacks.
  forms: new Map(),
  files: {
    entries: [],
    path: null,
    content: null,
    editing: false,
    /** Closed folders, not open ones — open is the default (see `folderOpen`). */
    collapsed: new Set(readFoldersClosed()),
  },
  // Embeds (§22.6): `inChat` is what *this* transcript references, in the order
  // the markers appear — built from the embed.resolve round-trips the slots
  // already make, so the panel needs no list of its own. `entries` is the kept
  // shelf. `pending` holds slots awaiting a resolve, keyed by id because one
  // embed may appear in the conversation twice.
  embeds: { entries: [], inChat: new Map(), pending: new Map() },
  /**
   * The activity panel (§4.2.1). `rows` is a live window over the event
   * lifecycle keyed by event id, filled by `event.list` and kept true by
   * `event.status` pushes — never the source of truth, always re-derivable.
   * `missed` is the "while you were away" list (§7.1): notifies nobody was
   * connected to see, replaced wholesale by each `delivery.missed` on hello.
   * An entry is `{frame, read}`; reading one acks it, which is what keeps it
   * out of the next hello's list.
   */
  activity: { rows: new Map(), deliveries: [], missed: [] },
  /**
   * The request log (§10.8): a live window over `llm_call` rows, newest
   * first. `rows` is replaced wholesale by `calls.list.result` and kept true
   * by `call.made` pushes — never the source of truth, always re-derivable.
   */
  calls: { rows: [] },
  /**
   * Which of the drawer's four tabs is showing (§9.1), or null for closed —
   * one value where there used to be three booleans, because the layout only
   * ever honoured one of them at a time anyway.
   */
  drawer: null,
  /**
   * The column widths the reader chose (§9.1). The defaults match the
   * stylesheet's; a stored value that is not a number reads as the default
   * rather than as `NaN` propagating into a CSS property.
   */
  widths: { sidebar: storedWidth('sidebar', 260), drawer: storedWidth('drawer', 340) },
  showArchived: localStorage.getItem(ARCHIVED_KEY) === '1',
  devices: [],
  /** Uploads waiting to be sent with the next message (§26.2). */
  pending: [],
  /** The mic button's own state (§33.6): the live `MediaRecorder` while
   *  recording; `opening` while the microphone is being asked for; `busy` and
   *  `turn` (its AbortController) while a request or reply is in flight; and
   *  `ctx`, the page's one AudioContext, woken by the mic click. */
  voice: { recorder: null, busy: false, opening: false, turn: null, ctx: null, shell: false },
  /** Endpoints and this conversation's override (§10.6). */
  models: { endpoints: [], override: null, effort: null, pending: null },
  retryMs: 500,
  /**
   * Which `connect()` attempt is current. A close handler that has awaited the
   * token probe compares against this to find out whether it is still speaking
   * for the live socket (§24.4).
   */
  generation: 0,
};

function token() {
  const t = localStorage.getItem(TOKEN_KEY);
  return t && t.trim();
}

// Ask the browser to keep this origin's storage rather than evict it under
// storage pressure, which is one way a phone quietly loses the token and asks
// to be paired again (§24.4). Best effort: browsers may decline, and older ones
// have no such call at all.
try {
  navigator.storage?.persist?.().catch(() => {});
} catch {
  /* no storage manager: nothing to ask */
}

/**
 * An embed URL, or null if it is not one this page will point at.
 *
 * Every `url` the UI renders comes from the service — `embed.resolve.result`
 * builds it from the origin it is serving on plus a scoped token (App. D) —
 * so today nothing hostile arrives here. That is a fact about the current
 * server, though, not a property of this function's input, and the two places
 * it lands are `href` and an iframe `src`, which are exactly where a
 * `javascript:` URL stops being data and starts being code running in this
 * origin with this page's token in localStorage. Same-origin http(s) is the
 * whole of what an embed can legitimately be; anything else is refused here
 * rather than trusted to have come from a friend.
 */
function embedUrl(raw) {
  if (typeof raw !== 'string' || !raw) return null;
  let parsed;
  try {
    parsed = new URL(raw, location.href);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  if (parsed.origin !== location.origin) return null;
  return parsed.href;
}

/* ── asking the user something ────────────────────────────────────────────── */

let askResolve = null;

/**
 * An in-app yes/no. Native confirm() cannot be styled, blocks the event loop,
 * and is suppressed outright in some embeddings — which would quietly turn
 * "delete this conversation" into a click that does nothing. A <dialog> gets
 * the focus trap, the Esc key and the top layer for free.
 */
function confirmDialog({ title, body, confirm = 'OK', danger = false }) {
  const dialog = $('ask');
  $('ask-title').textContent = title;
  $('ask-body').textContent = body || '';
  $('ask-body').style.display = body ? '' : 'none';
  $('ask-ok').textContent = confirm;
  $('ask-ok').classList.toggle('danger', danger);
  return new Promise((resolve) => {
    // A second ask while one is open would strand the first promise.
    if (askResolve) askResolve(false);
    askResolve = resolve;
    dialog.showModal();
    // Cancel takes focus: Enter on a reflex should never be the destructive one.
    $('ask-cancel').focus();
  });
}

$('ask').addEventListener('close', () => {
  const resolve = askResolve;
  askResolve = null;
  resolve?.($('ask').returnValue === 'ok');
});

// A click that lands on the dialog itself landed on the backdrop.
$('ask').addEventListener('click', (e) => {
  if (e.target === $('ask')) $('ask').close('cancel');
});

/* ── the token gate: the whole page until this browser is trusted ─────────── */

/**
 * Which way in the gate leads with. Scanning a QR the assistant shows on a
 * device that is already linked is *the* way in (§24.3); telling a phone to go
 * find a terminal is telling it to give up. The one exception is an install
 * where no device holds a token at all — there is no assistant to ask there,
 * and the CLI is the only door. /healthz answers which (App. E `linked`), being
 * the one route a browser with no credential may call. The same answer says
 * whether the first-device door is open (§24.5, `pair_open`), so this returns
 * `{firstRun, pairOpen}`; the name is older than the door, and
 * test/ui-verdict.test.ts anchors the one health read to it.
 */
async function noDeviceIsLinked() {
  try {
    const res = await fetch('/healthz', { cache: 'no-store' });
    if (!res.ok) return { firstRun: false, pairOpen: false };
    const body = await res.json();
    // `pair_open` is the first-device door (§24.5): the operator let the first
    // device in without approval, so this one pairs without a click.
    return { firstRun: body.linked === false, pairOpen: body.pair_open === true };
  } catch {
    // Anything short of a straight "nothing is linked" keeps the scan: a hiccup
    // must never be the reason someone is sent to a terminal.
    return { firstRun: false, pairOpen: false };
  }
}

function paintGate(firstRun) {
  $('gate-pair').hidden = firstRun;
  $('gate-pair-start').hidden = false;
  $('gate-pair-hint').hidden = false;
  $('gate-code-box').hidden = true;
  $('gate-manual').hidden = false;
  $('gate-entry').hidden = !firstRun;
  $('gate-cli-hint').hidden = !firstRun;
  // The keyboard is welcome when typing is the only way in, and in the way when
  // what the reader needs is the instructions it would cover.
  if (firstRun) $('gate-token').focus();
}

function openGate(message) {
  document.body.classList.add('locked');
  $('gate-error').textContent = message || '';
  $('gate-token').value = '';
  stopPairing();
  // Paint the common case now and correct it if the probe disagrees — one-way,
  // so an answer that arrives after a click never folds the box away again.
  paintGate(false);
  void noDeviceIsLinked().then(({ firstRun, pairOpen }) => {
    // Through the door as if *connect this device* had been tapped — unless
    // it already was, in which case that request is the one going through.
    if (pairOpen) {
      void startPairing(FIRST_DEVICE_NOTE);
      return;
    }
    if (firstRun) paintGate(true);
  });
}

function closeGate() {
  stopPairing();
  document.body.classList.remove('locked');
}

/* ── pairing: the gate asks, a linked device approves (§24.4) ─────────────── */

/**
 * The ticket lives here and only here — never on screen, never in storage. It
 * is what makes this browser the only thing that can collect the token the
 * approval mints; the code on screen is for a human to read out, and on its
 * own it unlocks nothing.
 *
 * Set *before* the request goes out (`ticket: null` while it is in flight), so
 * one gate makes one request: a tap racing the first-device probe would
 * otherwise send two, one taking the door (§24.5) and the other raising a
 * dialog — and whichever answered last would orphan the other's token.
 */
let pairing = null;

/** What the gate says while it goes through the first-device door (§24.5). */
const FIRST_DEVICE_NOTE =
  'Connecting this device — this server lets the first device in without approval.';

function stopPairing() {
  if (pairing) clearTimeout(pairing.timer);
  pairing = null;
}

async function startPairing(note) {
  if (pairing) return;
  // `door`: the probe said the first-device door is open, so the note says so
  // until the first claim proves otherwise.
  const mine = { ticket: null, timer: null, door: Boolean(note) };
  pairing = mine;
  const res = await fetch('/api/pair/request', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    // The kind is what the approval dialog names the device after (§24.4). A
    // category, not a name: the server writes the word, and whoever approves
    // it gets the last say anyway. A coarse pointer is a touch screen, which
    // is as close to "phone" as a page can honestly tell (App. E).
    body: JSON.stringify({
      kind: window.matchMedia('(pointer: coarse)').matches ? 'phone' : 'browser',
    }),
  }).catch(() => null);
  const body = res && res.ok ? await res.json().catch(() => null) : null;
  // Cancelled, or the gate closed, while the request was out.
  if (pairing !== mine) return;
  if (!body || body.error) {
    pairing = null;
    $('gate-error').textContent = !body
      ? 'could not reach the assistant to ask'
      : body.message || body.error;
    return;
  }
  mine.ticket = body.ticket;
  $('gate-error').textContent = '';
  $('gate-code').textContent = body.code;
  $('gate-wait').textContent = note || 'Waiting for approval…';
  $('gate-pair-start').hidden = true;
  $('gate-pair-hint').hidden = true;
  $('gate-code-box').hidden = false;
  pollPairing();
}

/**
 * Poll rather than push: this is the one surface with no socket, because having
 * no token is the entire reason it is on screen (§24.4). The poll dies with the
 * ticket — an expired pairing says so rather than spinning forever.
 */
function pollPairing() {
  // No ticket yet means a request is still out; its own answer starts the poll.
  if (!pairing || !pairing.ticket) return;
  const ticket = pairing.ticket;
  pairing.timer = setTimeout(async () => {
    if (!pairing || pairing.ticket !== ticket) return;
    const res = await fetch('/api/pair/claim', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ticket }),
    }).catch(() => null);
    const body = res && res.ok ? await res.json().catch(() => null) : null;
    // The gate may have moved on while the claim was out — cancelled, or a new
    // code asked for. Only an approval outlives that: the token was minted by
    // somebody entitled to mint it, and dropping it would orphan a live device.
    if (!(body && body.status === 'approved') && (!pairing || pairing.ticket !== ticket))
      return;
    // A server that blinked is not an expired pairing: keep waiting.
    if (!body) return pollPairing();
    // The door approves at request time, so its first claim is `approved`.
    // Pending means some other device got there first: this one waits for a
    // human like any other, and the page says so.
    if (body.status === 'pending' && pairing && pairing.ticket === ticket && pairing.door) {
      pairing.door = false;
      $('gate-wait').textContent = 'Waiting for approval…';
    }
    if (body.status === 'approved') {
      stopPairing();
      localStorage.setItem(TOKEN_KEY, body.token);
      closeGate();
      setStatus('connecting…', false);
      state.retryMs = 500;
      connect();
      return;
    }
    // Declined and expired both end the wait; saying which is the difference
    // between "try again" and "somebody said no to this".
    if (body.status === 'declined' || body.status === 'expired') {
      stopPairing();
      $('gate-wait').textContent =
        body.status === 'declined' ? 'That request was declined.' : 'That code expired.';
      $('gate-pair-start').hidden = false;
      $('gate-pair-start').textContent = 'Get a new code';
      return;
    }
    pollPairing();
  }, PAIR_POLL_MS);
}

/* `tokenVerdict` lives in verdict.js — the decision that can delete a token is
   worth testing on its own; see the note there. */

/**
 * Connection state is a dot on the right of the top row, and when all is well
 * that is the whole message. Anything else still spells itself out — nobody
 * finds "disconnected (bad token?)" by hovering a tooltip.
 */
function setStatus(text, live) {
  $('status-text').textContent = live ? '' : text;
  $('status-dot').title = text;
  $('status').classList.toggle('live', Boolean(live));
}

/** Who said it, in the user's terms rather than the protocol's. */
function speakerLabel(role) {
  if (role === 'assistant') return state.instanceName || 'assistant';
  if (role === 'user') return 'Me';
  return role;
}

/**
 * A v4 UUID for frame ids. crypto.randomUUID() is secure-context only: it
 * exists on https and on localhost, and is undefined when the UI is served
 * over plain http to the LAN. Calling it there throws inside onopen, so hello
 * never goes out, the server never answers with welcome, and the page sits on
 * "connecting…" forever. getRandomValues has no such restriction.
 */
function uuid() {
  if (crypto.randomUUID) return crypto.randomUUID();
  const b = crypto.getRandomValues(new Uint8Array(16));
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const hex = [...b].map((n) => n.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/**
 * How close to the bottom still counts as "at the bottom". Wide enough to
 * absorb a re-render that changes the transcript's height by a line, narrow
 * enough that a deliberate scroll up of one message drops follow mode.
 */
const FOLLOW_SLACK_PX = 48;

/**
 * How long a gesture keeps ownership of the scroll position.
 *
 * This is the load-bearing idea in here: **only the reader may leave the
 * bottom.** The browser fires the same `scroll` event for a wheel, for its own
 * scroll-anchoring correction when content above grows, and for our pinning —
 * and treating those alike is how the transcript came to abandon a run
 * mid-stream. Expanding the activity block grows the page by a few hundred
 * pixels; the correction that follows is not somebody asking to read history.
 */
const GESTURE_MS = 500;

function atBottom(box, slack = FOLLOW_SLACK_PX) {
  return box.scrollHeight - box.scrollTop - box.clientHeight <= slack;
}

function readerIsDriving() {
  return performance.now() - state.gestureAt < GESTURE_MS;
}

/**
 * Keep the newest text in view — but only while the reader is actually at the
 * bottom. Scrolling up during a run is the one thing the transcript must not
 * fight: the model can stream for a minute, and yanking the viewport back on
 * every delta makes reading what it already said impossible.
 *
 * `force` is for the two moments the user has said where they want to be:
 * sending a message, and pressing the jump badge.
 */
function scrollMessages(force) {
  const box = $('messages');
  if (!force && !state.follow) {
    refreshJump();
    return;
  }
  state.follow = true;
  state.unseen = 0;
  box.scrollTop = box.scrollHeight;
  refreshJump();
  keepPinned();
}

/**
 * Hold the bottom through height changes that arrive without any new frame:
 * the activity block animating open (a 180ms grid transition), a markdown
 * re-render, an embed frame taking its space. Pinning only when a delta lands
 * leaves the view stranded halfway up for as long as the gap between tokens —
 * which reads exactly like output having stopped.
 *
 * Runs only while a run is in flight and only while following, and gives up
 * once the height has been still for a while, so it cannot outlive its reason.
 */
function keepPinned() {
  if (state.pinTick) return;
  const box = $('messages');
  let lastHeight = box.scrollHeight;
  let still = 0;
  const step = () => {
    state.pinTick = null;
    if (!state.follow) return;
    // Hands off while the reader has hold of it. Without this the loop wins
    // every wheel tick — it re-pins in the same frame, the position never
    // actually moves, and scrolling up during a run becomes impossible.
    if (readerIsDriving()) {
      state.pinTick = requestAnimationFrame(step);
      return;
    }
    if (box.scrollHeight !== lastHeight) {
      lastHeight = box.scrollHeight;
      still = 0;
    } else {
      still += 1;
    }
    box.scrollTop = box.scrollHeight;
    // A run that has finished and settled needs no pinning; a still transcript
    // needs none either, whatever the run is doing.
    if ((state.streaming || state.group) && still < 45) {
      state.pinTick = requestAnimationFrame(step);
    }
  };
  state.pinTick = requestAnimationFrame(step);
}

/**
 * Counted on arrival rather than measured off the DOM, because "new" has to
 * mean *new*: everything below the fold would also count the history the reader
 * deliberately scrolled up into, and a badge that calls a message from ten
 * minutes ago new is a badge nobody trusts.
 */
function countUnseen() {
  if (state.follow) return;
  state.unseen += 1;
  refreshJump();
}

/**
 * The badge exists only while the reader is somewhere other than the bottom,
 * and says the most specific true thing available: what has arrived since they
 * left, or failing that, that the model is still talking down there.
 */
function refreshJump() {
  const button = $('jump');
  const box = $('messages');
  const away =
    !state.follow && box.scrollHeight - box.scrollTop - box.clientHeight > FOLLOW_SLACK_PX;
  if (!away) {
    button.hidden = true;
    return;
  }
  const text = state.unseen
    ? `${state.unseen} new message${state.unseen === 1 ? '' : 's'}`
    : // A run between two messages — running tools — is still a run in flight;
      // the streaming message is sealed at every block, so it cannot answer
      // this on its own (see openGroup).
      state.streaming || state.group
      ? 'still writing…'
      : 'Jump to latest';
  // Rebuilt only when it would say something different: this runs on every
  // scroll event, and a pinned run produces one of those per frame.
  if (button.dataset.label !== text) {
    button.dataset.label = text;
    button.textContent = '';
    const arrow = document.createElement('span');
    arrow.className = 'arrow';
    arrow.textContent = '↓';
    const label = document.createElement('span');
    label.textContent = text;
    button.append(arrow, label);
  }
  button.hidden = false;
}

function escapeHtml(text) {
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Render assistant text as markdown. The source is escaped *before* parsing, so
 * the only HTML in the result is what marked itself produced — the assistant
 * relays untrusted content (web pages, mail), and this page holds a device
 * token. Links are then filtered to safe schemes as a second line of defence.
 */
function renderMarkdown(target, text) {
  if (typeof marked === 'undefined') {
    target.textContent = text;
    return;
  }
  target.innerHTML = marked.parse(escapeHtml(text), { gfm: true, breaks: true });
  for (const el of target.querySelectorAll('*')) {
    for (const attr of [...el.attributes]) {
      if (attr.name.toLowerCase().startsWith('on')) el.removeAttribute(attr.name);
    }
  }
  for (const a of target.querySelectorAll('a[href]')) {
    const href = a.getAttribute('href') || '';
    if (!/^(https?:|mailto:|#)/i.test(href)) {
      a.removeAttribute('href');
    } else {
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
    }
  }
  sliceEmbedMarkers(target);
}

function addMessage(role, text, cls, attachments) {
  const el = document.createElement('div');
  el.className = `msg ${cls ?? role}`;
  const who = document.createElement('div');
  who.className = 'who';
  who.textContent = speakerLabel(cls ?? role);
  const body = document.createElement('div');
  body.className = 'body';
  if (role === 'assistant') {
    body.dataset.raw = text;
    renderMarkdown(body, text);
  } else {
    body.textContent = text;
  }
  el.append(who, body);
  // What the message carried, under what it said (§26.2).
  if (attachments?.length) {
    const strip = document.createElement('div');
    strip.className = 'msg-attachments';
    for (const a of attachments) {
      const img = document.createElement('img');
      img.alt = a.name ?? '';
      img.title = a.name ?? '';
      void showUpload(img, a.upload_id);
      strip.append(img);
    }
    el.append(strip);
  }
  $('messages').append(el);
  countUnseen();
  scrollMessages();
  return body;
}

/** Streaming: keep the raw text and re-render, so markdown closes properly. */
function appendAssistantText(body, chunk) {
  body.dataset.raw = (body.dataset.raw || '') + chunk;
  renderMarkdown(body, body.dataset.raw);
}

/**
 * The empty transcript says hello (§9).
 *
 * Only for a conversation that does not exist yet: an existing one always has
 * turns, and an onboarding conversation opens with the assistant's own
 * introduction (§3c), which this must not talk over.
 */
function showGreeting() {
  const box = $('messages');
  // Nothing to greet over: a transcript with content keeps it.
  if (box.firstElementChild && !box.querySelector('.greeting')) return;
  box.querySelector('.greeting')?.remove();
  const el = document.createElement('div');
  el.className = 'greeting';
  el.textContent = greetingLine(new Date().getHours(), state.userName);
  box.append(el);
}

function clearMessages() {
  $('messages').innerHTML = '';
  // A different conversation is not a place the reader chose to be scrolled
  // away from.
  state.follow = true;
  state.unseen = 0;
  refreshJump();
  state.forms.clear();
  state.embeds.pending.clear();
  // The panel follows the transcript: switching conversation empties it, and
  // the resolves for the newly mounted markers fill it again.
  state.embeds.inChat.clear();
  renderEmbedList();
  refreshEmbedsTab();
  if (state.group) clearInterval(state.group.tick);
  state.group = null;
  // A conversation with no id is one that does not exist yet — the New button,
  // an archived or deleted conversation, or a first visit.
  if (!state.conversationId) showGreeting();
  state.usage = null;
  state.streamedChars = 0;
  state.reasoningChars = 0;
  state.turnTokensIn = 0;
  state.turnTokensOut = 0;
  state.runEvaluated = 0;
  state.runBilledTimed = 0;
  const usageBox = document.getElementById('usage');
  if (usageBox) usageBox.innerHTML = '';
}

/**
 * What the assistant is doing between "sent" and "answered": which turn it is
 * on, what tool it is calling, what came back. Transient by design — the
 * durable record is the trace, not this.
 */
function activityLine(a) {
  switch (a.kind) {
    case 'queued':
      return 'waiting for the model — it is busy with something else';
    case 'thinking':
      return a.turn > 1 ? `thinking (turn ${a.turn})…` : 'thinking…';
    case 'recalled':
      return `recalled ${a.count} memor${a.count === 1 ? 'y' : 'ies'} (${a.mode})`;
    case 'tool_call':
      return `calling ${a.tool} ${summariseArgs(a.args)}`;
    case 'tool_result':
      return `${a.tool} ${a.ok ? '→' : 'failed:'} ${truncate(a.summary, 120)}`;
    case 'awaiting_confirm':
      return `waiting for you to approve ${a.tool}`;
    case 'awaiting_form':
      return 'waiting for you to fill in the form';
    case 'stopped':
      return `stopped: ${a.reason}`;
    default:
      return a.kind;
  }
}

function summariseArgs(args) {
  if (!args || typeof args !== 'object') return '';
  const text = Object.entries(args)
    .map(([k, v]) => `${k}=${truncate(typeof v === 'string' ? v : JSON.stringify(v), 60)}`)
    .join(' ');
  return truncate(text, 140);
}

function truncate(text, max) {
  const s = String(text ?? '');
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

/** The tail of a long line, which is the interesting end of streamed reasoning. */
function tail(text, max) {
  const s = String(text ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  return s.length > max ? `…${s.slice(-max)}` : s;
}

function elapsed(since) {
  const s = (performance.now() - since) / 1000;
  if (s < 60) return `${s.toFixed(1)}s`;
  return `${Math.floor(s / 60)}m${String(Math.floor(s % 60)).padStart(2, '0')}s`;
}

/**
 * All of that is folded into one block per turn, collapsed by default: the
 * header says what is happening now and how long it has been going, and the
 * steps are behind it for the turns where you want them. The spinner and the
 * running clock are the point — a collapsed block still has to look alive.
 */
function startGroup() {
  const el = document.createElement('div');
  el.className = 'act-group running';

  const head = document.createElement('button');
  head.type = 'button';
  head.className = 'act-head';
  head.setAttribute('aria-expanded', 'false');

  const caret = document.createElement('span');
  caret.className = 'act-caret';
  caret.innerHTML = iconSvg('chevron');
  const pulse = document.createElement('span');
  pulse.className = 'act-pulse';
  const summary = document.createElement('span');
  summary.className = 'act-summary';
  summary.textContent = 'working…';
  // Hidden until there is a chain to measure: a run of pure tool calls has
  // nothing to say here, and "~0 out" beside the clock is worse than silence.
  const tokens = document.createElement('span');
  tokens.className = 'act-tokens';
  tokens.hidden = true;
  const timer = document.createElement('span');
  timer.className = 'act-timer';
  head.append(caret, pulse, summary, tokens, timer);

  const wrap = document.createElement('div');
  wrap.className = 'act-wrap';
  const body = document.createElement('div');
  body.className = 'act-body';
  const lines = document.createElement('div');
  lines.className = 'act-lines';
  body.append(lines);
  wrap.append(body);

  head.onclick = () => {
    const open = el.classList.toggle('open');
    head.setAttribute('aria-expanded', open ? 'true' : 'false');
  };

  el.append(head, wrap);
  $('messages').append(el);

  const group = {
    el,
    lines,
    summary,
    tokens,
    timer,
    steps: 0,
    /** This block's own reasoning, for the header's estimate (§20.1). */
    reasoningChars: 0,
    tools: [],
    reasoningEl: null,
    reasoningNode: null,
    reasoningTail: '',
    reasoningPinned: true,
    started: performance.now(),
    tick: null,
  };
  group.timer.textContent = elapsed(group.started);
  group.tick = setInterval(() => {
    group.timer.textContent = elapsed(group.started);
  }, 200);
  return group;
}

/**
 * A reopened conversation's tool activity (§9): the block the turn had live,
 * collapsed, built from stored tool calls. No reasoning, clock or estimate —
 * none of those are stored — so the header names the tools and nothing else.
 */
function addReplayedActivity(activity) {
  const group = startGroup();
  clearInterval(group.tick);
  group.timer.hidden = true;
  for (const a of activity) {
    if (!group.tools.includes(a.tool)) group.tools.push(a.tool);
    groupLine(
      group,
      activityLine({ kind: 'tool_result', tool: a.tool, ok: a.ok, summary: a.summary }),
      a.ok === false ? 'bad' : '',
    );
  }
  group.el.classList.replace('running', 'done');
  group.summary.textContent = group.tools.join(', ');
}

/**
 * A block belongs *above* the text it produced. Whatever has streamed so far is
 * finished — the model stopped talking and went back to tools — so seal that
 * message and let the next delta open a new one below the block. Without this
 * every block after the first lands under an answer the tools had not produced
 * yet, which reads exactly backwards.
 */
function openGroup() {
  if (!state.group) {
    sealStreaming();
    state.group = startGroup();
  }
  return state.group;
}

/**
 * The streaming message will not grow or re-render again — which is the moment
 * its embed markers can safely become iframes (see mountEmbeds).
 */
function sealStreaming() {
  if (!state.streaming) return;
  mountEmbeds(state.streaming);
  state.streaming = null;
}

/**
 * The message a delta lands in. A run that went back to tools mid-answer
 * continues into a second message below the block; naming the speaker again
 * there would read as a second answer, so a continuation drops the label.
 */
function openAssistantMessage() {
  let prev = $('messages').lastElementChild;
  while (prev && prev.classList.contains('act-group')) prev = prev.previousElementSibling;
  const continues = Boolean(prev && prev.classList.contains('assistant'));
  const unseen = state.unseen;
  const body = addMessage('assistant', '');
  if (continues) {
    // The same answer arriving in two halves is one message to a reader who is
    // scrolled away: it neither re-announces the speaker nor counts again.
    body.parentElement.querySelector('.who').remove();
    state.unseen = unseen;
    refreshJump();
  }
  return body;
}

function groupLine(group, text, cls) {
  const line = document.createElement('div');
  line.className = `act-line${cls ? ` ${cls}` : ''}`;
  line.textContent = text;
  group.lines.append(line);
  group.steps += 1;
  return line;
}

function showActivity(a) {
  const group = openGroup();
  const line = activityLine(a);
  if (a.kind === 'tool_call' && a.tool && !group.tools.includes(a.tool))
    group.tools.push(a.tool);
  groupLine(group, line, a.kind === 'stopped' || a.ok === false ? 'bad' : '');
  group.summary.textContent = truncate(line, 110);
  scrollMessages();
}

/**
 * How much of the reasoning tail is kept as a *string*, and it is kept for the
 * collapsed header alone. The body is never capped — it lives in the DOM, the
 * only place it is needed — but re-collapsing whitespace over a quarter of a
 * million characters once per delta is its own kind of slow. Enough raw
 * characters that the 96 the header shows survive the collapse.
 */
const REASONING_TAIL_CAP = 320;

/**
 * Close enough to the bottom of the reasoning box to still count as reading the
 * live end. Much tighter than the transcript's slack: the box is a few hundred
 * pixels tall, and scrolling up a line inside it is a decision, not a wobble.
 */
const REASONING_SLACK_PX = 8;

/**
 * Reasoning arrives delta by delta and accumulates into one line of the block.
 *
 * Appended into a text node rather than reassigned, because reassigning the
 * whole accumulated string on every delta is quadratic — which is why the text
 * used to be capped at 8000 characters and the beginning of a long think
 * scrolled out of existence. Nothing is discarded now: the *box* is bounded
 * (style.css), not the text, and it holds its own bottom while the model talks
 * unless the reader has scrolled back into the chain.
 */
function showReasoning(text) {
  const group = openGroup();
  if (!group.reasoningEl) {
    group.reasoningEl = groupLine(group, '', 'reasoning');
    group.reasoningNode = group.reasoningEl.appendChild(document.createTextNode(''));
    // The box is its own scroller, and `scroll` does not bubble — so reading
    // back through the chain never reaches the transcript's follow logic, and
    // `overscroll-behavior: contain` stops a wheel that runs off the end from
    // chaining into it either. That fight is documented at scrollMessages;
    // this is it staying won.
    group.reasoningEl.addEventListener(
      'scroll',
      () => {
        group.reasoningPinned = atBottom(group.reasoningEl, REASONING_SLACK_PX);
      },
      { passive: true },
    );
  }
  group.reasoningNode.appendData(text);
  group.reasoningChars += text.length;
  showGroupTokens(group);
  group.reasoningTail = (group.reasoningTail + text).slice(-REASONING_TAIL_CAP);
  group.summary.textContent = `reasoning: ${tail(group.reasoningTail, 96)}`;
  if (group.reasoningPinned) group.reasoningEl.scrollTop = group.reasoningEl.scrollHeight;
  scrollMessages();
}

/** The turn moved on: stop the clock and leave a one-line record of what ran. */
function settleGroup() {
  const group = state.group;
  if (!group) return;
  state.group = null;
  clearInterval(group.tick);
  if (!group.steps) {
    group.el.remove();
    return;
  }
  group.timer.textContent = elapsed(group.started);
  group.el.classList.replace('running', 'done');
  group.summary.textContent = group.tools.length
    ? group.tools.join(', ')
    : `${group.steps} step${group.steps === 1 ? '' : 's'}`;
}

/**
 * Characters per output token, for every figure showing before the server has
 * counted anything. One constant because two places describe the same output —
 * the usage strip and the block header — and two magic 4s would eventually
 * disagree about one think.
 */
const CHARS_PER_TOKEN = 4;

function estTokens(chars) {
  return Math.round(chars / CHARS_PER_TOKEN);
}

/**
 * What this think cost, beside how long it took (§20.1).
 *
 * Reasoning is billed output the reader never sees in the transcript, so the
 * block is the one place the figure can belong to the thinking that produced
 * it — by the time the usage strip has it, it is folded into the turn's total
 * with everything else.
 *
 * An estimate, and marked as one: the server counts tokens per *turn*, never
 * per block, so unlike the strip's figure there is no real number arriving
 * later to replace this.
 */
function showGroupTokens(group) {
  if (!group.reasoningChars) return;
  group.tokens.hidden = false;
  group.tokens.textContent = `~${compact(estTokens(group.reasoningChars))} out`;
}

function compact(n) {
  if (n === null || n === undefined) return '?';
  if (n < 1000) return String(n);
  return `${(n / 1000).toFixed(n < 10000 ? 1 : 0)}k`;
}

function bar(fraction) {
  const pct = Math.max(0, Math.min(100, Math.round(fraction * 100)));
  const cls = pct >= 90 ? 'bar full' : pct >= 70 ? 'bar warn' : 'bar';
  return `<span class="${cls}"><span style="width:${pct}%"></span></span>`;
}

/**
 * The strip under the input. The headline is context *pressure* — the largest
 * single prompt of the run against the endpoint's window (§21.1) — because that
 * is the number that decides whether the next message fits. Cumulative billing
 * is real work done and stays visible, but as the secondary figure: a 16-turn
 * run bills the same prompt sixteen times, and showing that against the window
 * makes a healthy conversation look about to burst.
 *
 * While a turn is in flight the output figure is an estimate from characters
 * seen (~4 per token), reasoning included — it is billed like any other output
 * and on a thinking model it is most of it. The real count replaces it when the
 * turn settles.
 */
function renderUsage() {
  const box = $('usage');
  const u = state.usage;
  const parts = [];
  const part = (key, html) => parts.push({ key, html });

  // Reasoning counts here even though it never streams into the transcript:
  // it is billed output, and on a thinking model it is most of it (§20.1).
  const streamedNow = state.streamedChars + state.reasoningChars;
  if (state.streaming || state.turnTokensOut || streamedNow) {
    // An estimate for as long as the figure is derived from characters. A turn
    // that has settled resets both counters, so this goes false on its own.
    const estimating = Boolean(state.streaming) || streamedNow > 0;
    const out = estimating ? estTokens(streamedNow) : state.turnTokensOut;
    const inTokens = state.turnTokensIn || u?.context_used || 0;
    const ctx = u?.context_size ?? null;
    // Pressure, never billing (§21.1): the peak single prompt is what has to
    // fit in the window. The output in flight is not in any prompt yet, and
    // adding it here re-counted every earlier turn's output — already inside
    // that peak — which is what made an ordinary run look near the ceiling.
    if (ctx)
      part('context', `context ${bar(inTokens / ctx)} ${compact(inTokens)}/${compact(ctx)}`);
    const live = cacheHit({
      prompt_evaluated: state.runEvaluated,
      billed_with_timings: state.runBilledTimed,
    });
    if (live !== null) part('cache', `cache ${live}%`);
    part(
      'turn',
      `<span class="${estimating ? 'live' : ''}">turn ${compact(inTokens)} in / ` +
        `${estimating ? '~' : ''}${compact(out)} out${estimating ? ' …' : ''}</span>`,
    );
  } else if (u) {
    // The peak single prompt, and nothing added to it (§21.1). This line used
    // to add the run's cumulative output, which is already inside that peak
    // from turn two onwards: measured at +97% on a 16-call run — 19,325 real
    // tokens reported as 38,105 against a 98k window.
    const used = u.context_used ?? u.tokens_in;
    if (u.context_size) {
      part(
        'context',
        `context ${bar(used / u.context_size)} ${compact(used)}/${compact(u.context_size)}`,
      );
    }
    const cache = cacheHit(u);
    if (cache !== null) part('cache', `cache ${cache}%`);
    part('billed', `billed ${compact(u.tokens_in)} in / ${compact(u.tokens_out)} out`);
    part(
      'conversation',
      `conversation ${compact(u.conversation_tokens_in + u.conversation_tokens_out)}`,
    );
    part(
      'duration',
      `${(u.duration_ms / 1000).toFixed(1)}s${u.turns > 1 ? ` · ${u.turns} turns` : ''}`,
    );
    // "est." because it is arithmetic over configured prices, never a bill
    // (§10.5). A costless endpoint says nothing here rather than "0.00".
    if (u.cost) {
      part(
        'cost',
        `est. ${money(u.cost.run, u.cost.currency)} · ${money(u.cost.conversation, u.cost.currency)} total`,
      );
    }
    if (u.model) part('model', u.model);
  }

  const shown = usageForWidth(parts);
  const more = shown.length < parts.length ? '<span class="usage-more">…</span>' : '';
  box.innerHTML = shown.map((p) => p.html).join('<span style="opacity:.4">·</span> ') + more;
}

/**
 * Seven figures do not fit a phone (§9.1): the full strip is about 640px wide
 * and a 390px screen used to clip it mid-number, which reads as broken rather
 * than as abbreviated. Collapsed, the phone gets the two that answer "can I
 * send another message" and "what did that cost" — the live counter while a
 * turn is running, the money once it has settled — in their original order.
 * Tapping the strip renders the lot; so does widening the window.
 */
const PHONE_PRIORITY = ['context', 'turn', 'cost', 'billed'];
const PHONE_PARTS = 2;

function usageForWidth(parts) {
  if (!COMPACT.matches || document.body.classList.contains('usage-open')) return parts;
  const keep = new Set();
  for (const key of PHONE_PRIORITY) {
    if (keep.size >= PHONE_PARTS) break;
    if (parts.some((p) => p.key === key)) keep.add(key);
  }
  return parts.filter((p) => keep.has(p.key));
}

/** Small amounts need their cents; large ones do not need four decimals. */
function money(amount, currency) {
  const digits = amount < 1 ? 4 : 2;
  return `${amount.toFixed(digits)} ${currency}`;
}

/**
 * Share of prompt tokens llama.cpp served from its KV cache rather than
 * evaluating (§21.1). Null when the endpoint sent no `timings` — most of them
 * do not, and a made-up 0% would read as a broken cache rather than as silence.
 */
function cacheHit(u) {
  if (typeof u.prompt_evaluated !== 'number' || !u.billed_with_timings) return null;
  const cached = u.billed_with_timings - u.prompt_evaluated;
  return Math.max(0, Math.min(100, Math.round((cached / u.billed_with_timings) * 100)));
}

function send(type, payload) {
  if (!state.socket || state.socket.readyState !== WebSocket.OPEN) return false;
  state.socket.send(JSON.stringify({ id: uuid(), type, payload: payload || {} }));
  return true;
}

function refreshConversations() {
  send('conversation.list', { include_archived: state.showArchived });
}

function renderConversations() {
  const box = $('conversations');
  box.innerHTML = '';
  for (const c of state.conversations) {
    const el = document.createElement('div');
    const classes = ['conv'];
    if (c.id === state.conversationId) classes.push('active');
    if (c.status === 'closed') classes.push('archived');
    el.className = classes.join(' ');

    const label = document.createElement('div');
    label.className = 'label';
    const title = document.createElement('span');
    title.className = 'title';
    // A voice conversation reads like any other; the glyph is the only thing
    // that says it was spoken rather than typed (§33.1).
    if (c.mode === 'voice') {
      const mic = document.createElement('span');
      mic.className = 'conv-mic';
      mic.title = c.voice_device ? `spoken from ${c.voice_device}` : 'spoken';
      mic.innerHTML = iconSvg('mic');
      title.append(mic);
    }
    title.append(
      (c.title || (c.mode === 'onboarding' ? 'onboarding' : c.id.slice(-8))) +
        (c.status === 'closed' ? ' · archived' : ''),
    );
    const when = document.createElement('span');
    when.className = 'when';
    when.textContent = new Date(c.last_activity_at).toLocaleString();
    label.append(title, when);
    label.onclick = () => {
      selectConversation(c.id);
      // Tapped from the sidebar, which on a narrow screen is covering the
      // conversation it just opened (§9.1). On the gesture rather than inside
      // `selectConversation`, because a reconnect also re-selects and must not
      // close a sheet the reader deliberately opened.
      dismissSheets();
    };

    // Archiving and deleting are per-conversation, so they live on the row
    // rather than in a footer that acts on whatever happens to be selected.
    const actions = document.createElement('div');
    actions.className = 'conv-actions';

    if (c.status !== 'closed') {
      const archive = document.createElement('button');
      archive.className = 'conv-btn';
      archive.innerHTML = iconSvg('archive');
      archive.title = 'Archive this conversation (keeps it, hides it)';
      archive.setAttribute('aria-label', 'Archive this conversation');
      archive.onclick = (e) => {
        e.stopPropagation();
        archiveConversation(c.id);
      };
      actions.append(archive);
    }

    const remove = document.createElement('button');
    remove.className = 'conv-btn delete';
    remove.innerHTML = iconSvg('trash');
    remove.title = 'Delete this conversation for good';
    remove.setAttribute('aria-label', 'Delete this conversation');
    remove.onclick = async (e) => {
      e.stopPropagation();
      const name = c.title || c.id.slice(-8);
      const ok = await confirmDialog({
        title: 'Delete this conversation?',
        body: `"${name}" and its transcript go for good.`,
        confirm: 'Delete',
        danger: true,
      });
      if (ok) send('conversation.delete', { conversation_id: c.id });
    };
    actions.append(remove);

    el.append(label, actions);
    box.append(el);
  }
}

function selectConversation(id) {
  // The override is per conversation, so the selector follows the switch — and
  // a pick made while composing a *new* conversation does not follow it here.
  state.models.pending = null;
  setTimeout(() => send('models.list', { conversation_id: id }), 0);
  state.conversationId = id;
  localStorage.setItem(CONV_KEY, id);
  clearMessages();
  send('chat.history', { conversation_id: id, limit: 100 });
  renderConversations();
  refreshStop();
}

function connect() {
  if (state.socket) return;
  const t = token();
  if (!t) {
    setStatus('no device token', false);
    openGate();
    return;
  }
  const generation = ++state.generation;
  state.authed = false;
  state.opened = false;
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  const socket = new WebSocket(`${proto}://${location.host}/ws?token=${encodeURIComponent(t)}`);
  state.socket = socket;
  setStatus(state.ungreeted ? 'server is up but not answering' : 'connecting…', false);

  socket.onopen = () => {
    state.opened = true;
    state.retryMs = 500;
    // An open socket that never gets a welcome is indistinguishable from a
    // working one until you notice nothing arrives. Give it a deadline.
    clearTimeout(state.greetTimer);
    state.greetTimer = setTimeout(() => {
      if (state.authed) return;
      state.ungreeted = true;
      socket.close();
    }, 10000);
    // notify.actions as well as chat: approve/deny requests should be
    // answerable here, not only on a desktop with a daemon running.
    send('hello', {
      device: 'ui',
      capabilities: ['chat', 'notify.actions', 'forms', 'files'],
      last_seen: 0,
    });
  };

  socket.onclose = async () => {
    state.socket = null;
    clearTimeout(state.greetTimer);
    const opened = state.opened;
    const retryMs = state.retryMs;
    // A socket that opened and then dropped is never the token's fault. One
    // that never opened *might* be — but it is equally a restart, or a phone
    // whose radio was still waking — so establish which before touching the
    // credential. Retrying a revoked token forever helps nobody; deleting a
    // good one because the network blinked is worse, because it costs a
    // re-pairing and the user cannot tell it was not their fault.
    if (!opened) {
      const verdict = await tokenVerdict(token());
      // A newer socket exists — a pasted token, a claimed pairing — so this
      // handler is stale: it must not clear a token it is no longer about, and
      // must not start a second retry chain alongside the live one.
      if (generation !== state.generation) return;
      if (verdict === 'rejected') {
        localStorage.removeItem(TOKEN_KEY);
        setStatus('token rejected', false);
        openGate('That token was not accepted — it was probably revoked or replaced.');
        return;
      }
    }
    setStatus(state.ungreeted ? 'server is up but not answering' : 'disconnected', false);
    setTimeout(connect, retryMs);
    state.retryMs = Math.min(retryMs * 2, 10000);
  };

  socket.onmessage = (ev) => {
    let frame;
    try {
      frame = JSON.parse(ev.data);
    } catch {
      return;
    }
    handle(frame);
  };
}

function handle(frame) {
  const p = frame.payload || {};
  switch (frame.type) {
    case 'welcome': {
      // A page served from disk can be newer than the process serving it; say
      // so plainly instead of failing later on an unknown frame.
      const supported = p.frames;
      const emitted = p.emits;
      const missing = Array.isArray(supported)
        ? REQUIRED_FRAMES.filter((f) => !supported.includes(f)).concat(
            Array.isArray(emitted)
              ? EXPECTED_FROM_SERVER.filter((f) => !emitted.includes(f))
              : [],
          )
        : ['(this server does not report which frames it supports)'];
      if (missing.length) {
        addMessage(
          'system',
          `the service is running older code than this page - restart it (missing: ${missing.join(', ')})`,
          'error',
        );
      }
      state.authed = true;
      state.ungreeted = false;
      clearTimeout(state.greetTimer);
      closeGate();
      state.instanceName = p.instance_name || 'assistant';
      state.userName = p.user_name || null;
      // The greeting is drawn before `welcome` arrives, when the name is not
      // known yet; redraw now that it is.
      if (!state.conversationId) showGreeting();
      $('instance').textContent = p.instance_name || 'unnamed';
      setStatus(p.configured ? 'connected' : 'no model configured', p.configured);
      $('badge').textContent = p.onboarding ? 'onboarding' : '';
      refreshConversations();
      // The selector is only worth showing when there is a choice (§10.6).
      send('models.list', { conversation_id: state.conversationId });
      // The drawer can be remembered open from a previous visit, in which case
      // its boot-time list went out before this socket existed.
      if (state.drawer === 'files') send('files.list', {});
      // Unconditional, unlike the file tree: this list is what the activity
      // tab's count is made of, and a count that only became true once you
      // opened the panel would answer the question after you had given up
      // asking it. On a reconnect it is also how the panel re-derives, because
      // `event.status` is transient and missed pushes are not replayed
      // (§4.2.1).
      send('event.list', {});
      // Same reasoning as `event.list`: `call.made` is transient too (§10.8).
      send('calls.list', {});
      // Cheap, and it is what tells the views tab whether there is a kept
      // shelf to reach when the current conversation has no views of its own.
      send('embed.list', { kind: 'persistent' });
      if (state.conversationId) selectConversation(state.conversationId);
      break;
    }

    case 'conversation.list.result':
      state.conversations = p.conversations || [];
      renderConversations();
      if (!state.conversationId && state.conversations.length) {
        selectConversation(state.conversations[0].id);
      }
      break;

    case 'conversation.deleted':
      if (p.conversation_id === state.conversationId) {
        state.conversationId = null;
        localStorage.removeItem(CONV_KEY);
        clearMessages();
      }
      refreshConversations();
      break;

    case 'chat.history.result':
      if (p.conversation_id !== state.conversationId) break;
      clearMessages();
      for (const turn of p.turns || []) {
        if (turn.activity?.length) addReplayedActivity(turn.activity);
        // A run that said nothing still leaves a turn for its record (§20.2):
        // the activity block above is all it has to show, never an empty bubble.
        if (turn.role === 'assistant' && !turn.text?.trim()) continue;
        addMessage(turn.role, turn.text, undefined, turn.attachments);
      }
      // History is settled text, so its embeds can mount immediately.
      mountEmbeds();
      break;

    case 'chat.accepted': {
      // If the server put the turn somewhere other than where we thought,
      // reload rather than keep showing a transcript that is no longer ours.
      const moved = state.conversationId && state.conversationId !== p.conversation_id;
      state.conversationId = p.conversation_id;
      localStorage.setItem(CONV_KEY, p.conversation_id);
      // A model or effort picked before this conversation existed (§10.6).
      if (state.models.pending) {
        send('conversation.model', {
          conversation_id: p.conversation_id,
          ...state.models.pending,
        });
        state.models.pending = null;
      }
      state.streaming = null;
      state.running.add(p.conversation_id);
      refreshStop();
      if (moved) {
        addMessage('system', 'continued in another conversation - reloading', 'system');
        selectConversation(p.conversation_id);
      }
      refreshConversations();
      break;
    }

    case 'chat.activity': {
      if (p.conversation_id !== state.conversationId) break;
      // A run another device started still gets a stop button here.
      if (!state.running.has(p.conversation_id)) {
        state.running.add(p.conversation_id);
        refreshStop();
      }
      const activity = p.activity || {};
      if (activity.kind === 'reasoning') {
        // Live reasoning from a thinking model. Never persisted, never re-fed
        // to the model (§20.1) — the activity block is where it appears.
        state.reasoningChars += (activity.text || '').length;
        showReasoning(activity.text);
        renderUsage();
        break;
      }
      if (activity.kind === 'usage') {
        // A turn settled: replace the estimate with the real numbers.
        state.turnTokensIn = activity.tokens_in;
        state.turnTokensOut += activity.tokens_out;
        state.streamedChars = 0;
        state.reasoningChars = 0;
        if (typeof activity.prompt_evaluated === 'number') {
          state.runEvaluated += activity.prompt_evaluated;
          state.runBilledTimed += activity.tokens_in;
        }
        if (activity.context_size && state.usage) {
          state.usage.context_size = activity.context_size;
        } else if (activity.context_size) {
          state.usage = {
            context_used: activity.tokens_in,
            prompt_evaluated: null,
            billed_with_timings: 0,
            tokens_in: activity.tokens_in,
            tokens_out: activity.tokens_out,
            context_size: activity.context_size,
            conversation_tokens_in: 0,
            conversation_tokens_out: 0,
            duration_ms: activity.duration_ms,
            turns: activity.turn,
            model: '',
          };
        }
        renderUsage();
        break;
      }
      showActivity(activity);
      break;
    }

    case 'chat.usage':
      if (p.conversation_id !== state.conversationId) break;
      state.usage = p;
      state.turnTokensIn = 0;
      state.turnTokensOut = 0;
      state.streamedChars = 0;
      state.reasoningChars = 0;
      state.runEvaluated = 0;
      state.runBilledTimed = 0;
      renderUsage();
      break;

    case 'conversation.titled':
      for (const c of state.conversations) {
        if (c.id === p.conversation_id) c.title = p.title;
      }
      renderConversations();
      break;

    case 'chat.delta':
      if (p.conversation_id !== state.conversationId) break;
      settleGroup();
      if (!state.streaming) state.streaming = openAssistantMessage();
      state.streamedChars += (p.text || '').length;
      appendAssistantText(state.streaming, p.text);
      renderUsage();
      scrollMessages();
      break;

    /**
     * The service is unsaying the turn in flight (§20.8): it rejected what it
     * had already begun streaming. Drop it whole — the replacement arrives as
     * ordinary deltas, and appending it to the offending text is exactly the
     * "two answers, one with internal markers in it" that this frame exists to
     * stop.
     */
    case 'chat.retract':
      if (p.conversation_id !== state.conversationId) break;
      // `state.streaming` is the message *body*; the turn being unsaid is the
      // whole message, label and all, or a bare speaker line is left behind.
      if (state.streaming) {
        (state.streaming.parentElement ?? state.streaming).remove();
        state.streaming = null;
      }
      // `streamedChars` is deliberately left alone: those tokens were
      // generated and billed, and the usage line is about what the turn cost,
      // not about what survived it.
      refreshJump();
      break;

    case 'chat.done':
      state.running.delete(p.conversation_id);
      refreshStop();
      if (p.conversation_id !== state.conversationId) break;
      settleGroup();
      // Only now: the marker is complete and the text will not re-render.
      sealStreaming();
      // "still writing…" stops being true the moment the run ends.
      refreshJump();
      renderUsage();
      $('send').disabled = false;
      refreshConversations();
      break;

    case 'chat.error':
      if (p.conversation_id) {
        state.running.delete(p.conversation_id);
        refreshStop();
      }
      if (p.conversation_id && p.conversation_id !== state.conversationId) break;
      settleGroup();
      state.streaming = null;
      $('send').disabled = false;
      addMessage('error', p.message || 'something went wrong', 'error');
      break;

    case 'chat.stopped':
      // The direct answer to our chat.stop; the run's own done/error follows
      // and is what finalizes the transcript. run_id null means nothing was
      // running — a race with the run's own end, and nothing to say about it.
      if (p.conversation_id !== state.conversationId) break;
      if (p.run_id) addMessage('system', 'stopped', 'system');
      break;

    case 'delivery':
      showDelivery(p);
      break;

    // Never toasted and never put in the transcript: these are notifications
    // whose moment passed while nobody was connected, so they wait in the
    // drawer to be read, quietly (§7.1). The list is the truth on arrival.
    case 'delivery.missed':
      state.activity.missed = (p.deliveries || []).map((frame) => ({ frame, read: false }));
      refreshActivityTab();
      if (state.drawer === 'activity') renderActivity();
      break;

    case 'form.request':
      if (p.conversation_id && p.conversation_id !== state.conversationId) break;
      showForm(p);
      break;

    case 'embed.resolve.result': {
      const waiting = state.embeds.pending.get(p.embed_id) || [];
      state.embeds.pending.delete(p.embed_id);
      for (const slot of waiting) fillEmbedSlot(slot, p);
      // A preview inside a form is part of the question being asked, not one of
      // the conversation's views: it vanishes when the form is answered or
      // re-sent, so listing it would leave a row whose "scroll to it" goes
      // nowhere. Only slots standing in the transcript itself count.
      if (waiting.some((slot) => !slot.closest('form'))) {
        // Insertion order is transcript order, because slots resolve as they
        // mount. A second marker for the same embed updates rather than repeats.
        state.embeds.inChat.set(p.embed_id, p);
        renderEmbedList();
        refreshEmbedsTab();
      }
      // Where the numbers came from (§23.2). Asked for after the frame is up,
      // because most embeds have no bindings and the answer decides whether
      // the affordance exists at all.
      send('embed.manifest', { embed_id: p.embed_id });
      scrollMessages();
      break;
    }

    case 'embed.manifest.result':
      showEmbedManifest(p.embed_id, p.bindings || []);
      break;

    case 'embed.list.result':
      state.embeds.entries = p.embeds || [];
      renderEmbedList();
      refreshEmbedsTab();
      break;

    case 'embed.promoted':
    case 'embed.demoted':
      // Re-resolve rather than patch: either move relocates the file, and the
      // URL and kind both come from the server.
      remountEmbed(p.embed_id);
      if (state.drawer === 'embeds') send('embed.list', { kind: 'persistent' });
      break;

    // The activity panel's read and its live half (§4.2.1). The list is the
    // truth on arrival; every push after it moves one row.
    case 'event.list.result':
      state.activity.rows.clear();
      for (const row of p.events || []) state.activity.rows.set(row.id, row);
      state.activity.deliveries = p.deliveries || [];
      renderActivity();
      refreshActivityTab();
      break;

    case 'event.status':
      applyEventStatus(p);
      break;

    // The request log's read and its live half (§10.8) — same shape as the
    // activity panel above. The list is the truth on arrival; every push
    // after it prepends one row.
    case 'calls.list.result':
      state.calls.rows = p.calls || [];
      if (state.drawer === 'calls') renderCalls();
      break;

    case 'call.made':
      state.calls.rows.unshift(p);
      // The window is a live view of the last 100 (App. A), not a log.
      if (state.calls.rows.length > 100) state.calls.rows.length = 100;
      if (state.drawer === 'calls') renderCalls();
      break;

    // The assistant iterated on a view that is on screen (§22.6). Everything
    // rendered from it is a version behind, including in older turns.
    case 'embed.changed':
      remountEmbed(p.embed_id);
      break;

    case 'files.list.result':
      state.files.entries = p.entries || [];
      renderFileList();
      break;

    case 'files.read.result':
      state.files.path = p.path;
      revealFolders(p.path);
      state.files.content = p.binary ? null : p.content;
      state.files.editing = false;
      renderFileView(p);
      break;

    case 'files.saved':
      setFileStatus(p.committed ? 'saved and committed' : 'saved');
      state.files.editing = false;
      send('files.read', { path: p.path });
      break;

    case 'files.changed':
      // Somebody else moved the file under us: the assistant, or another editor.
      if (state.drawer === 'files') send('files.list', {});
      if (state.files.path === p.path && !state.files.editing) {
        if (p.change === 'deleted') closeFile();
        else send('files.read', { path: p.path });
      }
      break;

    case 'form.accepted': {
      const entry = state.forms.get(p.form_id);
      if (entry) entry.settle('sent');
      break;
    }

    // The server gave up waiting (App. D `form.closed`, src/chat/forms.ts):
    // an unknown id is a form this tab never rendered — a reconnect on
    // another device, or one already settled here — and gets ignored rather
    // than conjuring a card for it. `settle` is also what a normal accept
    // does: it wipes the fields and buttons so there is nothing left to
    // resubmit, which is what "never re-send it" means for a form already
    // closed server-side.
    case 'form.closed': {
      const entry = state.forms.get(p.form_id);
      if (entry) {
        entry.settle(
          p.reason === 'timeout'
            ? 'This form was closed — the request timed out.'
            : 'This form was closed — the request was abandoned.',
        );
      }
      break;
    }

    case 'conversation.mode':
      if (p.conversation_id === state.conversationId) {
        state.mode = p.mode;
        $('badge').textContent = p.mode === 'onboarding' ? 'onboarding' : '';
      }
      break;

    case 'conversation.closed':
      if (p.conversation_id === state.conversationId) {
        addMessage('system', 'conversation archived', 'system');
      }
      refreshConversations();
      break;

    case 'models.list.result':
      state.models = {
        endpoints: p.endpoints || [],
        override: p.override ?? null,
        effort: p.effort ?? null,
      };
      renderModelSelector();
      break;

    case 'conversation.model.set':
      if (p.conversation_id !== state.conversationId) break;
      state.models.override = p.endpoint ?? null;
      state.models.effort = p.effort ?? null;
      // Re-ask rather than patch: the server knows which endpoint would serve
      // this conversation now, and that is the label the selector shows.
      send('models.list', { conversation_id: state.conversationId });
      break;

    case 'token.list.result':
      state.devices = p.devices || [];
      renderDevices();
      break;

    case 'token.revoked':
      // Our own device is already being disconnected; anything else just
      // leaves the list one row shorter.
      send('token.list', {});
      break;

    case 'token.reveal':
      showReveal(p);
      send('token.list', {});
      break;

    case 'error': {
      // A rejected submit must hand the form back, or the user is stuck looking
      // at disabled inputs with no way to fix what was wrong.
      const pendingForm = [...state.forms.values()].find((f) => f.awaiting);
      if (pendingForm) pendingForm.reject(p.message || p.code);
      else if ($('devices').open) $('device-error').textContent = p.message || p.code;
      else addMessage('error', `${p.code}: ${p.message}`, 'error');
      $('send').disabled = false;
      break;
    }
  }
}

/* ── embeds (§22) ─────────────────────────────────────────────────────────── */

const EMBED_MARKER = /\{\{embed:([0-9A-Za-z]{1,64})\}\}/g;

/**
 * Turn `{{embed:<id>}}` in rendered text into an empty slot. The slot is not the
 * embed: mounting happens later, once the turn has settled, because
 * `renderMarkdown` re-runs on every streamed delta and re-parenting an iframe
 * reloads it.
 */
function sliceEmbedMarkers(target) {
  const walker = document.createTreeWalker(target, NodeFilter.SHOW_TEXT);
  const hits = [];
  while (walker.nextNode()) {
    EMBED_MARKER.lastIndex = 0;
    if (EMBED_MARKER.test(walker.currentNode.nodeValue || '')) hits.push(walker.currentNode);
  }
  for (const node of hits) {
    const text = node.nodeValue || '';
    const fragment = document.createDocumentFragment();
    let at = 0;
    EMBED_MARKER.lastIndex = 0;
    for (let m = EMBED_MARKER.exec(text); m; m = EMBED_MARKER.exec(text)) {
      if (m.index > at) fragment.append(document.createTextNode(text.slice(at, m.index)));
      const slot = document.createElement('span');
      slot.className = 'embed-slot';
      slot.dataset.embedId = m[1];
      // A span rather than a div: the marker usually lands inside a <p>, and a
      // block-level child there is invalid HTML the parser would move.
      slot.textContent = 'view…';
      fragment.append(slot);
      at = m.index + m[0].length;
    }
    if (at < text.length) fragment.append(document.createTextNode(text.slice(at)));
    node.parentNode.replaceChild(fragment, node);
  }
}

/**
 * Ask the server to resolve every unmounted slot. The URL — scoped token and
 * all — is computed server-side: the client never sees the signing secret, and
 * the device token never travels the other way (§22.3.2/.5).
 */
function mountEmbeds(root) {
  const scope = root || $('messages');
  for (const slot of scope.querySelectorAll('.embed-slot:not(.mounted)')) {
    slot.classList.add('mounted');
    const id = slot.dataset.embedId;
    const waiting = state.embeds.pending.get(id) || [];
    waiting.push(slot);
    state.embeds.pending.set(id, waiting);
    if (!send('embed.resolve', { embed_id: id })) {
      slot.textContent = 'view unavailable — not connected';
    }
  }
}

/**
 * Throw away every rendering of one embed and resolve it again.
 *
 * A fresh iframe rather than a reload: the frame is on an opaque origin, so
 * `contentWindow.location.reload()` is not ours to call, and the URL may itself
 * have changed (promotion, a rotated token). The served page is `no-store`, so
 * a new mount really does re-fetch. It costs whatever in-page state the embed
 * was holding, which is the right trade for an edit — the point is to stop
 * showing the old version.
 */
function remountEmbed(id) {
  const slots = $('messages').querySelectorAll(`.embed-slot[data-embed-id="${id}"]`);
  if (!slots.length) return;
  for (const slot of slots) {
    slot.classList.remove('mounted', 'ready');
    slot.textContent = 'view…';
  }
  mountEmbeds();
}

/**
 * The iframe. `sandbox="allow-scripts"` **without** `allow-same-origin`, which
 * is the whole security model: the page runs in an opaque origin, so it cannot
 * reach this document, its localStorage, or the device token in it (§22.3.1).
 */
function fillEmbedSlot(slot, info) {
  slot.textContent = '';
  slot.classList.add('ready');

  const bar = document.createElement('div');
  bar.className = 'embed-bar';
  const title = document.createElement('span');
  title.className = 'embed-title';
  title.textContent = info.title || 'view';
  bar.append(title);

  if (info.kind === 'ephemeral') {
    const keep = document.createElement('button');
    keep.className = 'embed-keep';
    keep.textContent = 'Keep';
    keep.title = 'Keep this permanently: git history and a lasting link';
    keep.onclick = async () => {
      const ok = await confirmDialog({
        title: 'Keep this view?',
        body: 'It stops expiring, gets a permanent link, and enters the data repo with history.',
        confirm: 'Keep',
      });
      if (ok) send('embed.promote', { embed_id: info.embed_id });
    };
    bar.append(keep);
  }

  const expand = document.createElement('button');
  expand.className = 'icon embed-expand';
  paintIcon(expand, 'expand');
  expand.title = 'Expand';
  expand.onclick = () => {
    const expanded = slot.classList.toggle('expanded');
    paintIcon(expand, expanded ? 'collapse' : 'expand');
    expand.title = expanded ? 'Collapse' : 'Expand';
  };
  bar.append(expand);

  const open = document.createElement('a');
  open.className = 'embed-open';
  // Refused rather than rendered: a link with no href is a dead affordance,
  // which is the honest thing to show for an embed we would not open.
  const href = embedUrl(info.url);
  if (href) open.href = href;
  open.target = '_blank';
  open.rel = 'noopener noreferrer';
  open.textContent = 'open';
  bar.append(open);

  const frame = document.createElement('iframe');
  frame.className = 'embed-frame';
  frame.setAttribute('sandbox', 'allow-scripts');
  frame.setAttribute('referrerpolicy', 'no-referrer');
  frame.setAttribute('loading', 'lazy');
  frame.title = info.title || 'embedded view';
  const src = embedUrl(info.url);
  if (src) frame.src = src;

  slot.append(bar, frame);
}

/**
 * The "data ⓘ" affordance (§23.2): one line per binding saying which tool
 * produced it, with what arguments, when, and whether the last fetch worked.
 * It exists so a framing error — the right number from the wrong query — is
 * auditable in seconds rather than invisible forever.
 */
function showEmbedManifest(embedId, bindings) {
  if (!bindings.length) return;
  for (const slot of $('messages').querySelectorAll(
    `.embed-slot.ready[data-embed-id="${embedId}"]`,
  )) {
    if (slot.querySelector('.embed-data')) continue;
    const bar = slot.querySelector('.embed-bar');
    if (!bar) continue;

    const panel = document.createElement('div');
    panel.className = 'embed-manifest';
    for (const b of bindings) {
      const row = document.createElement('div');
      row.className = 'embed-binding';
      const name = document.createElement('span');
      name.className = 'embed-binding-name';
      name.textContent = b.name;
      const call = document.createElement('span');
      call.className = 'embed-binding-call';
      call.textContent = `${b.tool}(${JSON.stringify(b.args || {})})`;
      const when = document.createElement('span');
      when.className = b.ok ? 'embed-binding-when' : 'embed-binding-when stale';
      when.textContent = b.ok
        ? `fetched ${shortTime(b.fetched_at)}`
        : `stale since ${shortTime(b.fetched_at)}${b.error ? ` — ${b.error}` : ''}`;
      row.append(name, call, when);
      panel.append(row);
    }

    const toggle = document.createElement('button');
    toggle.className = 'embed-keep embed-data';
    toggle.textContent = 'data ⓘ';
    toggle.title = 'Where the numbers on this page came from';
    toggle.onclick = () => {
      panel.classList.toggle('open');
    };
    // Before the expand/open controls, so the row reads title → data → chrome.
    bar.insertBefore(toggle, bar.querySelector('.embed-expand'));
    bar.after(panel);
  }
}

function shortTime(iso) {
  if (!iso) return 'never';
  const at = new Date(iso);
  return Number.isNaN(at.getTime()) ? iso : at.toLocaleString();
}

/**
 * "3h ago", not a timestamp — the panel already reads left to right as
 * newest-first within a group, so what a reader wants here is how stale
 * something is, not what o'clock it happened at (that is still the tooltip).
 */
function relativeTime(iso) {
  const at = new Date(iso).getTime();
  if (Number.isNaN(at)) return '';
  const rtf = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' });
  const steps = [
    [60, 'second'],
    [60, 'minute'],
    [24, 'hour'],
    [7, 'day'],
    [4.345, 'week'],
    [12, 'month'],
    [Number.POSITIVE_INFINITY, 'year'],
  ];
  let duration = (at - Date.now()) / 1000;
  for (const [amount, unit] of steps) {
    if (Math.abs(duration) < amount) return rtf.format(Math.round(duration), unit);
    duration /= amount;
  }
  return rtf.format(Math.round(duration), 'year');
}

/**
 * One row: the title, and — for the kept shelf, the only place `updated_at`
 * exists (`embed.list.result`, App. D) — a relative time. A view still in
 * this conversation has nothing in the protocol to date it by, so it gets no
 * time rather than a made-up one; adding that field is a spec change this
 * task does not make. Rows for views in this conversation also scroll the
 * transcript to them, which is what the panel is for.
 */
function embedRow(info, jumpable) {
  const entry = document.createElement('div');
  entry.className = jumpable ? 'embed-row jumpable' : 'embed-row';

  const name = document.createElement('span');
  name.className = 'embed-row-title';
  name.textContent = info.title || 'untitled view';
  entry.append(name);

  if (info.updated_at) {
    const time = document.createElement('span');
    time.className = 'embed-row-time';
    time.textContent = relativeTime(info.updated_at);
    time.title = shortTime(info.updated_at);
    entry.append(time);
  }

  const open = document.createElement('a');
  open.className = 'embed-row-btn';
  const openHref = embedUrl(info.url);
  if (openHref) open.href = openHref;
  open.target = '_blank';
  open.rel = 'noopener noreferrer';
  open.title = 'Open in its own tab';
  open.setAttribute('aria-label', 'Open in its own tab');
  open.innerHTML = iconSvg('external-link');
  // The link is inside a clickable row; without this, opening it also jumps.
  open.onclick = (e) => e.stopPropagation();
  entry.append(open);
  // Unkeeping belongs here rather than on the embed's own toolbar (§22.6):
  // the panel is where you decide what is worth keeping, the toolbar is where
  // you act on a view you are looking at.
  if (info.kind === 'persistent') entry.append(unkeepButton(info));

  if (jumpable) {
    entry.title = 'Scroll to it in the conversation';
    entry.onclick = () => jumpToEmbed(info.embed_id);
  }
  return entry;
}

/**
 * The mirror of the toolbar's "Keep" (§22.1). Not a delete, and the icon has
 * to earn that distinction as much as the old wording did — a minus, not the
 * trash can already in this panel's action list.
 */
function unkeepButton(info) {
  const unkeep = document.createElement('button');
  unkeep.type = 'button';
  unkeep.className = 'embed-row-btn embed-row-unkeep';
  unkeep.innerHTML = iconSvg('unkeep');
  unkeep.title = 'Stop keeping this view permanently';
  unkeep.setAttribute('aria-label', 'Stop keeping this view permanently');
  unkeep.onclick = async (e) => {
    // Inside a row that may itself be clickable.
    e.stopPropagation();
    const ok = await confirmDialog({
      title: `Stop keeping “${info.title || 'this view'}”?`,
      body:
        'It keeps working and its link keeps working. What changes is that it ' +
        'leaves the data repo, so it stops gaining history, and it can be ' +
        'cleaned up again once this conversation is closed and it has been ' +
        'unused for a while.',
      confirm: 'Unkeep',
    });
    if (ok) send('embed.demote', { embed_id: info.embed_id });
  };
  return unkeep;
}

function embedGroup(label, count) {
  const head = document.createElement('div');
  head.className = 'embed-group';
  head.textContent = `${label} · ${count}`;
  return head;
}

/**
 * The views panel (§22.6): what this conversation shows, then the kept shelf.
 * The first group is the point of the panel — a reference list for the chat you
 * are reading; the second is the small set of views that outlive it. Every
 * row in the "kept" group is already a kept one, so a label repeating that
 * inside the group would say nothing the heading did not.
 */
function renderEmbedList() {
  const box = $('embed-list');
  box.innerHTML = '';
  const inChat = [...state.embeds.inChat.values()];
  const here = new Set(state.embeds.inChat.keys());
  // Anything already listed above is not repeated below, however it got there.
  const kept = state.embeds.entries.filter((row) => !here.has(row.id));

  if (inChat.length) {
    box.append(embedGroup('in this conversation', inChat.length));
    for (const info of inChat) box.append(embedRow(info, true));
  }
  if (kept.length) {
    box.append(embedGroup('kept', kept.length));
    for (const row of kept) {
      box.append(embedRow({ ...row, embed_id: row.id }, false));
    }
  }
  if (!inChat.length && !kept.length) {
    const empty = document.createElement('div');
    empty.className = 'embed-empty';
    empty.textContent = 'no views yet';
    box.append(empty);
  }
}

/** Scroll a view into the middle of the transcript and say which one it was. */
function jumpToEmbed(id) {
  // The transcript's own copy, never a form's preview: a panel row exists
  // because the view is in the conversation, and a form's preview is on its way
  // out as soon as the question is answered.
  const slot = [...$('messages').querySelectorAll(`.embed-slot[data-embed-id="${id}"]`)].find(
    (candidate) => !candidate.closest('form'),
  );
  if (!slot) return;
  slot.scrollIntoView({ block: 'center', behavior: 'smooth' });
  slot.classList.add('flash');
  setTimeout(() => slot.classList.remove('flash'), 1200);
}

/** Is there anything behind the toggle: views in this chat, or a kept shelf? */
function embedsAvailable() {
  return state.embeds.inChat.size > 0 || state.embeds.entries.length > 0;
}

/**
 * The tab is only reachable when there is something behind it. Nothing to show
 * is a disabled tab rather than an empty panel.
 */
function refreshEmbedsTab() {
  const button = $('tab-embeds');
  const count = state.embeds.inChat.size;
  button.disabled = !embedsAvailable();
  const label = count
    ? `${count} view${count === 1 ? '' : 's'} in this conversation`
    : embedsAvailable()
      ? 'Show kept views'
      : 'No views yet';
  button.title = label;
  button.setAttribute('aria-label', label);
  applyDrawer();
}

/* ── the activity panel (§4.2.1) ─────────────────────────────────────────── */

/**
 * How a lifecycle status reads to somebody who did not write the lifecycle,
 * and which of three moods the row is in. `waiting` is the one that earns its
 * own colour: an event retrying on a backoff is not broken, and an event
 * nobody has picked up yet is not running.
 */
const ACTIVITY_STATES = {
  received: { label: 'queued', mood: 'waiting' },
  matched: { label: 'matched', mood: 'waiting' },
  processing: { label: 'running', mood: 'running' },
  failed: { label: 'retrying', mood: 'waiting' },
  dead_letter: { label: 'gave up', mood: 'dead' },
  done: { label: 'done', mood: '' },
  rejected: { label: 'refused', mood: 'dead' },
};

/**
 * How many outcomes the system still owes, on the tab itself.
 *
 * The point of the badge is that "is it doing the thing I asked" is answerable
 * without opening anything — which is the question a phone asks most and the
 * one the panel used to be furthest from. A pending approval counts too: it is
 * the row that owes *you* something rather than the other way round.
 */
function refreshActivityTab() {
  const rows = [...state.activity.rows.values()];
  const unread = state.activity.missed.filter((entry) => !entry.read).length;
  const owed = state.activity.deliveries.length + unread;
  const count = rows.length + owed;
  const button = $('tab-activity');
  if (!count) {
    delete button.dataset.count;
    delete button.dataset.mood;
  } else {
    // Capped in the badge, not in the count: three digits in a 14px circle is
    // a badge nobody can read, and past a handful the number is not the point.
    button.dataset.count = count > 9 ? '9+' : String(count);
    button.dataset.mood = rows.some((row) => row.status === 'dead_letter')
      ? 'dead'
      : owed || rows.some((row) => row.status === 'failed')
        ? 'waiting'
        : '';
  }
  const label = count
    ? `What the assistant is working on — ${count} outstanding`
    : 'What the assistant is working on';
  button.title = label;
  button.setAttribute('aria-label', label);
}

/** Absolute where it is far away, relative where the distance is the point. */
function whenText(iso) {
  const at = iso ? new Date(iso) : null;
  if (!at || Number.isNaN(at.getTime())) return '';
  const seconds = Math.round((Date.now() - at.getTime()) / 1000);
  if (Math.abs(seconds) < 60) return seconds >= 0 ? 'just now' : 'in a moment';
  if (Math.abs(seconds) < 3600) {
    const m = Math.round(Math.abs(seconds) / 60);
    return seconds >= 0 ? `${m}m ago` : `in ${m}m`;
  }
  return at.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

function activityRow(row) {
  const el = document.createElement('div');
  const state_ = ACTIVITY_STATES[row.status] ?? { label: row.status, mood: '' };
  el.className = `act-row${state_.mood ? ` ${state_.mood}` : ''}`;

  const what = document.createElement('div');
  what.className = 'what';
  // The ingress-written summary if there is one, the type if there is not.
  // Never the payload: that is untrusted content (§1.1) and is not sent here.
  what.textContent = row.summary || row.type;
  el.append(what);

  const meta = document.createElement('div');
  meta.className = 'meta';
  const badge = document.createElement('span');
  badge.className = 'state';
  badge.textContent = state_.label;
  meta.append(badge);
  const where = document.createElement('span');
  where.textContent = `${row.type} · ${row.source}`;
  meta.append(where);
  const when = document.createElement('span');
  // A retry says when it will next try; everything else says when it arrived.
  when.textContent =
    row.status === 'failed' && row.next_attempt_at
      ? `retry ${whenText(row.next_attempt_at)}`
      : whenText(row.received_at);
  meta.append(when);
  if (row.attempts > 0) {
    const tries = document.createElement('span');
    tries.textContent = `attempt ${row.attempts}`;
    meta.append(tries);
  }
  el.append(meta);

  // A dead letter that does not say why is the silence this panel exists to
  // break (§4.2.1).
  if (row.status === 'dead_letter' && row.last_error) {
    const why = document.createElement('div');
    why.className = 'why';
    why.textContent = row.last_error;
    el.append(why);
  }
  return el;
}

function deliveryRow(delivery) {
  const el = document.createElement('div');
  el.className = 'act-row waiting';
  const what = document.createElement('div');
  what.className = 'what';
  what.textContent = delivery.title;
  const meta = document.createElement('div');
  meta.className = 'meta';
  const badge = document.createElement('span');
  badge.className = 'state';
  badge.textContent = delivery.intent === 'confirm' ? 'your say-so' : 'unread';
  const when = document.createElement('span');
  when.textContent = expiryNote(delivery.expires_at);
  meta.append(badge, when);
  el.append(what, meta);
  return el;
}

/** Settles a missed notification: reading or dismissing it is its ack (§7.1). */
function readMissed(entry) {
  if (entry.read) return;
  entry.read = true;
  send('ack', { delivery_id: entry.frame.delivery_id });
  refreshActivityTab();
}

/**
 * One notification from while you were away (§7.1). Collapsed to its title;
 * opening it shows the body and acks it. Its actions are not offered — a
 * button whose moment has passed would answer a question nobody is asking.
 */
function missedRow(entry) {
  const payload = entry.frame.payload || {};
  const el = document.createElement('div');
  el.className = `act-row missed${entry.read ? ' read' : ''}`;

  const what = document.createElement('button');
  what.type = 'button';
  what.className = 'what missed-open';
  what.textContent = payload.title || '(untitled)';
  what.setAttribute('aria-expanded', 'false');

  const meta = document.createElement('div');
  meta.className = 'meta';
  const badge = document.createElement('span');
  badge.className = 'state';
  badge.textContent = entry.read ? 'read' : 'missed';
  const when = document.createElement('span');
  when.textContent = whenText(entry.frame.created_at);
  const dismiss = document.createElement('button');
  dismiss.type = 'button';
  dismiss.className = 'link';
  dismiss.textContent = 'dismiss';
  dismiss.onclick = () => {
    readMissed(entry);
    state.activity.missed = state.activity.missed.filter((e) => e !== entry);
    renderActivity();
  };
  meta.append(badge, when, dismiss);

  const body = document.createElement('div');
  body.className = 'missed-body';
  body.textContent = payload.body || '';
  body.hidden = true;

  what.onclick = () => {
    body.hidden = !body.hidden;
    what.setAttribute('aria-expanded', String(!body.hidden));
    readMissed(entry);
    el.classList.add('read');
    badge.textContent = 'read';
  };
  el.append(what, meta, body);
  return el;
}

/**
 * Newest first, with what owes *you* something at the top: an approval waiting
 * on a click outranks a handler quietly getting on with its work, and both
 * outrank what arrived while you were away, which is only owed a reading.
 */
function renderActivity() {
  const list = $('activity-list');
  list.textContent = '';
  const rows = [...state.activity.rows.values()].sort((a, b) => (a.id < b.id ? 1 : -1));
  for (const delivery of state.activity.deliveries) list.append(deliveryRow(delivery));
  if (state.activity.missed.length) {
    const heading = document.createElement('div');
    heading.className = 'act-heading';
    heading.textContent = 'While you were away';
    list.append(heading);
    for (const entry of state.activity.missed) list.append(missedRow(entry));
  }
  for (const row of rows) list.append(activityRow(row));
  if (!rows.length && !state.activity.deliveries.length && !state.activity.missed.length) {
    const empty = document.createElement('div');
    empty.className = 'empty';
    empty.textContent = 'Nothing in flight.';
    list.append(empty);
  }
}

/**
 * A push moved one event. Terminal rows leave the window — this is a live view
 * of what is outstanding, not a log — except a dead letter, which stays until
 * the reader has seen it, because a capture that died in silence is exactly
 * the case where silence is the bug (§4.2.1).
 */
function applyEventStatus(row) {
  const settled = row.status === 'done' || row.status === 'rejected';
  if (settled) state.activity.rows.delete(row.id);
  else state.activity.rows.set(row.id, row);
  refreshActivityTab();
  if (state.drawer === 'activity') renderActivity();
}

/**
 * One row of the request log (§10.8): who asked, which endpoint served it,
 * tokens, cost, duration. Never any content — the row is what the server
 * chose to keep, not the call itself.
 */
function callRow(row) {
  const el = document.createElement('div');
  el.className = `call-row${row.stop_reason === 'error' ? ' bad' : ''}`;

  const what = document.createElement('div');
  what.className = 'what';
  what.textContent = `${row.purpose} → ${row.endpoint}`;
  el.append(what);

  const meta = document.createElement('div');
  meta.className = 'meta';
  const when = document.createElement('span');
  when.textContent = whenText(row.at);
  meta.append(when);
  const tokens = document.createElement('span');
  tokens.textContent = `${compact(row.tokens_in)} → ${compact(row.tokens_out)}`;
  meta.append(tokens);
  // "est." because it is arithmetic over configured prices, never a bill
  // (§10.5). A costless endpoint says nothing here rather than "0.00".
  if (row.cost !== undefined && row.cost !== null && row.currency) {
    const cost = document.createElement('span');
    cost.textContent = `est. ${money(row.cost, row.currency)}`;
    meta.append(cost);
  }
  const duration = document.createElement('span');
  duration.textContent = `${(row.duration_ms / 1000).toFixed(1)}s`;
  meta.append(duration);
  el.append(meta);
  return el;
}

function renderCalls() {
  const list = $('calls-list');
  list.textContent = '';
  for (const row of state.calls.rows) list.append(callRow(row));
  if (!state.calls.rows.length) {
    const empty = document.createElement('div');
    empty.className = 'empty';
    empty.textContent = 'No model calls yet.';
    list.append(empty);
  }
}

/** When an unanswered approval turns into a deny, said in the reader's clock. */
function expiryNote(iso) {
  const at = iso ? new Date(iso) : null;
  if (!at || Number.isNaN(at.getTime())) return 'No answer counts as Deny.';
  const time = at.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  return `No answer by ${time} counts as Deny.`;
}

/**
 * A delivery, rendered inline: a notification to read, or an approve/deny
 * request gating a tool call (§7.3). Clicking sends the action back as an
 * event, which is what releases the waiting run.
 */
function showDelivery(frame) {
  const payload = frame.payload || {};
  const el = document.createElement('div');
  el.className = `msg delivery ${frame.intent === 'confirm' ? 'confirm' : 'notify'}`;

  const who = document.createElement('div');
  who.className = 'who';
  who.textContent = frame.intent === 'confirm' ? 'needs your approval' : 'notification';

  const title = document.createElement('div');
  title.className = 'delivery-title';
  title.textContent = payload.title || '(untitled)';

  el.append(who, title);

  // A confirm carries the argument lines the server composed (App. D.3); its
  // `body` is the same content flattened for a notifier with no DOM, so
  // rendering both would say everything twice.
  const details = Array.isArray(payload.details) ? payload.details : [];
  if (details.length) {
    const list = document.createElement('dl');
    list.className = 'delivery-details';
    for (const detail of details) {
      const label = document.createElement('dt');
      label.textContent = String(detail.label ?? '');
      const value = document.createElement('dd');
      value.textContent = String(detail.value ?? '');
      list.append(label, value);
    }
    el.append(list);
  } else {
    const body = document.createElement('div');
    body.className = 'body';
    body.textContent = payload.body || '';
    el.append(body);
  }

  // Silence is an answer here, and nothing on screen used to say so: an
  // unanswered confirm becomes a deny when the delivery expires (App. A).
  if (frame.intent === 'confirm') {
    const deadline = document.createElement('div');
    deadline.className = 'delivery-deadline';
    deadline.textContent = expiryNote(frame.expires_at);
    el.append(deadline);
  }

  const actions = payload.actions || [];
  if (actions.length) {
    const row = document.createElement('div');
    row.className = 'delivery-actions';
    for (const action of actions) {
      const button = document.createElement('button');
      button.textContent = action.label || action.id;
      button.onclick = () => {
        send('event', {
          type: 'notification.action',
          payload: {
            delivery_id: frame.delivery_id,
            action: action.id,
            ...(payload.run_id ? { run_id: payload.run_id } : {}),
          },
        });
        send('ack', { delivery_id: frame.delivery_id });
        row.remove();
        const chosen = document.createElement('div');
        chosen.className = 'activity sticky';
        chosen.textContent = `you chose: ${action.label || action.id}`;
        el.append(chosen);
      };
      row.append(button);
    }
    el.append(row);
  } else {
    send('ack', { delivery_id: frame.delivery_id });
  }

  $('messages').append(el);
  countUnseen();
  scrollMessages();
}

/**
 * A form the assistant summoned (§19.1), rendered inline. Secret fields are
 * masked and their values go out in the form.submit frame only — they are never
 * put in the transcript, and the run gets back a reference, not the value.
 */
function showForm(frame) {
  const existing = state.forms.get(frame.form_id);
  if (existing) existing.el.remove();

  const el = document.createElement('form');
  el.className = 'msg form';

  const who = document.createElement('div');
  who.className = 'who';
  who.textContent = 'needs your input';

  const title = document.createElement('div');
  title.className = 'form-title';
  title.textContent = frame.title || '(untitled form)';

  el.append(who, title);
  if (frame.description) {
    // Prose, not markdown: this is the assistant explaining what it is asking
    // for, and a decision the user has to be able to read at a glance.
    const description = document.createElement('div');
    description.className = 'form-description';
    description.textContent = frame.description;
    el.append(description);
  }
  if (frame.template) {
    const tpl = document.createElement('div');
    tpl.className = 'form-template';
    tpl.textContent = frame.template;
    el.append(tpl);
  }
  if (frame.embed_id) {
    // The thing the question is about, rendered inside the question — an
    // ordinary embed slot, so the existing resolve/mount pipeline serves it.
    const preview = document.createElement('div');
    preview.className = 'embed-slot form-embed-preview';
    preview.dataset.embedId = frame.embed_id;
    el.append(preview);
  }

  const inputs = new Map();
  const choices = new Map();
  const choiceButtons = [];
  // Declared before the fields because a `voice` field's play button reports
  // a failed preview into it.
  const status = document.createElement('div');
  status.className = 'form-status';
  for (const field of frame.fields || []) {
    if (field.type === 'choice') {
      // A button row: one click answers. The value lands in `choices` and the
      // form submits itself when the click completes it.
      const row = document.createElement('div');
      row.className = 'form-field form-choice';
      const label = document.createElement('span');
      label.className = 'form-label';
      label.textContent = field.label || field.name;
      const buttons = document.createElement('div');
      buttons.className = 'form-actions';
      for (const option of field.options || []) {
        const button = document.createElement('button');
        button.type = 'button';
        button.textContent = option;
        button.addEventListener('click', () => {
          choices.set(field.name, option);
          el.requestSubmit();
        });
        choiceButtons.push(button);
        buttons.append(button);
      }
      row.append(label, buttons);
      el.append(row);
      continue;
    }
    const row = document.createElement('label');
    row.className = `form-field${field.type === 'secret' ? ' secret' : ''}`;

    const label = document.createElement('span');
    label.className = 'form-label';
    label.textContent = field.label || field.name;
    if (field.required === false) label.textContent += ' (optional)';

    let input;
    let preview = null;
    if (field.type === 'select' || field.type === 'voice') {
      input = document.createElement('select');
      for (const option of field.options || []) {
        const el2 = document.createElement('option');
        el2.value = option;
        el2.textContent = option;
        input.append(el2);
      }
      if (field.value !== undefined) input.value = field.value;
      // A voice is a sound, and picking one from a list of names is picking
      // blind (§33.5, D.5). The play button is the only difference from a
      // plain select; a surface that cannot play audio simply has no button.
      if (field.type === 'voice') preview = voicePreviewButton(input, status);
    } else {
      input = document.createElement('input');
      input.type =
        field.type === 'secret' ? 'password' : field.type === 'number' ? 'number' : 'text';
      if (field.type === 'secret') input.autocomplete = 'new-password';
      if (field.value !== undefined) input.value = field.value;
    }
    input.name = field.name;
    inputs.set(field.name, input);

    if (preview) {
      const line = document.createElement('span');
      line.className = 'form-voice';
      line.append(input, preview);
      row.append(label, line);
    } else {
      row.append(label, input);
    }
    if (field.type === 'secret') {
      const note = document.createElement('span');
      note.className = 'form-note';
      note.textContent = 'goes straight to the secret store — the assistant sees a reference';
      row.append(note);
    }
    el.append(row);
  }

  const actions = document.createElement('div');
  actions.className = 'form-actions';
  const submit = document.createElement('button');
  submit.type = 'submit';
  submit.textContent = 'Submit';
  const cancel = document.createElement('button');
  cancel.type = 'button';
  cancel.className = 'secondary';
  cancel.textContent = 'Cancel';
  actions.append(submit, cancel);
  el.append(status, actions);

  const entry = {
    el,
    awaiting: false,
    settle(text) {
      entry.awaiting = false;
      state.forms.delete(frame.form_id);
      el.innerHTML = '';
      el.append(who, title);
      const done = document.createElement('div');
      done.className = 'form-status';
      done.textContent = text;
      el.append(done);
    },
    reject(message) {
      entry.awaiting = false;
      status.textContent = message;
      status.classList.add('bad');
      for (const input of inputs.values()) input.disabled = false;
      for (const button of choiceButtons) button.disabled = false;
      submit.disabled = false;
      cancel.disabled = false;
    },
  };
  state.forms.set(frame.form_id, entry);

  const freeze = () => {
    entry.awaiting = true;
    status.textContent = '';
    status.classList.remove('bad');
    for (const input of inputs.values()) input.disabled = true;
    for (const button of choiceButtons) button.disabled = true;
    submit.disabled = true;
    cancel.disabled = true;
  };

  el.onsubmit = (e) => {
    e.preventDefault();
    const values = {};
    for (const [name, input] of inputs) values[name] = input.value;
    for (const [name, picked] of choices) values[name] = picked;
    freeze();
    if (!send('form.submit', { form_id: frame.form_id, values })) {
      entry.reject('not connected');
    }
  };
  cancel.onclick = () => {
    freeze();
    if (!send('form.cancel', { form_id: frame.form_id })) entry.reject('not connected');
  };

  // A pure button-row form has nothing to type and nothing else to submit:
  // the buttons ARE the submit, and a second "Submit" would ask twice.
  if ((frame.fields || []).length && (frame.fields || []).every((f) => f.type === 'choice')) {
    submit.style.display = 'none';
  }

  $('messages').append(el);
  if (frame.embed_id) mountEmbeds(el);
  countUnseen();
  scrollMessages();
  inputs.values().next().value?.focus();
}

/* ── attachments (§26.2) ──────────────────────────────────────────────────── */

/**
 * Upload now, reference later. The bytes go straight to `POST /api/uploads`
 * over HTTP — never through a WS frame — and the message that follows carries
 * ids only. That is the same anti-telephone rule the server side keeps: the
 * picture is moved by the parts of the system that move bytes, and named by
 * the parts that name things.
 */
async function uploadFile(file) {
  const res = await fetch('/api/uploads', {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token()}`,
      'content-type': file.type || 'application/octet-stream',
      'x-upload-name': encodeURIComponent(file.name || 'image'),
    },
    body: file,
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.message || body.error || `HTTP ${res.status}`);
  return { ...body, name: file.name || 'image' };
}

async function attachFiles(files) {
  for (const file of files) {
    if (!file.type.startsWith('image/')) {
      addMessage('error', `${file.name}: chat attachments are images only`, 'error');
      continue;
    }
    try {
      const uploaded = await uploadFile(file);
      state.pending.push(uploaded);
      renderPending();
    } catch (e) {
      addMessage('error', `${file.name}: ${e.message}`, 'error');
    }
  }
}

function renderPending() {
  const box = $('attachments');
  box.innerHTML = '';
  box.hidden = state.pending.length === 0;
  for (const item of state.pending) {
    const chip = document.createElement('div');
    chip.className = 'attachment';
    const img = document.createElement('img');
    void showUpload(img, item.upload_id);
    const drop = document.createElement('button');
    drop.type = 'button';
    drop.className = 'attachment-remove';
    drop.textContent = '×';
    drop.title = `Remove ${item.name}`;
    drop.onclick = () => {
      state.pending = state.pending.filter((p) => p !== item);
      renderPending();
    };
    const name = document.createElement('span');
    name.textContent = item.name;
    chip.append(img, name, drop);
    box.append(chip);
  }
}

/**
 * The ▶ beside a `voice` field (§33.5, D.5): fetch the fixed preview sentence
 * in the selected voice and play it. Nothing is chosen by pressing it — the
 * value only changes when the select does.
 */
function voicePreviewButton(select, status) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'voice-preview';
  button.title = 'Hear this voice';
  button.textContent = '▶';
  let url = null;
  const release = () => {
    if (url) URL.revokeObjectURL(url);
    url = null;
  };
  button.addEventListener('click', async () => {
    button.disabled = true;
    try {
      // The same form's `speed` field, when it has one, so a pace is heard
      // before it is chosen (D.5); the server rejects a value it cannot use.
      const speed = select.form?.elements?.namedItem('speed')?.value;
      const pace = speed ? `&speed=${encodeURIComponent(speed)}` : '';
      const res = await fetch(
        `/api/voice/preview?voice=${encodeURIComponent(select.value)}${pace}`,
        {
          headers: { authorization: `Bearer ${token()}` },
        },
      );
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        status.textContent = body.message || `preview failed: HTTP ${res.status}`;
        button.disabled = false;
        return;
      }
      release();
      url = URL.createObjectURL(await res.blob());
      const audio = new Audio(url);
      // Re-enabled on whatever ends the playback, including a decode error —
      // a button stuck disabled is worse than a preview that did not play.
      const done = () => {
        release();
        button.disabled = false;
      };
      audio.addEventListener('ended', done, { once: true });
      audio.addEventListener('error', done, { once: true });
      await audio.play();
    } catch (e) {
      status.textContent = `preview failed: ${e.message}`;
      release();
      button.disabled = false;
    }
  });
  return button;
}

/**
 * Point an `<img>` at an upload. The GET route needs the bearer token and an
 * `<img src>` cannot carry a header, so the bytes are fetched and object-URL'd
 * — the same trick the file panel uses (§18.5). An upload that has been reaped
 * 404s, and the placeholder says so rather than showing a broken image.
 */
async function showUpload(img, uploadId) {
  try {
    const res = await fetch(`/api/uploads/${encodeURIComponent(uploadId)}`, {
      headers: { authorization: `Bearer ${token()}` },
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    img.src = URL.createObjectURL(await res.blob());
  } catch {
    img.replaceWith(
      Object.assign(document.createElement('span'), {
        className: 'attachment-gone',
        textContent: '(image no longer stored)',
      }),
    );
  }
}

$('attach').onclick = () => $('attach-input').click();
$('attach-input').onchange = async (e) => {
  await attachFiles([...e.target.files]);
  e.target.value = '';
};

// Drag and drop anywhere over the transcript: the composer is small and the
// thing people aim at is the conversation.
for (const type of ['dragover', 'drop']) {
  $('messages').addEventListener(type, (e) => {
    e.preventDefault();
    if (type === 'drop') void attachFiles([...(e.dataTransfer?.files ?? [])]);
  });
}

/* ── the chat UI as a voice client (§33.6) ───────────────────────────────
 * A click records with `MediaRecorder`; a click stops it and posts the
 * result to `/api/voice`. `MediaRecorder` never produces `audio/wav` —
 * Chrome/Firefox record `audio/webm` (opus), Safari `audio/mp4` — and
 * `/api/voice` accepts only `audio/wav` (§33.2), so the clip is decoded and
 * re-encoded here rather than widening the route to sniff a browser's
 * container.
 */

/** App. A `voice_quiet_peak`: a clip whose peak is under this (0..1, full
 *  scale), and that the server heard nothing in, is called nearly silent. */
const VOICE_QUIET_PEAK = 0.02;

const QUIET_SENTENCE =
  'The recording was nearly silent — check which microphone your browser is using for this site.';

/** The loudest sample's magnitude, 0..1 (§33.6). Measured on the mono samples
 *  already decoded for the WAV. */
function peakOf(samples) {
  let peak = 0;
  for (let i = 0; i < samples.length; i++) {
    const v = Math.abs(samples[i]);
    if (v > peak) peak = v;
  }
  return peak;
}

/** Every status `/api/voice` can answer (App. E), in the reader's terms.
 *  `peak` is the clip's measured peak; it only ever adds a sentence to
 *  `nothing_heard` — a clip is never withheld on it (§33.6). */
function voiceErrorMessage(status, body, peak) {
  switch (body?.error) {
    case 'too_long':
      return body.message || 'that recording was too long';
    case 'unsupported_media_type':
      return "the server didn't accept that recording";
    case 'nothing_heard': {
      const said = body.message
        ? `didn't catch that — ${body.message}`
        : "didn't catch that — try again";
      if (typeof peak !== 'number' || peak >= VOICE_QUIET_PEAK) return said;
      return `${said}${/[.!?]$/.test(said) ? '' : '.'} ${QUIET_SENTENCE}`;
    }
    case 'speech_failed':
      return 'the speech service failed — try again in a moment';
    case 'no_speech_endpoint':
      return 'no speech endpoint is configured yet';
    default:
      return body?.message || `voice request failed: HTTP ${status}`;
  }
}

/** RFC 8187 (App. E): `UTF-8''<percent-encoded>`, the same encoding
 *  `x-turminder-transcript` uses for the user's own words in their own
 *  language. */
function decodeRfc8187(value) {
  if (!value) return '';
  const match = /^UTF-8''(.*)$/i.exec(value.trim());
  try {
    return decodeURIComponent(match ? match[1] : value);
  } catch {
    return match ? match[1] : value;
  }
}

/** Every channel averaged into one — a mix rather than just the first track. */
function downmixToMono(buffer) {
  const { numberOfChannels: channels, length } = buffer;
  const out = new Float32Array(length);
  for (let c = 0; c < channels; c++) {
    const data = buffer.getChannelData(c);
    for (let i = 0; i < length; i++) out[i] += data[i] / channels;
  }
  return out;
}

/** Linear interpolation — plenty for speech, and there is no dependency here
 *  to resample better with (App. J). */
function resampleLinear(samples, fromRate, toRate) {
  if (fromRate === toRate) return samples;
  const ratio = fromRate / toRate;
  const out = new Float32Array(Math.round(samples.length / ratio));
  for (let i = 0; i < out.length; i++) {
    const pos = i * ratio;
    const i0 = Math.floor(pos);
    const i1 = Math.min(i0 + 1, samples.length - 1);
    const frac = pos - i0;
    out[i] = samples[i0] * (1 - frac) + samples[i1] * frac;
  }
  return out;
}

/** A plain RIFF/WAVE header around 16-bit PCM — the one format `/api/voice`
 *  accepts (§33.2, §33.6). */
function encodeWav(samples, sampleRate) {
  const dataSize = samples.length * 2;
  const buffer = new ArrayBuffer(44 + dataSize);
  const view = new DataView(buffer);
  const str = (offset, s) => {
    for (let i = 0; i < s.length; i++) view.setUint8(offset + i, s.charCodeAt(i));
  };
  str(0, 'RIFF');
  view.setUint32(4, 36 + dataSize, true);
  str(8, 'WAVE');
  str(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true); // byte rate (mono, 16-bit)
  view.setUint16(32, 2, true); // block align
  view.setUint16(34, 16, true); // bits per sample
  str(36, 'data');
  view.setUint32(40, dataSize, true);
  let offset = 44;
  for (let i = 0; i < samples.length; i++, offset += 2) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(offset, s < 0 ? s * 0x8000 : s * 0x7fff, true);
  }
  return new Blob([buffer], { type: 'audio/wav' });
}

/** Whatever `MediaRecorder` produced, decoded and re-encoded as 16 kHz mono
 *  WAV (§33.6), with the clip's peak measured on the same decoded samples. */
async function toVoiceWav(blob) {
  // The page's one context (§33.6), which the click that ended the clip
  // woke: a second context per turn is exactly what WebKit counts against.
  const ctx = state.voice.ctx;
  if (!ctx) throw new Error("this browser can't decode audio");
  const audioBuffer = await ctx.decodeAudioData(await blob.arrayBuffer());
  const mono = downmixToMono(audioBuffer);
  return {
    wav: encodeWav(resampleLinear(mono, audioBuffer.sampleRate, 16000), 16000),
    peak: peakOf(mono),
  };
}

/** The first container `MediaRecorder` actually supports here, so the
 *  recording (not just the eventual WAV) is something `decodeAudioData` can
 *  read back. */
function recorderMimeType() {
  for (const type of ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4']) {
    if (window.MediaRecorder?.isTypeSupported?.(type)) return type;
  }
  return '';
}

/** The mic button's three looks: `idle` (a mic), `recording` (a pressed stop
 *  square: click ends the clip) and `reply` (a stop square while a request is
 *  out or the answer plays: click cuts it and records the next, §33.6). */
function setMicMode(mode) {
  const mic = $('mic');
  mic.setAttribute('aria-pressed', String(mode === 'recording'));
  mic.dataset.voice = mode;
  mic.title =
    mode === 'recording'
      ? 'Stop recording'
      : mode === 'reply'
        ? 'Stop and talk'
        : 'Record a voice message';
  mic.setAttribute('aria-label', mic.title);
  paintIcon(mic, mode === 'idle' ? 'mic' : 'stop');
}

/** The page's one `AudioContext` (§33.6), made and `resume()`d inside the mic
 *  click — iOS Safari only lets a context run if it was woken by a gesture,
 *  and the reply arrives long after one. Never closed per turn. */
function wakeAudio() {
  try {
    if (!state.voice.ctx) {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      state.voice.ctx = new AudioCtx();
    }
    state.voice.ctx.resume?.().catch(() => {});
  } catch {
    // a browser with no Web Audio: toVoiceWav finds no context and says so
  }
}

async function startRecording() {
  // In the shell the microphone is the shell's (§33.6): never ask for it here.
  if (state.voice.shell) return;
  // Claimed before the await: a click while the browser is still opening the
  // microphone is ignored, rather than opening a second recorder (§33.6).
  state.voice.opening = true;
  setMicMode('recording');
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  } catch (e) {
    // In the shell mode entered meanwhile the refusal is expected: say nothing.
    if (!state.voice.shell) {
      addMessage('error', `couldn't reach the microphone: ${e.message}`, 'error');
    }
    setMicMode('idle');
    return;
  } finally {
    state.voice.opening = false;
  }
  // The shell announced itself while the browser was still opening the
  // microphone: let it go again.
  if (state.voice.shell) {
    for (const track of stream.getTracks()) track.stop();
    setMicMode('idle');
    return;
  }
  const type = recorderMimeType();
  const recorder = type
    ? new MediaRecorder(stream, { mimeType: type })
    : new MediaRecorder(stream);
  state.voice.recorder = recorder;
  const chunks = [];
  recorder.ondataavailable = (e) => {
    if (e.data.size) chunks.push(e.data);
  };
  recorder.onstop = () => {
    for (const track of stream.getTracks()) track.stop();
    // No turn means the clip was hung up on before it ended: nothing to send.
    if (recorder.turn) {
      void sendRecording(new Blob(chunks, { type: recorder.mimeType }), recorder.turn);
    }
  };
  recorder.start();
  setMicMode('recording');
}

/** Ending the clip opens the turn at once, not when the recorder gets round to
 *  `onstop`: from this click on the mic is the stop-and-talk button, and there
 *  must be a request to hang up on (§33.6). */
function stopRecording() {
  const recorder = state.voice.recorder;
  state.voice.turn = { abort: new window.AbortController(), player: null };
  state.voice.busy = true;
  if (recorder) recorder.turn = state.voice.turn;
  recorder?.stop();
  state.voice.recorder = null;
  setMicMode('reply');
}

/** Hang up on the turn in flight: abort the request (the server sees a client
 *  hang-up, §33.2) and cut what is playing. The run still finishes there. */
function stopReply() {
  const turn = state.voice.turn;
  state.voice.turn = null;
  state.voice.busy = false;
  turn?.abort.abort();
  turn?.player?.stop();
  setMicMode('idle');
}

/**
 * One utterance in, one reply out (§33.2, §33.6). The reply plays as it
 * arrives (`ui/reply-audio.js`); the headers name what
 * was heard and where it landed. Already viewing that conversation: echo the
 * transcript the way a typed message is echoed before the server confirms it
 * (`$('composer').onsubmit`) — the reply itself is already streaming in live,
 * because `chat.delta` for this conversation id is not new to this session.
 * Anywhere else: switch to it, the same way `chat.accepted` moving a turn
 * elsewhere already does.
 */
async function sendRecording(rawBlob, turn) {
  const live = () => state.voice.turn === turn;
  try {
    const { wav, peak } = await toVoiceWav(rawBlob);
    turn.peak = peak;
    if (!live()) return;
    const res = await fetch('/api/voice', {
      method: 'POST',
      headers: { authorization: `Bearer ${token()}`, 'content-type': 'audio/wav' },
      body: wav,
      signal: turn.abort.signal,
    });
    if (!live()) return;
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      if (!live()) return;
      addMessage('error', voiceErrorMessage(res.status, body, turn.peak), 'error');
      return;
    }
    const conversationId = res.headers.get('x-turminder-conversation');
    const transcript = decodeRfc8187(res.headers.get('x-turminder-transcript'));
    if (conversationId && conversationId === state.conversationId) {
      if (transcript) addMessage('user', transcript);
    } else if (conversationId) {
      selectConversation(conversationId);
      refreshConversations();
    }
    // Play as it arrives (§33.6): each run of samples is scheduled when it
    // lands, on one context, never after the body ends.
    const ctx = state.voice.ctx;
    if (!ctx) throw new Error("this browser can't play audio");
    const player = new ReplyPlayer(ctx);
    turn.player = player;
    let watchdog = null;
    try {
      const stream = new ReplyWavStream();
      const feed = (bytes) => {
        for (const piece of stream.push(bytes)) {
          player.play(piece, stream.format);
          // A context that is not running never plays and never ends a source,
          // so `done()` would wait forever: say so instead (§33.6).
          watchdog ??= setTimeout(() => {
            if (ctx.state === 'running' || !live()) return;
            addMessage(
              'error',
              "the browser won't play sound yet — tap the mic and try again",
              'error',
            );
            stopReply();
          }, 2000);
        }
        return !stream.error;
      };
      if (res.body) {
        const reader = res.body.getReader();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!live()) return;
          if (!feed(value)) {
            void reader.cancel();
            break;
          }
        }
      } else {
        feed(new Uint8Array(await res.arrayBuffer()));
      }
      if (!live()) return;
      if (stream.finish()) {
        addMessage('error', "the reply wasn't audio the browser could play", 'error');
        return;
      }
      await player.done();
    } finally {
      clearTimeout(watchdog);
      player.stop();
    }
  } catch (e) {
    // A hang-up we asked for is not a failure.
    if (live() && e?.name !== 'AbortError') {
      addMessage('error', `voice request failed: ${e.message}`, 'error');
    }
  } finally {
    if (live()) {
      state.voice.turn = null;
      state.voice.busy = false;
      setMicMode('idle');
    }
  }
}

// Hidden, not disabled, wherever this cannot work (§24.4, §33.6): a plain
// HTTP LAN install never grows a control with nothing behind it.
if (isSecureContext && navigator.mediaDevices && window.MediaRecorder) {
  $('mic').hidden = false;
  $('mic').onclick = () => {
    if (state.voice.opening) return;
    wakeAudio();
    if (state.voice.recorder) stopRecording();
    else {
      // While a request is out or the answer plays the mic is the interrupt:
      // stop it and start recording in the same click (§33.6).
      if (state.voice.busy) stopReply();
      void startRecording();
    }
  };
}

/** The token the shell issued with its last `"here"` (§28.6). A top-level
 *  `let` in a classic script is not a property of `window`, and it is not on
 *  `state`; the signal carries it so the shell can tell the page's own click
 *  from an embed's or a redirect's navigation. */
let shellToken = null;

/** The shell's mic click: one signal, a navigation the shell refuses (the
 *  page stays). No `getUserMedia`, no recorder, no recording or reply state. */
function shellMicClick() {
  window.location.href = `turminder-shell://voice?k=${encodeURIComponent(shellToken)}`;
}

/** The shell speaking to the page (§28.6). `"here", token` — called after every load
 *  of the page in the shell's main window — switches the mic button to the
 *  shell's: shown whatever the context, a click only navigates, and nothing
 *  after it can reach `startRecording`/`getUserMedia`. Idempotent. `"off"` —
 *  voice is off in the shell. Anything else does nothing. */
window.turminderShellVoice = function turminderShellVoice(arg, token) {
  if (arg === 'here') {
    // An announcement without a token is not the shell's: ignored whole.
    if (typeof token !== 'string' || !token) return;
    shellToken = token;
    state.voice.shell = true;
    // A browser clip or reply already under way is hung up on the way the
    // existing paths do it, so no recorder is left holding the microphone.
    // A clip with no turn is dropped unsent (`onstop`).
    const recorder = state.voice.recorder;
    if (recorder) {
      state.voice.recorder = null;
      recorder.stop();
    }
    if (state.voice.busy) stopReply();
    setMicMode('idle');
    $('mic').hidden = false;
    $('mic').onclick = shellMicClick;
  } else if (arg === 'off') {
    addMessage('error', 'voice is off in the app — turn it on from the tray menu', 'error');
  }
};

/** The stop button exists exactly while this conversation has a run in flight. */
function refreshStop() {
  $('stop').hidden = !(state.conversationId && state.running.has(state.conversationId));
}

$('stop').onclick = () => {
  if (!state.conversationId) return;
  send('chat.stop', { conversation_id: state.conversationId });
};

$('composer').onsubmit = (e) => {
  e.preventDefault();
  const text = $('input').value.trim();
  if (!text) return;
  const attachments = state.pending.map((p) => p.upload_id);
  if (
    !send('chat.send', {
      conversation_id: state.conversationId,
      text,
      ...(attachments.length ? { attachments } : {}),
    })
  ) {
    addMessage('error', 'not connected', 'error');
    return;
  }
  addMessage('user', text, undefined, state.pending);
  state.pending = [];
  renderPending();
  // Asking a question means you want to watch the answer, wherever you had
  // scrolled to before.
  scrollMessages(true);
  $('input').value = '';
  sizeInput();
  $('send').disabled = true;
  state.streamedChars = 0;
  state.reasoningChars = 0;
  state.turnTokensIn = 0;
  state.turnTokensOut = 0;
  showActivity({ kind: 'thinking', turn: 1 });
  renderUsage();
};

$('input').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    $('composer').requestSubmit();
  }
  // Esc = the stop button, when there is something to stop.
  if (e.key === 'Escape' && !$('stop').hidden) {
    e.preventDefault();
    $('stop').onclick();
  }
});

$('new').onclick = () => {
  state.conversationId = null;
  localStorage.removeItem(CONV_KEY);
  clearMessages();
  renderConversations();
  refreshStop();
  // The button lives in the sidebar's footer, so on a narrow screen the thing
  // it just made is underneath the sheet you pressed it from.
  dismissSheets();
  $('input').focus();
};

function archiveConversation(id) {
  send('conversation.close', { conversation_id: id });
  // Archiving means "I am done with this" - if it was the open one, start
  // clean rather than reopening it with the next message.
  if (id !== state.conversationId) return;
  state.conversationId = null;
  localStorage.removeItem(CONV_KEY);
  clearMessages();
}

function renderArchivedToggle() {
  const button = $('show-archived');
  button.setAttribute('aria-pressed', state.showArchived ? 'true' : 'false');
  paintIcon(button, state.showArchived ? 'eye' : 'eye-off');
  button.title = state.showArchived
    ? 'Hide archived conversations'
    : 'Show archived conversations';
}

$('show-archived').onclick = () => {
  state.showArchived = !state.showArchived;
  localStorage.setItem(ARCHIVED_KEY, state.showArchived ? '1' : '0');
  renderArchivedToggle();
  refreshConversations();
};

/* ── the drawer (§9.1) ─────────────────────────────────────────────────────
   Files (§18.5), views (§22.6), activity (§4.2.1) and requests (§10.8) are one
   pane on the right with four tabs, and `state.drawer` — a tab key, or null
   for closed — is the whole of its state. They were never simultaneously
   reachable: below `ui_sheet_max` the layout allowed exactly one, so four
   toggles were describing a state nothing honoured. The rail is a `tablist`
   for the same reason it is one control: what it selects is one of four, and
   the arrow keys that come with the role are what make it a single tab stop.

   Each tab's `refresh` is the frame that re-derives it, which is also what the
   shared header's refresh button sends and what a reconnect replays. */

const DRAWER_TABS = {
  files: { title: 'Files', refresh: () => send('files.list', {}) },
  embeds: { title: 'Views', refresh: () => send('embed.list', { kind: 'persistent' }) },
  activity: { title: 'Activity', refresh: () => send('event.list', {}) },
  calls: { title: 'Requests', refresh: () => send('calls.list', {}) },
};

/**
 * The tab the drawer is actually showing, which is not always the one chosen.
 *
 * `embeds` stays *selected* while it has nothing to show rather than being
 * deselected: switching conversation empties the shelf before the new
 * transcript's markers have resolved, and dropping the choice there would shut
 * the panel on every switch and never bring it back.
 */
function drawerTab() {
  if (state.drawer === 'embeds' && !embedsAvailable()) return null;
  return state.drawer;
}

function applyDrawer() {
  const showing = drawerTab();
  document.body.classList.toggle('drawer-open', showing !== null);
  for (const key of Object.keys(DRAWER_TABS)) {
    // Selected is what is *showing*, not what is chosen: `state.drawer` keeps
    // the preference through a momentarily empty shelf, but announcing a tab
    // as selected while its panel is not on screen is a lie to a reader who
    // cannot see either.
    $(`tab-${key}`).setAttribute('aria-selected', showing === key ? 'true' : 'false');
    $(`tab-${key}`).tabIndex = -1;
    $(`panel-${key}`).hidden = showing !== key;
  }
  // Roving tabindex: the rail is one stop on the Tab order and the arrows move
  // inside it. The stop is the showing tab, or — with none showing, or a
  // selection that went disabled underneath it — the first that can take it.
  const stop =
    (showing && !$(`tab-${showing}`).disabled && $(`tab-${showing}`)) ||
    document.querySelector('#drawer-tabs [role="tab"]:not([disabled])');
  if (stop) stop.tabIndex = 0;
  if (showing) $('drawer-title').textContent = DRAWER_TABS[showing].title;
  applySheets();
}

/** `persist: false` moves the drawer without overwriting the wide preference. */
function setDrawer(tab, persist = true) {
  const next = tab && Object.hasOwn(DRAWER_TABS, tab) ? tab : null;
  state.drawer = next;
  if (persist) localStorage.setItem(DRAWER_KEY, next ?? '');
  applyDrawer();
  if (!next) return;
  soloPane('drawer');
  DRAWER_TABS[next].refresh();
  // The server half is on its way; the half already in hand draws now.
  if (next === 'embeds') renderEmbedList();
  if (next === 'activity') renderActivity();
  if (next === 'calls') renderCalls();
}

/* ── the shell on a narrow screen (§9.1, App. A) ──────────────────────────
   Below the sheet threshold the side panes stop being columns and overlay the
   transcript instead. The body classes stay the single source of state; what
   this code does is decide, on every crossing, whether the saved preference
   applies (wide) or whether everything starts closed (sheets), and keep the
   sidebar and the drawer from ever landing on top of each other.

   The stored values are the *wide* preference. Sheet mode moves the same
   classes with `persist: false`, so narrowing the window does not quietly
   rewrite what you chose for the big screen. */

const SHEET_MODE = window.matchMedia('(max-width: 1099.98px)');

function anyPaneOpen() {
  return !document.body.classList.contains('sidebar-collapsed') || drawerTab() !== null;
}

function sidebarOpen() {
  return !document.body.classList.contains('sidebar-collapsed');
}

/* ── the splitters (§9.1) ─────────────────────────────────────────────────
   Both columns are draggable, and what bounds them is §9.1's rule rather than
   a pair of maxima in the stylesheet: the transcript is never the pane that
   shrinks to nothing, so a column may only grow into space the transcript can
   spare. That ceiling depends on what the *other* column is currently taking,
   which is why this is arithmetic here and not a `max-width` there.

   `state.widths` is what the reader chose, always feasible for the window it
   was chosen in. `applyWidths` re-fits it to the window they are in now and
   writes the result to CSS **without** touching the store — the same rule the
   panes themselves follow: preferences belong to the wide layout (§9.1). */

/** App. A — the widths below which the shell stops being usable (§9.1). */
const SIDEBAR_MIN_PX = 180;
const DRAWER_MIN_PX = 260;
const TRANSCRIPT_MIN_PX = 420;
/** What one arrow key is worth. Small enough to aim, big enough to arrive. */
const RESIZE_STEP_PX = 16;

const PANES = {
  sidebar: {
    el: 'sidebar',
    handle: 'resize-sidebar',
    prop: '--sidebar-w',
    min: SIDEBAR_MIN_PX,
  },
  drawer: { el: 'drawer', handle: 'resize-drawer', prop: '--drawer-w', min: DRAWER_MIN_PX },
};

function paneOpen(which) {
  return which === 'sidebar' ? sidebarOpen() : drawerTab() !== null;
}

/** What this column may be right now, given the window and its neighbour. */
function paneBounds(which) {
  const other = which === 'sidebar' ? 'drawer' : 'sidebar';
  const shell = $('shell').clientWidth || window.innerWidth;
  const taken = paneOpen(other) ? $(PANES[other].el).getBoundingClientRect().width : 0;
  const min = PANES[which].min;
  return { min, max: Math.max(min, shell - taken - TRANSCRIPT_MIN_PX) };
}

/**
 * Both widths at once, because each one's ceiling is what the other leaves.
 *
 * When two chosen widths cannot both fit — you dragged them wide and then
 * narrowed the window — they give the difference back in proportion to what
 * each is holding above its own floor. Taking it all from one would move a
 * column the reader did not touch.
 */
function applyWidths() {
  const shell = $('shell').clientWidth || window.innerWidth;
  let sidebar = Math.max(SIDEBAR_MIN_PX, state.widths.sidebar);
  let drawer = Math.max(DRAWER_MIN_PX, state.widths.drawer);
  const openS = paneOpen('sidebar');
  const openD = paneOpen('drawer');
  const slackS = openS ? sidebar - SIDEBAR_MIN_PX : 0;
  const slackD = openD ? drawer - DRAWER_MIN_PX : 0;
  const want = slackS + slackD;
  const give = Math.max(
    0,
    shell - TRANSCRIPT_MIN_PX - (openS ? SIDEBAR_MIN_PX : 0) - (openD ? DRAWER_MIN_PX : 0),
  );
  if (want > give) {
    const keep = want ? Math.round((give * slackS) / want) : 0;
    if (openS) sidebar = SIDEBAR_MIN_PX + keep;
    if (openD) drawer = DRAWER_MIN_PX + (give - keep);
  }
  const root = document.documentElement.style;
  root.setProperty('--sidebar-w', `${sidebar}px`);
  root.setProperty('--drawer-w', `${drawer}px`);
  for (const [which, width] of [
    ['sidebar', sidebar],
    ['drawer', drawer],
  ]) {
    const handle = $(PANES[which].handle);
    const other = which === 'sidebar' ? drawer : sidebar;
    const openOther = which === 'sidebar' ? openD : openS;
    handle.setAttribute('aria-valuenow', String(width));
    handle.setAttribute('aria-valuemin', String(PANES[which].min));
    handle.setAttribute(
      'aria-valuemax',
      String(Math.max(PANES[which].min, shell - (openOther ? other : 0) - TRANSCRIPT_MIN_PX)),
    );
  }
}

/** Clamped at the point of choosing, so the store never holds an impossible width. */
function setPaneWidth(which, px, persist = true) {
  const { min, max } = paneBounds(which);
  state.widths[which] = Math.min(max, Math.max(min, Math.round(px)));
  applyWidths();
  if (persist) localStorage.setItem(WIDTH_KEYS[which], String(state.widths[which]));
}

function wireResizer(which) {
  const handle = $(PANES[which].handle);
  handle.addEventListener('pointerdown', (e) => {
    // Sheet mode has no boundary to drag: the panes float over the transcript
    // rather than taking width from it. The handle is `display: none` there —
    // this is the belt for a pointer that arrived anyway.
    if (SHEET_MODE.matches || e.button !== 0) return;
    e.preventDefault();
    handle.setPointerCapture(e.pointerId);
    handle.classList.add('dragging');
    document.body.classList.add('resizing');
    // Measured once: the shell cannot move or resize under a drag, and reading
    // it per pointermove would be a forced layout on every frame.
    const rect = $('shell').getBoundingClientRect();
    const move = (m) => {
      setPaneWidth(
        which,
        which === 'sidebar' ? m.clientX - rect.left : rect.right - m.clientX,
        false,
      );
    };
    const done = () => {
      handle.removeEventListener('pointermove', move);
      handle.classList.remove('dragging');
      document.body.classList.remove('resizing');
      localStorage.setItem(WIDTH_KEYS[which], String(state.widths[which]));
    };
    handle.addEventListener('pointermove', move);
    handle.addEventListener('pointerup', done, { once: true });
    handle.addEventListener('pointercancel', done, { once: true });
  });

  // The ARIA window-splitter keys. Left and right are screen directions, so
  // the drawer's grow key is the opposite of the sidebar's.
  handle.addEventListener('keydown', (e) => {
    const grow = which === 'sidebar' ? 'ArrowRight' : 'ArrowLeft';
    const shrink = which === 'sidebar' ? 'ArrowLeft' : 'ArrowRight';
    const now = state.widths[which];
    const bounds = paneBounds(which);
    const next =
      e.key === grow
        ? now + RESIZE_STEP_PX
        : e.key === shrink
          ? now - RESIZE_STEP_PX
          : e.key === 'Home'
            ? bounds.min
            : e.key === 'End'
              ? bounds.max
              : null;
    if (next === null) return;
    e.preventDefault();
    setPaneWidth(which, next);
  });
}

/** The scrim exists exactly when a sheet is over the transcript. */
function applySheets() {
  document.body.classList.toggle('sheet-open', SHEET_MODE.matches && anyPaneOpen());
  applyWidths();
}

/**
 * Opening a pane closes the one it would otherwise cover. Only sheet mode has
 * that problem now: as columns the sidebar and the drawer leave 500px of
 * transcript at `ui_sheet_max`, which is the width the layout is built around.
 */
function soloPane(which) {
  if (!SHEET_MODE.matches) return;
  if (which !== 'sidebar') setCollapsed(true, false);
  if (which !== 'drawer' && state.drawer) setDrawer(null, false);
}

function closeAllPanes() {
  setCollapsed(true, false);
  setDrawer(null, false);
}

/**
 * Put the sheets away, but only where they were covering something (§9.1).
 *
 * In sheet mode a pane sits *over* the transcript, so an action taken inside
 * one that changes what the transcript shows has to dismiss it — otherwise you
 * tap New and the empty conversation you asked for is behind the sidebar you
 * asked from. On a wide screen the sidebar is a column, nothing is covered,
 * and collapsing it would be a preference you did not express.
 */
function dismissSheets() {
  if (SHEET_MODE.matches) closeAllPanes();
}

function restorePanes() {
  // Focus mode forces the sidebar shut regardless of the wide-layout
  // preference (§9.1); a resize back into column mode must not undo that.
  setCollapsed(
    document.body.classList.contains('focus') || localStorage.getItem(COLLAPSED_KEY) === '1',
    false,
  );
  // An unknown key — a stale preference, a hand-edited store — reads as closed
  // rather than putting the drawer in a state with no tab to leave it by.
  setDrawer(localStorage.getItem(DRAWER_KEY), false);
}

function applyLayout() {
  if (SHEET_MODE.matches) closeAllPanes();
  else restorePanes();
  applySheets();
}

/* Every pane mutator ends in `applySheets`, so the widths re-fit from there
   rather than from four call sites that would each have to remember. */
wireResizer('sidebar');
wireResizer('drawer');

/* A window resize changes what the transcript can spare. One recompute per
   frame: `resize` fires continuously on a drag, and each one reads a layout
   and writes two properties that invalidate it. */
let widthTick = null;
window.addEventListener('resize', () => {
  if (widthTick !== null) return;
  widthTick = requestAnimationFrame(() => {
    widthTick = null;
    applyWidths();
  });
});

SHEET_MODE.addEventListener('change', applyLayout);

$('scrim').onclick = closeAllPanes;

document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  // A <dialog> handles its own Escape; closing the sheets underneath it too
  // would dismiss two things for one keypress.
  if (document.querySelector('dialog[open]')) return;
  // The strip that would otherwise carry the way out is exactly what focus
  // mode hides (§9.1) — this and the floating corner control are the only
  // two ways back, so Esc has to work from anywhere, not just the composer.
  if (document.body.classList.contains('focus')) {
    setFocus(false);
    return;
  }
  if (!document.body.classList.contains('sheet-open')) return;
  closeAllPanes();
});

/**
 * The composer grows with what is in it, from one line to a cap, rather than
 * standing at a fixed height that is too tall for a sentence and too short for
 * a paragraph. The cap is in viewport units because the thing it must not do
 * is push the transcript off a phone.
 */
const INPUT_MIN_H = 44;

function sizeInput() {
  const el = $('input');
  // An empty textarea still reports its *placeholder* in scrollHeight, so
  // measuring one would boot the composer three lines tall on a phone.
  // Measured against what is visible, not `innerHeight`: with a keyboard open
  // those are different numbers, and the layout one grows the box behind it.
  const cap = Math.round(visibleHeight() * 0.4);
  if (!el.value) {
    el.style.height = `${INPUT_MIN_H}px`;
    el.style.overflowY = 'hidden';
    return;
  }
  el.style.height = 'auto';
  const wanted = Math.max(INPUT_MIN_H, Math.min(el.scrollHeight, cap));
  el.style.height = `${wanted}px`;
  // A box that grows to fit its content has nothing to scroll; the bar only
  // earns its place once the cap stops the growing.
  el.style.overflowY = wanted >= cap ? 'auto' : 'hidden';
}

$('input').addEventListener('input', sizeInput);

/* The desktop placeholder teaches a keyboard shortcut that a phone does not
   have, in three lines of a one-line box. Compact gets the short version —
   and so does any touch screen, whatever its width: an on-screen keyboard has
   no shift+enter to teach. */
const COMPACT = window.matchMedia('(max-width: 639.98px)');
const SHORT_PLACEHOLDER = window.matchMedia('(max-width: 639.98px), (pointer: coarse)');

function applyPlaceholder() {
  $('input').placeholder = SHORT_PLACEHOLDER.matches
    ? 'Say something…'
    : 'Say something. Enter sends, shift+enter for a newline.';
}

SHORT_PLACEHOLDER.addEventListener('change', applyPlaceholder);
// Crossing the breakpoint changes how many figures the strip carries, and a
// window that just got wider should not keep a phone's abbreviation.
COMPACT.addEventListener('change', () => {
  document.body.classList.remove('usage-open');
  renderUsage();
});

/* The usage strip is one line on a phone (§9.1) and this is how you see the
   rest of it. A re-render, not just a wrap: the collapsed line carries two of
   the figures, so opening it has to build the others (see usageForWidth). */
$('usage').onclick = () => {
  document.body.classList.toggle('usage-open');
  renderUsage();
};

/**
 * `persist: false` is how sheet mode moves the panes without overwriting the
 * wide-layout preference — you closed the sidebar because the window got
 * narrow, not because you wanted it closed forever (§9.1).
 */
function setCollapsed(collapsed, persist = true) {
  document.body.classList.toggle('sidebar-collapsed', collapsed);
  if (persist) localStorage.setItem(COLLAPSED_KEY, collapsed ? '1' : '0');
  applySheets();
}

$('collapse').onclick = () => setCollapsed(true);
$('expand').onclick = () => {
  setCollapsed(false);
  soloPane('sidebar');
};

/**
 * Focus mode's own store (§9.1), read and written the way `readFoldersClosed`
 * is: a blocked or full store should cost the rest of the page nothing, not
 * throw out of a click handler.
 */
function readFocusMode() {
  try {
    return localStorage.getItem(FOCUS_KEY) === '1';
  } catch {
    return false;
  }
}

function persistFocusMode(on) {
  try {
    localStorage.setItem(FOCUS_KEY, on ? '1' : '0');
  } catch {
    // Best-effort only — focus mode still works for the rest of the session.
  }
}

/**
 * Focus mode (§9.1): the status strip goes with it, so the sidebar is forced
 * shut for as long as it is on rather than left to whatever the wide layout
 * is set to — the same `persist: false` sheet mode already uses to move a
 * pane without overwriting the reader's preference underneath it.
 */
function setFocus(on, persist = true) {
  document.body.classList.toggle('focus', on);
  const toggle = $('focus-toggle');
  toggle.setAttribute('aria-pressed', String(on));
  toggle.title = on
    ? 'Leave focus mode (Esc)'
    : 'Focus mode — centre the transcript and hide the chrome';
  toggle.setAttribute('aria-label', on ? 'Leave focus mode' : 'Enter focus mode');
  if (persist) persistFocusMode(on);
  setCollapsed(on || localStorage.getItem(COLLAPSED_KEY) === '1', false);
}

$('focus-toggle').onclick = () => setFocus(!document.body.classList.contains('focus'));
// The strip that carries this button is exactly what focus mode hides, so
// leaving cannot depend on it (§9.1) — the floating corner control and Esc
// (below) are the only ways back.
$('focus-exit').onclick = () => setFocus(false);

$('gate-pair-start').onclick = () => void startPairing();

$('gate-pair-cancel').onclick = () => {
  stopPairing();
  paintGate(false);
};

$('gate-manual').onclick = () => {
  // "Nothing to type" stops being true directly above a field to type in.
  $('gate-pair-hint').hidden = true;
  $('gate-manual').hidden = true;
  $('gate-entry').hidden = false;
  $('gate-token').focus();
};

$('gate-form').onsubmit = (e) => {
  e.preventDefault();
  const value = $('gate-token').value.trim();
  if (!value) {
    $('gate-error').textContent = 'enter the token first';
    return;
  }
  localStorage.setItem(TOKEN_KEY, value);
  $('gate-token').value = '';
  closeGate();
  setStatus('connecting…', false);
  state.retryMs = 500;
  connect();
};

$('gate-reveal').onclick = () => {
  const input = $('gate-token');
  const shown = input.type === 'text';
  input.type = shown ? 'password' : 'text';
  paintIcon($('gate-reveal'), shown ? 'eye' : 'eye-off');
  $('gate-reveal').title = shown ? 'Show the token' : 'Hide the token';
  input.focus();
};

$('forget-token').onclick = async () => {
  const ok = await confirmDialog({
    title: 'Sign out?',
    body: 'This browser will need the device token again before it can connect.',
    confirm: 'Sign out',
  });
  if (!ok) return;
  localStorage.removeItem(TOKEN_KEY);
  location.reload();
};

/* ── the model selector (§10.6) ───────────────────────────────────────────── */

/**
 * Shown only when there is more than one endpoint: a selector with one option
 * is furniture. Endpoints without the `tools` cap are labelled rather than
 * hidden — the user forcing a model is allowed to force a limited one, they
 * just should not be surprised by it.
 *
 * The effort control (§10.6) has its own condition: the endpoint that would
 * serve this conversation has to declare levels. A single-endpoint install
 * that declares them still gets the control; an install whose model never
 * claimed to understand the knob never sees it.
 */
function renderModelSelector() {
  const box = $('model-selector');
  const endpoints = state.models.endpoints;
  const servingEndpoint = endpoints.find((e) => e.serves_this_conversation);
  const efforts = servingEndpoint?.efforts ?? [];
  box.innerHTML = '';
  box.hidden = endpoints.length < 2 && !efforts.length;
  if (box.hidden) return;
  if (endpoints.length >= 2) renderModelPick(box, endpoints);
  if (efforts.length) renderEffortPick(box, efforts);
}

function renderModelPick(box, endpoints) {
  const select = document.createElement('select');
  select.id = 'model-pick';
  const auto = document.createElement('option');
  auto.value = '';
  const serving = endpoints.find((e) => e.serves_this_conversation);
  auto.textContent = `auto${serving && !state.models.override ? ` (${serving.name})` : ''}`;
  select.append(auto);
  for (const endpoint of endpoints) {
    const option = document.createElement('option');
    option.value = endpoint.name;
    const bits = [endpoint.name];
    if (!endpoint.caps?.includes('tools')) bits.push('no tools');
    if (endpoint.cost)
      bits.push(
        `${endpoint.cost.in_per_mtok}/${endpoint.cost.out_per_mtok} ${endpoint.cost.currency}`,
      );
    else bits.push('local');
    option.textContent = bits.join(' · ');
    option.selected = state.models.override === endpoint.name;
    select.append(option);
  }
  select.onchange = () => chooseModel({ endpoint: select.value || null });
  box.append(select);
}

/**
 * Both controls write the same way (§10.6). Before the first message there is
 * no conversation to pin, so the choice is held and applied to the one that
 * message creates — a control that silently does nothing is worse than no
 * control at all.
 */
function chooseModel(patch) {
  if (state.conversationId) {
    send('conversation.model', { conversation_id: state.conversationId, ...patch });
    return;
  }
  state.models.pending = { ...(state.models.pending ?? {}), ...patch };
  if ('endpoint' in patch) state.models.override = patch.endpoint;
  if ('effort' in patch) state.models.effort = patch.effort;
}

/**
 * The reasoning level. "default" is not a level — it is the absence of the
 * parameter, which is what the endpoint's own configuration then decides.
 */
function renderEffortPick(box, efforts) {
  const select = document.createElement('select');
  select.id = 'effort-pick';
  select.title = 'Reasoning effort';
  const auto = document.createElement('option');
  auto.value = '';
  auto.textContent = 'effort: default';
  select.append(auto);
  for (const level of efforts) {
    const option = document.createElement('option');
    option.value = level;
    option.textContent = `effort: ${level}`;
    option.selected = state.models.effort === level;
    select.append(option);
  }
  select.onchange = () => chooseModel({ effort: select.value || null });
  box.append(select);
}

/* ── devices and access tokens (§24) ──────────────────────────────────────── */

/**
 * The device list. There is nothing to hide here because there is nothing to
 * show: the server keeps only hashes, so a listing is metadata by construction
 * rather than by redaction (§24.1). `last_seen` is the highest delivery the
 * device ever acked — the only honest answer to "is this thing still alive".
 */
function renderDevices() {
  const box = $('device-list');
  box.innerHTML = '';
  if (!state.devices.length) {
    const empty = document.createElement('div');
    empty.className = 'device-empty';
    empty.textContent = 'no devices';
    box.append(empty);
    return;
  }
  for (const d of state.devices) {
    const row = document.createElement('div');
    row.className = 'device';

    const label = document.createElement('div');
    label.className = 'label';
    const name = document.createElement('span');
    name.className = 'title';
    name.textContent = d.label ? `${d.label} (${d.device})` : d.device;
    // A voice-only device (§24.6) says so, so nobody wonders why it never
    // shows up in chat.
    if (d.kind === 'voice') name.textContent += ' (voice only)';
    const when = document.createElement('span');
    when.className = 'when';
    const created = d.created_at ? new Date(d.created_at).toLocaleDateString() : 'unknown date';
    when.textContent = `${created} · last seen ${d.last_seen || 'never'}`;
    label.append(name, when);

    const revoke = document.createElement('button');
    revoke.className = 'device-revoke';
    revoke.textContent = 'Revoke';
    revoke.title = `Revoke ${d.device} — it will be disconnected immediately`;
    revoke.onclick = async () => {
      const ok = await confirmDialog({
        title: `Revoke ${d.device}?`,
        body: 'That device is disconnected at once and will need a new token to return.',
        confirm: 'Revoke',
        danger: true,
      });
      if (ok) send('token.revoke', { device: d.device });
    };

    row.append(label, revoke);
    box.append(row);
  }
}

function openDevices() {
  $('device-error').textContent = '';
  $('device-reveal').hidden = true;
  send('token.list', {});
  $('devices').showModal();
}

$('devices-toggle').onclick = openDevices;
$('devices-close').onclick = () => $('devices').close();
$('devices').addEventListener('click', (e) => {
  if (e.target === $('devices')) $('devices').close();
});

$('device-add').onsubmit = (e) => {
  e.preventDefault();
  const device = $('device-name').value.trim();
  const label = $('device-label').value.trim();
  if (!device) {
    $('device-error').textContent = 'name the device first';
    return;
  }
  $('device-error').textContent = '';
  send('token.create', { device, ...(label ? { label } : {}) });
};

$('reveal-copy').onclick = async () => {
  try {
    await navigator.clipboard.writeText($('reveal-token').textContent || '');
    $('reveal-copy').textContent = 'Copied';
    setTimeout(() => ($('reveal-copy').textContent = 'Copy'), 1500);
  } catch {
    // Clipboard permission refused, or an insecure origin: the value is on
    // screen and selectable, which is the fallback that always works.
    $('reveal-copy').textContent = 'Select it';
  }
};

/**
 * The one moment a token value exists (§24.2). Nothing here is stored: no
 * localStorage, no state field that outlives the dialog — closing it is how
 * the value leaves the browser, and the server never had it to give again.
 */
function showReveal(p) {
  $('reveal-title').textContent = p.label ? `${p.label} (${p.device})` : p.device;
  $('reveal-qr').innerHTML = '';
  if (typeof p.qr_svg === 'string') {
    // Server-rendered SVG from our own qrcode encoder, not page-supplied
    // markup. Parsed inert and re-adopted rather than assigned to innerHTML:
    // a QR code is paths and rectangles, so the parse costs nothing, and it
    // means the one place this UI takes markup from a frame cannot become the
    // place a frame runs script in this origin. Anything that is not an <svg>
    // root is simply not drawn — a missing QR sends the user to the token
    // underneath it, which is the same fallback a scan failure gives them.
    const doc = new DOMParser().parseFromString(p.qr_svg, 'image/svg+xml');
    const svg = doc.querySelector('parsererror') ? null : doc.documentElement;
    if (svg && svg.nodeName.toLowerCase() === 'svg') {
      const holder = document.createElement('div');
      holder.append(document.importNode(svg, true));
      $('reveal-qr').append(holder);
    }
  }
  $('reveal-token').textContent = p.token || '';
  $('reveal-copy').textContent = 'Copy';
  $('reveal-hint').textContent = p.base_url_guessed
    ? `Scan to connect: ${p.connect_url} — that address was guessed from this machine's interfaces; set gateway.public_url if the scan cannot reach it.`
    : `Scan to connect: ${p.connect_url}`;
  $('device-reveal').hidden = false;
  $('device-name').value = '';
  $('device-label').value = '';
  if (!$('devices').open) $('devices').showModal();
}

/* ── the file panel (§18.5): a tree, rendered markdown, and a textarea ─────── */

function setFileStatus(text) {
  $('file-status').textContent = text || '';
}

/**
 * The list and the open file are two views of the same panel rather than two
 * squeezed halves of it — with a hundred files, half a panel each is no use to
 * anyone, and there has to be a way back out of a file.
 */
function setFileViewing(viewing) {
  $('panel-files').classList.toggle('viewing', viewing);
}

/** Opening a file inside a closed folder opens the folders it is under. */
function revealFolders(path) {
  const parts = String(path ?? '').split('/');
  parts.pop();
  let prefix = '';
  for (const part of parts) {
    prefix = prefix ? `${prefix}/${part}` : part;
    state.files.collapsed.delete(prefix);
  }
  localStorage.setItem(FOLDERS_KEY, JSON.stringify([...state.files.collapsed]));
}

function closeFile() {
  state.files.path = null;
  state.files.content = null;
  state.files.editing = false;
  revokePreview();
  setFileViewing(false);
  setFileStatus('');
  $('file-name').textContent = '';
  $('file-body').innerHTML = '';
  $('file-editor').value = '';
  renderFileActions(false);
  renderFileList();
}

/**
 * The listing as a tree (§18.5).
 *
 * `files.list` walks the store recursively and returns files only, root-
 * relative with `/` separators (F.8) — directories are not in the payload and
 * never were, so the folders here are inferred from the paths. That is also
 * why this needs no frame of its own: the panel already has everything.
 *
 * Folders sort before files, each alphabetically. The server sorts per
 * directory as it walks, but flattening loses that the moment two branches
 * interleave.
 */
function fileTree(entries) {
  const root = { dirs: new Map(), files: [] };
  for (const entry of entries) {
    const parts = entry.path.split('/');
    const name = parts.pop();
    let node = root;
    let prefix = '';
    for (const part of parts) {
      prefix = prefix ? `${prefix}/${part}` : part;
      if (!node.dirs.has(part))
        node.dirs.set(part, { path: prefix, dirs: new Map(), files: [] });
      node = node.dirs.get(part);
    }
    node.files.push({ ...entry, name });
  }
  const sort = (node) => {
    node.files.sort((a, b) => a.name.localeCompare(b.name));
    node.dirs = new Map([...node.dirs].sort(([a], [b]) => a.localeCompare(b)));
    for (const dir of node.dirs.values()) sort(dir);
  };
  sort(root);
  return root;
}

/**
 * Folders are open unless you closed them, which is why the stored set is of
 * *collapsed* paths: on a store with four files in two folders, an all-closed
 * tree would be strictly less than the flat list it replaced, and the set that
 * has to persist would be the big one.
 */
function folderOpen(path) {
  return !state.files.collapsed.has(path);
}

function setFolderOpen(path, open) {
  if (open) state.files.collapsed.delete(path);
  else state.files.collapsed.add(path);
  localStorage.setItem(FOLDERS_KEY, JSON.stringify([...state.files.collapsed]));
  renderFileList();
}

function folderRow(dir, depth) {
  const open = folderOpen(dir.path);
  const el = document.createElement('button');
  el.type = 'button';
  el.className = `file-entry file-folder${open ? ' open' : ''}`;
  el.style.paddingLeft = `${12 + depth * 13}px`;
  el.setAttribute('aria-expanded', open ? 'true' : 'false');
  const caret = document.createElement('span');
  caret.className = 'file-caret';
  caret.innerHTML = iconSvg('chevron');
  const name = document.createElement('span');
  name.className = 'file-path';
  name.textContent = dir.path.split('/').pop();
  const meta = document.createElement('span');
  meta.className = 'file-meta';
  const n = countFiles(dir);
  meta.textContent = `${n}`;
  el.append(caret, name, meta);
  el.onclick = () => setFolderOpen(dir.path, !open);
  return el;
}

/** What the folder is worth opening for, counted through its whole subtree. */
function countFiles(dir) {
  let n = dir.files.length;
  for (const child of dir.dirs.values()) n += countFiles(child);
  return n;
}

function fileRow(entry, depth) {
  const el = document.createElement('button');
  el.type = 'button';
  el.className = `file-entry${entry.path === state.files.path ? ' active' : ''}`;
  el.style.paddingLeft = `${12 + depth * 13 + 17}px`;
  const name = document.createElement('span');
  name.className = 'file-path';
  name.textContent = entry.name;
  name.title = entry.path;
  const meta = document.createElement('span');
  meta.className = 'file-meta';
  meta.textContent = entry.binary ? 'binary' : `${Math.max(1, Math.round(entry.size / 1024))}k`;
  el.append(name, meta);
  el.onclick = () => {
    setFileStatus('');
    send('files.read', { path: entry.path });
  };
  return el;
}

function renderFileList() {
  const box = $('file-list');
  box.innerHTML = '';
  if (!state.files.entries.length) {
    const empty = document.createElement('div');
    empty.className = 'file-empty';
    empty.textContent = 'nothing here yet';
    box.append(empty);
    return;
  }
  const walk = (node, depth) => {
    for (const dir of node.dirs.values()) {
      box.append(folderRow(dir, depth));
      if (folderOpen(dir.path)) walk(dir, depth + 1);
    }
    for (const entry of node.files) box.append(fileRow(entry, depth));
  };
  walk(fileTree(state.files.entries), 0);
}

function renderFileActions(hasText) {
  $('file-edit').style.display = hasText && !state.files.editing ? '' : 'none';
  $('file-save').style.display = state.files.editing ? '' : 'none';
  $('file-cancel').style.display = state.files.editing ? '' : 'none';
  // Spelled out rather than '': the stylesheet hides the editor by default, so
  // clearing the inline style would leave it hidden and editing impossible.
  $('file-editor').style.display = state.files.editing ? 'block' : 'none';
  $('file-body').style.display = state.files.editing ? 'none' : '';
}

function renderFileView(file) {
  setFileViewing(true);
  $('file-name').textContent = file.path;
  const body = $('file-body');
  body.innerHTML = '';
  revokePreview();
  // What the file *is* decides the renderer, not whether the store could read
  // it as text (§18.5): a PDF is a PDF either way.
  const kind = previewKind(file.mime);
  if (kind) {
    showPreview(body, file, kind);
    renderFileActions(false);
    renderFileList();
    return;
  }
  if (file.binary) {
    const note = document.createElement('div');
    note.className = 'file-empty';
    note.textContent = `${file.mime}, ${file.size} bytes — binary files are stored but not read`;
    body.append(note);
    renderFileActions(false);
    renderFileList();
    return;
  }
  $('file-editor').value = file.content;
  if (/\.(md|markdown)$/i.test(file.path)) renderChecklist(body, file);
  else {
    const pre = document.createElement('pre');
    pre.textContent = file.content;
    body.append(pre);
  }
  renderFileActions(true);
  renderFileList();
}

/**
 * Images and PDFs preview through the browser's own renderers (§18.5), fed by
 * the authenticated raw route. A media element's `src` cannot carry an
 * Authorization header, so the bytes are fetched with one and handed over as a
 * blob URL — which is also why the URL has to be revoked when the panel moves
 * on, or a session of browsing a folder leaks every file it looked at.
 */
let previewUrl = null;

function revokePreview() {
  if (!previewUrl) return;
  URL.revokeObjectURL(previewUrl);
  previewUrl = null;
}

async function showPreview(body, file, kind) {
  const note = document.createElement('div');
  note.className = 'file-empty';
  note.textContent = `${file.mime} — loading preview…`;
  body.append(note);
  let blob;
  try {
    const res = await fetch(`/api/files/raw?path=${encodeURIComponent(file.path)}`, {
      headers: { authorization: `Bearer ${token()}` },
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    blob = await res.blob();
  } catch (e) {
    note.textContent = `${file.mime} — preview failed: ${e.message}`;
    return;
  }
  // The panel may have moved on while the bytes were in flight.
  if (state.files.path !== file.path) return;
  revokePreview();
  previewUrl = URL.createObjectURL(blob);
  const element = document.createElement(kind === 'pdf' ? 'embed' : 'img');
  element.className = kind === 'pdf' ? 'file-pdf' : 'file-image';
  element.src = previewUrl;
  if (kind === 'pdf') element.type = 'application/pdf';
  else element.alt = file.path;
  note.replaceWith(element);
}

/**
 * Markdown with live checkboxes. Toggling one writes through files.edit with the
 * whole line as the match, so the commit says exactly what changed and nothing
 * else in the file can be disturbed (§18.5).
 */
function renderChecklist(body, file) {
  const rendered = document.createElement('div');
  rendered.className = 'file-markdown';
  renderMarkdown(rendered, file.content);
  body.append(rendered);

  const lines = file.content.split('\n');
  const boxes = [...rendered.querySelectorAll('input[type=checkbox]')];
  const todoLines = lines
    .map((line, i) => ({ line, i }))
    .filter(({ line }) => /^\s*[-*+]\s*\[[ xX]\]/.test(line));

  boxes.forEach((box, n) => {
    const target = todoLines[n];
    box.disabled = !target;
    if (!target) return;
    box.onclick = (e) => {
      e.preventDefault();
      const done = /\[[xX]\]/.test(target.line);
      const next = target.line.replace(/\[[ xX]\]/, done ? '[ ]' : '[x]');
      setFileStatus(done ? 'unticking…' : 'ticking…');
      send('files.edit', {
        path: file.path,
        find: target.line,
        replace: next,
        message: `${done ? 'untick' : 'tick'}: ${target.line.trim().slice(0, 60)}`,
      });
    };
  });
}

/**
 * What the reader does with their hands. Recorded rather than inferred: a
 * `scroll` event says the position changed, never who changed it, and the
 * difference decides whether leaving the bottom was a decision or a side effect
 * of the page growing (see GESTURE_MS).
 */
for (const type of ['wheel', 'touchstart', 'touchmove', 'keydown']) {
  $('messages').addEventListener(
    type,
    () => {
      state.gestureAt = performance.now();
    },
    { passive: true },
  );
}

/**
 * A press counts only when it lands on the scrollbar. Dragging that is
 * scrolling; clicking inside the transcript is not — and treating the click
 * that expands the activity block as a scroll gesture would stop the pinning
 * for exactly as long as the block takes to animate open, which is the drift
 * this whole mechanism exists to prevent.
 */
$('messages').addEventListener(
  'mousedown',
  (e) => {
    const box = $('messages');
    if (e.clientX - box.getBoundingClientRect().left > box.clientWidth) {
      state.gestureAt = performance.now();
    }
  },
  { passive: true },
);

/**
 * Follow mode, resolved once per frame. Landing at the bottom always re-engages
 * it — however you got there — but leaving it only counts while the reader is
 * driving. Everything else that moves this scroller (our own pinning, the
 * browser's anchoring correction when the activity block expands) is the page
 * settling, not a request to read history.
 */
$('messages').addEventListener(
  'scroll',
  () => {
    if (state.jumpTick) return;
    // One check per frame: a fast scroll fires this dozens of times.
    state.jumpTick = requestAnimationFrame(() => {
      state.jumpTick = null;
      if (atBottom($('messages'))) {
        state.follow = true;
        state.unseen = 0;
      } else if (readerIsDriving()) {
        state.follow = false;
      }
      refreshJump();
    });
  },
  { passive: true },
);

// A window resize changes what is below the fold without any scrolling.
window.addEventListener('resize', () => refreshJump());

/**
 * Below this, the gap between the layout viewport and the visible one is a
 * scrollbar, a rounding error or a browser chrome animation — not a keyboard.
 */
const KEYBOARD_MIN_PX = 60;

/** What the reader can actually see, which is what the layout gets to own. */
function visibleHeight() {
  const vv = window.visualViewport;
  return vv && vv.scale <= 1.01 ? vv.height : window.innerHeight;
}

/**
 * The on-screen keyboard is the one thing that changes the viewport without
 * changing the *layout* viewport (§9.1). `interactive-widget=resizes-content`
 * (index.html) makes Chrome shrink `dvh` for it and needs nothing else; Safari
 * implements neither that nor a `dvh` that moves, so on iOS the composer — the
 * last thing in a full-height column — sits behind the keyboard unless
 * something measures. `visualViewport` is that something.
 *
 * Two properties come out of it: the height the shell may occupy, and how much
 * of the layout viewport is occluded at the bottom. The second is what stops
 * the home-indicator allowance being added on top of a keyboard that already
 * covers the indicator.
 *
 * Both are **removed** when nothing is occluding, so every other screen — and
 * every desktop window — resolves to the `100dvh` the stylesheet had before.
 */
function trackVisibleViewport() {
  const vv = window.visualViewport;
  if (!vv) return;
  const root = document.documentElement;
  let tick = null;
  const measure = () => {
    tick = null;
    // Pinch-zoom shrinks the visual viewport too, and shrinking the shell to
    // match would fight the reader's own zoom. Only an unzoomed viewport
    // describes the layout; while zoomed, the last honest measurement stands.
    if (vv.scale > 1.01) return;
    const occluded = Math.max(0, Math.round(window.innerHeight - vv.height - vv.offsetTop));
    if (occluded < KEYBOARD_MIN_PX) {
      root.style.removeProperty('--visible-height');
      root.style.removeProperty('--keyboard-inset');
    } else {
      root.style.setProperty('--visible-height', `${Math.round(vv.height)}px`);
      root.style.setProperty('--keyboard-inset', `${occluded}px`);
    }
    // iOS scrolls the layout viewport to reveal a focused field before it
    // tells us the viewport moved, and does not always scroll it back when the
    // keyboard goes. The shell is exactly as tall as what is visible either
    // way, so any offset is a gap at one end and the strip or the composer
    // cut off at the other.
    if (window.scrollY !== 0) window.scrollTo(0, 0);
    // The composer's ceiling is a fraction of a number that just changed, and
    // the transcript's bottom moved with it. Follow mode decides whether we
    // chase it — the keyboard opening is not the reader asking to leave.
    sizeInput();
    scrollMessages();
  };
  // One measurement per frame: `scroll` fires continuously while a keyboard
  // animates in, and each one writes two properties that relayout the shell.
  const schedule = () => {
    if (tick === null) tick = requestAnimationFrame(measure);
  };
  vv.addEventListener('resize', schedule);
  vv.addEventListener('scroll', schedule);
  measure();
}

/* The page does not zoom (§9.1). The viewport meta says so, and Chrome obeys;
   Safari ignores `user-scalable` for pinch and only offers its own non-standard
   gesture events to say no with. Nothing else listens for them, and a browser
   that does not fire them loses nothing. */
for (const type of ['gesturestart', 'gesturechange']) {
  document.addEventListener(type, (e) => e.preventDefault(), { passive: false });
}

$('jump').onclick = () => {
  // Back to the bottom, and following again — which is the whole point of the
  // badge: one press to stop reading history and rejoin the live output.
  scrollMessages(true);
  $('jump').hidden = true;
};

/* Pressing the selected tab again closes the drawer. A tablist normally always
   has a selection; this one may have none, because the rail is the opener too
   and a drawer with no way to shut it would cover the transcript on a phone
   until you found the scrim. */
for (const tab of document.querySelectorAll('#drawer-tabs [role="tab"]')) {
  tab.onclick = () => setDrawer(state.drawer === tab.dataset.tab ? null : tab.dataset.tab);
}

/* Arrows move within the rail, which is what makes four buttons one stop on
   the Tab order. Activation follows focus — the ARIA pattern's expensive case
   is a panel that has to be fetched, and each of these is one small list frame
   over a socket that is already open. */
$('drawer-tabs').addEventListener('keydown', (e) => {
  const steps = { ArrowLeft: -1, ArrowRight: 1, Home: 'first', End: 'last' };
  if (!Object.hasOwn(steps, e.key)) return;
  const tabs = [...document.querySelectorAll('#drawer-tabs [role="tab"]:not([disabled])')];
  if (!tabs.length) return;
  const step = steps[e.key];
  const at = Math.max(tabs.indexOf(document.activeElement), 0);
  const next =
    step === 'first'
      ? tabs[0]
      : step === 'last'
        ? tabs[tabs.length - 1]
        : tabs[(at + step + tabs.length) % tabs.length];
  e.preventDefault();
  next.focus();
  setDrawer(next.dataset.tab);
});

$('drawer-close').onclick = () => setDrawer(null);
/* One refresh for four panels: what it re-derives is whatever tab is showing,
   which is the same frame the tab sends when you select it. */
$('drawer-refresh').onclick = () => {
  const showing = drawerTab();
  if (showing) DRAWER_TABS[showing].refresh();
};
$('file-back').onclick = () => closeFile();
$('file-edit').onclick = () => {
  state.files.editing = true;
  renderFileActions(true);
  $('file-editor').focus();
};
$('file-cancel').onclick = () => {
  state.files.editing = false;
  $('file-editor').value = state.files.content ?? '';
  renderFileActions(true);
  setFileStatus('');
};
$('file-save').onclick = () => {
  if (!state.files.path) return;
  setFileStatus('saving…');
  send('files.save', { path: state.files.path, content: $('file-editor').value });
};

paintIcons();
// Before `applyLayout`, whose `restorePanes` checks `body.focus` to decide
// whether the sidebar's forced shut (§9.1).
setFocus(readFocusMode(), false);
applyLayout();
trackVisibleViewport();
applyPlaceholder();
sizeInput();
setFileViewing(false);
renderFileActions(false);
renderArchivedToggle();
connect();

/**
 * Installable shell (§9, U5). `navigator.serviceWorker` — like
 * `getUserMedia` (§24.4) — exists only in a secure context, so plain-HTTP LAN
 * never reaches this and there is no "install" affordance nobody could ever
 * use. `x-turminder-ui-version` (`net/static.ts`) is a hash of the shell's
 * own bytes computed server-side; reading it off any static response and
 * registering the worker at `/sw.js?v=<hash>` is what replaces the cached
 * shell the moment app.js, style.css or an icon actually changes, with
 * nobody bumping a version number by hand.
 */
if ('serviceWorker' in navigator && isSecureContext) {
  fetch('/style.css', { cache: 'no-store' })
    .then((res) => res.headers.get('x-turminder-ui-version') || '')
    .catch(() => '')
    .then((version) =>
      navigator.serviceWorker.register(`/sw.js?v=${encodeURIComponent(version)}`),
    )
    .catch(() => {});
}
