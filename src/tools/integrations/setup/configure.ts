import fs from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';
import { z } from 'zod';
import { log } from '../../../core/logger.js';
import { errMessage } from '../../../core/errors.js';
import { newId } from '../../../core/ids.js';
import { DEFAULT_SETTINGS, interpolateSecrets, type Config } from '../../../core/config.js';
import { TurminderYamlSchema } from '../../../core/config-schemas.js';
import type { DataHome } from '../../../core/datadir.js';
import {
  declined,
  FormRejected,
  type FieldSpec,
  type FormBroker,
  type FormValues,
} from '../../../chat/forms.js';
import { toolError, type ToolContext, type ToolDefinition } from '../../types.js';
import { SETTINGS_FILE } from '../../paths.js';
import { MANIFESTS, manifestFor, type SettingSpec } from '../registry.js';
import { checkSearxng } from '../web.js';
import { assertDoorSeams, type Resolver } from '../web-door.js';

const l = log('tool:setup');

/** K3 (§19.3): human answers a failing check may cost, in one call. */
const MAX_FORM_ATTEMPTS = 3;

export interface ConfigureDeps {
  forms: FormBroker;
  home: DataHome;
  config: Config;
  fetch?: typeof globalThis.fetch;
  /** Replaced with `fetch`, in tests only (App. F.5 rule 7). */
  webResolve?: Resolver;
}

type Submitted = Record<string, string | number | undefined>;
type Check = (
  values: Submitted,
  deps: ConfigureDeps,
) => Promise<{ ok: true } | { ok: false; message: string }>;

/**
 * The App. A default of every declared key, for the form's prefill when the
 * file says nothing. One table, beside the checks, because a manifest that
 * names a setting is the place a default has to be named too.
 */
const DEFAULTS: Record<string, string | number> = {
  'search.searxng_url': DEFAULT_SETTINGS.searxngUrl,
  'search.max_results': DEFAULT_SETTINGS.searchMaxResults,
  'search.timeout_s': DEFAULT_SETTINGS.searchTimeoutS,
};

/** Live checks by integration name (F.9). Run against the submitted values. */
const CHECKS: Record<string, Check> = {
  web: (values, deps) =>
    checkSearxng(
      String(values['search.searxng_url'] ?? DEFAULTS['search.searxng_url']),
      Number(values['search.timeout_s'] ?? DEFAULTS['search.timeout_s']),
      deps.fetch,
      deps.webResolve ? { resolve: deps.webResolve } : {},
    ),
};

const pathOf = (key: string): string[] => key.split('.');

const unreadable = (what: string) =>
  toolError('settings_unreadable', `${what}; fix it first — nothing was written`);

/**
 * The settings file as a comment-preserving document. A file that does not
 * parse, is not a map, or has a non-map where a declared key's parent should
 * be is never overwritten (§19.6, as 35.1.1).
 */
function readDoc(
  home: DataHome,
  specs: SettingSpec[],
): { doc: YAML.Document } | { error: string; message: string } {
  const file = home.path('config', 'turminder.yaml');
  const text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  const doc = YAML.parseDocument(text);
  if (doc.errors.length) {
    return unreadable(`config/turminder.yaml does not parse (${doc.errors[0]!.message})`);
  }
  if (doc.contents === null || doc.contents === undefined)
    doc.contents = doc.createNode({}) as YAML.YAMLMap.Parsed;
  if (!YAML.isMap(doc.contents)) {
    return unreadable('config/turminder.yaml is not a mapping of settings');
  }
  for (const spec of specs) {
    const parts = pathOf(spec.key);
    for (let i = 1; i < parts.length; i++) {
      const node = doc.getIn(parts.slice(0, i), true);
      if (node !== undefined && !YAML.isMap(node)) {
        return unreadable(
          `${parts.slice(0, i).join('.')} in config/turminder.yaml is not a mapping`,
        );
      }
    }
  }
  return { doc };
}

/** The value a key has now: the file's, else the App. A default (§19.6 step 1). */
function effectiveOf(doc: YAML.Document, key: string): string | number | undefined {
  const fromFile = doc.getIn(pathOf(key));
  return typeof fromFile === 'string' || typeof fromFile === 'number'
    ? fromFile
    : DEFAULTS[key];
}

/**
 * The keys whose submitted value differs from the effective one. A value equal
 * to the default for a key the file does not carry is no change: writing it
 * would pin the install to today's default (§19.6 step 1).
 */
function changedKeys(doc: YAML.Document, specs: SettingSpec[], submitted: Submitted): string[] {
  return specs
    .filter((s) => (submitted[s.key] ?? DEFAULTS[s.key]) !== effectiveOf(doc, s.key))
    .map((s) => s.key);
}

/** A copy of `doc` with the changed keys set to `submitted`, blank ones removed. */
function merged(doc: YAML.Document, specs: SettingSpec[], submitted: Submitted): YAML.Document {
  const next = doc.clone();
  const changed = new Set(changedKeys(doc, specs, submitted));
  for (const spec of specs) {
    if (!changed.has(spec.key)) continue;
    const parts = pathOf(spec.key);
    const value = submitted[spec.key];
    if (value === undefined) {
      next.deleteIn(parts);
      // A block this removed the last key from is noise, and `search: null`
      // would not satisfy the schema.
      for (let n = parts.length - 1; n >= 1; n--) {
        const parent = next.getIn(parts.slice(0, n), true);
        if (YAML.isMap(parent) && parent.items.length === 0) next.deleteIn(parts.slice(0, n));
      }
    } else {
      next.setIn(parts, value);
    }
  }
  return next;
}

/** The schema's verdict on a would-be file, as a sentence — or null when it passes. */
function schemaProblem(doc: YAML.Document, config: Config): string | null {
  try {
    const raw = interpolateSecrets(doc.toJS(), config.secrets, SETTINGS_FILE);
    const parsed = TurminderYamlSchema.safeParse(raw);
    if (parsed.success) return null;
    return parsed.error.issues
      .slice(0, 3)
      .map((i) => `${i.path.join('.') || 'file'}: ${i.message}`)
      .join('; ');
  } catch (e) {
    return errMessage(e);
  }
}

/** The form again, prefilled with what was just submitted (blank stays blank). */
function withValues(fields: FieldSpec[], submitted: Submitted): FieldSpec[] {
  return fields.map((f) => {
    const { value: _previous, ...rest } = f;
    const v = submitted[f.name];
    return v === undefined ? rest : { ...rest, value: v };
  });
}

/**
 * `setup.configure` (§19.6, F.9): the settings form of an always-on
 * integration. The model asks, the human types, this code merges the declared
 * keys into `config/turminder.yaml` — never the model writing YAML (§19.2).
 */
export function configureTool(deps: ConfigureDeps): ToolDefinition {
  assertDoorSeams(
    {
      ...(deps.fetch ? { fetch: deps.fetch } : {}),
      ...(deps.webResolve ? { resolve: deps.webResolve } : {}),
    },
    'setup.configure',
  );
  return {
    name: 'setup.configure',
    description:
      "Change the settings of an integration that is already on, through a form the user fills in — for example the address of the search service (web). Opens it with the current values filled in and checks the new ones before saving. Prefill what the conversation established; setup.list_integrations lists each integration's setting keys.",
    tier: 'se',
    effect: (args, result) => {
      const r = (result ?? {}) as { submitted?: unknown; error?: unknown; changed?: unknown };
      if (r.submitted === false || r.error) return null;
      if (!Array.isArray(r.changed) || r.changed.length === 0) return null;
      const name = (args as { integration?: string }).integration ?? '';
      return `configured ${name}: ${r.changed.join(', ')}`;
    },
    awaitsHuman: () => deps.config.settings.formTimeoutS,
    args: z.strictObject({
      integration: z.string().min(1),
      prefill: z
        .record(z.string(), z.union([z.string(), z.number()]))
        .optional()
        .describe('values the conversation already established, by setting key'),
    }),
    async execute(
      args: { integration: string; prefill?: Record<string, string | number> },
      ctx: ToolContext,
    ) {
      if (!ctx.conversationId) {
        return {
          error: 'no_conversation',
          message: 'the settings form renders in a chat conversation; this run has none',
        };
      }
      if (!ctx.runId) return { error: 'no_run', message: 'no run to suspend' };

      const manifest = manifestFor(args.integration);
      if (!manifest) {
        return toolError(
          'unknown_integration',
          `no integration named "${args.integration}"; configurable: ${configurable().join(', ')}.`,
          { available: configurable() },
        );
      }
      const specs = manifest.settings ?? [];
      if (!specs.length) {
        return toolError(
          'nothing_to_configure',
          `${manifest.name} has no settings to change by form.`,
        );
      }
      const unknown = Object.keys(args.prefill ?? {}).filter(
        (k) => !specs.some((s) => s.key === k),
      );
      if (unknown.length) {
        return toolError(
          'unknown_field',
          `${manifest.name} has no setting named ${unknown.join(', ')}; its settings: ${specs
            .map((s) => s.key)
            .join(', ')}.`,
          { fields: unknown },
        );
      }

      const read = readDoc(deps.home, specs);
      if ('error' in read) return read;

      // Effective values: what the file says, else the App. A default; the
      // model's prefill then outranks both (it is what the human was told).
      let fields: FieldSpec[] = specs.map((spec) => {
        const effective = args.prefill?.[spec.key] ?? effectiveOf(read.doc, spec.key);
        return { ...spec.field, ...(effective !== undefined ? { value: effective } : {}) };
      });
      const check = CHECKS[manifest.name];
      const toSubmitted = (values: FormValues): Submitted =>
        Object.fromEntries(specs.map((s) => [s.key, values[s.key]]));

      let description: string | undefined;
      let submitted: Submitted = {};
      for (let attempts = 1; ; attempts++) {
        const outcome = await deps.forms.request({
          runId: ctx.runId,
          conversationId: ctx.conversationId,
          title: `Settings for ${manifest.name}`,
          ...(description ? { description } : {}),
          fields,
          // A rejected merge keeps this form open and costs no attempt
          // (§19.3 K3): the same path as a number that is not one.
          validate: (values: FormValues) => {
            const now = readDoc(deps.home, specs);
            if ('error' in now) throw new FormRejected(now.message);
            const problem = schemaProblem(
              merged(now.doc, specs, toSubmitted(values)),
              deps.config,
            );
            if (problem) throw new FormRejected(problem);
          },
          ...(ctx.signal ? { signal: ctx.signal } : {}),
        });
        if (!outcome.submitted) return declined(outcome);
        // Answered in the instant the call was given up on: nobody is left to
        // hear what got saved, so nothing is written (§19.1).
        if (ctx.signal?.aborted) return { submitted: false, reason: 'abandoned' };

        submitted = toSubmitted(outcome.values);
        // Only a changed checked key is checked (§19.6 step 3): an untouched
        // address is not re-probed, so a timeout can be edited with the
        // service down.
        const now = readDoc(deps.home, specs);
        if ('error' in now) return now;
        const changedNow = changedKeys(now.doc, specs, submitted);
        const needsCheck =
          check !== undefined && specs.some((s) => s.check && changedNow.includes(s.key));
        if (!needsCheck) return await write(attempts);
        const verdict = await check(submitted, deps);
        if (ctx.signal?.aborted) return { submitted: false, reason: 'abandoned' };
        if (verdict.ok) return await write(attempts);
        if (attempts >= MAX_FORM_ATTEMPTS) {
          return {
            submitted: true,
            integration: manifest.name,
            committed: false,
            error: 'check_failed',
            message: verdict.message,
          };
        }
        l.info(
          { integration: manifest.name, attempt: attempts },
          're-presenting a settings form',
        );
        description = `That did not work: ${verdict.message}`;
        fields = withValues(fields, submitted);
      }

      async function write(attempts: number): Promise<Record<string, unknown>> {
        // Read again rather than trust the copy from before the human
        // answered: the file may have been edited while the form was open.
        const now = readDoc(deps.home, specs);
        if ('error' in now) return now;
        const next = merged(now.doc, specs, submitted);
        const problem = schemaProblem(next, deps.config);
        if (problem) {
          return toolError(
            'invalid_value',
            `those values do not fit config/turminder.yaml: ${problem}`,
          );
        }
        const changed = changedKeys(now.doc, specs, submitted);
        const base = {
          submitted: true,
          integration: manifest!.name,
          ...(attempts > 1 ? { attempts } : {}),
        };
        if (!changed.length) return { ...base, changed, committed: false };

        const abs = deps.home.path('config', 'turminder.yaml');
        const tmp = path.join(path.dirname(abs), `.${path.basename(abs)}.tmp-${newId()}`);
        fs.writeFileSync(tmp, next.toString({ lineWidth: 0 }), 'utf8');
        fs.renameSync(tmp, abs);
        const committed = deps.home.git.commit(`setup: configure ${manifest!.name}`, [
          SETTINGS_FILE,
        ]);
        deps.config.reload();
        l.info({ integration: manifest!.name, changed }, 'integration settings written');
        return { ...base, changed, committed };
      }
    },
  };
}

function configurable(): string[] {
  return MANIFESTS.filter((m) => m.settings?.length).map((m) => m.name);
}
