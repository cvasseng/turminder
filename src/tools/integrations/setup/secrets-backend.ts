import { log } from '../../../core/logger.js';
import { errMessage } from '../../../core/errors.js';
import { changeSecretsBackend, type Config } from '../../../core/config.js';
import type { BackendName } from '../../../core/secret-store/index.js';
import { declined, type FormBroker } from '../../../chat/forms.js';
import { toolError, type ToolContext } from '../../types.js';

const l = log('tool:setup');

export interface SecretsBackendDeps {
  config: Config;
  forms: FormBroker;
}

/**
 * What each backend costs, said where the choice is made (§27.1). The option
 * text is `"<backend> — <tradeoff>"`, so the person reads the tradeoff and the
 * code reads the name before the dash. Order is most protective first.
 */
const OFFERS: Record<BackendName, string> = {
  os:
    "os — the operating system's own vault, encrypted and outside the data folder. " +
    'It does not travel with the data folder: copying the folder to another machine ' +
    'leaves the secrets behind, and `turminder secrets migrate` is how they move.',
  gpg:
    'gpg — an encrypted file in the data folder, readable only with your gpg key. ' +
    'The folder stays self-contained, plus your keyring.',
  plain:
    'plain — a plain file in the data folder that any program running as you can ' +
    'read. Every startup prints a warning saying so, for as long as it is chosen.',
};

const ORDER: BackendName[] = ['os', 'gpg', 'plain'];

/**
 * `setup.secrets_backend` (App. F.9): the conversational half of §27.1's
 * onboarding choice. It offers only what this machine can actually use — a
 * backend that would refuse to start on the next boot is not a choice — and on
 * submit hands the pick to the same function `turminder secrets migrate`
 * calls. It never reads a secret value: what it learns from the store is
 * backend names and, after a move, how many keys moved.
 */
export async function runSecretsBackend(
  deps: SecretsBackendDeps,
  ctx: ToolContext,
): Promise<Record<string, unknown>> {
  if (!ctx.conversationId) {
    return toolError(
      'no_conversation',
      'the choice form renders in a chat conversation; this run has none',
    );
  }
  if (!ctx.runId) return toolError('no_run', 'no run to suspend');

  const store = deps.config.secretStore;
  const available = store.available();
  const offered = ORDER.filter((b) => available.find((a) => a.backend === b)?.ok);
  const current = store.name;

  // gpg with the binary but no recipient key is not a choice, and the key is
  // one only the user writes (§35.1) — so the form tells them how, and the
  // model is never the one to set it.
  const gpgNeedsKey = !offered.includes('gpg') && deps.config.systools.probe('gpg').ok;
  const description =
    `Where this assistant keeps passwords and keys. Now: ${current}` +
    `${store.pinned ? '' : ' (not chosen yet)'}. Choosing another moves every stored ` +
    'secret there, checks each one, and only then removes the old copy.' +
    (gpgNeedsKey
      ? ' gpg is installed but can be offered only once you set secrets.gpg_key in ' +
        'config/turminder.yaml yourself, to the key id secrets should be encrypted to.'
      : '');

  const options = offered.map((b) => OFFERS[b]);
  const outcome = await deps.forms.request({
    runId: ctx.runId,
    conversationId: ctx.conversationId,
    title: 'Where should secrets be kept?',
    description,
    fields: [
      {
        name: 'backend',
        label: 'Keep secrets in',
        type: 'select',
        options,
        value: OFFERS[offered.includes(current) && store.pinned ? current : offered[0]!],
      },
    ],
    ...(ctx.signal ? { signal: ctx.signal } : {}),
  });

  if (!outcome.submitted) return declined(outcome);
  // Answered in the instant the call was given up on: nobody is left to hear
  // where the secrets went, so nothing moves (§19.1).
  if (ctx.signal?.aborted) return { submitted: false, reason: 'abandoned' };

  const picked = String(outcome.values.backend ?? '').split(' — ')[0]!;
  if (!offered.includes(picked as BackendName)) {
    return toolError('unknown_backend', `${picked || 'nothing'} was not one of the choices`, {
      submitted: true,
      backend: picked,
    });
  }
  const backend = picked as BackendName;

  let changed: ReturnType<typeof changeSecretsBackend>;
  try {
    changed = changeSecretsBackend(deps.config, backend);
  } catch (e) {
    // A backend that throws (gpg failing mid-copy, a vault going away) — the
    // store removes nothing until the copy is verified and pinned, so the
    // source is still whole.
    l.warn({ backend, err: errMessage(e) }, 'secrets backend change failed');
    return toolError('backend_change_failed', errMessage(e), { submitted: true, backend });
  }
  if ('error' in changed) {
    if (changed.error === 'same_backend') {
      return {
        submitted: true,
        backend,
        migrated: 0,
        note: `secrets were already kept in ${backend}; nothing changed`,
      };
    }
    l.warn({ backend, error: changed.error }, 'secrets backend change refused');
    // Refused before anything moved: there is no backend in play to report.
    if (changed.error === 'settings_unreadable')
      return toolError(changed.error, changed.message);
    return toolError(changed.error, changed.message, { submitted: true, backend });
  }
  l.info(
    { from: changed.from, to: backend, keys: changed.moved.length },
    'secrets backend chosen',
  );
  return {
    submitted: true,
    backend,
    migrated: changed.moved.length,
    ...(changed.warning ? { warning: changed.warning } : {}),
  };
}

/**
 * The run record's line for this call (§35.4.3, F.9): a real move names where
 * the secrets went; a pin with nothing moved (an unpinned install choosing
 * the backend it already uses) says it pinned; the already-pinned answer
 * changed nothing, so it has none.
 */
export function secretsBackendEffect(_args: unknown, result: unknown): string | null {
  const r = (result ?? {}) as {
    submitted?: unknown;
    backend?: unknown;
    migrated?: unknown;
    note?: unknown;
    error?: unknown;
  };
  if (r.submitted !== true || r.error !== undefined || r.note !== undefined) return null;
  const migrated = Number(r.migrated ?? 0);
  if (migrated === 0) return `secrets backend pinned to ${String(r.backend)}`;
  return `secrets moved to ${String(r.backend)} (${migrated})`;
}
