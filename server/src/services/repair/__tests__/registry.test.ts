import { describe, expect, it } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { DELIVERY_COST_TRANSITION_SCRIPT, INVENTORY_ALIGN_SCRIPT, REPAIR_REGISTRY, RUNBOOK_STAGES, registryEntry } from '../registry';

const SRC = path.resolve(__dirname, '../../..');
const SCRIPTS = path.join(SRC, 'scripts/repair');

/** Step-11 scripts without --apply (11.0a, 11.0b); a branch without them is fine. */
const READ_ONLY = ['e11-legacy-audit', 'e11-closed-year-compare', 'e11-legacy-inventory-audit'];
/** Marks of a script on the run framework, which gives it --apply and --undo. */
const FRAMEWORK = /\b(repairMain|runRepairCli|withRepairBatch)\b/;

const scripts = readdirSync(SCRIPTS).filter((f) => /^e1[12]-.*\.ts$/.test(f) && !f.endsWith('.test.ts')).map((f) => f.slice(0, -3));

/** Every .ts file under src outside the tests and scripts/repair. */
function appFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) return e.name === '__tests__' || p === SCRIPTS ? [] : appFiles(p);
    return p.endsWith('.ts') && !p.endsWith('.test.ts') ? [p] : [];
  });
}

describe('registry of the step-11 repair scripts', () => {
  it('lists every script that can write', () => {
    // An entry may be on a branch without its file; a file without its entry could not be undone safely.
    const missing = scripts.filter((name) => !READ_ONLY.includes(name) && !registryEntry(name));
    expect(missing, 'add these to services/repair/registry.ts').toEqual([]);
  });

  it('the scripts exempt as read-only do not use the run framework and are not listed', () => {
    const writing = scripts.filter((name) => READ_ONLY.includes(name) && FRAMEWORK.test(readFileSync(path.join(SCRIPTS, `${name}.ts`), 'utf8')));
    expect(writing).toEqual([]);
    expect(READ_ONLY.filter((name) => registryEntry(name))).toEqual([]);
  });

  it('each entry is complete, in runbook order, one per script and per place in the runbook', () => {
    expect(new Set(REPAIR_REGISTRY.map((e) => e.script)).size).toBe(REPAIR_REGISTRY.length);
    const places = REPAIR_REGISTRY.flatMap((e) => e.runbook.map((r) => `${r.stage}.${r.order}`));
    expect(new Set(places).size).toBe(places.length);
    const rank = (e: (typeof REPAIR_REGISTRY)[number]) => RUNBOOK_STAGES.indexOf(e.runbook[0].stage) * 100 + e.runbook[0].order;
    expect(REPAIR_REGISTRY.map((e) => e.script)).toEqual([...REPAIR_REGISTRY].sort((a, b) => rank(a) - rank(b)).map((e) => e.script));
    for (const e of REPAIR_REGISTRY) {
      expect(e.script).toMatch(/^[a-z0-9-]+$/);
      expect(e.runbook.length, e.script).toBeGreaterThan(0);
      expect(e.detection.length, e.script).toBeGreaterThan(0);
      expect([...e.lockSteps], e.script).toEqual([...new Set(e.lockSteps)].sort());
      expect(e.decisionKey ?? '', e.script).not.toMatch(/[:\s]/);
    }
  });

  it.each(['e11-ale-stale-void', 'e11-cogs-queue-legacy', 'e11-delivery-order-split', 'e11-cancelled-pi-revisions', 'e12-delivery-cost-transition'])('%s, once listed, cannot be undone beneath a later alignment', (name) => {
    expect(registryEntry(name)?.undoBlockedBy ?? [INVENTORY_ALIGN_SCRIPT]).toContain(INVENTORY_ALIGN_SCRIPT);
  });

  it.each(['e11-cogs-queue-legacy', 'e11-delivery-order-split'])('%s cannot be undone beneath a later transition of the note costs', (name) => {
    expect(registryEntry(name)?.undoBlockedBy).toContain(DELIVERY_COST_TRANSITION_SCRIPT);
  });

  it('nothing in the application imports a repair script or runs a repair', () => {
    const importing = appFiles(SRC).filter((file) => {
      const source = readFileSync(file, 'utf8');
      const own = file.startsWith(path.join(SRC, 'services/repair'));
      return /(?:from|import|require)\s*\(?\s*['"][^'"]*scripts\/repair\//.test(source) || (!own && /\b(withRepairBatch|undoRun|closeRun)\b/.test(source));
    });
    expect(importing.map((f) => path.relative(SRC, f))).toEqual([]);
  });
});
