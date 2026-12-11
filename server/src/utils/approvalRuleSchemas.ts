import { z } from 'zod';
import { GATED_DOCUMENT_TYPES } from '../services/approvalGate';

/**
 * Document types an approval rule can target (owner decision #27): the types that actually make an
 * approval request (PurchaseOrder by rule, the gated types by role) and the director step of a
 * payment request. Every rule here decides who may decide (services/approvalAuthority.ts).
 */
export const APPROVAL_RULE_DOCUMENT_TYPES = ['PurchaseOrder', 'PaymentRequest', ...GATED_DOCUMENT_TYPES] as const;

const DOC_TYPE_MESSAGE = `Tipe dokumen aturan harus salah satu dari: ${APPROVAL_RULE_DOCUMENT_TYPES.join(', ')}.`;

const minAmount = z.coerce.number({ message: 'Nilai minimum harus berupa angka.' })
  .refine(Number.isFinite, 'Nilai minimum harus berupa angka.')
  .min(0, 'Nilai minimum tidak boleh negatif.');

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
