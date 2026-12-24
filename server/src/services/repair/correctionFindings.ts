// Whether the finding a correction names is still there (plan step 11, PR-11.G1). `finding` is
// `<source>:<key>` as repairCorrections.ts writes it, or `<audit>:<section>:<key>` as the accountant copies it
// from an audit CSV, where the key is its `key` or `document` column. Only sources that answer per key are
// asked, with the finders their own reports use; the correction of any other is posted without this check.
import { runSalesPaymentAudit, SALES_PAYMENT_AUDIT_SECTION_IDS } from '../audit/salesPaymentAudit';
import { findAleJournalMismatches } from '../ledger/aleSyncCheck';
import { planPartyOpeningAudit } from '../ledger/partyOpeningAudit';
import { runPurchaseAudit, PURCHASE_AUDIT_SECTION_IDS } from '../purchasing/purchaseAudit';
import type { Tx } from './repairPlan';

/** 'gone': the source no longer reports it, so posting would correct it a second time. */
export type FindingState = 'open' | 'gone' | 'unchecked';

interface Section {
  unavailable: readonly string[] | null;
  failed?: string | null;
  rows: readonly { key: string; document: string }[];
}

/** The keys the source reports now; null when it cannot say. */
type Finder = (tx: Tx, keys: readonly string[]) => Promise<readonly string[] | null>;

const auditFinder = (run: (tx: Tx) => Promise<readonly Section[]>): Finder => async (tx) => {
  const [section] = await run(tx);
  return !section || section.unavailable || section.failed ? null : section.rows.flatMap((r) => [r.key, r.document]);
};

const JOURNAL_KEY = 'JE-';
const staleJournals: Finder = async (tx, keys) => {
  const journalIds = keys.filter((k) => k.startsWith(JOURNAL_KEY)).map((k) => k.slice(JOURNAL_KEY.length));
  if (journalIds.length === 0) return [];
  return (await findAleJournalMismatches(tx, { journalIds })).rows.map((r) => `${JOURNAL_KEY}${r.journalId}`);
};

const FINDERS: ReadonlyMap<string, Finder> = new Map<string, Finder>([
  ...SALES_PAYMENT_AUDIT_SECTION_IDS.map((id) => [`8.0a:${id}`, auditFinder((tx) => runSalesPaymentAudit(tx, { only: [id] }))] as const),
  ...PURCHASE_AUDIT_SECTION_IDS.map((id) => [`7.0:${id}`, auditFinder((tx) => runPurchaseAudit(tx, { only: [id] }))] as const),
  ['e11-ale-stale-void', staleJournals],
  ['e11-ale-resync', staleJournals],
  ['e2-party-opening-audit', async (tx, keys) => (await planPartyOpeningAudit(tx, keys)).filter((r) => r.verdict.cls !== 'match').map((r) => r.figures.partyId)],
]);

/** The finding without the way out a script adds in brackets. */
const bare = (finding: string): string => finding.replace(/ \(.*\)$/s, '').trim().replace(/\s*:\s*/g, ':');

/** What two corrections of the same finding share; null for free text ('memo of the accountant'), which names none. */
export function findingId(finding: string): string | null {
  const text = bare(finding);
  return /^[^\s:]+:[^:]/.test(text) ? text : null;
}

/** Source and key of a finding; null when no finder knows the source. */
function parseFinding(finding: string): { source: string; key: string } | null {
  const text = bare(finding);
  const source = [...FINDERS.keys()].find((s) => text.startsWith(`${s}:`));
  return source === undefined ? null : { source, key: text.slice(source.length + 1).trim() };
}

/** finding -> its state now. Each source is asked once. */
export async function findingStates(tx: Tx, findings: readonly string[]): Promise<ReadonlyMap<string, FindingState>> {
  const parsed = [...new Set(findings)].map((finding) => ({ finding, at: parseFinding(finding) }));
  const reported = new Map<string, ReadonlySet<string> | null>();
  for (const [source, find] of FINDERS) {
    const keys = parsed.flatMap(({ at }) => (at?.source === source ? [at.key] : []));
    if (keys.length === 0) continue;
    const open = await find(tx, keys);
    reported.set(source, open && new Set(open));
  }
  return new Map(parsed.map(({ finding, at }): [string, FindingState] => {
    const open = at && reported.get(at.source);
    return [finding, !at || !open ? 'unchecked' : open.has(at.key) ? 'open' : 'gone'];
  }));
}
