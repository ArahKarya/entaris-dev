import type { Prisma } from '@prisma/client';
import { systemAccounts } from '../../services/systemAccounts';
import { submitSalesInvoiceInTx } from '../../services/salesInvoiceSubmit';
import { submitPurchaseInvoiceInTx } from '../../services/purchaseInvoiceSubmit';
import { submitPaymentInTx, type PaymentType } from '../../services/paymentSubmit';
import {
  findApSubledgerDiffs, findArSubledgerDiffs, findCustomerDepositCounterDiffs, findCustomerDepositDiffs,
} from '../../services/ledger/arSubledgerCheck';
import { findVendorDepositCounterDiffs, findVendorDepositDiffs } from '../../services/purchasing/purchaseSubledgerCheck';
import { createFiscalYear, ensureOpenYear } from './periodFixture';
import { createPurchaseLineAccount, piServiceLine } from './purchaseFlowFixture';
import { mappedCashAccountId } from './systemAccountNumbers';

type Tx = Prisma.TransactionClient;

const tag = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`.toUpperCase();

export interface PaymentFlowParty {
  id: string;
  name: string;
}

export interface PaymentFlowWorld {
  year: number;
  fyId: string;
  /** The open year after it, with `nextYear`. */
  nextFyId: string | null;
  userId: string;
  customerA: PaymentFlowParty;
  customerB: PaymentFlowParty;
  supplierA: PaymentFlowParty;
  supplierB: PaymentFlowParty;
  /**
   * cash: a cash/bank leaf mapped to CASH that the payments use. expense: the purchase invoice line
   * account (PURCHASE_LINE_RULE). customerDeposit / vendorDeposit / rounding / cogs: leaves mapped to
   * CUSTOMER_DEPOSIT / VENDOR_DEPOSIT / ROUNDING_ACCOUNT / COGS inside the tx (a database may map a
   * role to a group account, which posting refuses; the sales invoice submit resolves COGS).
   */
  accounts: {
    cash: { id: string };
    expense: { id: string };
    customerDeposit: { id: string };
    vendorDeposit: { id: string };
    rounding: { id: string };
    cogs: { id: string };
  };
}

async function leaf(tx: Tx, label: string, type: 'ASSET' | 'LIABILITY' | 'EXPENSE') {
  return tx.account.create({
    data: { name: `IT-PY ${label}`, accountNumber: `IT-PY-${label}-${tag()}`, accountType: type, rootType: type },
  });
}

async function mapRole(tx: Tx, role: string, accountId: string): Promise<void> {
  await tx.systemAccountMapping.deleteMany({ where: { role } });
  await tx.systemAccountMapping.create({ data: { role, accountId } });
}

async function party(tx: Tx, label: string, partyType: 'Customer' | 'Supplier'): Promise<PaymentFlowParty> {
  const p = await tx.party.create({ data: { name: `IT-PY ${label} ${tag()}`, partyType, isActive: true } });
  return { id: p.id, name: p.name };
}

/**
 * Self-contained payment-flow fixture (plan step 8 §2.13), built inside a rollback transaction: a
 * fiscal year, Customer A/B, Supplier A/B, a cash account, a purchase line account, and leaf deposit,
 * rounding and COGS accounts mapped to their roles. Invoices, payments and deposits go through the real
 * services below. Invalidate the system-account cache again once the transaction has rolled back.
 */
export async function createPaymentFlowWorld(tx: Tx, year: number, { nextYear = false }: { nextYear?: boolean } = {}): Promise<PaymentFlowWorld> {
  const fy = await createFiscalYear(tx, { year });
  const next = nextYear ? await ensureOpenYear(tx, year + 1) : null;
  const user = await tx.user.findFirstOrThrow({ where: { role: 'Admin', isActive: true }, orderBy: { createdAt: 'asc' } });
  const cash = { id: await mappedCashAccountId(tx) };
  const customerDeposit = await leaf(tx, 'CDEP', 'LIABILITY');
  const vendorDeposit = await leaf(tx, 'VDEP', 'ASSET');
  const rounding = await leaf(tx, 'RND', 'EXPENSE');
  const cogs = await leaf(tx, 'COGS', 'EXPENSE');
  await mapRole(tx, 'CUSTOMER_DEPOSIT', customerDeposit.id);
  await mapRole(tx, 'VENDOR_DEPOSIT', vendorDeposit.id);
  await mapRole(tx, 'ROUNDING_ACCOUNT', rounding.id);
  await mapRole(tx, 'COGS', cogs.id);
  systemAccounts.invalidateCache();
  const expense = await createPurchaseLineAccount(tx);
  return {
    year, fyId: fy.id, nextFyId: next?.id ?? null, userId: user.id,
    customerA: await party(tx, 'Customer A', 'Customer'),
    customerB: await party(tx, 'Customer B', 'Customer'),
    supplierA: await party(tx, 'Supplier A', 'Supplier'),
    supplierB: await party(tx, 'Supplier B', 'Supplier'),
    accounts: { cash: { id: cash.id }, expense, customerDeposit, vendorDeposit, rounding, cogs },
  };
}

export interface InvoiceInput {
  day: string;
  amount: number;
  /** Default Customer A (sales) / Supplier A (purchase). */
  partyId?: string;
}

/** A sales invoice of one service line (no tax, no stock) through the real service: AR DR `amount`. */
export function salesInvoice(tx: Tx, w: PaymentFlowWorld, input: InvoiceInput) {
  return submitSalesInvoiceInTx(tx, {
    date: input.day,
    partyId: input.partyId ?? w.customerA.id,
    items: [{ itemName: 'IT-PY jasa', itemType: 'service', quantity: 1, rate: input.amount }],
  }, w.userId);
}

/** A purchase invoice of one service line on the world's expense account: AP CR `amount`. */
export function purchaseInvoice(tx: Tx, w: PaymentFlowWorld, input: InvoiceInput) {
  return submitPurchaseInvoiceInTx(tx, {
    date: input.day,
    partyId: input.partyId ?? w.supplierA.id,
    items: [piServiceLine(w.accounts.expense.id, { itemName: 'IT-PY jasa', rate: input.amount, timbanganDiterima: 1 })],
  }, w.userId);
}

export interface PaymentInput {
  day: string;
  amount: number;
  partyId?: string;
}

function submit(tx: Tx, w: PaymentFlowWorld, paymentType: PaymentType, defaultPartyId: string, input: PaymentInput) {
  return submitPaymentInTx(tx, {
    date: input.day, partyId: input.partyId ?? defaultPartyId, paymentType, accountId: w.accounts.cash.id, amount: input.amount,
  }, w.userId);
}

/** A Receive from Customer A (or `partyId`) through the real service; it settles the oldest open invoices. */
export const receive = (tx: Tx, w: PaymentFlowWorld, input: PaymentInput) => submit(tx, w, 'Receive', w.customerA.id, input);

/** A Pay to Supplier A (or `partyId`) through the real service; it settles the oldest open invoices. */
export const pay = (tx: Tx, w: PaymentFlowWorld, input: PaymentInput) => submit(tx, w, 'Pay', w.supplierA.id, input);

/** A Customer deposit (Uang Muka Customer) from Customer A: DR cash / CR CUSTOMER_DEPOSIT. */
export const customerDeposit = (tx: Tx, w: PaymentFlowWorld, input: PaymentInput) => submit(tx, w, 'CustomerDeposit', w.customerA.id, input);

/** A Supplier deposit (Uang Muka Supplier) to Supplier A: DR VENDOR_DEPOSIT / CR cash. */
export const vendorDeposit = (tx: Tx, w: PaymentFlowWorld, input: PaymentInput) => submit(tx, w, 'VendorDeposit', w.supplierA.id, input);

/**
 * Fails when, for the given parties, a subledger differs from the GL (plan step 8 §1 rule 11): AR,
 * AP, Customer deposits, Supplier deposits, and the cached deposit counters of both sides
 * (parties.deposit_balance, parties.customer_deposit_balance).
 */
export async function assertArApClean(tx: Tx, partyIds: readonly string[]): Promise<void> {
  const scope = { partyIds: [...partyIds] };
  const found = [
    ['AR', await findArSubledgerDiffs(tx, scope)],
    ['AP', await findApSubledgerDiffs(tx, scope)],
    ['Customer deposit', await findCustomerDepositDiffs(tx, scope)],
    ['Customer deposit counter', await findCustomerDepositCounterDiffs(tx, scope)],
    ['Supplier deposit', await findVendorDepositDiffs(tx, scope)],
    ['Supplier deposit counter', await findVendorDepositCounterDiffs(tx, scope)],
  ] as const;
  const failures = found.filter(([, diffs]) => diffs.length > 0);
  if (failures.length === 0) return;
  throw new Error(failures.map(([label, diffs]) => `${label} differs from the GL:\n${diffs.map((d) => JSON.stringify(d)).join('\n')}`).join('\n'));
}
