import { log } from '../../../core/logger.js';
import { errMessage } from '../../../core/errors.js';
import { nowIso } from '../../../core/time.js';
import type { FieldSpec, FormValues } from '../../../chat/forms.js';
import type { Config } from '../../../core/config.js';
import { toolError } from '../../types.js';
import { AsanaClient } from '../asana/client.js';
import {
  loadGoogleCredentials,
  startGoogleAuthorization,
  CALENDAR_SCOPES,
  DEFAULT_GOOGLE_ACCOUNT,
  googleTokenKey,
  type StoredToken,
} from '../google/auth.js';
import type { CalendarAccount } from '../google/calendar.js';
import { CALENDAR_ACCOUNT_NAME, calendarAccounts, calendarSettings } from '../external.js';
import type { IntegrationManifest } from '../registry.js';
import { recordFor, writeRecord, type ActivationContext } from './records.js';
import { activatePrintScan } from './printers.js';
import { resolveRef } from './templates.js';

const l = log('tool:setup');

export interface ActivationSubmission {
  values: FormValues;
  secrets: Record<string, string>;
}

export type ActivationOutcome = Record<string, unknown>;

/** Non-secret form values become the activation record's settings (G.12). */
function settingsFrom(values: FormValues): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(values)) {
    if (key === 'name') continue;
    out[key] = value;
  }
  return out;
}

/**
 * Asana (`activation: form`, §19.5). One live probe validates the token before
 * anything is written: an activation record for a credential that does not work
 * is worse than no record, because the poller then fails every three minutes.
 */
async function activateAsana(
  submission: ActivationSubmission,
  ctx: ActivationContext,
): Promise<ActivationOutcome> {
  const pat = resolveRef(ctx.config, submission.secrets.pat);
  if (!pat) {
    return { activated: false, error: 'no_credential', message: 'no token was submitted' };
  }
  const client = new AsanaClient({ pat, ...(ctx.fetch ? { fetch: ctx.fetch } : {}) });
  const check = await client.check();
  if (!check.ok) {
    return {
      activated: false,
      error: 'credential_rejected',
      message: check.error ?? 'Asana rejected the token',
    };
  }

  writeRecord(
    ctx,
    'asana',
    { active: true, activated_at: nowIso(), settings: settingsFrom(submission.values) },
    'setup: activate asana',
  );
  const tools = await ctx.reloadIntegrations();
  l.info({ user: check.user }, 'asana activated');
  return {
    activated: true,
    account: check.user ?? null,
    tools: tools.filter((t) => t.startsWith('asana.')),
  };
}

/** The calendar record's accounts as they stand now (§19.6); none without a record. */
function currentAccounts(ctx: ActivationContext): CalendarAccount[] {
  const record = recordFor(ctx.config, 'google-calendar');
  return record ? calendarAccounts(calendarSettings(record)) : [];
}

/**
 * The google-calendar form's account fields (§19.6, F.9), which depend on the
 * record as it stands: `account` is prefilled `default` on a first activation
 * and blank once there are accounts to tell apart, and `rename_default` is
 * offered only while the sole account is still `default`.
 */
export function activationFields(config: Config): FieldSpec[] {
  const record = recordFor(config, 'google-calendar');
  const names = record ? calendarAccounts(calendarSettings(record)).map((a) => a.name) : [];
  const fields: FieldSpec[] = [
    {
      name: 'account',
      label: names.length
        ? `Which Google account this sign-in is for — a short name like work or private. Already connected: ${names.join(', ')}`
        : 'Which Google account this sign-in is for — a short name like work or private',
      type: 'text',
      required: false,
      ...(names.length ? {} : { value: DEFAULT_GOOGLE_ACCOUNT }),
    },
  ];
  if (names.length === 1 && names[0] === DEFAULT_GOOGLE_ACCOUNT) {
    fields.push({
      name: 'rename_default',
      label:
        'Optional: a new name for the account already connected (now called default), like private',
      type: 'text',
      required: false,
    });
  }
  return fields;
}

/**
 * A submitted account name as a slug (`Work` → `work`), made the way a
 * printer's name is — but with no fallback name, because an account nobody
 * named is not one anybody can address later.
 */
function accountName(text: string): string | null {
  const name = text
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/, '');
  return CALENDAR_ACCOUNT_NAME.test(name) ? name : null;
}

/**
 * The record and secret writes for one finished Google sign-in (§19.6): the
 * account is appended, or — when its name is already in the list — its token
 * replaced and its calendars kept. `renameDefault` renames a sole `default`
 * account and moves its token to the new key, which is the one secret move
 * there is. Order matters for that move: the new keys are written first and the
 * old one removed last, so a failure part-way loses nothing.
 */
function finishGoogleSignIn(
  ctx: ActivationContext,
  submission: ActivationSubmission,
  account: string,
  renameDefault: string | null,
  token: StoredToken,
): { account: string; accounts: string[] } {
  const record = recordFor(ctx.config, 'google-calendar');
  const accounts = currentAccounts(ctx).map((a) => ({ ...a }));

  const renaming =
    renameDefault !== null &&
    renameDefault !== DEFAULT_GOOGLE_ACCOUNT &&
    accounts.length === 1 &&
    accounts[0]!.name === DEFAULT_GOOGLE_ACCOUNT;
  if (renameDefault !== null && !renaming) {
    l.warn(
      renameDefault === DEFAULT_GOOGLE_ACCOUNT
        ? 'rename_default ignored: renaming `default` to `default` changes nothing'
        : 'rename_default ignored: the only account is no longer `default`',
    );
  }
  if (renaming) accounts[0]!.name = renameDefault;
  // After a rename, `default` names the renamed account, not a new one.
  const target = renaming && account === DEFAULT_GOOGLE_ACCOUNT ? renameDefault : account;
  if (!accounts.some((a) => a.name === target)) {
    accounts.push({ name: target, calendars: ['primary'] });
  }

  const updates: Record<string, string> = { [googleTokenKey(target)]: JSON.stringify(token) };
  if (renaming && target !== renameDefault) {
    const old = ctx.config.secretStore.get(googleTokenKey(DEFAULT_GOOGLE_ACCOUNT));
    if (old) updates[googleTokenKey(renameDefault)] = old;
  }
  const stored = ctx.config.secretStore.merge(updates);
  if ('error' in stored) throw new Error(stored.message);
  ctx.config.reload();

  const { calendars: _legacy, ...kept } = (record?.settings ?? {}) as Record<string, unknown>;
  writeRecord(
    ctx,
    'google-calendar',
    {
      active: true,
      activated_at: record?.activated_at ?? nowIso(),
      settings: { ...kept, ...googleSettingsFrom(submission.values), accounts },
    },
    `setup: activate google calendar (${target})`,
  );
  if (renaming) {
    ctx.config.secretStore.delete(googleTokenKey(DEFAULT_GOOGLE_ACCOUNT));
    ctx.config.reload();
  }
  return { account: target, accounts: accounts.map((a) => a.name) };
}

/** The form's account fields steer the sign-in; they are not settings. */
function googleSettingsFrom(values: FormValues): Record<string, unknown> {
  const { account: _account, rename_default: _rename, ...rest } = settingsFrom(values);
  return rest;
}

/**
 * Google Calendar (`activation: oauth`, §19.5). The form collects the client
 * credentials — or nothing, when one is bundled — and which Google account this
 * sign-in is for (§19.6); the effect starts the loopback flow and hands back
 * the URL. The run does **not** stay suspended across the browser round-trip:
 * the callback finishes activation later and emits
 * `system.integration_activated`, which a shipped handler turns into a
 * notification. A sign-in that never completes leaves the account list as it
 * was.
 */
async function activateGoogleCalendar(
  submission: ActivationSubmission,
  ctx: ActivationContext,
): Promise<ActivationOutcome> {
  const existing = currentAccounts(ctx).map((a) => a.name);
  const submittedAccount = String(submission.values.account ?? '').trim();
  // Blank is `default` only when there is nothing to tell apart yet; with
  // accounts already there, adding one without a name would be a guess.
  const account = submittedAccount
    ? accountName(submittedAccount)
    : existing.length
      ? null
      : DEFAULT_GOOGLE_ACCOUNT;
  const notASlug = {
    activated: false,
    error: 'invalid_account',
    message: 'an account name is a short slug, like work or private',
  };
  if (!account) {
    if (submittedAccount) return notASlug;
    return {
      activated: false,
      error: 'account_required',
      accounts: existing,
      message: `name the Google account to add or sign in again: ${existing.join(', ')}`,
    };
  }
  const renameRaw = String(submission.values.rename_default ?? '').trim();
  const renameDefault = renameRaw ? accountName(renameRaw) : null;
  if (renameRaw && !renameDefault) return notASlug;
  // Signing in as the name `default` is being renamed to would put whichever
  // account the browser picks under that key, and the grant being renamed
  // would be gone (§19.6). `default` itself means "the renamed one" instead.
  if (renameDefault && account !== DEFAULT_GOOGLE_ACCOUNT && account === renameDefault) {
    return {
      activated: false,
      error: 'invalid_account',
      message: `"${account}" is the new name for the account already connected — to add another account, give it a different name; to sign that one in again, use "default"`,
    };
  }

  // The id is not itself a secret, but `loadGoogleCredentials` looks for it in
  // secrets.yaml next to the matching secret, which is where the form already
  // put that half of the pair. One place to look beats two.
  const clientId = String(submission.values.client_id ?? '').trim();
  if (clientId) {
    ctx.config.secretStore.merge({ GOOGLE_CLIENT_ID: clientId });
    ctx.config.reload();
  }

  let credentials;
  try {
    credentials = loadGoogleCredentials(ctx.home, ctx.config.secrets);
  } catch (e) {
    return {
      activated: false,
      error: 'no_oauth_client',
      message: errMessage(e),
    };
  }

  let pending;
  try {
    pending = await startGoogleAuthorization({
      credentials,
      scopes: CALENDAR_SCOPES,
      ...(ctx.fetch ? { fetch: ctx.fetch } : {}),
    });
  } catch (e) {
    return { activated: false, error: 'auth_start_failed', message: errMessage(e) };
  }

  // Deliberately not awaited: this resolves when the user finishes consenting,
  // which may be minutes after the run that asked for it has ended.
  void pending.completed.then(
    async (token) => {
      try {
        const done = finishGoogleSignIn(ctx, submission, account, renameDefault, token);
        const tools = await ctx.reloadIntegrations();
        const calendarTools = tools.filter((t) => t.startsWith('calendar.'));
        ctx.intake.submit({
          type: 'system.integration_activated',
          source: 'system',
          payload: { integration: 'google-calendar', tools: calendarTools },
          idempotency_key: `google-calendar:${token.obtained_at}`,
        });
        l.info(
          { account: done.account, accounts: done.accounts, tools: calendarTools },
          'google calendar activated',
        );
      } catch (e) {
        l.error({ err: errMessage(e) }, 'finishing google calendar activation failed');
      }
    },
    (e) => l.warn({ err: errMessage(e) }, 'google calendar authorisation did not complete'),
  );

  return {
    pending: true,
    auth_url: pending.authUrl,
    oauth_client: credentials.source,
    message:
      'Give the user this link to approve access. Activation finishes on its own when they do — you will not be told here.',
  };
}

const EFFECTS: Record<
  string,
  (submission: ActivationSubmission, ctx: ActivationContext) => Promise<ActivationOutcome>
> = {
  asana: activateAsana,
  'google-calendar': activateGoogleCalendar,
  'print-scan': activatePrintScan,
};

export async function runActivation(
  manifest: IntegrationManifest,
  submission: ActivationSubmission,
  ctx: ActivationContext,
): Promise<ActivationOutcome> {
  const effect = EFFECTS[manifest.name];
  if (!effect) {
    return {
      activated: false,
      error: 'not_activatable',
      message: `${manifest.name} has no activation effect in this build`,
    };
  }
  return effect(submission, ctx);
}

/**
 * Deactivation (§19.5): pollers stop, the record goes, the tools disappear —
 * and the secret stays, deliberately, so switching it back on is one form
 * confirm rather than a hunt for the token.
 */
export async function runDeactivation(
  manifest: IntegrationManifest,
  ctx: ActivationContext,
  account?: string,
): Promise<ActivationOutcome> {
  if (account !== undefined && manifest.name !== 'google-calendar') {
    return {
      error: 'accounts_not_supported',
      message: `${manifest.name} has no accounts — deactivate it without \`account\``,
    };
  }
  const existing = recordFor(ctx.config, manifest.name);
  if (existing && account !== undefined) return removeGoogleAccount(ctx, existing, account);
  if (!existing) {
    return toolError(
      'not_active',
      `${manifest.name} is not active, so there is nothing to switch off`,
      {
        integration: manifest.name,
        deactivated: false,
      },
    );
  }
  writeRecord(ctx, manifest.name, null, `setup: deactivate ${manifest.name}`);
  await ctx.reloadIntegrations();
  l.info({ integration: manifest.name }, 'integration deactivated');
  return {
    integration: manifest.name,
    deactivated: true,
    secrets_retained: true,
    message: 'Its tools and poller are gone; the credential is kept for reactivation.',
  };
}

/**
 * Removing one Google account (§19.6): its entry goes, its token stays —
 * secrets are retained here as for any deactivation — and removing the last one
 * is deactivating the integration.
 */
async function removeGoogleAccount(
  ctx: ActivationContext,
  record: NonNullable<ReturnType<typeof recordFor>>,
  account: string,
): Promise<ActivationOutcome> {
  const accounts = calendarAccounts(calendarSettings(record));
  const names = accounts.map((a) => a.name);
  if (!names.includes(account)) {
    return {
      error: 'unknown_account',
      accounts: names,
      message: `no Google account named "${account}" — the accounts are: ${names.join(', ')}`,
    };
  }
  const remaining = accounts.filter((a) => a.name !== account);
  const last = remaining.length === 0;
  if (last) {
    writeRecord(ctx, 'google-calendar', null, 'setup: deactivate google-calendar');
  } else {
    const { calendars: _legacy, ...kept } = (record.settings ?? {}) as Record<string, unknown>;
    writeRecord(
      ctx,
      'google-calendar',
      {
        active: record.active,
        ...(record.activated_at ? { activated_at: record.activated_at } : {}),
        settings: { ...kept, accounts: remaining },
      },
      `setup: remove google calendar account ${account}`,
    );
  }
  await ctx.reloadIntegrations();
  l.info({ account, deactivated: last }, 'google calendar account removed');
  return {
    integration: 'google-calendar',
    account,
    removed: true,
    deactivated: last,
    secrets_retained: true,
    message: last
      ? 'That was the last account, so Google Calendar is off; its sign-in is kept for reactivation.'
      : 'Its events are no longer read or watched; its stored sign-in is kept.',
  };
}
