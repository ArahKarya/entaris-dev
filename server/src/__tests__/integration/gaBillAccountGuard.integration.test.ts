/**
 * Integration test: the accounts an EAM bill may use (services/gaFinance.ts), through the real bill
 * queue route. Vehicle tax and material request by journal or purchase invoice, service log by
 * purchase invoice (its journal has GA_VEHICLE_RULE, gaVehicleJournal.integration.test.ts):
 * - debit: what a purchase invoice line may take (PURCHASE_LINE_RULE): an active detail expense
 *   account or one mapped to PREPAID_EXPENSE. Register, control, tax, cash, group and inactive accounts
 *   are refused and nothing is written;
 * - credit of a journal: an account mapped to CASH, by id (PAYMENT_ACCOUNT_RULE), a default included;
 * - the default expense account (6.41, 6.7) passes the same check;
 * - the payment date is required and a real calendar day (14.9);
 * - an amount other than the bill's needs a confirmation that it is the final one (14.116).
 * Every fixture lives in a rollback transaction. Fixture year 2541.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { callRoute, txPrismaProxy, type Tx } from '../helpers/routeHarness';

const state = vi.hoisted(() => ({ tx: null as Tx | null }));
vi.mock('../../lib/prisma', () => ({ prisma: txPrismaProxy(state) }));

import eamRouter from '../../routes/paymentRequestEam';
import {
  ACCOUNT_CONTROL, ACCOUNT_GROUP, ACCOUNT_INACTIVE, ACCOUNT_NOT_FOUND, ACCOUNT_ROLE_REQUIRED, ACCOUNT_ROOT_TYPE,
} from '../../services/ledger/accountGuard';
import { GA_BILL_AMOUNT_DIFFERS } from '../../services/gaBillGuard';
import { systemAccounts } from '../../services/systemAccounts';
import { ACCOUNT_MAPPING_MISSING, type SystemAccountRole } from '../../types/systemAccounts';
import { translateMessage } from '../../i18n/translateMessage';
import { createCapUser } from '../helpers/rbacFixture';
import { createAsset, createRegisterWorld, mapRegisterRole, type RegisterWorld } from '../helpers/registerFixture';
import { assertReportsAgree, leaf } from '../helpers/reportFixture';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;
const YEAR = 2541;
const DAY = `${YEAR}-03-10`;
const AMOUNT = 1_000_000;

let prisma: PrismaClient;
let pool: Pool;

beforeAll(() => {
  if (!hasDb) return;
  pool = new Pool({ connectionString: process.env.DATABASE_URL });
  prisma = new PrismaClient({ adapter: new PrismaPg(pool as never) });
});
afterAll(async () => {
  if (prisma) await prisma.$disconnect();
  if (pool) await pool.end();
});

class RollbackSentinel extends Error {
  constructor() { super('rollback'); this.name = 'RollbackSentinel'; }
}

type Kind = 'VEHICLE_TAX' | 'SERVICE_LOG' | 'MATERIAL_REQUEST';
type Method = 'JOURNAL' | 'PURCHASE_INVOICE';

interface World extends RegisterWorld {
  bills: Record<Kind, string>;
  supplierId: string;
  finance: { userId: string; role: string };
}

const tag = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

async function createBills(tx: Tx, userId: string): Promise<Record<Kind, string>> {
  const t = tag();
  const category = await tx.gaAssetCategory.create({ data: { code: `IT${YEAR}-C-${t}`, name: 'Kendaraan uji' } });
  const branch = await tx.gaBranch.create({ data: { code: `IT${YEAR}-B-${t}`, name: 'Cabang uji' } });
  const asset = await tx.gaAsset.create({ data: { code: `IT${YEAR}-A-${t}`, name: 'Mobil uji', categoryId: category.id, branchId: branch.id } });
  const tax = await tx.gaVehicleTax.create({ data: { assetId: asset.id, type: 'PAJAK_KENDARAAN', periodYear: YEAR, amount: AMOUNT, dueDate: new Date(DAY) } });
  const log = await tx.gaVehicleServiceLog.create({
    data: { assetId: asset.id, tanggal: new Date(DAY), jenisService: 'OLI', deskripsi: 'Ganti oli', biaya: AMOUNT, source: 'EAM' },
  });
  const mr = await tx.gaMaterialRequest.create({
    data: {
      code: `IT${YEAR}-MR-${t}`, status: 'APPROVED', assetId: asset.id, requestedById: userId, approvedAt: new Date(DAY),
      items: { create: [{ itemName: 'Filter', quantity: 1, uom: 'pcs', unitPrice: AMOUNT }] },
    },
  });
  return { VEHICLE_TAX: tax.id, SERVICE_LOG: log.id, MATERIAL_REQUEST: mr.id };
}

async function inWorld(fn: (tx: Tx, w: World) => Promise<void>) {
  try {
    await prisma.$transaction(async (tx) => {
      state.tx = tx;
      systemAccounts.invalidateCache();
      const base = await createRegisterWorld(tx, YEAR);
      const supplier = await tx.party.create({ data: { name: `IT-${YEAR} Bengkel ${tag()}`, partyType: 'Supplier', isActive: true } });
      await fn(tx, {
        ...base,
        bills: await createBills(tx, base.userId),
        supplierId: supplier.id,
        finance: await createCapUser(tx, ['journal.control'], { perms: { payment_request: 'edit' } }),
      });
      throw new RollbackSentinel();
    }, { timeout: 120_000 });
  } catch (e) {
    if (!(e instanceof RollbackSentinel)) throw e;
  } finally {
    state.tx = null;
    systemAccounts.invalidateCache();
  }
}

const pay = (w: World, kind: Kind, method: Method, body: Record<string, unknown>) =>
  callRoute(eamRouter, 'post', '/:kind/:id/pay', {
    ...w.finance, params: { kind, id: w.bills[kind] },
    body: { method, date: DAY, partyId: method === 'PURCHASE_INVOICE' ? w.supplierId : null, ...body },
  });

const mapped = async (tx: Tx, role: SystemAccountRole): Promise<string> =>
  (await tx.systemAccountMapping.findFirstOrThrow({ where: { role }, orderBy: { sortOrder: 'asc' } })).accountId;

/** Every path that posts through gaFinance's own writers. */
const PATHS: ReadonlyArray<readonly [Kind, Method]> = [
  ['VEHICLE_TAX', 'JOURNAL'], ['MATERIAL_REQUEST', 'JOURNAL'],
  ['VEHICLE_TAX', 'PURCHASE_INVOICE'], ['MATERIAL_REQUEST', 'PURCHASE_INVOICE'], ['SERVICE_LOG', 'PURCHASE_INVOICE'],
];

const written = async (tx: Tx) => [await tx.journalEntry.count(), await tx.purchaseInvoice.count(), await tx.accountingLedgerEntry.count()];

d('EAM bill accounts', () => {
  it('refuses a debit account that is closed to free journals or does not fit, on every path, and writes nothing', async () => {
    await inWorld(async (tx, w) => {
      const group = await tx.account.create({ data: { name: 'IT grup beban', accountNumber: `IT${YEAR}-G-${tag()}`, accountType: 'EXPENSE', rootType: 'EXPENSE', isGroup: true } });
      const inactive = await tx.account.create({ data: { name: 'IT beban lama', accountNumber: `IT${YEAR}-N-${tag()}`, accountType: 'EXPENSE', rootType: 'EXPENSE', isActive: false } });
      const taxed = await leaf(tx, 'PPN', 'EXPENSE', 'OPERATING_EXPENSE', 'OPERATING');
      await mapRegisterRole(tx, 'TAX_INPUT', taxed.id);
      const r = w.registers;
      const refused: ReadonlyArray<readonly [string, string, string]> = [
        ['fixed asset', r.fixedAsset.id, ACCOUNT_ROOT_TYPE],
        ['accumulated depreciation', r.accumulated.id, ACCOUNT_ROOT_TYPE],
        ['project guarantee', r.guarantee.id, ACCOUNT_ROOT_TYPE],
        ['employee advance', r.employeeAdvance.id, ACCOUNT_ROOT_TYPE],
        ['reimbursement payable', r.reimbursePayable.id, ACCOUNT_ROOT_TYPE],
        ['receivable', await mapped(tx, 'AR'), ACCOUNT_ROOT_TYPE],
        ['payable', await mapped(tx, 'AP'), ACCOUNT_ROOT_TYPE],
        ['supplier deposit', await mapped(tx, 'VENDOR_DEPOSIT'), ACCOUNT_ROOT_TYPE],
        ['inventory', await mapped(tx, 'INVENTORY'), ACCOUNT_ROOT_TYPE],
        ['cash', w.accounts.cash.id, ACCOUNT_ROOT_TYPE],
        ['input VAT', taxed.id, ACCOUNT_CONTROL],
        ['group', group.id, ACCOUNT_GROUP],
        ['inactive', inactive.id, ACCOUNT_INACTIVE],
        ['unknown', '00000000-0000-4000-8000-000000000000', ACCOUNT_NOT_FOUND],
      ];
      // The cash account is not the source here, so the debit check answers and not "same account".
      const otherCash = await leaf(tx, 'KAS2', 'ASSET', 'CURRENT_ASSET', 'CASH');
      await tx.systemAccountMapping.create({ data: { role: 'CASH', accountId: otherCash.id, sortOrder: 901 } });
      const before = await written(tx);
      for (const [kind, method] of PATHS) {
        for (const [what, accountId, code] of refused) {
          const res = await pay(w, kind, method, { accountId, creditAccountId: method === 'JOURNAL' ? otherCash.id : null });
          expect([res.status, res.body.code], `${kind} ${method} ${what}: ${JSON.stringify(res.body)}`).toEqual([400, code]);
        }
      }
      expect(await written(tx)).toEqual(before);
      expect((await tx.gaVehicleTax.findUniqueOrThrow({ where: { id: w.bills.VEHICLE_TAX } })).journalEntryId).toBeNull();
    });
  }, 180_000);

  it('refuses an account mapped to PREPAID_EXPENSE that a register uses too, mapped or on an asset only', async () => {
    await inWorld(async (tx, w) => {
      const { fixedAsset, accumulated, depreciationExpense } = w.registers;
      // Only the asset row names this one: ACCUM_DEPRECIATION does not map it.
      const onAssetOnly = await leaf(tx, 'AKUM-LAMA', 'ASSET', 'NON_CURRENT_ASSET', 'INVESTING');
      await createAsset(tx, w, { asset: fixedAsset, accum: onAssetOnly, expense: depreciationExpense }, { acquired: DAY, cost: AMOUNT });
      const before = await written(tx);
      for (const [i, [what, account]] of Object.entries({ fixedAsset, accumulated, onAssetOnly }).entries()) {
        await tx.systemAccountMapping.create({ data: { role: 'PREPAID_EXPENSE', accountId: account.id, sortOrder: 900 + i } });
        for (const [kind, method] of PATHS) {
          const res = await pay(w, kind, method, { accountId: account.id, creditAccountId: method === 'JOURNAL' ? w.accounts.cash.id : null });
          expect([res.status, res.body.code], `${kind} ${method} ${what}: ${JSON.stringify(res.body)}`).toEqual([400, ACCOUNT_CONTROL]);
        }
      }
      expect(await written(tx)).toEqual(before);
    });
  }, 120_000);

  it('pays only from an account mapped to CASH, by id, and says so in both languages', async () => {
    await inWorld(async (tx, w) => {
      // Numbered next to the cash accounts, but not mapped.
      const looksLikeCash = await tx.account.create({
        data: { name: 'Kas titipan', accountNumber: `1.1.${YEAR}`, accountType: 'ASSET', rootType: 'ASSET', reportGroup: 'CURRENT_ASSET', cashFlowCategory: 'CASH' },
      });
      const before = await written(tx);
      for (const kind of ['VEHICLE_TAX', 'MATERIAL_REQUEST'] as const) {
        for (const creditAccountId of [looksLikeCash.id, w.registers.reimbursePayable.id, await mapped(tx, 'AP')]) {
          const res = await pay(w, kind, 'JOURNAL', { accountId: w.accounts.expense.id, creditAccountId });
          expect([res.status, res.body.code], JSON.stringify(res.body)).toEqual([400, ACCOUNT_ROLE_REQUIRED]);
        }
      }
      expect(await written(tx)).toEqual(before);

      const message = `Akun kas/bank pembayaran: akun 1.1.${YEAR} Kas titipan tidak dipetakan sebagai akun Kas & Bank di Akun Sistem.`;
      const res = await pay(w, 'VEHICLE_TAX', 'JOURNAL', { accountId: w.accounts.expense.id, creditAccountId: looksLikeCash.id });
      expect(res.body.error).toBe(message);
      expect(translateMessage(message, 'en')).toBe(`Payment cash/bank account: account 1.1.${YEAR} Kas titipan is not mapped as a Cash & Bank account in System Accounts.`);
      const asset = await pay(w, 'VEHICLE_TAX', 'JOURNAL', { accountId: w.registers.fixedAsset.id, creditAccountId: w.accounts.cash.id });
      const { accountNumber, name } = await tx.account.findUniqueOrThrow({ where: { id: w.registers.fixedAsset.id } });
      expect(asset.body.error).toBe(`Akun beban: akun ${accountNumber} ${name} bertipe ASSET, seharusnya EXPENSE atau akun yang dipetakan sebagai Biaya Dibayar Dimuka di Akun Sistem.`);
      expect(translateMessage(asset.body.error, 'en')).toBe(`Expense account: account ${accountNumber} ${name} is of type ASSET; expected EXPENSE or an account mapped as Prepaid expense in System Accounts.`);

      await tx.systemAccountMapping.deleteMany({ where: { role: 'CASH' } });
      systemAccounts.invalidateCache();
      const unmapped = await pay(w, 'VEHICLE_TAX', 'JOURNAL', { accountId: w.accounts.expense.id });
      expect([unmapped.status, unmapped.body.code]).toEqual([400, ACCOUNT_MAPPING_MISSING]);
    });
  }, 120_000);

  it.each(PATHS)('%s by %s still takes an expense account and a prepaid one', async (kind, method) => {
    for (const pick of ['expense', 'prepaid'] as const) {
      await inWorld(async (tx, w) => {
        const prepaid = await leaf(tx, 'DIMUKA', 'ASSET', 'CURRENT_ASSET', 'OPERATING');
        await tx.systemAccountMapping.create({ data: { role: 'PREPAID_EXPENSE', accountId: prepaid.id, sortOrder: 900 } });
        const accountId = pick === 'expense' ? w.accounts.expense.id : prepaid.id;
        const res = await pay(w, kind, method, { accountId, creditAccountId: method === 'JOURNAL' ? w.accounts.cash.id : null });
        expect(res.status, JSON.stringify(res.body)).toBe(200);
        const items = await tx.journalItem.findMany({ where: { journalEntryId: res.body.data.journalEntryId } });
        const credit = method === 'JOURNAL' ? w.accounts.cash.id : await mapped(tx, 'AP');
        expect(items.map((i) => [i.accountId, Number(i.debit), Number(i.credit)]).sort()).toEqual([[accountId, AMOUNT, 0], [credit, 0, AMOUNT]].sort());
        await assertReportsAgree(tx, { day: `${YEAR}-12-31`, fyStart: `${YEAR}-01-01` });
      });
    }
  }, 180_000);

  it('the default expense account passes the same check', async () => {
    await inWorld(async (tx, w) => {
      const byNumber = await tx.account.findFirstOrThrow({ where: { accountNumber: '6.41', isGroup: false } });
      await tx.account.update({ where: { id: byNumber.id }, data: { isActive: false } });
      const refused = await pay(w, 'VEHICLE_TAX', 'JOURNAL', {});
      expect([refused.status, refused.body.code]).toEqual([400, ACCOUNT_INACTIVE]);
      await tx.account.update({ where: { id: byNumber.id }, data: { isActive: true } });
      const res = await pay(w, 'VEHICLE_TAX', 'JOURNAL', {});
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect([res.body.data.accountId, res.body.data.creditAccountId]).toEqual([byNumber.id, await mapped(tx, 'CASH')]);
    });
  }, 120_000);
});

d('EAM bill payment date (14.9)', () => {
  it('refuses a payment without a real date instead of posting on the document date', async () => {
    await inWorld(async (tx, w) => {
      const before = await written(tx);
      for (const [kind, method] of PATHS) {
        const creditAccountId = method === 'JOURNAL' ? w.accounts.cash.id : null;
        for (const date of [undefined, null, '', '10/03/2541', `${YEAR}-02-31`, `${YEAR}-03`]) {
          const res = await pay(w, kind, method, { creditAccountId, date });
          expect([res.status, res.body.error], `${kind} ${method} ${date}`).toEqual([400, 'Tanggal pembayaran tagihan wajib diisi dengan tanggal yang benar (YYYY-MM-DD).']);
          expect(translateMessage(res.body.error, 'en')).toBe('A valid bill payment date is required (YYYY-MM-DD).');
        }
        if (method === 'PURCHASE_INVOICE') {
          const res = await pay(w, kind, method, { dueDate: `${YEAR}-02-31` });
          expect([res.status, res.body.error]).toEqual([400, 'Jatuh tempo tagihan bukan tanggal yang benar (YYYY-MM-DD).']);
          expect(translateMessage(res.body.error, 'en')).toBe('The bill due date is not a valid date (YYYY-MM-DD).');
        }
      }
      expect(await written(tx)).toEqual(before);
    });
  }, 120_000);

  it('posts on the given date, also when it comes with a time part', async () => {
    await inWorld(async (tx, w) => {
      const res = await pay(w, 'VEHICLE_TAX', 'JOURNAL', { creditAccountId: w.accounts.cash.id, date: `${YEAR}-04-05T00:00:00.000Z` });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      const { journalEntryId, paidAt } = await tx.gaVehicleTax.findUniqueOrThrow({ where: { id: w.bills.VEHICLE_TAX } });
      const journal = await tx.journalEntry.findUniqueOrThrow({ where: { id: journalEntryId! } });
      expect([paidAt, journal.date].map((day) => day!.toISOString().slice(0, 10))).toEqual([`${YEAR}-04-05`, `${YEAR}-04-05`]);
    });
  }, 60_000);

  it('still posts a service journal without a date: it is always on the date of the service log', async () => {
    await inWorld(async (_tx, w) => {
      const res = await pay(w, 'SERVICE_LOG', 'JOURNAL', { creditAccountId: w.accounts.cash.id, date: undefined });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
    });
  }, 60_000);
});

d('EAM bill paid with another amount than the bill (14.116)', () => {
  const REFUSAL = 'Nominal Rp 400.000 berbeda dari nilai tagihan Rp 1.000.000. Tagihan akan selesai dengan nominal itu dan selisih Rp 600.000 tidak ditagih lagi. '
    + 'Konfirmasi dulu bahwa ini memang nilai akhirnya. Untuk bayar bertahap, pakai metode Invoice Pembelian dengan nilai penuh, lalu catat tiap pembayarannya di menu Transaksi Kas & Bank.';

  it('refuses it on every path without the confirmation, writes nothing, and says why in both languages', async () => {
    await inWorld(async (tx, w) => {
      const before = await written(tx);
      for (const [kind, method] of PATHS) {
        for (const extra of [{}, { confirmFinalAmount: false }]) {
          const res = await pay(w, kind, method, { creditAccountId: method === 'JOURNAL' ? w.accounts.cash.id : null, amount: 400_000, ...extra });
          expect([res.status, res.body.code, res.body.error], `${kind} ${method}`).toEqual([409, GA_BILL_AMOUNT_DIFFERS, REFUSAL]);
        }
        const more = await pay(w, kind, method, { creditAccountId: method === 'JOURNAL' ? w.accounts.cash.id : null, amount: AMOUNT + 0.5 });
        expect(more.body.code).toBe(GA_BILL_AMOUNT_DIFFERS);
        expect(more.body.error).toContain('selisih lebih Rp 0,5');
        expect(translateMessage(more.body.error, 'en')).toMatch(/^The amount of Rp /);
      }
      expect(translateMessage(REFUSAL, 'en')).toBe('The amount of Rp 400.000 differs from the bill of Rp 1.000.000. The bill will be settled with that amount and the difference of Rp 600.000 is no longer billed. '
        + 'Confirm first that this is really the final amount. For payments in parts, use the purchase Invoice method with the full amount, then record each payment in Cash & bank transactions.');
      expect(await written(tx)).toEqual(before);
    });
  }, 120_000);

  it.each(PATHS)('%s by %s posts the confirmed amount, and the bill amount without a confirmation', async (kind, method) => {
    for (const [amount, extra] of [[400_000, { amount: 400_000, confirmFinalAmount: true }], [AMOUNT, { amount: AMOUNT }]] as const) {
      await inWorld(async (tx, w) => {
        const res = await pay(w, kind, method, { creditAccountId: method === 'JOURNAL' ? w.accounts.cash.id : null, ...extra });
        expect(res.status, JSON.stringify(res.body)).toBe(200);
        const items = await tx.journalItem.findMany({ where: { journalEntryId: res.body.data.journalEntryId } });
        expect(items.reduce((sum, i) => sum + Number(i.debit), 0)).toBe(amount);
      });
    }
  }, 120_000);

  it('a bill without an amount takes the one that is typed', async () => {
    await inWorld(async (tx, w) => {
      await tx.gaVehicleTax.update({ where: { id: w.bills.VEHICLE_TAX }, data: { amount: null } });
      const res = await pay(w, 'VEHICLE_TAX', 'JOURNAL', { creditAccountId: w.accounts.cash.id, amount: 400_000 });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
    });
  }, 60_000);
});
