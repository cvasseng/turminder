const $ = (id) => document.getElementById(id);
let lastProbe = null;

async function postJson(path, body) {
  const res = await fetch(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

/**
 * Model ids come from whatever endpoint was typed into the box, so they are
 * somebody else's text before they are ours. Escaped on the way into markup.
 */
function escapeHtml(text) {
  return String(text).replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
  );
}

/**
 * One model or a choice of them.
 *
 * An endpoint serving exactly one model has nothing to ask about — llama.cpp
 * is the whole reason the plain line exists. A hosted provider lists dozens in
 * no order anybody chose, and taking the first was how setup ended up
 * committed to whichever model happened to sort first. Changing the selection
 * re-probes, because the capability tags below belong to a model, not to an
 * address (§10.2) — showing one model's tools/JSON/vision answers above
 * another model's name would be a lie the commit then writes down.
 */
function modelRow(p) {
  const chosen = p.model_id ?? '';
  if (!p.models || p.models.length < 2) {
    return `<div><strong>${escapeHtml(chosen || 'unknown model')}</strong></div>`;
  }
  const options = p.models
    .map((m) => `<option${m === chosen ? ' selected' : ''}>${escapeHtml(m)}</option>`)
    .join('');
  return `<div><select id="model" aria-label="Model">${options}</select></div>`;
}

function check(label, ok) {
  return `<div class="check"><span>${label}</span><span class="${ok ? 'yes' : 'no'}">${
    ok ? 'yes' : 'no'
  }</span></div>`;
}

function render(p) {
  const notes = p.notes.map((n) => `<div class="note">! ${n}</div>`).join('');
  if (!p.reachable) {
    $('result').innerHTML = `<div class="card"><strong class="no">Unreachable.</strong>
      <div class="note">${p.error ?? ''}</div>${notes}</div>`;
    return;
  }
  $('result').innerHTML = `
    <div class="card">
      ${modelRow(p)}
      <div style="color:var(--dim)">${p.url} · context ${p.context_size ?? '?'} tokens</div>
      <div style="margin-top:10px">
        ${check('answers completions', p.checks.completion)}
        ${check('schema-constrained JSON', p.checks.json)}
        ${check('tool calling', p.checks.tools)}
        ${check('long context (32k+)', p.checks.long_context)}
      </div>
      ${p.smoke ? `<div style="margin-top:8px;color:var(--dim)">smoke test said: <code>${p.smoke}</code></div>` : ''}
      ${notes}
      ${
        p.checks.tools
          ? ''
          : '<div class="note">Without reliable tool calls this endpoint is fine for chat, but handlers will be limited.</div>'
      }
      <div class="row"><button id="save">Save and start</button></div>
    </div>`;
  $('save').onclick = save;
  // Re-measure against whatever was picked, rather than re-labelling the
  // answers already on screen.
  const picker = $('model');
  if (picker) picker.onchange = () => probe(picker.value);
}

/**
 * Ask the address whether it embeds, rather than consulting a list of who
 * usually does.
 *
 * The provider dropdown's `data-embeddings` attribute is a guess made when
 * that list was written, and §28.5 is explicit that the list is a convenience
 * and never an authority. So the guess sets the box before anyone probes, and
 * the probe overrules it after — in both directions. A vector came back or it
 * did not, and the width of it is the number the index would be built around.
 */
async function probeEmbeddings() {
  const note = $('embeddings-note');
  const box = $('embeddings');
  note.textContent = 'Checking whether this endpoint can embed…';
  try {
    const r = await postJson('/api/setup/probe', {
      url: $('url').value.trim(),
      api_key: $('apikey').value.trim() || undefined,
      kind: 'embedding',
      // Endpoints that serve more than one model require the field, and
      // answer a request without it with a 422 rather than a default.
      model: lastProbe?.model_id || undefined,
    });
    box.disabled = !r.reachable;
    box.checked = Boolean(r.reachable);
    note.textContent = r.reachable
      ? `Embeddings available — ${r.dimensions}-dimension vectors. Semantic search is on.`
      : // What the endpoint actually said, not just that it said no: "422
        // model field required" and "404 no such route" are different answers
        // and only one of them means this endpoint cannot embed.
        `No embeddings here — search will use keyword matching, and everything else works. ${r.error ?? ''}`.trim();
  } catch (e) {
    // A probe that could not run is not a verdict: leave the box where the
    // provider list put it and say why, rather than silently deciding.
    note.textContent = `Could not check for embeddings (${e.message}) — leaving this as it was.`;
  }
}

/* ── optional services at their own addresses (§28.5) ────────────────────── */

/**
 * Embeddings, speech to text and text to speech. Each is optional: a blank
 * address is not asked about and writes nothing. A filled one must have a
 * passing probe before Save, and editing the address or key throws the result
 * away — a pass belongs to the address it was measured at.
 */
const SERVICES = {
  emb: { label: 'Embeddings', kind: 'embedding' },
  stt: { label: 'Speech to text', kind: 'stt' },
  tts: { label: 'Text to speech', kind: 'tts' },
};
for (const s of Object.values(SERVICES)) {
  s.probe = null;
  // Bumped by every probe and every edit, so a response that arrives after
  // either is known to be about an address no longer in the box.
  s.token = 0;
}

/** Did this section's probe pass? stt = heard the phrase, tts = made audio. */
function servicePassed(kind, r) {
  if (!r || !r.reachable) return false;
  if (kind === 'stt') return Boolean(r.matched);
  if (kind === 'tts') return Boolean(r.ok);
  return Boolean(r.dimensions);
}

function serviceSummary(kind, r) {
  if (!r.reachable) return `Unreachable. ${r.error ?? ''}`.trim();
  if (kind === 'embedding') {
    return r.dimensions
      ? `Embeddings available — ${r.dimensions}-dimension vectors.`
      : `No embeddings here. ${r.error ?? ''}`.trim();
  }
  if (kind === 'stt') {
    return r.matched
      ? `Heard: "${r.transcript ?? ''}"`
      : `Did not transcribe the test phrase${r.transcript ? ` (heard: "${r.transcript}")` : ''}. ${r.error ?? ''}`.trim();
  }
  return r.ok
    ? `Made ${r.seconds ?? '?'} s of audio at ${r.sample_rate ?? '?'} Hz.`
    : `Did not produce audio. ${r.error ?? ''}`.trim();
}

function renderService(id) {
  const svc = SERVICES[id];
  const r = svc.probe;
  const out = $(`${id}-result`);
  out.textContent = '';
  if (!r) return;
  const passed = servicePassed(svc.kind, r);
  const line = document.createElement('div');
  line.className = passed ? 'yes' : 'no';
  line.textContent = serviceSummary(svc.kind, r);
  out.appendChild(line);
  // A choice of models is offered only for speech, and only when there is one
  // to make; picking re-probes it, because a pass belongs to a model.
  if (svc.kind !== 'embedding' && r.models && r.models.length > 1) {
    const sel = document.createElement('select');
    sel.setAttribute('aria-label', `${svc.label} model`);
    for (const m of r.models) {
      const o = document.createElement('option');
      o.textContent = m;
      o.selected = m === r.model_id;
      sel.appendChild(o);
    }
    sel.onchange = () => probeService(id, sel.value);
    out.appendChild(sel);
  }
}

async function probeService(id, model) {
  const svc = SERVICES[id];
  const out = $(`${id}-result`);
  const url = $(`${id}-url`).value.trim();
  const token = ++svc.token;
  if (!url) {
    svc.probe = null;
    renderService(id);
    return;
  }
  $(`${id}-probe`).disabled = true;
  out.textContent = 'Probing — a cold model can take a minute…';
  try {
    const r = await postJson('/api/setup/probe', {
      url,
      api_key: $(`${id}-key`).value.trim() || undefined,
      kind: svc.kind,
      model: model || undefined,
    });
    if (token !== svc.token) return;
    // What was typed is what was measured, if the result names no address.
    if (r && !r.url) r.url = url;
    svc.probe = r;
    renderService(id);
  } catch (e) {
    if (token !== svc.token) return;
    svc.probe = null;
    out.textContent = `Probe failed: ${e.message}`;
  } finally {
    if (token === svc.token) $(`${id}-probe`).disabled = false;
  }
}

for (const id of Object.keys(SERVICES)) {
  $(`${id}-probe`).onclick = () => probeService(id);
  $(`${id}-url`).addEventListener('keydown', (e) => {
    if (e.key === 'Enter') probeService(id);
  });
  for (const field of ['url', 'key']) {
    $(`${id}-${field}`).addEventListener('input', () => {
      SERVICES[id].probe = null;
      SERVICES[id].token++;
      $(`${id}-probe`).disabled = false;
      $(`${id}-result`).textContent = '';
      $('services-note').hidden = true;
    });
  }
}

/** Sections that are filled in but whose latest probe did not pass. */
function unpassedServices() {
  return Object.entries(SERVICES)
    .filter(([id, svc]) => $(`${id}-url`).value.trim() && !servicePassed(svc.kind, svc.probe))
    .map(([, svc]) => svc.label);
}

async function probe(model) {
  $('probe').disabled = true;
  $('result').innerHTML = model
    ? `<p>Probing ${escapeHtml(model)} — a cold model can take a minute…</p>`
    : '<p>Probing — a cold model can take a minute…</p>';
  try {
    lastProbe = await postJson('/api/setup/probe', {
      url: $('url').value.trim(),
      api_key: $('apikey').value.trim() || undefined,
      model: model || undefined,
    });
    render(lastProbe);
    // Only worth asking once the address answered at all, and only about the
    // endpoint — a model choice does not change whether the host embeds.
    if (lastProbe.reachable && !model) await probeEmbeddings();
  } catch (e) {
    $('result').innerHTML = `<div class="card"><strong class="no">Probe failed.</strong>
      <div class="note">${e.message}</div></div>`;
  } finally {
    $('probe').disabled = false;
  }
}

async function save() {
  const blocked = unpassedServices();
  if (blocked.length) {
    $('services-note').textContent =
      `Nothing saved: ${blocked.join(' and ')} ${blocked.length > 1 ? 'have' : 'has'} an address that has not passed its probe. Probe it, or clear the address.`;
    $('services-note').hidden = false;
    return;
  }
  $('services-note').hidden = true;
  $('save').disabled = true;
  try {
    const endpoint = {
      name: 'main',
      url: lastProbe.url,
      classes: ['fast', 'best'],
      caps: lastProbe.caps,
    };
    if (lastProbe.model_id) endpoint.model = lastProbe.model_id;
    // What those caps were measured against (§10.2, G.2). The same id as
    // `model` here by construction — the point is that it stays behind when
    // somebody edits `model` later, so staleness is a comparison and not a
    // guess.
    if (lastProbe.model_id) endpoint.probed_model = lastProbe.model_id;
    if (lastProbe.context_size) endpoint.context_size = lastProbe.context_size;
    const apiKey = $('apikey').value.trim();
    if (apiKey) endpoint.api_key = apiKey;

    const useEmbeddings = $('embeddings').checked;
    const body = { endpoints: [endpoint], embedding: useEmbeddings };
    // A separate embeddings address that is filled in wins over the box; its
    // probe has passed (checked above), and a blank key is left for the server
    // to inherit by root (§28.5).
    const embUrl = $('emb-url').value.trim();
    if (embUrl) {
      body.embedding = true;
      body.embedding_url = SERVICES.emb.probe.url;
      const embKey = $('emb-key').value.trim();
      if (embKey) body.embedding_api_key = embKey;
    }
    for (const id of ['stt', 'tts']) {
      if (!$(`${id}-url`).value.trim()) continue;
      const r = SERVICES[id].probe;
      const section = { url: r.url };
      const key = $(`${id}-key`).value.trim();
      if (key) section.api_key = key;
      if (r.model_id) section.model = r.model_id;
      body[id] = section;
    }
    const res = await postJson('/api/setup/commit', body);
    // Only ever a fallback: connect.js has already stored a token if the
    // fragment carried one, which is how a shell-launched or scanned first run
    // arrives. This covers the plain-browser case, where the scaffold's
    // one-time token is the only one anybody has.
    if (res.ui_token) localStorage.setItem(TOKEN_KEY, res.ui_token);
    // Say what this endpoint's routing scope is (§10.6) before leaving for the
    // chat UI — this page is single-endpoint by design (a second one comes
    // from the `model_endpoint` chat template), so the reader should not
    // assume there is a picker they missed.
    $('result').insertAdjacentHTML(
      'beforeend',
      '<div class="note">This endpoint serves every purpose until you add another — ' +
        '<code>turminder models</code> shows the table.</div>',
    );
    setTimeout(() => {
      location.href = '/';
    }, 1500);
  } catch (e) {
    $('result').insertAdjacentHTML('beforeend', `<div class="note">${e.message}</div>`);
    $('save').disabled = false;
  }
}

/* ── the provider picker ─────────────────────────────────────────────────── */

/**
 * Choosing a provider only fills the URL box: the probe still has to pass
 * before anything is written, hosted or local. Nothing here is authoritative
 * about a provider — a base URL that has moved fails the probe visibly, which
 * is the whole reason the probe runs before the commit.
 */
const providerOption = () => $('provider').selectedOptions[0];

/** Which option, if any, claims the URL currently in the box. */
function optionForUrl(url) {
  const trimmed = url.trim().replace(/\/+$/, '');
  return [...$('provider').options].find(
    (o) => o.dataset.url && o.dataset.url.replace(/\/+$/, '') === trimmed,
  );
}

/**
 * Some providers have no embeddings API at all — Anthropic is the one people
 * will reach for first. Leaving the box checked there produces a setup that
 * commits and then cannot embed anything, so the box is cleared and the reason
 * is said out loud. Semantic search degrades to lexical and nothing else
 * breaks (§28.5), which is exactly what the note beside it already explains.
 */
function applyEmbeddingsSupport() {
  const option = providerOption();
  const unsupported = option?.dataset.embeddings === 'no';
  const box = $('embeddings');
  box.disabled = unsupported;
  if (unsupported) box.checked = false;
  $('embeddings-note').textContent = unsupported
    ? `${option.textContent.trim()} has no embeddings endpoint — search will use keyword matching. You can add a separate embedding endpoint later.`
    : '';
}

$('provider').onchange = () => {
  const url = providerOption()?.dataset.url;
  if (url) {
    $('url').value = url;
    $('url').focus();
  }
  applyEmbeddingsSupport();
};

// Typing over the URL means the dropdown no longer describes what is in the
// box; saying "OpenAI" above a hand-typed address would be a lie.
$('url').addEventListener('input', () => {
  const match = optionForUrl($('url').value);
  $('provider').value = match ? match.value : '';
  applyEmbeddingsSupport();
});

// Start in agreement with whatever the box was prefilled with.
const initial = optionForUrl($('url').value);
if (initial) $('provider').value = initial.value;
applyEmbeddingsSupport();

$('probe').onclick = () => probe();
$('url').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') probe();
});
