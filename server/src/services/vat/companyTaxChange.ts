// What a change of the company's VAT status may touch: no day with posted output VAT or credited input VAT
// becomes Non PKP, and no day in a closed year or locked period changes its status.
import type { Prisma } from '@prisma/client';
import { addDays, startOfBusinessDay } from '../../utils/businessDate';
import { BusinessError } from '../../utils/errors';
import { businessDay, holdFiscalYear, readLockDate } from '../../utils/periodGuard';
import { regimeOf, type VatRegime, type VatSettings } from './regime';

type Tx = Prisma.TransactionClient;
type StatusDays = Pick<VatSettings, 'taxStatus' | 'pkpSince' | 'pkpUntil'>;

/** Error code (400): documents with output VAT or credited input VAT would lie on a Non PKP day. */
export const COMPANY_VAT_DOCUMENTS_EXIST = 'COMPANY_VAT_DOCUMENTS_EXIST';
/** Error code (400): the change reaches a closed year or a locked period. */
export const COMPANY_TAX_PERIOD_CLOSED = 'COMPANY_TAX_PERIOD_CLOSED';
/** Error code (400): deliveries were accrued in the months the new start date leaves out. */
export const COMPANY_ACCRUALS_EXIST = 'COMPANY_ACCRUALS_EXIST';

/** Days `from` up to but not including `to`; null = open end. */
export interface DaySpan {
  from: string | null;
  to: string | null;
}

export interface RegimeChange extends DaySpan {
  before: VatRegime;
  after: VatRegime;
}

const LISTED = 10;
const BEFORE_ALL = '0001-01-01';

/**
 * Waits for the running postings and keeps new ones out until this transaction ends: each holds its fiscal
 * year and the period lock row FOR SHARE, and reads the VAT settings after that. Years first, as they do. A
 * year that is being closed answers PERIOD_BUSY. Two saves of the settings wait for each other here too.
 */
export async function holdPostings(tx: Tx): Promise<void> {
  const years = await tx.fiscalYear.findMany({ select: { id: true }, orderBy: { startDate: 'asc' } });
  for (const { id } of years) await holdFiscalYear(tx, id, 'dokumen');
  await tx.$executeRaw`INSERT INTO period_lock (id) VALUES (1) ON CONFLICT (id) DO NOTHING`;
  await tx.$queryRaw`SELECT id FROM period_lock WHERE id = 1 FOR UPDATE`;
}

/** The spans of days whose regime differs between two settings. */
export function regimeChanges(before: StatusDays, after: StatusDays): RegimeChange[] {
  const edges = [before, after].flatMap((s) => [s.pkpSince, s.pkpUntil && addDays(s.pkpUntil, 1)]).filter((d): d is string => !!d);
  const starts = [null, ...[...new Set(edges)].sort()];
  return starts
    .map((from, i) => ({ from, to: starts[i + 1] ?? null, before: regimeOf(before, from ?? BEFORE_ALL), after: regimeOf(after, from ?? BEFORE_ALL) }))
    .filter((span) => span.before !== span.after);
}

const within = ({ from, to }: DaySpan) => ({ ...(from && { gte: startOfBusinessDay(from) }), ...(to && { lt: startOfBusinessDay(to) }) });

/** Numbers of documents with output VAT in the span: Invoices by the day of the Surat Jalan they bill, goods given away, deliveries accrued. */
async function outputVatDocuments(tx: Tx, span: DaySpan): Promise<string[]> {
  const date = within(span);
  const taxed = { taxPct: { gt: 0 }, amount: { gt: 0 } };
  const [invoices, notes] = await Promise.all([
    tx.salesInvoice.findMany({
      where: {
        status: { notIn: ['Draft', 'Cancelled'] },
        OR: [
          { date, items: { some: { ...taxed, deliveryOrderItemId: null } } },
          { items: { some: { ...taxed, deliveryOrderItem: { deliveryOrder: { date } } } } },
        ],
      },
      select: { invoiceNumber: true }, orderBy: [{ date: 'asc' }, { invoiceNumber: 'asc' }],
    }),
    tx.deliveryOrder.findMany({
      where: {
        date, status: { not: 'Cancelled' },
        OR: [{ items: { some: { vatAmount: { gt: 0 } } } }, { accruals: { some: { status: 'Active', vat: { gt: 0 } } } }],
      },
      select: { doNumber: true }, orderBy: [{ date: 'asc' }, { doNumber: 'asc' }],
    }),
  ]);
  return [...invoices.map((i) => i.invoiceNumber), ...notes.map((n) => n.doNumber)];
}

/** Numbers of Purchase Invoices and assets in the span whose VAT was credited; on a Non PKP day it belongs in the cost. */
async function creditedVatDocuments(tx: Tx, span: DaySpan): Promise<string[]> {
  const day = within(span);
  const vatCredited = { gt: 0 };
  const [invoices, assets] = await Promise.all([
    tx.purchaseInvoice.findMany({
      where: { date: day, status: { notIn: ['Draft', 'Cancelled'] }, items: { some: { vatCredited } } },
      select: { invoiceNumber: true }, orderBy: [{ date: 'asc' }, { invoiceNumber: 'asc' }],
    }),
    tx.fixedAsset.findMany({
      where: { acquisitionDate: day, status: { not: 'Cancelled' }, vatCredited },
      select: { assetNumber: true }, orderBy: [{ acquisitionDate: 'asc' }, { assetNumber: 'asc' }],
    }),
  ]);
  return [...invoices.map((i) => i.invoiceNumber), ...assets.map((a) => a.assetNumber)];
}

/** Throws when a day of the span lies in a closed year or on or before the lock date. */
async function assertSpanOpen(tx: Tx, span: DaySpan): Promise<void> {
  const lockDate = await readLockDate(tx);
  if (lockDate !== null && (span.from ?? BEFORE_ALL) <= lockDate) {
    throw new BusinessError(`Perubahan ini mengenai hari sampai ${lockDate} yang sudah dikunci. Pilih tanggal sesudahnya, atau minta pemegang hak Kunci Periode memundurkan kunci.`, COMPANY_TAX_PERIOD_CLOSED);
  }
  const years = await tx.fiscalYear.findMany({ where: { isClosed: true }, select: { name: true, startDate: true, endDate: true }, orderBy: { startDate: 'asc' } });
  const closed = years.find((y) => (span.from ?? BEFORE_ALL) <= businessDay(y.endDate) && (span.to === null || businessDay(y.startDate) < span.to));
  if (closed) throw new BusinessError(`Perubahan ini mengenai tahun buku ${closed.name} yang sudah ditutup. Pilih tanggal sesudahnya.`, COMPANY_TAX_PERIOD_CLOSED);
}

/**
 * The first answer (from UNSET) changes no posting, so closed years do not stop it. Documents with output
 * or credited VAT do: they show the company was PKP on those days.
 */
export async function assertRegimeChange(tx: Tx, before: StatusDays, after: StatusDays): Promise<void> {
  const changes = regimeChanges(before, after);
  for (const span of changes.filter((c) => c.before !== 'UNSET')) await assertSpanOpen(tx, span);
  const documents: string[] = [];
  for (const span of changes.filter((c) => c.after === 'NON_PKP')) {
    documents.push(...await outputVatDocuments(tx, span), ...await creditedVatDocuments(tx, span));
  }
  if (documents.length === 0) return;
  const listed = documents.slice(0, LISTED).join(', ');
  throw new BusinessError(
    `Ada ${documents.length} dokumen dengan PPN keluaran atau PPN masukan yang dikreditkan pada hari yang akan menjadi Non PKP: ${listed}${documents.length > LISTED ? ', …' : ''}. Sesuaikan tanggal mulai atau akhir PKP supaya hari dokumen itu tetap PKP.`,
    COMPANY_VAT_DOCUMENTS_EXIST,
  );
}

/** Moves the first accrued month: neither the old nor the new one in a closed period, and no accrual left without its rule. */
export async function assertAccrualStartFree(tx: Tx, before: string | null, after: string | null): Promise<void> {
  const from = [before, after].filter((d): d is string => d !== null).sort()[0];
  if (from === undefined) return;
  await assertSpanOpen(tx, { from, to: [before, after].includes(null) ? null : [before, after].sort()[1]! });
  if (before === null || (after !== null && after < before)) return;
  const month = { gte: new Date(before), ...(after && { lt: new Date(after) }) };
  const accrued = await tx.deliveryAccrual.count({ where: { status: 'Active', month } });
  if (accrued === 0) return;
  throw new BusinessError(`Sudah ada ${accrued} akrual Surat Jalan sebelum tanggal mulai yang baru. Tanggal mulai akrual tidak bisa digeser melewati bulan itu.`, COMPANY_ACCRUALS_EXIST);
}
