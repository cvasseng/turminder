import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { OPEN_TOOL } from '../src/tools/paged.js';
import { MANIFESTS } from '../src/tools/integrations/registry.js';
import { bootService, type ServiceHarness } from './service-harness.js';
import { write } from './helpers.js';

const root = path.join(import.meta.dirname, '..');

/**
 * §35.7 — Appendix F is checked against the tools the bundled integrations
 * register. Every credentialed integration is switched on in the harness so
 * that a dormant one (calendar, asana, print) is counted like the rest.
 */
let h: ServiceHarness;
beforeEach(async () => {
  h = await bootService({ onboarded: true, watchFiles: false, runSources: false });
  const dormant = MANIFESTS.filter((m) => m.activation !== 'none');
  write(
    path.join(h.dataDir, 'config', 'integrations.yaml'),
    'integrations:\n' + dormant.map((m) => `  ${m.name}:\n    active: true\n`).join(''),
  );
  h.app.config.secretStore.merge({
    GOOGLE_CLIENT_ID: 'id',
    GOOGLE_CLIENT_SECRET: 'sec',
    ASANA_PAT: 'pat',
  });
  h.app.config.reload();
  await h.service.reloadIntegrations();
});
afterEach(async () => {
  await h?.cleanup();
});

/** `name -> tier` from the Appendix F tables of spec.md. */
export function catalogRows(spec: string): Map<string, string> {
  const start = spec.indexOf('\n## Appendix F ');
  // The spec has no `## Appendix G` heading: G opens with its first section.
  const end = spec.search(/\n(## Appendix G |### G\.1 )/);
  expect(start).toBeGreaterThanOrEqual(0);
  expect(end).toBeGreaterThan(start);
  const rows = new Map<string, string>();
  for (const line of spec.slice(start, end).split('\n')) {
    const m = /^\| `([a-z_]+\.[a-z_]+)` \| (ro|se) \|/.exec(line);
    if (!m) continue;
    // A name listed twice would hide a disagreement behind the later row.
    expect(rows.has(m[1]!), `duplicate Appendix F row for ${m[1]}`).toBe(false);
    rows.set(m[1]!, m[2]!);
  }
  return rows;
}

describe('the catalog is checked against the spec (§35.7)', () => {
  it('every registered tool has a row, every row has a tool, and the tiers agree', () => {
    const rows = catalogRows(fs.readFileSync(path.join(root, 'spec.md'), 'utf8'));
    // `tools.open` is not a hub tool: it is the paged dispatcher's own
    // definition (F.12), read-only in effect, so it joins the registered set
    // by being that dispatcher's exported constant rather than by an allowlist.
    const registered = new Map<string, string>([[OPEN_TOOL, 'ro']]);
    for (const t of h.service.tools.handles()) registered.set(t.name, t.tier);

    const missingRow = [...registered.keys()].filter((n) => !rows.has(n)).sort();
    const missingTool = [...rows.keys()].filter((n) => !registered.has(n)).sort();
    const tierMismatch = [...registered]
      .filter(([n, tier]) => rows.has(n) && rows.get(n) !== tier)
      .map(([n, tier]) => `${n}: code ${tier}, spec ${rows.get(n)}`)
      .sort();
    expect({ missingRow, missingTool, tierMismatch }).toEqual({
      missingRow: [],
      missingTool: [],
      tierMismatch: [],
    });
  });

  it('registers every tool each manifest provides, so none drops out for want of a secret', () => {
    // `provides.tools` lists concrete names (no globs), so each is checked.
    const names = new Set(h.service.tools.handles().map((t) => t.name));
    const missing = MANIFESTS.flatMap((m) =>
      m.provides.tools.filter((t) => !names.has(t)).map((t) => `${m.name}: ${t}`),
    );
    expect(missing).toEqual([]);
  });

  it('counts the dormant integrations once they are on', () => {
    const names = h.service.tools.handles().map((t) => t.name);
    for (const probe of ['calendar.list_events', 'asana.inbox', 'print.devices'])
      expect(names).toContain(probe);
  });

  it('the parser reads a row and refuses a duplicate', () => {
    const spec =
      '\n## Appendix F x\n| `a.b` | ro | `{}` | `{}` |\n| `c.d` | se | x | y |\n\n### G.1 x\n';
    expect([...catalogRows(spec)]).toEqual([
      ['a.b', 'ro'],
      ['c.d', 'se'],
    ]);
    expect(() => catalogRows(spec.replace('`c.d`', '`a.b`'))).toThrow();
  });
});
