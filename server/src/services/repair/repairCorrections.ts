// corrections.csv (plan step 11 §2.4): the correction journals a repair proposes for rows it may not
// write itself, mostly of closed years. The accountant reviews the file and 11.G1 posts it.

import type { Prisma } from '@prisma/client';
import type { RepairPlanRow, Tx } from './repairPlan';

/** 'party-adjust' is posted as a manual adjustment of the party (question #20), 'doc' is not. */
export type CorrectionKind = 'doc' | 'party-adjust';

/** One proposed journal line; the lines of a plan row form one journal. */
export interface CorrectionLine {
  kind: CorrectionKind;
  accountNumber: string;
  debit: Prisma.Decimal;
  credit: Prisma.Decimal;
  partyCode?: string | null;
  /** Takes a partyless balance, or the balance of a group or inactive account, down (plan §2.3). */
  from?: boolean;
  memo?: string;
}

/** One line of the file. `date` is blank for the business day of the apply (question #3). */
export interface CorrectionCsvRow {
  key: string;
  date: string;
  kind: CorrectionKind;
  accountNumber: string;
  debit: Prisma.Decimal;
  credit: Prisma.Decimal;
  partyCode: string | null;
  from: boolean;
  memo: string;
  /** `<script>:<row key>`, with the way out when the status is 'review'. */
  finding: string;
  originFiscalYear: string | null;
  originClosed: boolean;
  /** Revenue or expense account that Retained Earnings stands in for (question #17). */
  counter: string | null;
  /** 'review': 11.G1 refuses to post the group. */
  status: 'proposed' | 'review';
  decision: string;
}

export declare function correctionRows(tx: Tx, script: string, rows: readonly RepairPlanRow[]): Promise<CorrectionCsvRow[]>;
export declare function writeCorrectionsCsv(file: string, rows: readonly CorrectionCsvRow[]): void;
export declare function parseCorrectionsCsv(text: string): CorrectionCsvRow[];
