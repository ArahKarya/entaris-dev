import Decimal from 'decimal.js';
import type { Prisma } from '@prisma/client';
import type { SystemAccountRole } from '../../types/systemAccounts';
import { systemAccounts } from '../../services/systemAccounts';
import { createPaymentRequestInTx, payPaymentRequestInTx } from '../../services/paymentRequestService';
import { findReimbursePayableDiffs } from '../../services/paymentRequest/reimbursePayableCheck';
import fixedAssetsRouter from '../../routes/fixedAssets';
import projectGuaranteesRouter from '../../routes/projectGuarantees';
import recurringRouter from '../../routes/recurring';
import { createCapUser } from './rbacFixture';
import { createReportWorld, leaf, mapCashAccount, type ReportAccount, type ReportWorld } from './reportFixture';
import { callRoute, type RouteResult } from './routeHarness';

type Tx = Prisma.TransactionClient;

const tag = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`.toUpperCase();

/**
 * Register fixture (plan step 10 §2.8): the report world plus a leaf for every register role, mapped
 * inside the caller's rollback transaction, and builders that create documents through the real routes
 * and services. Mock lib/prisma onto the test transaction with routeHarness txPrismaProxy; invalidate
 * the system-account cache again once the transaction has rolled back.
 */
export interface RegisterWorld extends ReportWorld {
  registers: Record<
    'fixedAsset' | 'accumulated' | 'depreciationExpense' | 'disposal' | 'guarantee' | 'employeeAdvance' | 'reimbursePayable',
    ReportAccount
  >;
}

/** Makes `accountId` the only account of a role, inside the rollback transaction. */
export async function mapRegisterRole(tx: Tx, role: SystemAccountRole, accountId: string): Promise<void> {
  await tx.systemAccountMapping.deleteMany({ where: { role } });
  await tx.systemAccountMapping.create({ data: { role, accountId } });
  systemAccounts.invalidateCache();
}

/** Adds `accountId` to a multi-account role next to the accounts mapped already. */
async function addRegisterRole(tx: Tx, role: SystemAccountRole, accountId: string): Promise<void> {
  await tx.systemAccountMapping.create({ data: { role, accountId, sortOrder: 900 } });
}

/** Builds the world; the leaves carry the report attributes of their seed counterparts (1.6, 1.7, 1.8, 1.5.6, 6.2x, 8.6). */
export async function createRegisterWorld(tx: Tx, year: number): Promise<RegisterWorld> {
  const world = await createReportWorld(tx, year);
  const registers = {
    fixedAsset: await leaf(tx, 'ASET', 'ASSET', 'NON_CURRENT_ASSET', 'INVESTING'),
    accumulated: await leaf(tx, 'AKUMULASI', 'ASSET', 'NON_CURRENT_ASSET', 'INVESTING'),
    depreciationExpense: await leaf(tx, 'SUSUT', 'EXPENSE', 'OPERATING_EXPENSE', 'OPERATING'),
    disposal: await leaf(tx, 'PELEPASAN', 'EXPENSE', 'OTHER_EXPENSE', 'OPERATING'),
    guarantee: await leaf(tx, 'JAMINAN', 'ASSET', 'NON_CURRENT_ASSET', 'INVESTING'),
    employeeAdvance: await leaf(tx, 'KASBON', 'ASSET', 'CURRENT_ASSET', 'OPERATING'),
    reimbursePayable: await leaf(tx, 'REIMBURSE', 'LIABILITY', 'CURRENT_LIABILITY', 'OPERATING'),
  };
  await mapCashAccount(tx, world.accounts.cash.id);
  await addRegisterRole(tx, 'FIXED_ASSET', registers.fixedAsset.id);
  await addRegisterRole(tx, 'ACCUM_DEPRECIATION', registers.accumulated.id);
  await addRegisterRole(tx, 'DEPRECIATION_EXPENSE', registers.depreciationExpense.id);
  await mapRegisterRole(tx, 'ASSET_DISPOSAL_GAIN_LOSS', registers.disposal.id);
  await mapRegisterRole(tx, 'PROJECT_GUARANTEE', registers.guarantee.id);
  await mapRegisterRole(tx, 'EMPLOYEE_ADVANCE', registers.employeeAdvance.id);
  await mapRegisterRole(tx, 'EMPLOYEE_REIMBURSE_PAYABLE', registers.reimbursePayable.id);
  return { ...world, registers };
}

function created(what: string, result: RouteResult): { id: string } & Record<string, unknown> {
  if (result.status !== 201) throw new Error(`${what}: HTTP ${result.status} ${JSON.stringify(result.body)}`);
  return result.body;
}

// ---- fixed assets ----

/** A fixed asset on the world's asset, accumulated and expense leaves, through POST /fixed-assets. */
export async function registerAsset(
  w: RegisterWorld,
  input: { day: string; cost: Decimal.Value; months: number; salvage?: Decimal.Value },
) {
  return created('fixed asset', await callRoute(fixedAssetsRouter, 'post', '/', {
    userId: w.userId,
    body: {
      name: `IT-RG Aset ${tag()}`,
      category: 'IT-RG',
      acquisitionDate: input.day,
      acquisitionCost: new Decimal(input.cost).toFixed(2),
      salvageValue: new Decimal(input.salvage ?? 0).toFixed(2),
      usefulLifeMonths: input.months,
      assetAccountId: w.registers.fixedAsset.id,
      depreciationAccountId: w.registers.depreciationExpense.id,
      accumulatedDepAccountId: w.registers.accumulated.id,
    },
  }));
}

// ---- recurring templates ----

/** A journal template debiting the expense leaf and crediting cash, through POST /recurring. */
export async function journalTemplate(
  w: RegisterWorld,
  input: { nextRunDay: string; amount: Decimal.Value; frequency?: 'daily' | 'weekly' | 'monthly' | 'quarterly' | 'yearly'; dayOfMonth?: number },
) {
  const amount = new Decimal(input.amount).toFixed(2);
  return created('recurring template', await callRoute(recurringRouter, 'post', '/', {
    userId: w.userId,
    body: {
      name: `IT-RG Template ${tag()}`,
      templateType: 'journal',
      frequency: input.frequency ?? 'monthly',
      dayOfMonth: input.dayOfMonth ?? null,
      nextRunDate: input.nextRunDay,
      templateData: {
        narration: 'IT-RG jurnal berulang',
        items: [
          { accountId: w.accounts.expense.id, debit: amount, credit: 0 },
          { accountId: w.accounts.cash.id, debit: 0, credit: amount },
        ],
      },
    },
  }));
}

// ---- project guarantees ----

/** A guarantee paid from the world's cash account to its Customer, through POST /project-guarantees. */
export async function depositGuarantee(w: RegisterWorld, input: { day: string; amount: Decimal.Value }) {
  return created('project guarantee', await callRoute(projectGuaranteesRouter, 'post', '/', {
    userId: w.userId,
    body: {
      date: input.day,
      partyId: w.customer.id,
      guaranteeType: 'Pelaksanaan',
      projectName: `IT-RG Proyek ${tag()}`,
      amount: new Decimal(input.amount).toFixed(2),
      accountId: w.accounts.cash.id,
    },
  }));
}

// ---- payment requests ----

/**
 * An employee cash advance paid from the world's cash account by a finance user, with its settlement
 * open. The approval steps are not what a register test looks at: the request goes straight to APPROVED.
 */
export async function paidAdvance(tx: Tx, w: RegisterWorld, input: { day: string; amount: Decimal.Value }) {
  const type = await tx.paymentRequestType.create({
    data: { code: `ITRG-${tag()}`, name: 'IT-RG Uang muka', kind: 'CASH_ADVANCE', requiresSettlement: true },
  });
  const requester = await createCapUser(tx, []);
  const payer = await createCapUser(tx, [], { perms: { payment_request: 'edit' } });
  const request = await createPaymentRequestInTx(
    tx,
    { id: requester.userId, role: requester.role, isSuperAdmin: false, isFinance: false },
    {
      typeId: type.id,
      payeeKind: 'EMPLOYEE',
      payeeName: 'IT-RG Karyawan',
      purpose: 'IT-RG uang muka',
      lines: [{ description: 'Uang muka', amount: new Decimal(input.amount).toNumber() }],
    },
  );
  await tx.paymentRequest.update({ where: { id: request.id }, data: { status: 'APPROVED' } });
  const finance = { id: payer.userId, role: payer.role, isSuperAdmin: false, isFinance: true };
  const paid = await payPaymentRequestInTx(tx, request.id, finance, { cashAccountId: w.accounts.cash.id, paymentDate: input.day });
  return { request: paid.request, journal: paid.journal, employeeId: requester.userId, finance };
}

// ---- register vs GL ----

/** One account of a register check, the shape every finder returns (plan step 10 §2.8). */
export interface RegisterDiff {
  accountId: string;
  accountNumber: string;
  name: string;
  gl: Decimal.Value;
  register: Decimal.Value;
  difference: Decimal.Value;
  note?: string;
}

export type RegisterName = 'assets' | 'guarantees' | 'advances' | 'reimbursements';
type RegisterFinder = (db: Tx, opts: { asOf: string }) => Promise<readonly RegisterDiff[]>;

/** The finder of each register, added by the change that builds it (assets, guarantees, advances, reimbursements). */
const REGISTER_FINDERS: Partial<Record<RegisterName, RegisterFinder>> = {
  reimbursements: findReimbursePayableDiffs,
};

/** Difference per account of the named registers as of a day, zero differences left out. */
export type RegisterSnapshot = ReadonlyMap<string, Decimal>;

/** Reads the register differences; take one before the fixture posts and pass it to assertRegistersMatchGl. */
export async function registerDifferences(db: Tx, asOf: string, registers: readonly RegisterName[]): Promise<RegisterSnapshot> {
  const out = new Map<string, Decimal>();
  for (const name of registers) {
    const finder = REGISTER_FINDERS[name];
    if (!finder) throw new Error(`register fixture: no finder for "${name}" on this branch`);
    for (const row of await finder(db, { asOf })) {
      const difference = new Decimal(row.difference.toString());
      if (!difference.isZero()) out.set(`${name}:${row.accountId}`, difference);
    }
  }
  return out;
}

/**
 * The registers equal the general ledger as of business day `asOf`, apart from differences the
 * database already had in `before` (registerDifferences for the same day and registers): a shared
 * database may hold old differences, a fixture must not add or change one.
 */
export async function assertRegistersMatchGl(
  db: Tx,
  asOf: string,
  scope: { registers: readonly RegisterName[]; before?: RegisterSnapshot },
): Promise<void> {
  const before: RegisterSnapshot = scope.before ?? new Map();
  const after = await registerDifferences(db, asOf, scope.registers);
  const changed = [...new Set([...before.keys(), ...after.keys()])]
    .map((key) => ({ key, was: before.get(key) ?? new Decimal(0), is: after.get(key) ?? new Decimal(0) }))
    .filter((c) => !c.was.eq(c.is));
  if (changed.length > 0) {
    throw new Error(`registers differ from the GL on ${asOf}: ${changed.map((c) => `${c.key} ${c.was.toFixed(2)} -> ${c.is.toFixed(2)}`).join('; ')}`);
  }
}
