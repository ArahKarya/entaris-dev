// Files of a repair dry run (plan step 11 §2.2): the CSV the accountant reads, the manifest an apply
// is checked against, and the effective CSV of the dry run with decisions.

import type { Prisma, RootType } from '@prisma/client';
import type { ApprovedRow } from './repairApproval';
import type { RepairPlan, Tx } from './repairPlan';

/** The database a manifest belongs to. Host and port decide only when neither side could read systemIdentifier. */
export interface InstanceIdentity {
  systemIdentifier: string | null;
  host: string;
  port: number;
  database: string;
  databaseOid: string;
}

export interface RepairManifest {
  script: string;
  version: number;
  instance: InstanceIdentity;
  /** Script-specific flags the plan was made with (e.g. phase); the apply must repeat them. */
  options: Record<string, string>;
  planHash: string;
  /** key -> fingerprint of the rows an approval covers. */
  rows: Record<string, string>;
  /** Null while the plan has rows to decide and the dry run had no --decisions. */
  approvalHash: string | null;
  createdAt: string;
  expiresAt: string;
  operator: string | null;
}

/** One line of the journal a row would post, for the effective CSV. */
export interface EffectiveLine {
  accountNumber: string;
  accountName: string;
  rootType: RootType;
  debit: Prisma.Decimal;
  credit: Prisma.Decimal;
  party?: string | null;
  fiscalYear: string;
}

/** Last columns of a plan row in the CSV. */
export interface RowMark {
  decision?: string;
  applied?: string;
  runId?: string;
  approvedBy?: string;
}

export declare function readInstance(tx: Tx, databaseUrl?: string): Promise<InstanceIdentity>;
export declare function sameInstance(a: InstanceIdentity, b: InstanceIdentity): boolean;
export declare function buildManifest(
  plan: RepairPlan,
  input: Pick<RepairManifest, 'instance' | 'options' | 'approvalHash' | 'operator'> & { now: Date },
): RepairManifest;
export declare function parseManifest(text: string): RepairManifest;
export declare function writeCsv(file: string, header: readonly string[], rows: Iterable<readonly unknown[]>, overwrite?: boolean): void;
export declare function readCsv(text: string): Record<string, string>[];
export declare function writePlanCsv(file: string, plan: RepairPlan, marks: ReadonlyMap<string, RowMark>, overwrite?: boolean): void;
export declare function writeEffectiveCsv(file: string, rows: readonly { item: ApprovedRow; lines: readonly EffectiveLine[] }[]): void;
