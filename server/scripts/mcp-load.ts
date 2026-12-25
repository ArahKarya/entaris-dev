/**
 * Small load check of /mcp together with screen traffic (plan step 13 PR-13.E2, fixture year 2618). Local only:
 *
 *   set -a && . ./.env && set +a && npm run mcp:load        (LOAD_AGENTS=4 LOAD_STEPS=20 LOAD_SCREENS=3)
 *
 * It copies the local database into a scratch one next to it, serves the real routes in this process on a
 * local port, and drops the copy at the end, also after Ctrl-C or SIGTERM. Agents at level Langsung post
 * journals and receipts of one item, each receipt sent twice at once with one key, while people read and
 * write through /api. It prints how long the screen takes without and with the agents, and exits 1 when
 * something was refused, recorded twice or does not add up. The times are those of this laptop, not of an
 * installation.
 */
import { execFileSync } from 'node:child_process';
import { hasPgTools, psql, scratchDatabase } from '../src/__tests__/helpers/scratchDatabase';
import type { McpAnswer, McpHarness, McpToken, Person } from '../src/__tests__/helpers/mcpHarness';
import type { Tx } from '../src/__tests__/helpers/routeHarness';

const YEAR = 2618;
const DAY = `${YEAR}-03-10`;
const QTY = 10;
const number = (name: string, fallback: number, max: number): number => {
  const value = Number(process.env[name] ?? fallback);
  if (!Number.isInteger(value) || value < 1 || value > max) throw new Error(`${name} must be a whole number from 1 to ${max}`);
  return value;
};
const AGENTS = number('LOAD_AGENTS', 4, 20);
const STEPS = number('LOAD_STEPS', 20, 200);
const SCREENS = number('LOAD_SCREENS', 3, 20);

/** Milliseconds per kind of request. */
type Times = Map<string, number[]>;
async function timed<T>(times: Times, kind: string, work: () => Promise<T>): Promise<T> {
  const start = performance.now();
  try {
    return await work();
  } finally {
    times.set(kind, [...(times.get(kind) ?? []), performance.now() - start]);
  }
}
function report(title: string, times: Times): void {
  console.log(`\n${title}`);
  for (const [kind, values] of [...times].sort()) {
    const sorted = [...values].sort((a, b) => a - b);
    const at = (share: number) => Math.round(sorted[Math.min(sorted.length - 1, Math.floor(share * sorted.length))]);
    console.log(`  ${kind.padEnd(28)} ${String(sorted.length).padStart(5)} x   p50 ${String(at(0.5)).padStart(5)} ms   p95 ${String(at(0.95)).padStart(5)} ms   max ${String(at(1)).padStart(5)} ms`);
  }
}

interface World { mcp: McpHarness; agents: { person: Person; token: McpToken }[]; clerk: Person; supplier: string; warehouse: string; item: string; accounts: [string, string] }

const problems: string[] = [];
const expectOk = (what: string, ok: boolean, body: unknown): void => { if (!ok) problems.push(`${what}: ${JSON.stringify(body).slice(0, 300)}`); };

/** The second of two calls with one key gets the answer of the first, or is told that the first still runs. */
const isRepeatOf = (first: McpAnswer | undefined, { body }: McpAnswer): boolean => (body.ok === true
  ? body.replayed === true && !!first && body.data?.id === first.body.data?.id
  : /idempotencyKey ini (sedang diproses|masih berjalan)/.test(body.error ?? ''));

async function agentWork(w: World, times: Times, { person, token }: World['agents'][number], agent: number): Promise<void> {
  const as = { uid: person.userId, ch: 'cli' as const };
  const call = async (tool: string, args: Record<string, unknown> = {}) => {
    const answer = await timed(times, `agen: ${tool}`, () => w.mcp.call(token, tool, args, as));
    expectOk(tool, !answer.isError, answer.body);
    return answer;
  };
  for (let step = 0; step < STEPS; step += 1) {
    const key = `beban-${agent}-${step}`;
    await call('cari_tool', { query: 'terima barang dari supplier' });
    await call('je_create', { date: DAY, narration: key, idempotencyKey: `${key}-j`, items: [{ accountId: w.accounts[0], debit: 1_000, credit: 0 }, { accountId: w.accounts[1], debit: 0, credit: 1_000 }] });
    const receipt = {
      date: DAY, partyId: w.supplier, idempotencyKey: `${key}-t`,
      items: [{ inventoryItemId: w.item, warehouseId: w.warehouse, itemName: 'Beban', quantity: QTY, unit: 'Kg', lockedUnitCost: 5_000 }],
    };
    const twice = await Promise.all([0, 1].map(() => timed(times, 'agen: gr_create', () => w.mcp.call(token, 'gr_create', receipt, as))));
    const first = twice.find((a) => a.body.ok === true && !a.body.replayed);
    const second = twice.find((a) => a !== first)!;
    expectOk('gr_create', !!first, twice.map((a) => a.body));
    expectOk('gr_create, second of one key', isRepeatOf(first, second), second.body);
    await call('rpt_profit_loss', { startDate: `${YEAR}-01-01`, endDate: DAY });
  }
}

const SCREEN = ['/journals?page=1&limit=20', '/coa', '/inventory/items?page=1&limit=50', '/dashboard/stock-alerts', '/reports/balance-sheet?date=' + DAY, '/goods-receipts?page=1&limit=20'];
/** People on the screen: rounds of the usual pages and one new party, until `done`. */
async function screenWork(w: World, times: Times, screen: number, done: () => boolean): Promise<number> {
  let made = 0;
  for (; !done(); made += 1) {
    for (const path of SCREEN) {
      const res = await timed(times, `layar: ${path.split('?')[0]}`, () => w.mcp.api(w.clerk, 'GET', path));
      expectOk(`GET ${path}`, res.status === 200, res.body);
    }
    const res = await timed(times, 'layar: POST /parties', () => w.mcp.api(w.clerk, 'POST', '/parties', { name: `Beban ${screen}-${made}`, partyType: 'Customer' }));
    expectOk('POST /parties', res.status === 201, res.body);
  }
  return made;
}

/** What the database holds against what was sent. */
function check(url: string, w: World, parties: number): void {
  const sent = AGENTS * STEPS;
  const year = `BETWEEN '${YEAR}-01-01' AND '${YEAR}-12-31'`;
  const facts: [what: string, sql: string, expected: number][] = [
    ['journals of agents', `SELECT count(*) FROM journal_entries WHERE narration LIKE 'beban-%' AND date ${year}`, sent],
    ['receipts, one per key', `SELECT count(*) FROM goods_receipts WHERE party_id = '${w.supplier}'`, sent],
    ['stock of the item', `SELECT current_stock::numeric::int FROM inventory_items WHERE id = '${w.item}'`, sent * QTY],
    ['stock value of the item', `SELECT stock_value::int FROM inventory_items WHERE id = '${w.item}'`, sent * QTY * 5_000],
    ['parties from the screen', `SELECT count(*) FROM parties WHERE name LIKE 'Beban %'`, parties],
    ['unbalanced journals', `SELECT count(*) FROM (SELECT 1 FROM journal_entries e JOIN journal_entry_accounts i ON i.journal_entry_id = e.id WHERE e.date ${year} GROUP BY e.id HAVING SUM(i.debit) <> SUM(i.credit)) x`, 0],
    ['calls without an outcome', `SELECT count(*) FROM mcp_call_logs WHERE decision IN ('inflight', 'uncertain')`, 0],
    ['requests of AIRA', `SELECT count(*) FROM approval_requests WHERE requested_by IN (${w.agents.map((a) => `'${a.person.userId}'`).join(',')})`, 0],
    ['switches', 'SELECT count(*) FROM aira_switches', 0],
  ];
  console.log('\nchecks');
  for (const [what, sql, expected] of facts) {
    const found = Number(psql(url, sql));
    console.log(`  ${what.padEnd(28)} ${found}`);
    if (found !== expected) problems.push(`${what}: ${found}, expected ${expected}`);
  }
}

/** The fixture is committed: it lives and dies with the scratch database. */
async function prepare(db: Tx, mcp: McpHarness): Promise<World> {
  const h = await import('../src/__tests__/helpers/mcpHarness');
  const { createPurchaseFlowWorld } = await import('../src/__tests__/helpers/purchaseFlowFixture');
  await h.resetAira(db);
  await db.mcpCallLog.deleteMany();
  // A copied bot token would send real messages.
  await db.telegramConfig.deleteMany();
  const flow = await createPurchaseFlowWorld(db, YEAR);
  const agents: World['agents'] = [];
  for (let i = 0; i < AGENTS; i += 1) {
    const person = await (i % 2 ? h.airaAccountant(db, 'direct') : h.airaAdmin(db, 'direct'));
    agents.push({ person, token: await h.mcpToken(person) });
  }
  return {
    mcp, agents, clerk: await h.airaAccountant(db, 'read'), supplier: flow.supplierA.id, warehouse: flow.warehouse.id, item: flow.item.id,
    accounts: [flow.accounts.ppv.id, flow.accounts.cogs.id],
  };
}

async function run(url: string): Promise<void> {
  // Everything below reads the database from the environment when it is loaded.
  process.env.DATABASE_URL = url;
  process.env.LOG_LEVEL = 'silent';
  const { prisma } = await import('../src/lib/prisma');
  const { McpHarness: Harness } = await import('../src/__tests__/helpers/mcpHarness');
  const { apiMountsOfIndex } = await import('../src/__tests__/helpers/apiMounts');
  const mcp = await new Harness(await apiMountsOfIndex()).start();
  try {
    const w = await prepare(prisma as unknown as Tx, mcp);
    const screens = (times: Times, first: number, done: () => boolean) => Promise.all(Array.from({ length: SCREENS }, (_, i) => screenWork(w, times, first + i, done)));
    const [alone, together, agentTimes]: Times[] = [new Map(), new Map(), new Map()];
    const until = Date.now() + 5_000;
    const quiet = await screens(alone, 0, () => Date.now() > until);
    let working = true;
    const busy = screens(together, SCREENS, () => !working);
    await Promise.all(w.agents.map((a, i) => agentWork(w, agentTimes, a, i))).finally(() => { working = false; });
    const parties = [...quiet, ...await busy].reduce((sum, n) => sum + n, 0);
    report(`${SCREENS} screens alone`, alone);
    report(`${SCREENS} screens with ${AGENTS} agents`, together);
    report(`${AGENTS} agents x ${STEPS} rounds`, agentTimes);
    check(url, w, parties);
  } finally {
    await mcp.stop();
    await prisma.$disconnect();
  }
}

async function main(): Promise<void> {
  const source = process.env.DATABASE_URL ?? '';
  if (!source || !['localhost', '127.0.0.1', '::1', '[::1]'].includes(new URL(source).hostname)) throw new Error('DATABASE_URL must point at a database on this machine');
  if (!hasPgTools) throw new Error('psql and pg_dump 16+ are needed');
  const scratch = scratchDatabase('entaris_beban');
  // Without these a signal ends the process before `finally`, and the copy with all its data stays.
  for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143], ['SIGHUP', 129]] as const) {
    process.on(signal, () => {
      try {
        scratch.drop();
      } catch (err) {
        console.error(`could not drop ${scratch.name}: ${err instanceof Error ? err.message : err}`);
      }
      process.exit(code);
    });
  }
  console.log(`scratch database ${scratch.name} (drop it by hand if this run is killed)`);
  scratch.create();
  try {
    const dump = execFileSync('pg_dump', ['--no-owner', '--no-privileges', source.replace(/\?.*$/, '')], { maxBuffer: 1024 ** 3 });
    execFileSync('psql', [scratch.url.replace(/\?.*$/, ''), '-X', '-q', '-v', 'ON_ERROR_STOP=1'], { input: dump, stdio: ['pipe', 'ignore', 'inherit'] });
    await run(scratch.url);
  } finally {
    scratch.drop();
  }
  for (const line of [...new Set(problems)].slice(0, 20)) console.error(`PROBLEM ${line}`);
  console.log(problems.length ? `\n${problems.length} problems` : '\nno problems');
  process.exit(problems.length ? 1 : 0);
}

main().catch((err) => { console.error(err instanceof Error ? err.message : err); process.exit(1); });
