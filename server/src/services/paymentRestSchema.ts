/** Body of POST /payments/:id/rest-decisions. What a decision needs besides an amount is checked here, once. */
import { z } from 'zod';
import { calendarDay } from '../utils/recurringRules';
import { REST_DECISIONS, type RestDecision } from './paymentRestDecisions';

const CURRENCY_DECIMALS = 2;
const day = z.string().refine((v) => calendarDay(v) !== null, 'Tanggal mutasi bank harus berupa tanggal YYYY-MM-DD.');
const text = (max: number, message: string) => z.string().trim().max(max, message).nullable().optional();

/** Money moved, or the amount was typed wrong: somebody compared the bank first. */
const BANK_CHECKED: ReadonlySet<RestDecision> = new Set(['refund', 'move', 'correct']);
const NEEDS_REASON: ReadonlySet<RestDecision> = new Set(['correct', 'leave']);

export const RestDecisionSchema = z.object({
  decision: z.enum(REST_DECISIONS, 'Pilih penyelesaian kelebihan bayar.'),
  amount: z.coerce.number().positive('Jumlah harus lebih dari 0.')
    .refine((v) => Number(v.toFixed(CURRENCY_DECIMALS)) === v, 'Jumlah paling banyak 2 angka di belakang koma.'),
  /** `move`: an open Invoice of the same party. */
  targetInvoiceId: z.string().min(1).nullable().optional(),
  /** `refund`: the cash or bank account the money goes out of or comes into. */
  accountId: z.string().min(1).nullable().optional(),
  bankMutationDate: day.nullable().optional(),
  bankReference: text(100, 'Referensi mutasi bank maksimal 100 karakter.'),
  reason: text(500, 'Alasan maksimal 500 karakter.'),
}).superRefine((v, ctx) => {
  const refuse = (path: string, message: string) => ctx.addIssue({ code: 'custom', path: [path], message });
  if (v.decision === 'move' && !v.targetInvoiceId) refuse('targetInvoiceId', 'Pilih tagihan tujuan.');
  if (v.decision !== 'move' && v.targetInvoiceId) refuse('targetInvoiceId', 'Tagihan tujuan hanya untuk pemindahan ke tagihan lain.');
  if (v.decision === 'refund' && !v.accountId) refuse('accountId', 'Akun kas/bank wajib dipilih.');
  if (v.decision !== 'refund' && v.accountId) refuse('accountId', 'Akun kas/bank hanya untuk pengembalian uang.');
  if (BANK_CHECKED.has(v.decision) && !(v.bankMutationDate && v.bankReference)) {
    refuse('bankMutationDate', 'Periksa mutasi bank dulu, lalu isi tanggal dan referensinya.');
  }
  if (NEEDS_REASON.has(v.decision) && !v.reason) refuse('reason', 'Alasan wajib diisi.');
});

export type RestDecisionInput = z.infer<typeof RestDecisionSchema>;
