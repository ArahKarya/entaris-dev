// Classifies legacy journals whose source_type is NULL and, only with --apply, fills it in.
// Dry run by default: prints a summary and, with --out, writes one CSV row per journal for the
// accountant to review. --apply writes only rows still NULL and only at or above --min-confidence
// (default high); everything else stays NULL, which the cancel paths treat as "not manual".
//
// --from-csv <file> reads that CSV back after the accountant filled in its approved_type column
// and writes those types instead of the classifier's: only filled rows, only valid source types,
// only journals still NULL. Any invalid row stops the run before anything is written. Also a dry
// run unless --apply is given. --apply needs an approval of the types it writes (lib/plainApproval.ts) and
// writes them in one transaction. Run it before the plain --apply, so a reviewed row keeps the
// accountant's type rather than the classifier's. A blank approved_type is not a "keep NULL":
// the plain --apply that follows still tags the row when the classifier rated it high enough. To
// keep a journal out of the Journal menu, the accountant enters a type the menu does not cancel
// (SYSTEM_DOC, OPENING, ...).
//
// Usage (from server/, DATABASE_URL set):
//   node dist/scripts/repair/e1-journal-source-backfill.js [--out file.csv] [--min-confidence high|medium|low]
//        [--request-approval --operator-user <username> | --apply --approval <id>]
//   node dist/scripts/repair/e1-journal-source-backfill.js --from-csv reviewed.csv [--request-approval --operator-user <username> | --apply --approval <id>]
//   (or `npx tsx src/scripts/repair/e1-journal-source-backfill.ts …` from a source checkout)

import { readFileSync, writeFileSync } from 'node:fs';
import { JournalSourceType, type Prisma } from '@prisma/client';
import { prisma } from '../../lib/prisma';
import { csvCell } from '../../utils/csv';
import {
  classifyLegacyJournal,
  isNearImportBatch,
  meetsConfidence,
  recurringNarrations,
  type ClassifyConfidence,
  type ImportBatch,
  type LegacyClassification,
} from '../../services/ledger/journalSource';
import { parseReviewedSourceCsv, planReviewedRows } from '../../services/ledger/journalSourceReview';
import { requestPlainApproval, takeApprovalFlags, withPlainApproval, type PlainApproval, type PlainPlan } from './lib/plainApproval';

const PAGE = 500;
const TIMEOUT_MS = 600_000;
const CONFIDENCES: readonly ClassifyConfidence[] = ['high', 'medium', 'low'];

interface Options {
  apply: boolean;
  out: string | null;
  minConfidence: ClassifyConfidence;
  fromCsv: string | null;
}

function parseArgs(argv: readonly string[]): Options {
  const opts: Options = { apply: false, out: null, minConfidence: 'high', fromCsv: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--apply') opts.apply = true;
    else if (a === '--dry-run') opts.apply = false;
    else if (a === '--out') opts.out = argv[++i] ?? null;
    else if (a === '--from-csv') {
      opts.fromCsv = argv[++i] ?? null;
      if (!opts.fromCsv) throw new Error('--from-csv needs a file.');
    }
    else if (a === '--min-confidence') {
      const v = argv[++i] as ClassifyConfidence;
      if (!CONFIDENCES.includes(v)) throw new Error(`--min-confidence must be one of ${CONFIDENCES.join(', ')}`);
      opts.minConfidence = v;
    } else throw new Error(`Unknown argument: ${a}`);
  }
  if (argv.includes('--apply') && argv.includes('--dry-run')) throw new Error('Use either --apply or --dry-run.');
  if (opts.fromCsv && (argv.includes('--min-confidence') || opts.out)) {
    throw new Error('--from-csv applies the reviewed types only; it takes no --min-confidence or --out.');
  }
  return opts;
}

interface CsvRow {
  id: string;
  entryNumber: string;
  date: Date;
  status: string;
  isDummy: boolean;
  narration: string | null;
  c: LegacyClassification;
  applied: boolean;
}

function writeCsv(file: string, rows: readonly CsvRow[]): void {
  // approved_type stays empty: the accountant fills it in for --from-csv.
  const header = 'id,entry_number,date,status,is_dummy,narration,source_type,source_key,confidence,reason,applied,approved_type';
  const lines = rows.map((r) =>
    [r.id, r.entryNumber, r.date, r.status, r.isDummy, r.narration, r.c.type, r.c.sourceKey, r.c.confidence, r.c.reason, r.applied, '']
      .map(csvCell)
      .join(','),
  );
  writeFileSync(file, `${[header, ...lines].join('\n')}\n`, 'utf8');
  console.log(`CSV: ${file}`);
}

async function loadContext() {
  const [templates, importAudits] = await Promise.all([
    prisma.recurringTemplate.findMany({ where: { templateType: 'journal' }, select: { name: true, templateData: true } }),
    prisma.auditLog.findMany({
      where: { entityType: 'import', action: 'CREATE' },
      select: { userId: true, createdAt: true, newValues: true },
    }),
  ]);
  const batches: ImportBatch[] = importAudits
    .filter((a) => a.newValues && typeof a.newValues === 'object' && 'totalJournals' in a.newValues)
    .map((a) => ({ userId: a.userId, at: a.createdAt }));
  return { narrations: recurringNarrations(templates), batches };
}

/** Journal ids found in the recurring-execute audit rows ({ success, result: { id } }). */
async function recurringJournalIds(): Promise<Set<string>> {
  const rows = await prisma.auditLog.findMany({
    where: { entityType: 'recurring', action: 'CREATE' },
    select: { newValues: true },
  });
  const ids = new Set<string>();
  for (const r of rows) {
    const id = (r.newValues as { result?: { id?: unknown } } | null)?.result?.id;
    if (typeof id === 'string') ids.add(id);
  }
  return ids;
}

async function classifyPage(
  ids: string[],
  ctx: Awaited<ReturnType<typeof loadContext>>,
  recurringIds: Set<string>,
) {
  const [journals, cashRows, guarantees, settlements, manualAudits] = await Promise.all([
    prisma.journalEntry.findMany({
      where: { id: { in: ids } },
      select: {
        id: true, entryNumber: true, date: true, status: true, narration: true, isDummy: true,
        fiscalYearId: true, createdAt: true, createdBy: true,
        payment: { select: { id: true } },
        stockMovement: { select: { referenceType: true } },
        depositApplication: { select: { id: true } },
        customerDepositApplication: { select: { id: true } },
        gaVehicleServiceLog: { select: { id: true } },
        gaVehicleTax: { select: { id: true } },
        gaMaterialRequest: { select: { id: true } },
        paymentRequest: { select: { id: true } },
        paymentRequestJournal: { select: { id: true } },
        _count: { select: { depreciationEntries: true, cogsBackfillSettlements: true } },
      },
    }),
    prisma.cashBookDraftRow.findMany({ where: { journalEntryId: { in: ids } }, select: { journalEntryId: true } }),
    prisma.projectGuarantee.findMany({ where: { journalEntryId: { in: ids } }, select: { journalEntryId: true } }),
    prisma.projectGuaranteeSettlement.findMany({ where: { journalEntryId: { in: ids } }, select: { journalEntryId: true } }),
    prisma.auditLog.findMany({
      where: { entityType: 'journals', action: 'CREATE', entityId: { in: ids } },
      select: { entityId: true },
    }),
  ]);
  const cashBook = new Set(cashRows.map((r) => r.journalEntryId));
  const guaranteeLinked = new Set([...guarantees, ...settlements].map((r) => r.journalEntryId));
  const manual = new Set(manualAudits.map((a) => a.entityId));

  return journals.map((j) => {
    const openingStock = j.stockMovement?.referenceType === 'OpeningBalance';
    const hasDocumentLink = Boolean(
      j.payment || (j.stockMovement && !openingStock) || j.depositApplication || j.customerDepositApplication ||
      j.gaVehicleServiceLog || j.gaVehicleTax || j.gaMaterialRequest || j.paymentRequest ||
      j.paymentRequestJournal || j._count.cogsBackfillSettlements > 0 || guaranteeLinked.has(j.id),
    );
    const c = classifyLegacyJournal({
      entryNumber: j.entryNumber,
      narration: j.narration,
      fiscalYearId: j.fiscalYearId,
      createdAt: j.createdAt,
      depreciationEntryCount: j._count.depreciationEntries,
      inCashBookDraft: cashBook.has(j.id),
      openingStockMovement: openingStock,
      hasDocumentLink,
      manualAudit: manual.has(j.id),
      recurringAudit: recurringIds.has(j.id),
      matchesRecurringTemplate: j.narration !== null && ctx.narrations.has(j.narration),
      nearImportBatch: isNearImportBatch(j.createdAt, j.createdBy, ctx.batches),
    });
    return { j, c };
  });
}

/** One journal and the type it gets. */
interface SourceWrite {
  id: string;
  type: JournalSourceType;
  sourceKey: string | null;
}

/** What an approval stands for; --from-csv and the classifier are approved apart. */
const toWrite = (rows: readonly SourceWrite[], mode: 'from-csv' | 'classifier'): PlainPlan<SourceWrite> => ({
  script: 'e1-journal-source-backfill', options: { mode }, rows, show: (r) => ({ key: r.id, action: r.type, detail: r.sourceKey ?? undefined }),
});

/** Writes the types of the rows that are still NULL; a writer or an earlier run may have tagged one meanwhile. Returns the ids written. */
async function writeSources(tx: Prisma.TransactionClient, rows: readonly SourceWrite[]): Promise<Set<string>> {
  const written: string[] = [];
  for (const { id, type, sourceKey } of rows) {
    const { count } = await tx.journalEntry.updateMany({ where: { id, sourceType: null }, data: { sourceType: type, ...(sourceKey ? { sourceKey } : {}) } });
    if (count === 1) written.push(id);
  }
  return new Set(written);
}

/** --from-csv: writes the accountant's reviewed types to journals that are still NULL. */
async function applyReviewedCsv(file: string, apply: boolean, approval: PlainApproval): Promise<void> {
  const parsed = parseReviewedSourceCsv(readFileSync(file, 'utf8'));
  if (parsed.errors.length > 0) {
    console.error(`${file}: ${parsed.errors.length} error(s); nothing written.`);
    for (const e of parsed.errors) console.error(`  ${e}`);
    process.exitCode = 1;
    return;
  }

  const journals = await prisma.journalEntry.findMany({
    where: { id: { in: parsed.rows.map((r) => r.id) } },
    select: { id: true, sourceType: true, fiscalYearId: true },
  });
  const plan = planReviewedRows(parsed.rows, new Map(journals.map((j) => [j.id, j.sourceType])));
  const fiscalYearOf = new Map(journals.map((j) => [j.id, j.fiscalYearId]));

  const counts = new Map<string, number>();
  for (const row of plan.apply) counts.set(row.type, (counts.get(row.type) ?? 0) + 1);
  // Same key the classifier gives a closing journal; other types carry none.
  const rows = plan.apply.map((row): SourceWrite => ({
    id: row.id, type: row.type, sourceKey: row.type === JournalSourceType.FY_CLOSE ? `FY_CLOSE:${fiscalYearOf.get(row.id)}` : null,
  }));
  const written = apply ? await withPlainApproval(approval, toWrite(rows, 'from-csv'), (tx) => writeSources(tx, rows), TIMEOUT_MS) : null;

  console.log(`${apply ? 'APPLY' : 'DRY RUN'} --from-csv ${file}`);
  console.log(`  reviewed rows: ${parsed.rows.length} (blank approved_type, not written here: ${parsed.blank}; a plain --apply still tags the high-confidence ones)`);
  console.log(`  ${apply ? 'to write' : 'would write'}: ${plan.apply.length}`);
  for (const [type, n] of [...counts.entries()].sort()) console.log(`    ${type}: ${n}`);
  console.log(`  already tagged, skipped: ${plan.alreadyTagged.length}`);
  for (const r of plan.alreadyTagged) console.log(`    line ${r.line} ${r.id}: is ${r.current}, reviewed ${r.type}`);
  console.log(`  not found, skipped: ${plan.notFound.length}`);
  for (const r of plan.notFound) console.log(`    line ${r.line} ${r.id}`);
  if (!written) {
    await requestPlainApproval(approval, toWrite(rows, 'from-csv'));
    return;
  }
  const raced = rows.length - written.size;
  console.log(`Applied: ${written.size}${raced > 0 ? ` (${raced} tagged meanwhile, skipped)` : ''}`);
}

async function main() {
  const { argv, approval } = takeApprovalFlags(process.argv.slice(2));
  const opts = parseArgs(argv);
  if (opts.fromCsv) {
    await applyReviewedCsv(opts.fromCsv, opts.apply, approval);
    return;
  }
  const ctx = await loadContext();
  const recurringIds = await recurringJournalIds();
  const rows: Omit<CsvRow, 'applied'>[] = [];
  const counts = new Map<string, number>();
  let cursor: string | undefined;

  for (;;) {
    const page = await prisma.journalEntry.findMany({
      // Keyset on id, not a Prisma cursor: rows applied in the previous page no longer match the filter.
      where: { sourceType: null, ...(cursor ? { id: { gt: cursor } } : {}) },
      select: { id: true },
      orderBy: { id: 'asc' },
      take: PAGE,
    });
    if (page.length === 0) break;
    cursor = page[page.length - 1]!.id;

    for (const { j, c } of await classifyPage(page.map((p) => p.id), ctx, recurringIds)) {
      const key = `${c.type}/${c.confidence}`;
      counts.set(key, (counts.get(key) ?? 0) + 1);
      rows.push({ id: j.id, entryNumber: j.entryNumber, date: j.date, status: j.status, isDummy: j.isDummy, narration: j.narration, c });
    }
  }

  const writes = rows.filter((r) => meetsConfidence(r.c.confidence, opts.minConfidence))
    .map((r): SourceWrite => ({ id: r.id, type: r.c.type, sourceKey: r.c.sourceKey ?? null }));
  // Written before any change, so an unwritable path stops the run before the commit.
  if (opts.out) writeCsv(opts.out, rows.map((r) => ({ ...r, applied: false })));
  const applied = opts.apply
    ? await withPlainApproval(approval, toWrite(writes, 'classifier'), (tx) => writeSources(tx, writes), TIMEOUT_MS)
    : new Set<string>();
  if (opts.out && opts.apply) writeCsv(opts.out, rows.map((r) => ({ ...r, applied: applied.has(r.id) })));
  console.log(`${opts.apply ? 'APPLY' : 'DRY RUN'}: ${rows.length} journal(s) with NULL source_type`);
  for (const [key, n] of [...counts.entries()].sort()) console.log(`  ${key}: ${n}`);
  if (opts.apply) console.log(`Applied: ${applied.size} (min confidence ${opts.minConfidence})`);
  else await requestPlainApproval(approval, toWrite(writes, 'classifier'));
}

main()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
