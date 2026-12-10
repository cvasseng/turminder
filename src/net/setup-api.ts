import fs from 'node:fs';
import YAML from 'yaml';
import { z } from 'zod';
import { log } from '../core/logger.js';
import { errMessage } from '../core/errors.js';
import { ModelEndpointSchema } from '../core/config-schemas.js';
import { modelApiKeyName } from '../core/config.js';
import { DEFAULT_ROUTES } from '../model/routes.js';
import {
  normaliseEndpointUrl,
  probeEmbeddings,
  probeEndpoint,
  probeSpeech,
} from '../model/probe.js';
import type { Service } from '../service.js';

const l = log('setup');

export const ProbeRequest = z.object({
  url: z.string().min(1),
  api_key: z.string().optional(),
  /**
   * Which model to measure. Absent on the first probe — the endpoint has not
   * said what it serves yet — and set when the page re-probes after someone
   * picks from the list it came back with (§28.5).
   */
  model: z.string().optional(),
  /**
   * Which half of App. E's probe to run. `embedding` asks whether this address
   * can embed at all — the setup page asks before offering the box, because a
   * hardcoded list of who has an embeddings API is a list that goes stale
   * (§28.5: the provider list is a convenience, never an authority). `stt` and
   * `tts` run §10.9's speech probe against the address given.
   */
  kind: z.enum(['chat', 'embedding', 'stt', 'tts']).default('chat'),
});

/** A speech endpoint the page probed at its own address (§28.5, App. E). */
const SpeechCommit = z.object({
  url: z.string().min(1),
  api_key: z.string().optional(),
  model: z.string().optional(),
});

export const CommitRequest = z.object({
  endpoints: z.array(ModelEndpointSchema).min(1),
  /**
   * Where embeddings come from. Optional on purpose (§28.5): without one,
   * semantic search degrades to lexical and nothing breaks — a hosted
   * provider that charges per embedding is a reason to say no.
   */
  embedding_url: z.string().optional(),
  /** The key typed for `embedding_url` alone — never the chat key (§28.5). */
  embedding_api_key: z.string().optional(),
  /** `false` when the user declined an embedding endpoint outright. */
  embedding: z.boolean().optional(),
  /** Optional speech endpoints at their own addresses (§28.5). */
  stt: SpeechCommit.optional(),
  tts: SpeechCommit.optional(),
});

export interface SetupStatus {
  configured: boolean;
  onboarded: boolean;
  instance_name: string | null;
  endpoints: string[];
}

export function setupStatus(service: Service): SetupStatus {
  const identity = service.app.config.identity();
  return {
    configured: service.configured,
    onboarded: identity !== null,
    instance_name: identity?.frontmatter.instance_name ?? null,
    endpoints: service.modelStack?.router.list().map((e) => e.name) ?? [],
  };
}

/** POST /api/setup/probe — reachability, identity and capability probes (§10.2). */
export async function handleProbe(body: unknown): Promise<unknown> {
  const req = ProbeRequest.parse(body);
  const opts = {
    ...(req.api_key ? { apiKey: req.api_key } : {}),
    ...(req.model ? { model: req.model } : {}),
  };
  if (req.kind === 'embedding') {
    // Shorter than the chat probe's budget on purpose: embedding is one small
    // round trip with no model to warm up, and this runs while somebody is
    // watching a setup page.
    return probeEmbeddings(req.url, { ...opts, timeoutMs: 30_000 });
  }
  if (req.kind === 'stt' || req.kind === 'tts') {
    return probeSpeech(req.kind, req.url, { ...opts, timeoutMs: 90_000 });
  }
  return probeEndpoint(req.url, { ...opts, timeoutMs: 90_000 });
}

/**
 * POST /api/setup/commit — writes config/models.yaml, commits it, and brings
 * the model stack up in the running process (plan §3b).
 */
export function handleCommit(
  service: Service,
  body: unknown,
): { ok: true; endpoints: string[]; ui_token?: string } {
  const req = CommitRequest.parse(body);
  const home = service.app.home;
  const file = home.path('config', 'models.yaml');

  /**
   * A key typed for an added endpoint goes to the secret store under that
   * endpoint's own name and the config holds the reference (§27). `undefined`
   * when none was typed — the caller decides whether to inherit.
   */
  const storeOwnKey = (endpointName: string, typed: string | undefined): string | undefined => {
    if (!typed) return undefined;
    if (typed.startsWith('${secret:')) return typed;
    const key = modelApiKeyName(endpointName);
    const stored = service.app.config.secretStore.set(key, typed);
    if ('error' in stored) throw new Error(stored.message);
    service.app.config.reload();
    return `\${secret:${key}}`;
  };

  /**
   * An API key is a credential, so it goes to the secret store and the config
   * gets a reference (§19.2, §27) — the hosted golden path of §28.5 must not
   * be the one place a key sits in a config file in the clear.
   */
  const endpoints: Record<string, unknown>[] = req.endpoints.map((e) => {
    let apiKey = e.api_key;
    if (apiKey && !apiKey.startsWith('${secret:')) {
      const key = modelApiKeyName(e.name);
      const stored = service.app.config.secretStore.set(key, apiKey);
      if ('error' in stored) throw new Error(stored.message);
      service.app.config.reload();
      apiKey = `\${secret:${key}}`;
    }
    return {
      name: e.name,
      // First-run onboarding writes only chat endpoints (§10.6, §10.1); an
      // embedding endpoint, if any, is appended below as its own `kind:
      // embedding` entry, never a second block.
      kind: 'chat' as const,
      url: e.url,
      ...(e.model ? { model: e.model } : {}),
      ...(apiKey ? { api_key: apiKey } : {}),
      classes: e.classes,
      caps: e.caps,
      ...(e.context_size ? { context_size: e.context_size } : {}),
      // The model those caps were measured against (§10.2) — written beside
      // them by every writer that probes, or the tags outlive their subject
      // with nothing able to notice.
      ...(e.probed_model ? { probed_model: e.probed_model } : {}),
    };
  });
  // Declining is a real answer (§28.5): only guess an embedding URL when the
  // user did not say no, and never point a hosted endpoint at one implicitly.
  const derived = req.endpoints[0] ? normaliseEndpointUrl(req.endpoints[0].url).root : null;
  const embeddingUrl = req.embedding === false ? null : (req.embedding_url ?? derived);
  const inherited = (url: string): unknown =>
    derived && normaliseEndpointUrl(url).root === derived ? endpoints[0]?.api_key : undefined;
  if (embeddingUrl) {
    /**
     * The same credential, when it is the same root.
     *
     * The setup page offers the box because a probe *carrying the key* got a
     * vector back; committing the URL without the key would auto-check a
     * capability that then 401s on the first index build. The reference is
     * reused rather than the value — the endpoint above already put it in the
     * secret store (§27), and there is no second copy to keep in step. A
     * different root gets no inherited key: a credential is never sent to an
     * address it was not typed for (§28.5).
     */
    const key = storeOwnKey('embedding', req.embedding_api_key) ?? inherited(embeddingUrl);
    endpoints.push({
      name: 'embedding',
      kind: 'embedding',
      url: embeddingUrl,
      ...(key ? { api_key: key } : {}),
    });
  }
  const speech: ('stt' | 'tts')[] = [];
  for (const kind of ['stt', 'tts'] as const) {
    const s = req[kind];
    if (!s) continue;
    const key = storeOwnKey(kind, s.api_key) ?? inherited(s.url);
    endpoints.push({
      name: kind,
      kind,
      url: normaliseEndpointUrl(s.url).api,
      ...(s.model ? { model: s.model } : {}),
      ...(key ? { api_key: key } : {}),
    });
    speech.push(kind);
  }
  const doc: Record<string, unknown> = { endpoints };
  /**
   * Written explicitly, from day one (Christer, 2026-08-30) — the file shows
   * what goes where rather than making a reader derive it from the
   * kind-default table in code (§10.6). `routes.embedding` rides along only
   * when there is an embedding endpoint to name.
   */
  const routes: Record<string, unknown> = {
    chat: DEFAULT_ROUTES.chat,
    handler: DEFAULT_ROUTES.handler,
    ingress: DEFAULT_ROUTES.ingress,
    distill: DEFAULT_ROUTES.distill,
    title: DEFAULT_ROUTES.title,
    memory: DEFAULT_ROUTES.memory,
  };
  if (embeddingUrl) routes.embedding = { endpoint: 'embedding' };
  for (const kind of speech) routes[kind] = { endpoint: kind };
  doc.routes = routes;

  const yamlDoc = new YAML.Document(doc);
  const routesNode = yamlDoc.get('routes', true);
  if (routesNode && typeof routesNode === 'object') {
    (routesNode as { commentBefore?: string | null }).commentBefore =
      ' purpose -> class or endpoint; `turminder models` prints the resolved table';
  }
  fs.writeFileSync(file, yamlDoc.toString(), 'utf8');
  home.git.commit('initial model config', ['config/models.yaml']);
  const ok = service.loadModels();
  if (!ok) {
    throw new Error('models.yaml was written but could not be loaded — check the service log');
  }
  l.info({ endpoints: req.endpoints.map((e) => e.name) }, 'model config committed');

  // First-run convenience: hand the page the ui token so it can open /ws
  // without the operator copying it out of the terminal. Only while the
  // instance has no identity yet — after that, setup requires a token anyway.
  // The value comes from the scaffold's in-memory carrier, not from disk:
  // channels.yaml holds only the hash (§24), so a service that did not create
  // the data dir this boot has nothing to hand over and says so by omission.
  // Models exist now, so onboarding can actually run — ask for the greeting
  // (§3c) before the page redirects, so the conversation is already there with
  // something in it when the chat UI loads.
  if (service.chat.requestOnboarding()) {
    l.info('onboarding greeting requested');
  }

  const uiToken = service.app.newUiToken;
  return {
    ok: true,
    endpoints: req.endpoints.map((e) => e.name),
    ...(uiToken ? { ui_token: uiToken } : {}),
  };
}

export function setupErrorBody(e: unknown): { error: string } {
  return { error: errMessage(e) };
}
