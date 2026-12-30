// Hand-made journals on control accounts (rule 40). A line on a receivable, payable, inventory, tax, GRNI
// or asset account takes the right journal.control and a reason; a line on retained earnings (3.2) also
// names the closed year it corrects, one that can no longer be reopened. Accounts closed to everybody
// (deposits, guarantees, employee advances, 1.2.6) are left to the account rule of postJournal.

import type { Prisma } from '@prisma/client';
import { businessToday } from '../../utils/businessDate';
import { BusinessError } from '../../utils/errors';
import { lastReopenDay } from '../fiscalYearReopen';
import {
  loadRuleControlMap,
  MANUAL_CONTROL_KINDS,
  manualJournalRule,
  RETAINED_EARNINGS_ROLE,
  restrictedKindProblem,
  type RestrictedKind,
} from './accountGuard';

type Tx = Prisma.TransactionClient;
export type ControlKinds = ReadonlyMap<string, readonly RestrictedKind[]>;

/** Error code: a journal on a control account without a reason. */
export const JOURNAL_CONTROL_REASON_REQUIRED = 'JOURNAL_CONTROL_REASON_REQUIRED';
/** Error code: a line on retained earnings without the closed year it corrects, or a year without such a line. */
export const JOURNAL_ORIGIN_YEAR_REQUIRED = 'JOURNAL_ORIGIN_YEAR_REQUIRED';
export const JOURNAL_ORIGIN_YEAR_UNUSED = 'JOURNAL_ORIGIN_YEAR_UNUSED';
/** Error code: the corrected year is open or can still be reopened, so the correction belongs in that year. */
export const JOURNAL_ORIGIN_YEAR_REOPENABLE = 'JOURNAL_ORIGIN_YEAR_REOPENABLE';

export const CONTROL_REASON_MIN = 10;

export interface ControlJournalInput {
  accountIds: readonly string[];
  /** The poster holds journal.control. */
  canControl: boolean;
  controlReason?: string | null;
  originFiscalYearId?: string | null;
}

/** What the journal stores; both null on a journal without a control account. */
export interface ControlJournalData {
  controlReason: string | null;
  originFiscalYearId: string | null;
}

export const NO_CONTROL: ControlJournalData = { controlReason: null, originFiscalYearId: null };

/** Account id -> the kinds a hand-made journal restricts. */
export const loadManualControlKinds = (tx: Tx): Promise<ControlKinds> => loadRuleControlMap(tx, manualJournalRule(true));

/** Kinds a journal.control holder may post to. */
export const isManualControl = (kinds: readonly RestrictedKind[] | undefined): kinds is readonly RestrictedKind[] =>
  !!kinds && kinds.length > 0 && kinds.every((kind) => (MANUAL_CONTROL_KINDS as readonly string[]).includes(kind));

async function assertHasRight(tx: Tx, accountId: string, kinds: readonly RestrictedKind[]): Promise<void> {
  const account = await tx.account.findUniqueOrThrow({ where: { id: accountId }, select: { accountNumber: true, name: true } });
  const problem = restrictedKindProblem(account, manualJournalRule(false), kinds);
  if (problem) throw new BusinessError(problem.message, problem.code, 403);
}

/** The year a line on 3.2 corrects: closed, and past its last day to reopen. */
async function assertOriginYear(tx: Tx, fiscalYearId: string | null | undefined): Promise<string> {
  if (!fiscalYearId) {
    throw new BusinessError('Baris ke akun Laba Ditahan wajib menyebut tahun buku yang dikoreksi (Koreksi tahun).', JOURNAL_ORIGIN_YEAR_REQUIRED);
  }
  const year = await tx.fiscalYear.findUnique({ where: { id: fiscalYearId } });
  if (!year) throw new BusinessError('Tahun buku yang dikoreksi tidak ditemukan.', JOURNAL_ORIGIN_YEAR_REQUIRED);
  if (!year.isClosed) {
    throw new BusinessError(`Tahun buku ${year.name} belum ditutup. Catat koreksinya langsung di tahun itu, bukan ke Laba Ditahan.`, JOURNAL_ORIGIN_YEAR_REOPENABLE);
  }
  const deadline = lastReopenDay(year);
  if (businessToday() <= deadline) {
    throw new BusinessError(
      `Tahun buku ${year.name} masih bisa dibuka kembali sampai ${deadline}. Minta Super Admin membukanya, lalu catat koreksinya di tahun itu.`,
      JOURNAL_ORIGIN_YEAR_REOPENABLE,
    );
  }
  return year.id;
}

/** Checks right, reason and corrected year; returns what to store. `kinds`: a map loaded before, for many journals. */
export async function checkControlJournal(tx: Tx, input: ControlJournalInput, kinds?: ControlKinds): Promise<ControlJournalData> {
  const known = kinds ?? (await loadManualControlKinds(tx));
  const touched = [...new Set(input.accountIds)].filter((id) => isManualControl(known.get(id)));
  const toRetained = touched.some((id) => known.get(id)!.includes(RETAINED_EARNINGS_ROLE));
  if (input.originFiscalYearId && !toRetained) {
    throw new BusinessError('Koreksi tahun hanya diisi untuk jurnal dengan baris ke akun Laba Ditahan.', JOURNAL_ORIGIN_YEAR_UNUSED);
  }
  if (touched.length === 0) return NO_CONTROL;
  if (!input.canControl) await assertHasRight(tx, touched[0]!, known.get(touched[0]!)!);

  const controlReason = input.controlReason?.trim() ?? '';
  if (controlReason.length < CONTROL_REASON_MIN) {
    throw new BusinessError('Jurnal ke akun kontrol wajib memuat alasan (minimal 10 karakter).', JOURNAL_CONTROL_REASON_REQUIRED);
  }
  return { controlReason, originFiscalYearId: toRetained ? await assertOriginYear(tx, input.originFiscalYearId) : null };
}
