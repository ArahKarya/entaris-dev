// What a mutation did, for its audit row (UI/UX 45): a decision is a POST like the creation of a document,
// so the method alone would call an approval "CREATE" and leave out which request it was about.

import { prisma } from '../lib/prisma';

const BY_METHOD: Record<string, string> = { POST: 'CREATE', PUT: 'UPDATE', PATCH: 'UPDATE', DELETE: 'DELETE' };

/** Last step of `/<resource>/<id>/<step>`. A step that is not here keeps the action of its method. */
const BY_STEP: Readonly<Record<string, string>> = {
  approve: 'APPROVE', reject: 'REJECT', return: 'RETURN', 'request-revision': 'REQUEST_REVISION', resubmit: 'RESUBMIT', withdraw: 'WITHDRAW', 'resolve-check': 'RESOLVE_CHECK',
  submit: 'SUBMIT', cancel: 'CANCEL', pay: 'PAY', 'cancel-payment': 'CANCEL_PAYMENT', post: 'POST',
};
/** Steps whose word means something else on another resource. */
const BY_REQUEST_STEP: Readonly<Record<string, string>> = { confirm: 'RUN_REQUEST' };
/** Every action a step is stored under; the audit tools of AIRA name them. */
export const AUDITED_STEP_ACTIONS: readonly string[] = [...Object.values(BY_STEP), ...Object.values(BY_REQUEST_STEP)];
/** PUT and PATCH carry decisions too, but their other steps stay UPDATE, as readers of old rows expect. */
const DECISIONS: ReadonlySet<string> = new Set(['approve', 'reject', 'resubmit']);
const ID = /^([0-9a-f]{8}-([0-9a-f]{4}-){3}[0-9a-f]{12}|c[a-z0-9]{20,32})$/i;

/** Marking one's own notifications as read changes no data of the company, and the check of an asset file stores nothing. */
const NOT_AUDITED = /^\/api\/(notifications\/([^/]+\/read|read-all)|fixed-assets\/import\/check)$/;

export interface AuditedStep {
  action: string;
  /** The id in the path the step is taken on. */
  id?: string;
  /** Set for a step on an approval request. */
  requestId?: string;
}

const pathOf = (originalUrl: string): string => originalUrl.split('?')[0].replace(/\/+$/, '');

/** null: not a mutation, or one that is not kept. */
export function auditedStep(method: string, originalUrl: string): AuditedStep | null {
  const path = pathOf(originalUrl);
  if (!Object.hasOwn(BY_METHOD, method) || NOT_AUDITED.test(path)) return null;
  const segments = path.split('/').filter(Boolean);
  const [id, step] = segments.slice(-2);
  if (!step || !ID.test(id)) return { action: BY_METHOD[method] };
  const requestId = path.startsWith('/api/approvals/requests/') ? id : undefined;
  const steps = requestId ? { ...BY_STEP, ...BY_REQUEST_STEP } : BY_STEP;
  const named = (method === 'POST' || DECISIONS.has(step)) && Object.hasOwn(steps, step) ? steps[step] : undefined;
  return { action: named ?? BY_METHOD[method], id, ...(requestId ? { requestId } : {}) };
}

/** Type and number of the document a request is about, read after the decision: approving gives it its number. */
export async function decidedDocument(requestId: string): Promise<{ documentType: string; documentNumber: string | null } | null> {
  return prisma.approvalRequest.findUnique({ where: { id: requestId }, select: { documentType: true, documentNumber: true } });
}
