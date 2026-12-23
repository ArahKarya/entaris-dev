// Plan of a legacy data repair (plan step 11 §2.2, PR-11.F1a): the rows a script found, their class,
// and the hash an approval binds to. The names and shapes here are a contract between the step-11
// branches; extend them, never rename.
//
// A dry run reads inside readPlanTx (READ ONLY, one snapshot) and never calls a service that checks a
// period or locks rows: those take FOR SHARE locks, which a READ ONLY transaction refuses.
// periodStatusNoLock answers the same question without a lock; the apply asks it again with locks
// (assertRepairPeriodsOpen).

import type { Prisma } from '@prisma/client';
import type { PeriodRef } from '../../utils/periodGuard';
import type { CorrectionLine } from './repairCorrections';

export type Tx = Prisma.TransactionClient;

/** What may happen to a row (plan §2.4). Only `repair` and `irreversible`, or a row with choices, is ever written. */
export type RepairClass =
  | 'repair'
  | 'review'
  | 'closed-year'
  | 'period-locked'
  | 'no-fiscal-year'
  | 'handled-elsewhere'
  | 'irreversible';

/** Difference of one party role or register account, before and after the row. */
export interface ImpactRow {
  scope: 'party' | 'register';
  role: string;
  key: string;
  label: string;
  before: Prisma.Decimal;
  after: Prisma.Decimal;
}

export interface RepairPlanRow {
  /** Stable between runs, segments without ':' (e.g. 'JE-<journalId>'). */
  key: string;
  cls: RepairClass;
  /** Verb of the script, e.g. 'void-ale'. */
  action: string;
  /** Subclass, e.g. 'legacy-cxl-other'. */
  cause?: string;
  /** rowFingerprint of the row's class, action and facts (ledger row ids, amounts, status, fiscal years). */
  fingerprint: string;
  fiscalYear: string | null;
  yearClosed: boolean;
  /** Year the error comes from (counter account rule, question #17). */
  originFiscalYear: string | null;
  originClosed: boolean;
  amount: Prisma.Decimal | null;
  impact?: ImpactRow[];
  /** `document`, `date`, `accounts` and `party` fill their own CSV columns, the rest goes to `detail`. */
  detail: Record<string, string | number | null>;
  /**
   * Decisions the accountant may give; the first is the default. An entry ending in ':' takes a value
   * after it ('counter:' accepts 'counter:6.38'). 'skip' is always accepted.
   */
  choices?: readonly string[];
  /** Proposed correction journal for corrections.csv (repairCorrections.ts). */
  correction?: CorrectionLine[];
}

export interface RepairPlan {
  script: string;
  version: number;
  rows: RepairPlanRow[];
  /** sha256 over key + fingerprint of the rows an approval covers (needsApproval), ordered by key. */
  planHash: string;
}

export interface PeriodStatus {
  /** Null when every date and stored year is open and after the lock date. */
  cls: Extract<RepairClass, 'closed-year' | 'period-locked' | 'no-fiscal-year'> | null;
  /** Name of the first reference's fiscal year. */
  fiscalYear: string | null;
  yearClosed: boolean;
}

export declare function rowFingerprint(cls: RepairClass, action: string, facts: unknown): string;
export declare function needsApproval(row: Pick<RepairPlanRow, 'cls' | 'choices'>): boolean;
export declare function planHashOf(rows: Readonly<Record<string, string>>): string;
export declare function buildRepairPlan(script: string, version: number, rows: readonly RepairPlanRow[]): RepairPlan;
export declare function readPlanTx<T>(fn: (tx: Tx) => Promise<T>, opts?: { timeoutMs?: number }): Promise<T>;
export declare function periodStatusNoLock(tx: Tx, refs: readonly PeriodRef[]): Promise<PeriodStatus>;
export declare function assertRepairPeriodsOpen(tx: Tx, refs: readonly PeriodRef[]): Promise<void>;
