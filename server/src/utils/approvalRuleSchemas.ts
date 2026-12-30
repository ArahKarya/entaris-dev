import { z } from 'zod';
import { AIRA_RULE_TYPE, HPP_RULE_TYPE } from '../services/approvalAuthority';
import { GATED_DOCUMENT_TYPES } from '../services/approvalGate';

/**
 * Document types an approval rule can target (owner decision #27): the types that actually make an
 * approval request (PurchaseOrder by rule, the gated types by role), the director step of a payment
 * request, a production run with an HPP lowered by hand, and AiraRequest for every waiting call of AIRA (`ai_tool:*`). Every rule here decides who
 * may decide (services/approvalAuthority.ts).
 */
export const APPROVAL_RULE_DOCUMENT_TYPES = ['PurchaseOrder', 'PaymentRequest', ...GATED_DOCUMENT_TYPES, HPP_RULE_TYPE, AIRA_RULE_TYPE] as const;

const DOC_TYPE_MESSAGE = `Tipe dokumen aturan harus salah satu dari: ${APPROVAL_RULE_DOCUMENT_TYPES.join(', ')}.`;

const MIN_AMOUNT_NAN = 'Nilai minimum harus berupa angka.';

// A number, or a decimal string ("50000000", "1500.5"). Blank, null and booleans are refused rather
// than coerced to 0: a rule at 0 sends every request of its type to its role. At most 2 decimals
// (approval_rules.min_amount is Decimal(20,2)).
const minAmount = z.union(
  [z.number({ message: MIN_AMOUNT_NAN }), z.string({ message: MIN_AMOUNT_NAN }).trim().regex(/^-?\d+(\.\d+)?$/, MIN_AMOUNT_NAN)],
  { message: MIN_AMOUNT_NAN },
)
  .transform(Number)
  .pipe(z.number().refine(Number.isFinite, MIN_AMOUNT_NAN)
    .min(0, 'Nilai minimum tidak boleh negatif.')
    .refine((v) => Math.abs(Math.round(v * 100) - v * 100) < 1e-6, 'Nilai minimum paling banyak 2 angka desimal.'));

/** POST /approvals/rules. requiredRole must also be an existing role key (checked by the route). */
export const CreateApprovalRuleSchema = z.object({
  documentType: z.enum(APPROVAL_RULE_DOCUMENT_TYPES, { message: DOC_TYPE_MESSAGE }),
  minAmount,
  requiredRole: z.string({ message: 'Peran penyetuju wajib diisi.' }).trim().min(1, 'Peran penyetuju wajib diisi.'),
});

/** PUT /approvals/rules/:id: only the fields sent change (isActive alone deactivates a rule). */
export const UpdateApprovalRuleSchema = CreateApprovalRuleSchema.partial().extend({
  isActive: z.boolean({ message: 'Status aktif harus true atau false.' }).optional(),
});
