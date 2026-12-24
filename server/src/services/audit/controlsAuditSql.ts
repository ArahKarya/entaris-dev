// Query builders of the approval sections of the read-only controls audit (controlsAudit.ts):
// self-approved, approval-queue, approval-rules, deciders and aira-executing. Each returns one
// SELECT whose columns are a RawAuditRow (key, document, date, who, amount, cause, detail). Pure:
// nothing here touches the database.
//
// "Legal decider" is the rule 8.C1 brings (plan §2.11, decisions #24-#27): an active person (not the
// service account) other than the requester and the maker of the schedule it came from, whose active role is super-admin, or holds approval.decide with the approvals edit
// right and, when the request has a required role, is that role. The required role is the snapshot
// 8.C1 stores on the request, or else the active rule of the document type with the highest
// minimum at or below the amount (the director rule of payment requests, paymentRequestRules.ts).
// Requests of AIRA follow the AiraRequest rules, the highest one when their value is not known, after
// a rule of an earlier version for their own ai_tool:<tool> (13.W1a, approvalAuthority.ts).

import { Prisma } from '@prisma/client';
import { AIRA_RULE_TYPE } from '../approvalAuthority';
import { PR_APPROVAL_DOC_TYPE } from '../paymentRequestRules';
import { money, ordered } from './salesPaymentAuditSql';
import { APPROVALS_MODULE, DECIDE_CAP, OPEN_REQUEST_STATUSES } from './controlsAuditTypes';

const list = (values: readonly string[]) => Prisma.join(values.map((v) => Prisma.sql`${v}`));
const openStatuses = list(OPEN_REQUEST_STATUSES);
const AI_TOOL_TYPES = 'ai_tool:%';

/** Not the service account, which never decides. Read this way because the audit also runs on a database without the column. */
const isPerson = (user: string) => Prisma.sql`NOT COALESCE((to_jsonb(${Prisma.raw(user)}) ->> 'is_service_account')::boolean, false)`;

/** Document types whose rules take effect today: the PO (whether it needs approval), the payment request director step and requests of AIRA. */
export const RULE_TYPES_IN_EFFECT = ['PurchaseOrder', PR_APPROVAL_DOC_TYPE, AIRA_RULE_TYPE] as const;

/** Rule `ru` is of a type the request follows: its own, or that of the rules for AIRA (approvalAuthority.ruleDocumentType). */
const ruleApplies = Prisma.sql`(ru.document_type = ar.document_type OR (ru.document_type = ${AIRA_RULE_TYPE} AND ar.document_type LIKE ${AI_TOOL_TYPES}))`;
/** A request of AIRA whose value nobody knows (approvalAuthority.ruleValue). */
const unknownValue = (amountState: boolean) => (amountState
  ? Prisma.sql`(ar.document_type LIKE ${AI_TOOL_TYPES} AND ar.amount_state IS DISTINCT FROM 'tanpa_nilai' AND (ar.amount_state IS DISTINCT FROM 'rupiah' OR ar.amount IS NULL OR ar.amount < 0))`
  : Prisma.sql`(ar.document_type LIKE ${AI_TOOL_TYPES})`);

const holdsDecide = (role: string) => Prisma.sql`EXISTS (SELECT 1 FROM role_capabilities rc
  WHERE rc.role_id = ${Prisma.raw(role)}.id AND rc.capability = ${DECIDE_CAP})`;
const editsApprovals = (role: string) => Prisma.sql`EXISTS (SELECT 1 FROM role_permissions rp
  WHERE rp.role_id = ${Prisma.raw(role)}.id AND rp.module = ${APPROVALS_MODULE} AND rp.can_edit)`;

/** The role alias may decide a request that needs `requiredRole` (NULL = any decider). */
const decides = (role: string, requiredRole: Prisma.Sql) => Prisma.sql`${Prisma.raw(role)}.is_active AND (${Prisma.raw(role)}.is_super_admin
  OR (${holdsDecide(role)} AND ${editsApprovals(role)} AND (${requiredRole} IS NULL OR ${Prisma.raw(role)}.key = ${requiredRole})))`;

/** Role a request needs: the 8.C1 snapshot when the column exists and is set, else the matching active rule. */
const requiredRoleOf = ({ snapshot, amountState }: { snapshot: boolean; amountState: boolean }) => {
  const lookup = Prisma.sql`(SELECT ru.required_role FROM approval_rules ru
     WHERE ${ruleApplies} AND ru.is_active AND (${unknownValue(amountState)} OR ru.min_amount <= COALESCE(ar.amount, 0))
     ORDER BY (ru.document_type = ar.document_type) DESC, ru.min_amount DESC, ru.created_at, ru.id LIMIT 1)`;
  return snapshot ? Prisma.sql`COALESCE(ar.required_role, ${lookup})` : lookup;
};

/** A request its requester runs with one press (13.C2a); false on a database from before that column. */
const runByRequester = (ownConfirm: boolean) => (ownConfirm ? Prisma.sql`ar.confirm_mode IS NOT NULL` : Prisma.sql`FALSE`);

/**
 * self-approved: requests decided by their own requester (approved, rejected or sent back for
 * revision), AIRA requests included (decision #25); and, when the table is there, payment requests
 * whose finance verification or director approval was given by the requester. A request run with its
 * requester's own press has the cause `own-confirmation`: no other person's approval was required.
 */
export function selfApprovedSql(opts: { paymentRequests: boolean; ownConfirm: boolean }): Prisma.Sql {
  const requests = Prisma.sql`
    SELECT ar.id AS key, COALESCE(ar.document_number, ar.document_type) AS document, ar.decided_at AS "date", u.full_name AS who,
           ${money(Prisma.sql`ar.amount`)} AS amount,
           CASE WHEN ar.status = 'Approved' AND ${runByRequester(opts.ownConfirm)} THEN 'own-confirmation'
                WHEN ar.status = 'Approved' THEN 'self-approved' WHEN ar.status = 'Rejected' THEN 'self-rejected' ELSE 'self-revision-requested' END AS cause,
           format('%s %s requested and decided by %s (role %s)%s', ar.status, ar.document_type, u.full_name, u.role,
                  CASE WHEN ar.document_type LIKE ${AI_TOOL_TYPES} THEN ', an AIRA request' ELSE '' END) AS detail
      FROM approval_requests ar
      JOIN users u ON u.id = ar.requested_by
     WHERE (ar.status = 'Approved' AND ar.approved_by = ar.requested_by)
        OR (ar.status IN ('Rejected', 'NeedsRevision') AND ar.rejected_by = ar.requested_by)`;
  if (!opts.paymentRequests) return ordered([requests]);
  const paymentRequests = Prisma.sql`
    SELECT pr.id AS key, pr.number AS document, c.at AS "date", u.full_name AS who, ${money(Prisma.sql`pr.total_amount`)} AS amount, c.cause,
           format('payment request %s: %s given by its requester %s (role %s)', pr.status, c.step, u.full_name, u.role) AS detail
      FROM payment_requests pr
      JOIN users u ON u.id = pr.requester_id
      CROSS JOIN LATERAL (VALUES
        (CASE WHEN pr.finance_approved_by = pr.requester_id THEN 'payment-request-self-verified' END, 'finance verification', pr.finance_approved_at),
        (CASE WHEN pr.director_approved_by = pr.requester_id THEN 'payment-request-self-approved' END, 'director approval', pr.director_approved_at)
      ) AS c(cause, step, at)
     WHERE c.cause IS NOT NULL`;
  return ordered([requests, paymentRequests]);
}

/**
 * approval-queue: open requests (Pending, NeedsRevision) no one but the requester could decide
 * under 8.C1. `self-only-with-reason` when the requester is an active super-admin (allowed with a
 * reason of 10+ characters, decision #24), else `no-decider`. In dev: the PO Pending by Admin.
 * `own-confirmation`: a request only its requester runs, whoever else could decide.
 */
export function approvalQueueSql(opts: { snapshot: boolean; ownConfirm: boolean; amountState: boolean }): Prisma.Sql {
  return ordered([Prisma.sql`
    WITH q AS (
      SELECT ar.id, ar.document_type, ar.document_number, ar.status, ar.amount, ar.created_at, ar.requested_by,
             -- Read this way because the audit also runs on a database without the column.
             to_jsonb(ar) ->> 'scheduled_by' AS scheduled_by,
             ${requiredRoleOf(opts)} AS required_role, ${runByRequester(opts.ownConfirm)} AS own_confirm
        FROM approval_requests ar
       WHERE ar.status IN (${openStatuses})
    )
    SELECT q.id AS key, COALESCE(q.document_number, q.document_type) AS document, q.created_at AS "date", u.full_name AS who,
           ${money(Prisma.sql`q.amount`)} AS amount,
           CASE WHEN q.own_confirm THEN 'own-confirmation' WHEN u.is_active AND rq.is_active AND rq.is_super_admin THEN 'self-only-with-reason' ELSE 'no-decider' END AS cause,
           format('%s %s by %s (role %s), required role %s: %s', q.status, q.document_type, u.full_name, u.role,
                  COALESCE(q.required_role, 'any decider'),
                  CASE WHEN q.own_confirm THEN 'only the requester runs it (Jalankan); others can reject it'
                       WHEN u.is_active AND rq.is_active AND rq.is_super_admin
                       THEN 'only the requester can decide, as super-admin with a reason (decision #24)'
                       ELSE 'no active user can decide' END) AS detail
      FROM q
      JOIN users u ON u.id = q.requested_by
      LEFT JOIN roles rq ON rq.key = u.role
     WHERE q.own_confirm OR NOT EXISTS (
       SELECT 1 FROM users d JOIN roles r ON r.key = d.role
        WHERE d.is_active AND ${isPerson('d')} AND d.id <> q.requested_by AND d.id IS DISTINCT FROM q.scheduled_by AND ${decides('r', Prisma.sql`q.required_role`)}
     )`]);
}

/**
 * approval-rules: every rule, in effect today (PO, payment request director, AIRA) or without effect
 * (every other document type, enforced from 8.C1 on, decision #27), inactive, and active rules
 * whose required role is not an active role.
 */
export function approvalRulesSql(): Prisma.Sql {
  const inEffect = list(RULE_TYPES_IN_EFFECT);
  return ordered([Prisma.sql`
    SELECT ru.id AS key, ru.document_type AS document, ru.created_at AS "date", ru.required_role AS who,
           ${money(Prisma.sql`ru.min_amount`)} AS amount, c.cause,
           format('%s rule from %s needs role %s%s; %s open request(s) of this type', CASE WHEN ru.is_active THEN 'active' ELSE 'inactive' END,
                  ru.min_amount, ru.required_role,
                  CASE WHEN ru.document_type = 'PurchaseOrder' THEN ' (today it only decides whether the PO needs approval, not who decides)' ELSE '' END,
                  (SELECT count(*) FROM approval_requests ar WHERE ${ruleApplies} AND ar.status IN (${openStatuses}))) AS detail
      FROM approval_rules ru
      CROSS JOIN LATERAL (VALUES
        (CASE WHEN NOT ru.is_active THEN 'rule-inactive' WHEN ru.document_type IN (${inEffect}) OR ru.document_type LIKE ${AI_TOOL_TYPES} THEN 'rule-in-effect' ELSE 'rule-without-effect' END),
        (CASE WHEN ru.is_active AND NOT EXISTS (SELECT 1 FROM roles r WHERE r.key = ru.required_role AND r.is_active) THEN 'rule-unknown-role' END)
      ) AS c(cause)
     WHERE c.cause IS NOT NULL`]);
}

/**
 * deciders: active roles that are super-admin or hold approval.decide, with their active users.
 * `decider-without-approvals-edit`: decides today through Telegram only, not after 8.C1;
 * `decider-without-active-user`: the role decides but nobody holds it.
 */
export function decidersSql(): Prisma.Sql {
  return ordered([Prisma.sql`
    SELECT r.id AS key, r.key AS document, NULL::timestamp(3) AS "date", r.name AS who, NULL::text AS amount, c.cause,
           format('%s active user(s): %s', us.n, COALESCE(us.names, '-')) AS detail
      FROM roles r
      CROSS JOIN LATERAL (
        SELECT count(*) AS n, string_agg(u.full_name, ', ' ORDER BY u.full_name) AS names FROM users u WHERE u.role = r.key AND u.is_active AND ${isPerson('u')}
      ) us
      CROSS JOIN LATERAL (VALUES
        (CASE WHEN r.is_super_admin THEN 'super-admin' WHEN NOT ${editsApprovals('r')} THEN 'decider-without-approvals-edit' ELSE 'decider' END),
        (CASE WHEN us.n = 0 THEN 'decider-without-active-user' END)
      ) AS c(cause)
     WHERE r.is_active AND (r.is_super_admin OR ${holdsDecide('r')}) AND c.cause IS NOT NULL`]);
}

/**
 * aira-executing: AIRA requests still Executing (the process died mid-handler, or it is running),
 * in NeedsCheck (8.C5), or back in Pending after a failed execution: a timeout may have committed
 * the handler anyway, so approving again could post twice (G-60, decision context of 8.C5).
 */
export function airaExecutingSql(): Prisma.Sql {
  return ordered([Prisma.sql`
    SELECT ar.id AS key, COALESCE(ar.document_number, ar.document_type) AS document, ar.created_at AS "date", u.full_name AS who,
           ${money(Prisma.sql`ar.amount`)} AS amount,
           CASE ar.status WHEN 'Executing' THEN 'aira-executing' WHEN 'NeedsCheck' THEN 'aira-needs-check' ELSE 'aira-pending-after-failure' END AS cause,
           format('%s %s by %s, tool %s%s', ar.status, ar.document_type, u.full_name, COALESCE(ar.payload->>'tool', '-'),
                  CASE WHEN ar.payload->>'lastError' IS NOT NULL
                       THEN format('; last error at %s: %s', COALESCE(ar.payload->>'lastErrorAt', '-'), ar.payload->>'lastError') ELSE '' END) AS detail
      FROM approval_requests ar
      JOIN users u ON u.id = ar.requested_by
     WHERE ar.document_type LIKE ${AI_TOOL_TYPES}
       AND (ar.status IN ('Executing', 'NeedsCheck') OR (ar.status = 'Pending' AND ar.payload->>'lastError' IS NOT NULL))`]);
}
