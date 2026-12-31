/**
 * Input VAT on purchases (step 12, rule 2; design-vat §4 P1-P7): the journals to the rupiah through the real
 * services, in a transaction that rolls back. Rate 11%, shared part 60%. Fiscal year 2771.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { txPrismaProxy, type Tx } from '../helpers/routeHarness';
import type { PurchaseFlowWorld } from '../helpers/purchaseFlowFixture';
import {
  bill, consume, inPurchaseWorld, inputVatBalance, journalOf, orderWithVat, receive, setCompanyVat, stockOf, type BillLine, type CompanyVat,
} from '../helpers/purchaseVatFixture';

const state = vi.hoisted(() => ({ tx: null as Tx | null }));
vi.mock('../../lib/prisma', () => ({ prisma: txPrismaProxy(state) }));

import { cancelPurchaseInvoiceInTx } from '../../services/invoiceCancellation';
import { cancelPurchaseReturnInTx } from '../../services/purchaseReturnCancel';
import { submitPurchaseReturnInTx } from '../../services/purchaseReturnSubmit';
import { PI_REVISE_VAT_OLD_LINE } from '../../services/purchaseInvoiceRevisionLines';
import { submitPurchaseInvoiceInTx } from '../../services/purchaseInvoiceSubmit';
import { listLandedTargets } from '../../services/purchaseLandedTargets';
import { REVISION_PREVIEW_CHANGED, revisePurchaseInvoiceInTx, type ReviseLineInput } from '../../services/purchaseInvoiceRevise';
import { purchaseVatChecks } from '../../services/step12Checks/purchaseVatChecks';
import { runPurchaseAudit } from '../../services/purchasing/purchaseAudit';
import type { CloseCheckYear } from '../../services/fiscalYearCloseTypes';
import { VAT_TREATMENT_REQUIRED, VAT_SHARE_NOT_SET } from '../../services/vat/inputVat';
import { VAT_CREDIT_NEGATIVE, VAT_CREDIT_NOT_PKP } from '../../services/purchasing/purchaseLineVat';

const d = process.env.DATABASE_URL ? describe : describe.skip;
const YEAR = 2771;
const DAY = `${YEAR}-03-10`;
const PKP: CompanyVat = { taxStatus: 'PKP', sharedPct: 60 };
const NON_PKP: CompanyVat = { taxStatus: 'NON_PKP' };
const UNSET: CompanyVat = { taxStatus: null };
const REASON = 'Supplier mengoreksi harga final';
const CREDITABLE: BillLine = { vatTreatment: 'CREDITABLE' };

let prisma: PrismaClient;
let pool: Pool;
beforeAll(() => {
  if (!process.env.DATABASE_URL) return;
  pool = new Pool({ connectionString: process.env.DATABASE_URL });
  prisma = new PrismaClient({ adapter: new PrismaPg(pool as never) });
});
afterAll(async () => {
  await prisma?.$disconnect();
  await pool?.end();
});

const inWorld = (vat: CompanyVat, fn: (tx: Tx, w: PurchaseFlowWorld) => Promise<void>) =>
  inPurchaseWorld(prisma, state, YEAR, async (tx, w) => { await setCompanyVat(tx, YEAR, vat); await fn(tx, w); });

const codeOf = async (p: Promise<unknown>) => p.then(() => 'NO_ERROR', (e: { code?: string }) => e.code);

/** STT of 100 kg at 10,000 and the Invoice that bills it. */
async function billed(tx: Tx, w: PurchaseFlowWorld, line: BillLine, consumed = 0) {
  const { line: receiptLine } = await receive(tx, w, DAY);
  if (consumed) await consume(tx, w, DAY, consumed);
  const invoice = await bill(tx, w, DAY, receiptLine.id, line);
  return { invoice, line: invoice.items[0]!, receiptLine, journal: await journalOf(tx, w, `JV-${invoice.invoiceNumber}`) };
}

const revise = (tx: Tx, w: PurchaseFlowWorld, invoiceId: string, lines: ReviseLineInput[]) =>
  revisePurchaseInvoiceInTx(tx, { invoiceId, lines, reason: REASON }, w.userId);

const giveBack = (tx: Tx, w: PurchaseFlowWorld, purchaseInvoiceId: string, lineId: string, quantity: number) =>
  submitPurchaseReturnInTx(tx, { date: `${YEAR}-04-01`, purchaseInvoiceId, items: [{ purchaseInvoiceItemId: lineId, quantity }] }, w.userId);

d('purchase Invoice: what the VAT does (P1-P5)', () => {
  it('P1 creditable: the goods stay at their price and the VAT goes to 1.5.3', async () => {
    await inWorld(PKP, async (tx, w) => {
      const { journal, line } = await billed(tx, w, CREDITABLE);
      expect(journal).toEqual({ ACCRUED_PAYABLE: '1000000.00', TAX_INPUT: '110000.00', AP: '-1110000.00' });
      expect(line).toMatchObject({ vatTreatment: 'CREDITABLE', vatSharePct: null });
      expect([Number(line.amount), Number(line.vatAmount), Number(line.vatCredited)]).toEqual([1_110_000, 110_000, 110_000]);
      expect(await stockOf(tx, w)).toMatchObject({ value: '1000000.00' });
    });
  });

  it.each([['not creditable at a PKP company', PKP], ['Non PKP', NON_PKP]])('P2 %s: the STT of an order carries the VAT, so there is no price difference', async (_n, vat) => {
    await inWorld(vat, async (tx, w) => {
      const vatTreatment = vat === PKP ? 'NON_CREDITABLE' as const : undefined;
      const order = await orderWithVat(tx, w, DAY, vatTreatment);
      const { stt, line } = await receive(tx, w, DAY, { order });
      expect(await journalOf(tx, w, `JV-${stt.sttNumber}`)).toEqual({ stock: '1110000.00', ACCRUED_PAYABLE: '-1110000.00' });
      const invoice = await bill(tx, w, DAY, line.id, { vatTreatment });
      expect(await journalOf(tx, w, `JV-${invoice.invoiceNumber}`)).toEqual({ ACCRUED_PAYABLE: '1110000.00', AP: '-1110000.00' });
      expect(invoice.items[0]).toMatchObject({ vatTreatment: 'NON_CREDITABLE' });
    });
  });

  it('P2 without an order and 40 kg left: the VAT is split between stock and 5.11', async () => {
    await inWorld(PKP, async (tx, w) => {
      const { journal } = await billed(tx, w, { vatTreatment: 'NON_CREDITABLE' }, 60);
      expect(journal).toEqual({ ACCRUED_PAYABLE: '1000000.00', stock: '44000.00', variance: '66000.00', AP: '-1110000.00' });
    });
  });

  it('P3 shared 60%', async () => {
    await inWorld(PKP, async (tx, w) => {
      const { journal, line } = await billed(tx, w, { vatTreatment: 'SHARED' });
      expect(journal).toEqual({ ACCRUED_PAYABLE: '1000000.00', TAX_INPUT: '66000.00', stock: '44000.00', AP: '-1110000.00' });
      expect(Number(line.vatSharePct)).toBe(60);
    });
  });

  it('P3 with an order marked shared: only 40% of the VAT is in the STT price', async () => {
    await inWorld(PKP, async (tx, w) => {
      const { line } = await receive(tx, w, DAY, { order: await orderWithVat(tx, w, DAY, 'SHARED') });
      expect(Number(line.lockedUnitCost)).toBe(10_440);
      const invoice = await bill(tx, w, DAY, line.id, { vatTreatment: 'SHARED' });
      expect(await journalOf(tx, w, `JV-${invoice.invoiceNumber}`)).toEqual({ ACCRUED_PAYABLE: '1044000.00', TAX_INPUT: '66000.00', AP: '-1110000.00' });
    });
  });

  it('P4 price difference, creditable, 40 kg left', async () => {
    await inWorld(PKP, async (tx, w) => {
      const { journal } = await billed(tx, w, { ...CREDITABLE, rate: 10_500 }, 60);
      expect(journal).toEqual({ ACCRUED_PAYABLE: '1000000.00', stock: '20000.00', variance: '30000.00', TAX_INPUT: '115500.00', AP: '-1165500.00' });
    });
  });

  it.each([
    ['creditable', 'CREDITABLE' as const, { stock: '200000.00', TAX_INPUT: '22000.00' }],
    ['shared', 'SHARED' as const, { stock: '208800.00', TAX_INPUT: '13200.00' }],
  ])('P5 freight %s: only its cost is spread over the goods', async (_n, vatTreatment, expected) => {
    await inWorld(PKP, async (tx, w) => {
      const { line } = await receive(tx, w, DAY);
      const freight = { itemName: 'Ongkos angkut', quantity: 1, rate: 200_000, taxPct: 11, isLandedCost: true, vatTreatment };
      const invoice = await bill(tx, w, DAY, line.id, { taxPct: 0 }, [freight]);
      expect(await journalOf(tx, w, `JV-${invoice.invoiceNumber}`)).toEqual({ ACCRUED_PAYABLE: '1000000.00', ...expected, AP: '-1222000.00' });
    });
  });

  it('a cost line on its own account takes the cost, not the credited VAT', async () => {
    await inWorld(PKP, async (tx, w) => {
      const account = await tx.account.create({ data: { name: 'IT jasa', accountNumber: `IT-JS-${Date.now()}`, accountType: 'EXPENSE', rootType: 'EXPENSE' } });
      const { line } = await receive(tx, w, DAY);
      const invoice = await bill(tx, w, DAY, line.id, { taxPct: 0 }, [{ itemName: 'Jasa', quantity: 1, rate: 100_000, taxPct: 11, accountId: account.id, vatTreatment: 'CREDITABLE' }]);
      expect(await journalOf(tx, w, `JV-${invoice.invoiceNumber}`)).toMatchObject({ [account.id]: '100000.00', TAX_INPUT: '11000.00', AP: '-1111000.00' });
    });
  });
});

d('freight of a haulier, spread by DPP over STTs of two orders', () => {
  it('weighs both by their price before VAT, though one STT carries its VAT', async () => {
    await inWorld(PKP, async (tx, w) => {
      const credited = await receive(tx, w, DAY, { order: await orderWithVat(tx, w, DAY, 'CREDITABLE') });
      const inCost = await receive(tx, w, DAY, { order: await orderWithVat(tx, w, DAY, 'NON_CREDITABLE') });
      expect([Number(credited.line.lockedUnitCost), Number(inCost.line.lockedUnitCost)]).toEqual([10_000, 11_100]);
      const targets = [credited, inCost].map((r) => ({ goodsReceiptItemId: r.line.id }));
      const invoice = await submitPurchaseInvoiceInTx(tx, {
        date: DAY, partyId: w.supplierB.id,
        items: [{ itemName: 'Ongkos angkut', quantity: 1, unit: 'pcs', rate: 211_000, taxPct: 0, isLandedCost: true, landedTargets: targets }],
      }, w.userId);
      const rows = await tx.purchaseLandedCostAllocation.findMany({ where: { purchaseInvoiceId: invoice.id } });
      expect(rows.map((r) => [Number(r.basisValue), Number(r.amount)])).toEqual([[1_000_000, 105_500], [1_000_000, 105_500]]);
      const shown = (await listLandedTargets(tx, { limit: 50 })).filter((t) => targets.some((x) => x.goodsReceiptItemId === t.goodsReceiptItemId));
      expect(shown.map((t) => [t.priceBeforeVat, t.value])).toEqual([['10000', '1000000.00'], ['10000', '1000000.00']]);
    });
  });
});

d('purchase return (P6)', () => {
  it('after P1: 10 kg take back 11,000 of 1.5.3', async () => {
    await inWorld(PKP, async (tx, w) => {
      const { invoice, line } = await billed(tx, w, CREDITABLE);
      const ret = await giveBack(tx, w, invoice.id, line.id, 10);
      expect(await journalOf(tx, w, `JV-${ret.returnNumber}`)).toEqual({ AP: '111000.00', stock: '-100000.00', TAX_INPUT: '-11000.00' });
      expect([Number(ret.vatCredited), Number(ret.items[0]!.vatCredited)]).toEqual([11_000, 11_000]);
    });
  });

  it('after P1 at an average of 9,800: the rest goes to 5.11', async () => {
    await inWorld(PKP, async (tx, w) => {
      const { invoice, line } = await billed(tx, w, CREDITABLE);
      await receive(tx, w, DAY, { cost: 9_600 });
      const ret = await giveBack(tx, w, invoice.id, line.id, 10);
      expect(await journalOf(tx, w, `JV-${ret.returnNumber}`)).toEqual({ AP: '111000.00', stock: '-98000.00', TAX_INPUT: '-11000.00', variance: '-2000.00' });
    });
  });

  it('after P3: the share of the line, 60%, whatever the settings say now', async () => {
    await inWorld(PKP, async (tx, w) => {
      const { invoice, line } = await billed(tx, w, { vatTreatment: 'SHARED' });
      await setCompanyVat(tx, YEAR, { ...PKP, sharedPct: 50 });
      const ret = await giveBack(tx, w, invoice.id, line.id, 10);
      expect(await journalOf(tx, w, `JV-${ret.returnNumber}`)).toEqual({ AP: '111000.00', stock: '-104400.00', TAX_INPUT: '-6600.00' });
    });
  });

  it('returns in odd parts take back exactly the credited VAT; cancelling them and the Invoice brings 1.5.3 and the stock to the start', async () => {
    await inWorld(PKP, async (tx, w) => {
      const start = await inputVatBalance(tx, w);
      const { invoice, line, receiptLine } = await billed(tx, w, { vatTreatment: 'SHARED', rate: 10_333.33 });
      const returns = [];
      for (const qty of [33.333, 33.333, 33.334]) returns.push(await giveBack(tx, w, invoice.id, line.id, qty));
      expect(await inputVatBalance(tx, w)).toBe(start);
      const trail = { cancelledById: w.userId, cancelReason: 'Uji batal retur' };
      for (const ret of returns.reverse()) await cancelPurchaseReturnInTx(tx, ret.id, trail as never);
      expect(await inputVatBalance(tx, w)).toBe(Number(line.vatCredited).toFixed(2));
      await cancelPurchaseInvoiceInTx(tx, invoice.id, trail);
      expect(await inputVatBalance(tx, w)).toBe(start);
      expect(await stockOf(tx, w)).toEqual({ qty: '100', value: '1000000.00', average: '10000.00' });
      expect(Number((await tx.goodsReceiptItem.findUniqueOrThrow({ where: { id: receiptLine.id } })).qtyInvoiced)).toBe(0);
    });
  });
});

d('price revision (P7)', () => {
  it('a new price moves stock, 1.5.3 and the payable by their own parts', async () => {
    await inWorld(PKP, async (tx, w) => {
      const { invoice, line } = await billed(tx, w, CREDITABLE);
      const { revision } = await revise(tx, w, invoice.id, [{ itemId: line.id, newRate: 10_200 }]);
      expect(await journalOf(tx, w, revision.entryNumber!)).toEqual({ stock: '20000.00', TAX_INPUT: '2200.00', AP: '-22200.00' });
      expect(revision).toMatchObject({ totalDelta: '22200.00', toInputVat: '2200.00', toStock: '20000.00' });
      const row = await tx.purchaseInvoiceRevision.findFirstOrThrow({ where: { purchaseInvoiceId: invoice.id } });
      expect(Number(row.vatCreditedDelta)).toBe(2_200);
    });
  });

  it('only the treatment: the VAT moves into the goods and the payable stays', async () => {
    await inWorld(PKP, async (tx, w) => {
      const { invoice, line } = await billed(tx, w, CREDITABLE);
      const { revision, grandTotal } = await revise(tx, w, invoice.id, [{ itemId: line.id, newRate: 10_000, vatTreatment: 'NON_CREDITABLE' }]);
      expect(await journalOf(tx, w, revision.entryNumber!)).toEqual({ stock: '110000.00', TAX_INPUT: '-110000.00' });
      expect(Number(grandTotal)).toBe(1_110_000);
    });
  });

  it('a shared line keeps its 60% when the settings say 50 now; another line changed to shared takes 50', async () => {
    await inWorld(PKP, async (tx, w) => {
      const { invoice, line } = await billed(tx, w, { vatTreatment: 'SHARED' });
      await setCompanyVat(tx, YEAR, { ...PKP, sharedPct: 50 });
      const { revision } = await revise(tx, w, invoice.id, [{ itemId: line.id, newRate: 10_200 }]);
      expect(await journalOf(tx, w, revision.entryNumber!)).toEqual({ stock: '20880.00', TAX_INPUT: '1320.00', AP: '-22200.00' });
      const other = await billed(tx, w, CREDITABLE);
      await revise(tx, w, other.invoice.id, [{ itemId: other.line.id, newRate: 10_000, vatTreatment: 'SHARED' }]);
      expect(Number((await tx.purchaseInvoiceItem.findUniqueOrThrow({ where: { id: other.line.id } })).vatCredited)).toBe(55_000);
    });
  });

  it('refuses another split between 1.5.3 and the cost than the one that was seen, though the payable is the same', async () => {
    await inWorld(PKP, async (tx, w) => {
      const { invoice, line } = await billed(tx, w, CREDITABLE);
      const input = { invoiceId: invoice.id, reason: REASON, expectedTotalDelta: 0, expectedToInputVat: -44_000, lines: [{ itemId: line.id, newRate: 10_000, vatTreatment: 'SHARED' as const }] };
      await setCompanyVat(tx, YEAR, { ...PKP, sharedPct: 50 });
      expect(await codeOf(revisePurchaseInvoiceInTx(tx, input, w.userId))).toBe(REVISION_PREVIEW_CHANGED);
      await setCompanyVat(tx, YEAR, PKP);
      expect((await revisePurchaseInvoiceInTx(tx, input, w.userId)).revision).toMatchObject({ totalDelta: '0.00', toInputVat: '-44000.00' });
    });
  });

  it('a freight line made not creditable spreads only its VAT', async () => {
    await inWorld(PKP, async (tx, w) => {
      const { line } = await receive(tx, w, DAY);
      const freight = { itemName: 'Ongkos angkut', quantity: 1, rate: 200_000, taxPct: 11, isLandedCost: true, vatTreatment: 'CREDITABLE' as const };
      const invoice = await bill(tx, w, DAY, line.id, { taxPct: 0 }, [freight]);
      const freightLine = invoice.items.find((it) => it.isLandedCost)!;
      const { revision } = await revise(tx, w, invoice.id, [{ itemId: freightLine.id, newRate: 200_000, vatTreatment: 'NON_CREDITABLE' }]);
      expect(await journalOf(tx, w, revision.entryNumber!)).toEqual({ stock: '22000.00', TAX_INPUT: '-22000.00' });
    });
  });

  it('a cancelled Invoice with a revision leaves nothing on 1.5.3', async () => {
    await inWorld(PKP, async (tx, w) => {
      const start = await inputVatBalance(tx, w);
      const { invoice, line } = await billed(tx, w, CREDITABLE);
      await revise(tx, w, invoice.id, [{ itemId: line.id, newRate: 10_200 }]);
      await cancelPurchaseInvoiceInTx(tx, invoice.id, { cancelledById: w.userId, cancelReason: 'Uji batal' });
      expect(await inputVatBalance(tx, w)).toBe(start);
    });
  });
});

d('Invoices from before the VAT status was set', () => {
  it('post the journals of today, and revise and return as before when the company is PKP', async () => {
    await inWorld(UNSET, async (tx, w) => {
      const { invoice, line, journal } = await billed(tx, w, {}, 60);
      expect(journal).toEqual({ ACCRUED_PAYABLE: '1000000.00', stock: '44000.00', variance: '66000.00', AP: '-1110000.00' });
      expect(line).toMatchObject({ vatTreatment: null, vatAmount: null });
      await setCompanyVat(tx, YEAR, PKP);
      const { revision } = await revise(tx, w, invoice.id, [{ itemId: line.id, newRate: 10_200 }]);
      expect(await journalOf(tx, w, revision.entryNumber!)).toEqual({ stock: '8880.00', variance: '13320.00', AP: '-22200.00' });
      const ret = await giveBack(tx, w, invoice.id, line.id, 10);
      expect(await journalOf(tx, w, `JV-${ret.returnNumber}`)).not.toHaveProperty('TAX_INPUT');
      expect(Number(ret.vatCredited)).toBe(0);
    });
  });

  it('cannot be switched to creditable', async () => {
    await inWorld(UNSET, async (tx, w) => {
      const { invoice, line } = await billed(tx, w, {});
      await setCompanyVat(tx, YEAR, PKP);
      expect(await codeOf(revise(tx, w, invoice.id, [{ itemId: line.id, newRate: 10_000, vatTreatment: 'CREDITABLE' }]))).toBe(PI_REVISE_VAT_OLD_LINE);
    });
  });

  it('an order without a treatment still prices the STT before VAT', async () => {
    await inWorld(UNSET, async (tx, w) => {
      const order = await orderWithVat(tx, w, DAY);
      await setCompanyVat(tx, YEAR, PKP);
      const { line } = await receive(tx, w, DAY, { order });
      expect(Number(line.lockedUnitCost)).toBe(10_000);
    });
  });
});

d('PPN Masukan in the ledger', () => {
  it('matches the lines after an Invoice, a revision and a return, and a document that differs is named', async () => {
    await inWorld(PKP, async (tx, w) => {
      const { invoice, line } = await billed(tx, w, CREDITABLE);
      await revise(tx, w, invoice.id, [{ itemId: line.id, newRate: 10_200 }]);
      const other = await billed(tx, w, { vatTreatment: 'SHARED' });
      const ret = await giveBack(tx, w, other.invoice.id, other.line.id, 10);
      const [check] = purchaseVatChecks.yearClose;
      const year = { gte: new Date(`${YEAR}-01-01`), lt: new Date(`${YEAR + 1}-01-01`) } as CloseCheckYear;
      expect(await check!.run(tx, year)).toEqual({ count: 0, items: [] });

      await tx.purchaseReturn.update({ where: { id: ret.id }, data: { vatCredited: 6_000 } });
      await tx.purchaseInvoiceItem.update({ where: { id: line.id }, data: { vatCredited: 110_000 } });
      expect((await check!.run(tx, year)).items.map((i) => [i.label, i.amount])).toEqual([[invoice.invoiceNumber, '2200.00'], [ret.returnNumber, '-600.00']]);
      const [section] = await runPurchaseAudit(tx, { only: ['input-vat'] });
      expect(section!.rows.map((r) => r.document)).toEqual(expect.arrayContaining([invoice.invoiceNumber, ret.returnNumber]));
    });
  });
});

d('what is refused', () => {
  it('VAT without a choice, a share that is not set, credit while Non PKP, credit on a deduction line', async () => {
    await inWorld(PKP, async (tx, w) => {
      const { line } = await receive(tx, w, DAY);
      expect(await codeOf(bill(tx, w, DAY, line.id, {}))).toBe(VAT_TREATMENT_REQUIRED);
      const deduction = { itemName: 'Potongan angkut', quantity: 1, rate: -100_000, taxPct: 11, isLandedCost: true, vatTreatment: 'CREDITABLE' as const };
      expect(await codeOf(bill(tx, w, DAY, line.id, CREDITABLE, [deduction]))).toBe(VAT_CREDIT_NEGATIVE);
      await setCompanyVat(tx, YEAR, { taxStatus: 'PKP' });
      expect(await codeOf(bill(tx, w, DAY, line.id, { vatTreatment: 'SHARED' }))).toBe(VAT_SHARE_NOT_SET);
      await setCompanyVat(tx, YEAR, NON_PKP);
      expect(await codeOf(bill(tx, w, DAY, line.id, CREDITABLE))).toBe(VAT_CREDIT_NOT_PKP);
      const invoice = await bill(tx, w, DAY, line.id, {}, [{ ...deduction, vatTreatment: null }]);
      expect(await journalOf(tx, w, `JV-${invoice.invoiceNumber}`)).toEqual({ ACCRUED_PAYABLE: '1000000.00', stock: '-1000.00', AP: '-999000.00' });
    });
  });

  it('an order with VAT may be a draft without a choice, but is not sent without one', async () => {
    await inWorld(PKP, async (tx, w) => {
      expect(await codeOf(orderWithVat(tx, w, DAY))).toBe(VAT_TREATMENT_REQUIRED);
    });
  });
});

d('a rate that was not sent', () => {
  it('follows the order, then the VAT status of the item; 0 stays 0', async () => {
    await inWorld(PKP, async (tx, w) => {
      const ordered = await receive(tx, w, DAY, { order: await orderWithVat(tx, w, DAY, 'CREDITABLE', 5) });
      const fromOrder = await bill(tx, w, DAY, ordered.line.id, { ...CREDITABLE, taxPct: undefined });
      expect(Number(fromOrder.items[0]!.taxPct)).toBe(5);

      await tx.inventoryItem.update({ where: { id: w.item.id }, data: { vatStatus: 'TAXABLE' } });
      const second = await receive(tx, w, DAY);
      const fromItem = await bill(tx, w, DAY, second.line.id, { ...CREDITABLE, taxPct: undefined });
      expect(Number(fromItem.items[0]!.taxPct)).toBe(11);

      const third = await receive(tx, w, DAY);
      const zero = await bill(tx, w, DAY, third.line.id, { taxPct: 0 });
      expect([Number(zero.grandTotal), Number(zero.items[0]!.vatAmount)]).toEqual([1_000_000, 0]);
    });
  });
});
