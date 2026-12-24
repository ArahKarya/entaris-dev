// Summaries of the finance families: deposits, guarantees, fixed assets, bank reconciliation and recurring
// journals (requestFamilyTable.ts). Every plan here is the one the route itself posts.

import type { BankReconciliationItem } from '@prisma/client';
import Decimal from 'decimal.js';
import { prisma } from '../lib/prisma';
import { acquisitionInputOf } from '../services/assets/fixedAssetAcquisition';
import { acquisitionDayOf } from '../services/assets/fixedAssetCreate';
import { planDisposal } from '../services/assets/fixedAssetDisposal';
import { dueDepreciationIds, planDepreciation, type PlannedDepreciation } from '../services/assets/fixedAssetPosting';
import {
  BulkDepreciateSchema, CreateFixedAssetSchema, DepreciateSchema, DepreciationArrearsSchema, DisposeSchema, ImportFixedAssetsSchema,
} from '../services/assets/fixedAssetSchemas';
import { draftFigures, statementDayOf, voidedMatchItemIds } from '../services/bankReconciliation';
import { roundedRemainder, sumSettled } from '../services/guarantees/guaranteePosting';
import { sourceKeys } from '../services/ledger/journalSource';
import { postingDayFor } from '../services/ledger/postingDay';
import { businessDayOf, businessToday } from '../utils/businessDate';
import { businessDay } from '../utils/periodGuard';
import {
  ApplyCustomerDepositSchema, ApplyVendorDepositSchema, CreateProjectGuaranteeSchema, CreateRecurringSchema, ExecuteRecurringSchema, parseTemplateData,
  RefundCustomerDepositSchema, RefundVendorDepositSchema, SettleProjectGuaranteeSchema, UpdateRecurringSchema, type RecurringTemplateType,
} from '../utils/schemas';
import { ids, journalSummary, money, namesOf, oneLine, parseBody, refused, sum, text, type CallInput } from './requestFamilies';
import type { BoundFamily, BoundSummary } from './requestFamilyTable';
import type { SummaryLine } from './requestSummary';

type DepositType = 'CustomerDeposit' | 'VendorDeposit';

async function depositOf(id: string, paymentType: DepositType) {
  const deposit = await prisma.payment.findUnique({ where: { id }, select: { paymentNumber: true, paymentType: true, status: true, party: { select: { name: true } } } });
  if (deposit?.paymentType !== paymentType || deposit.status !== 'Submitted') throw refused();
  return { pihak: oneLine(deposit.party.name), rujukan: { jenis: 'Uang muka', nomor: deposit.paymentNumber } };
}

async function invoiceNumbers(paymentType: DepositType, invoiceIds: string[]): Promise<Map<string, string>> {
  const query = { where: { id: { in: invoiceIds } }, select: { id: true, invoiceNumber: true } } as const;
  const found = await (paymentType === 'CustomerDeposit' ? prisma.salesInvoice.findMany(query) : prisma.purchaseInvoice.findMany(query));
  return new Map(found.map((i) => [i.id, i.invoiceNumber]));
}

const depositApply = (type: DepositType) => async (input: CallInput): Promise<BoundSummary> => {
  const { invoiceId, ...body } = type === 'CustomerDeposit'
    ? (({ salesInvoiceId, ...b }) => ({ ...b, invoiceId: salesInvoiceId }))(parseBody(ApplyCustomerDepositSchema, input))
    : (({ purchaseInvoiceId, ...b }) => ({ ...b, invoiceId: purchaseInvoiceId }))(parseBody(ApplyVendorDepositSchema, input));
  const [{ pihak, rujukan }, numbers] = await Promise.all([depositOf(body.depositPaymentId, type), invoiceNumbers(type, [invoiceId])]);
  return {
    state: 'rupiah', total: new Decimal(body.amount), pihak, tanggal: body.date ?? businessToday(),
    rujukan: [rujukan, { jenis: 'Invoice', nomor: numbers.get(invoiceId) ?? '-', jumlah: money(body.amount) }],
    states: ['date', 'amount', 'depositPaymentId', ...(numbers.size > 0 ? ['salesInvoiceId', 'purchaseInvoiceId'] : [])],
  };
};

const depositRefund = (type: DepositType) => async (input: CallInput): Promise<BoundSummary> => {
  const body = parseBody(type === 'CustomerDeposit' ? RefundCustomerDepositSchema : RefundVendorDepositSchema, input);
  const { allocations = [], cashAmount, offsetAmount } = body;
  const [{ pihak, rujukan }, numbers, names] = await Promise.all([
    depositOf(String(input.args.id), type), invoiceNumbers(type, allocations.map((a) => a.invoiceId)), namesOf(null, [], ids([body.cashAccountId])),
  ]);
  const cash = cashAmount > 0 ? names.account(body.cashAccountId) : undefined;
  return {
    state: 'rupiah', total: new Decimal(offsetAmount).plus(cashAmount), pihak, tanggal: body.date,
    ...(cash ? { akun: [{ akun: cash, arah: type === 'CustomerDeposit' ? 'keluar' as const : 'masuk' as const }] } : {}),
    rujukan: [rujukan, ...allocations.map((a) => ({ jenis: 'Invoice', nomor: numbers.get(a.invoiceId) ?? '-', jumlah: money(a.amount) }))],
    warnings: offsetAmount > 0 && allocations.length === 0 ? ['alokasi_otomatis'] : [],
    // The two amounts stay listed by name: the total is their sum.
    states: ['date', ...(cash ? ['cashAccountId'] : []), ...(allocations.length > 0 ? ['allocations'] : [])],
  };
};

async function guaranteeCreate(input: CallInput): Promise<BoundSummary> {
  const body = parseBody(CreateProjectGuaranteeSchema, input);
  const names = await namesOf(body.partyId, [], ids([body.accountId]));
  const cash = names.account(body.accountId);
  return {
    state: 'rupiah', total: new Decimal(body.amount), pihak: names.party, tanggal: body.date,
    ...(cash ? { akun: [{ akun: cash, arah: 'keluar' as const }] } : {}),
    warnings: body.registerOnly ? ['tanpa_jurnal'] : [],
    states: ['date', 'amount', ...(names.party ? ['partyId'] : []), ...(cash ? ['accountId'] : [])],
  };
}

async function guaranteeSettle(input: CallInput): Promise<BoundSummary> {
  const body = parseBody(SettleProjectGuaranteeSchema, input);
  const guarantee = await prisma.projectGuarantee.findUnique({ where: { id: String(input.args.id) }, include: { party: { select: { name: true } }, settlements: { where: { isCancelled: false } } } });
  if (guarantee?.status !== 'Disetor') throw refused();
  const requested = new Decimal(body.returnAmount).plus(body.forfeitAmount);
  const left = new Decimal(guarantee.amount.toString()).minus(sumSettled(guarantee.settlements)).minus(requested);
  if (left.lt(0)) throw refused();
  const cash = body.returnAmount > 0 ? (await namesOf(null, [], ids([body.returnAccountId]))).account(body.returnAccountId) : undefined;
  return {
    state: 'rupiah', total: requested.plus(roundedRemainder(left, body.roundRemainder ?? false)), pihak: oneLine(guarantee.party.name), tanggal: body.date,
    ...(cash ? { akun: [{ akun: cash, arah: 'masuk' as const }] } : {}),
    states: ['date', ...(cash ? ['returnAccountId'] : [])],
  };
}

type AssetBody = Pick<ReturnType<typeof CreateFixedAssetSchema.parse>, 'closedMonths'> & Parameters<typeof acquisitionInputOf>[0];

/** Whether registering posts the cost; past months that are caught up at once post more than it. */
function acquisitionEffect(assets: readonly AssetBody[]): Pick<BoundSummary, 'state' | 'warnings'> {
  const sources = assets.map((a) => acquisitionInputOf(a));
  const posts = sources.some((s) => s.source === 'NEW_JOURNAL' || (s.source === 'OPENING' && !s.alreadyInGl));
  return { state: assets.some((a) => a.closedMonths === 'ARREARS') ? 'tidak_diketahui' : 'rupiah', warnings: posts ? [] : ['tanpa_jurnal'] };
}

async function assetCreate(input: CallInput): Promise<BoundSummary> {
  const body = parseBody(CreateFixedAssetSchema, input);
  return { ...acquisitionEffect([body]), total: new Decimal(body.acquisitionCost), tanggal: acquisitionDayOf(body.acquisitionDate), states: ['acquisitionDate', 'acquisitionCost'] };
}

/** How a row of an import is depreciated; what is left at its default is not named. */
const assetTerms = (a: Pick<ReturnType<typeof CreateFixedAssetSchema.parse>, 'usefulLifeMonths' | 'salvageValue' | 'depreciationMethod' | 'openingAccumulated' | 'remainingMonths' | 'closedMonths'>): string => [
  a.usefulLifeMonths && `${a.usefulLifeMonths} bulan`, a.depreciationMethod !== 'straight_line' && a.depreciationMethod, a.salvageValue > 0 && `nilai sisa ${a.salvageValue}`,
  a.openingAccumulated && `akumulasi awal ${a.openingAccumulated}`, a.remainingMonths && `sisa ${a.remainingMonths} bulan`, a.closedMonths,
].filter(Boolean).join(', ');

async function assetImport(input: CallInput): Promise<BoundSummary> {
  const { assets, ...shared } = parseBody(ImportFixedAssetsSchema, input);
  const names = await namesOf(null, [], ids(assets.map((a) => a.assetAccountId)));
  return {
    ...acquisitionEffect(assets.map((a) => ({ ...shared, ...a }))),
    total: sum(assets.map((a) => a.acquisitionCost)),
    lines: assets.map((a) => ({ akun: names.account(a.assetAccountId), tanggal: acquisitionDayOf(a.acquisitionDate), jumlah: money(a.acquisitionCost), teks: text(a.name, a.category, assetTerms(a), a.description) })),
  };
}

const depreciationLine = (r: Pick<PlannedDepreciation, 'assetNumber' | 'assetName' | 'amount' | 'periodDate'>): SummaryLine => ({
  nama: oneLine(`Penyusutan ${r.assetNumber} ${r.assetName}`), tanggal: businessDay(r.periodDate), jumlah: money(r.amount.toString()),
});
const depreciationTotal = (rows: readonly { amount: { toString(): string } }[]): Decimal => sum(rows.map((r) => r.amount.toString()));

async function assetDispose(input: CallInput): Promise<BoundSummary> {
  const { disposalAmount, ...body } = parseBody(DisposeSchema, input);
  const plan = await planDisposal(prisma, { ...body, assetId: String(input.args.id), proceeds: disposalAmount, now: new Date() }, { lock: false });
  if (plan.neverCharged.length > 0 && !body.acknowledgeUnposted) throw refused();
  const names = await namesOf(body.buyerPartyId, [], ids(plan.lines.map((l) => l.accountId)));
  return {
    // The disposal journal, and the depreciation up to that day posted with it.
    state: 'rupiah', total: sum(plan.lines.map((l) => l.debit)).plus(depreciationTotal(plan.planned)), pihak: names.party, tanggal: body.disposalDate,
    lines: [
      ...plan.lines.map((l) => ({ nama: names.account(l.accountId), arah: l.debit.isZero() ? 'kredit' as const : 'debit' as const, jumlah: money(l.debit.isZero() ? l.credit : l.debit) })),
      ...plan.planned.map(depreciationLine),
    ],
    states: ['disposalDate', ...(names.party ? ['buyerPartyId'] : [])],
  };
}

async function depreciate(input: CallInput): Promise<BoundSummary> {
  const { entryId } = parseBody(DepreciateSchema, input);
  const { planned: [row] } = await planDepreciation(prisma, { entryIds: [entryId], assetId: String(input.args.id), now: new Date(), lock: false });
  if (!row) throw refused();
  return { state: 'rupiah', total: depreciationTotal([row]), tanggal: row.posting.day, lines: [depreciationLine(row)], states: ['entryId'] };
}

async function depreciateMonth(input: CallInput): Promise<BoundSummary> {
  const { month = businessToday().slice(0, 7), dryRun } = parseBody(BulkDepreciateSchema, input);
  const { planned, skipped } = await planDepreciation(prisma, { entryIds: await dueDepreciationIds(prisma, month), now: new Date(), lock: false });
  return {
    ...(dryRun ? { state: 'tanpa_nilai' } : { state: 'rupiah', total: depreciationTotal(planned) }), lines: planned.map(depreciationLine),
    warnings: skipped.length > 0 ? ['boleh_sebagian'] : [], fixed: planned.map((p) => [p.entryId, p.posting.day]),
  };
}

async function depreciationArrears(input: CallInput): Promise<BoundSummary> {
  const { entryIds } = parseBody(DepreciationArrearsSchema, input);
  const rows = await prisma.depreciationEntry.findMany({
    where: { id: { in: entryIds }, fixedAssetId: String(input.args.id), isPosted: false }, include: { fixedAsset: { select: { assetNumber: true, name: true } } }, orderBy: { seq: 'asc' },
  });
  if (rows.length !== new Set(entryIds).size) throw refused();
  return { state: 'rupiah', total: depreciationTotal(rows), lines: rows.map((r) => depreciationLine({ ...r, assetNumber: r.fixedAsset.assetNumber, assetName: r.fixedAsset.name })), states: ['entryIds'] };
}

const statementLine = (item: BankReconciliationItem, voided: ReadonlySet<string>): SummaryLine => ({
  nama: item.isMatched && !voided.has(item.id) ? 'Sudah dicocokkan' : 'Belum dicocokkan', tanggal: item.statementDate ? businessDay(item.statementDate) : undefined,
  arah: Number(item.statementAmount ?? 0) < 0 ? 'keluar' : 'masuk', jumlah: money(new Decimal((item.statementAmount ?? 0).toString()).abs()), teks: text(item.statementDesc),
});

/** Completing posts nothing: it freezes the book balance the approver reads, at a difference of 0.00. */
async function reconciliation({ args }: CallInput): Promise<BoundSummary> {
  const rec = await prisma.bankReconciliation.findUnique({
    where: { id: String(args.id) }, include: { account: { select: { accountNumber: true, name: true } }, items: { orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] } },
  });
  if (rec?.status !== 'Draft') throw refused();
  const [figures, voided] = await Promise.all([draftFigures(prisma, rec), voidedMatchItemIds(prisma, rec.id)]);
  const isOpen = rec.items.length === 0 || !figures.difference.isZero();
  const day = statementDayOf(rec.statementDate);
  return {
    state: isOpen ? 'tidak_diketahui' : 'tanpa_nilai',
    tanggal: day,
    rujukan: [
      { jenis: 'Akun', nomor: oneLine(`${rec.account.accountNumber} ${rec.account.name}`) }, { jenis: 'Saldo rekening koran', nomor: day, jumlah: money(rec.statementBalance.toString()) },
      { jenis: 'Saldo buku', nomor: day, jumlah: money(figures.bookBalance.toString()) }, { jenis: 'Selisih', nomor: day, jumlah: money(figures.difference.toString()) },
    ],
    lines: rec.items.map((i) => statementLine(i, voided)),
    warnings: isOpen ? ['tidak_lolos'] : [],
    fixed: rec.items.map((i) => [i.id, i.statementDate?.toISOString(), i.statementDesc, i.isMatched, i.ledgerEntryId, voided.has(i.id)]),
  };
}

/** Value and lines of one posting of a template; other types than a journal are not posted by themselves. */
async function templateSummary(type: string, data: unknown): Promise<BoundSummary> {
  const parsed = parseTemplateData(type as RecurringTemplateType, data);
  if (!parsed.success) throw refused();
  if (type !== 'journal') return { state: 'tidak_diketahui', fixed: data };
  return { ...(await journalSummary(parsed.data.items as Parameters<typeof journalSummary>[0])), fixed: data };
}

async function templateOf({ args }: CallInput) {
  const template = await prisma.recurringTemplate.findUnique({ where: { id: String(args.id) } });
  if (!template) throw refused();
  return template;
}

const endDayOf = ({ endDate }: { endDate: Date | null }): string | null => endDate && businessDayOf(endDate);

async function templateRun(input: CallInput): Promise<BoundSummary> {
  const [body, template] = [parseBody(ExecuteRecurringSchema, input), await templateOf(input)];
  const dueDay = body.occurrenceDate ?? businessDayOf(template.nextRunDate);
  const ran = await prisma.journalEntry.findFirst({ where: { sourceKey: sourceKeys.recurring(template.id, dueDay), status: { not: 'Cancelled' } }, select: { id: true } });
  if (ran || template.templateType !== 'journal') throw refused();
  const [summary, posting] = [await templateSummary(template.templateType, template.templateData), await postingDayFor(prisma, dueDay, { now: new Date() })];
  return {
    ...summary, tanggal: posting.day, rujukan: [{ jenis: 'Jatuh tempo', nomor: dueDay }], states: ['occurrenceDate'],
    // The route also runs a template that was switched off.
    warnings: [...(template.isActive ? [] : ['templat_nonaktif' as const]), ...(summary.warnings ?? [])],
    fixed: [summary.fixed, template.isActive, endDayOf(template)],
  };
}

/** The scheduler posts a journal again on every due day, without another approval. */
const repeated = (summary: BoundSummary): BoundSummary => (summary.state === 'rupiah' ? { ...summary, warnings: ['posting_berkala', ...(summary.warnings ?? [])] } : summary);

async function templateCreate(input: CallInput): Promise<BoundSummary> {
  const body = parseBody(CreateRecurringSchema, input);
  return repeated({ ...(await templateSummary(body.templateType, body.templateData)), tanggal: body.nextRunDate, states: ['nextRunDate'] });
}

const FREQUENCIES: Readonly<Record<string, string>> = { daily: 'harian', weekly: 'mingguan', monthly: 'bulanan', quarterly: 'triwulanan', yearly: 'tahunan' };

/** The template as it will be. Its data may predate today's rules, and the route reads that again only for a new type, new data or a switch on. */
async function templateUpdate(input: CallInput): Promise<BoundSummary> {
  const [body, template] = [parseBody(UpdateRecurringSchema, input), await templateOf(input)];
  const [type, data] = [body.templateType ?? template.templateType, body.templateData ?? template.templateData];
  const isActive = body.isActive ?? template.isActive;
  const checked = body.templateType !== undefined || body.templateData !== undefined || body.isActive === true;
  const unread: BoundSummary = { state: isActive ? 'tidak_diketahui' : 'tanpa_nilai', fixed: data };
  const summary = checked || parseTemplateData(type as RecurringTemplateType, data).success ? await templateSummary(type, data) : unread;
  const frequency = body.frequency ?? template.frequency;
  const endDay = body.endDate === undefined ? endDayOf(template) : body.endDate;
  const after: BoundSummary = {
    ...summary, tanggal: body.nextRunDate ?? businessDayOf(template.nextRunDate),
    rujukan: [{ jenis: 'Frekuensi', nomor: FREQUENCIES[frequency] ?? '-' }, ...(endDay ? [{ jenis: 'Jatuh tempo terakhir', nomor: endDay }] : [])],
    states: ['nextRunDate', 'frequency', ...(endDay ? ['endDate'] : [])],
    fixed: [summary.fixed, type, frequency, body.dayOfMonth === undefined ? template.dayOfMonth : body.dayOfMonth, endDay, isActive],
  };
  return isActive ? repeated(after) : after;
}

/** Switching off reads no data, so a template that can no longer post is switched off too. */
async function templateDelete(input: CallInput): Promise<BoundSummary> {
  const { templateType, templateData } = await templateOf(input);
  const readable = parseTemplateData(templateType as RecurringTemplateType, templateData).success;
  return { state: 'tanpa_nilai', lines: readable ? (await templateSummary(templateType, templateData)).lines : [], fixed: templateData };
}

export const FINANCE_FAMILIES: Readonly<Record<string, BoundFamily>> = {
  cdep_apply: { read: depositApply('CustomerDeposit') },
  vdep_apply: { read: depositApply('VendorDeposit') },
  cdep_refund: { read: depositRefund('CustomerDeposit') },
  vdep_refund: { read: depositRefund('VendorDeposit') },
  pg_create: { read: guaranteeCreate },
  pg_settle: { read: guaranteeSettle },
  fa_create: { read: assetCreate },
  fa_import: { read: assetImport },
  // Posts nothing but the arrears it may be asked for.
  fa_confirm_legacy: { read: async ({ args }) => (args.closedMonths === 'ARREARS' ? { state: 'tidak_diketahui' } : { state: 'tanpa_nilai', warnings: ['tanpa_jurnal'] }) },
  fa_dispose: { read: assetDispose },
  fa_depreciate: { read: depreciate },
  fa_depreciate_bulk: { read: depreciateMonth },
  fa_depreciation_arrears: { read: depreciationArrears },
  recon_complete: { read: reconciliation },
  rec_execute: { read: templateRun },
  rec_create: { read: templateCreate },
  rec_update: { read: templateUpdate },
  rec_delete: { read: templateDelete },
};
