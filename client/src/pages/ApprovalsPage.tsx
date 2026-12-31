/**
 * Persetujuan (/approvals) — approval inbox (ApprovalPanel: all document
 * types, status sub-tabs, approve / reject / request-revision) plus the
 * approval rules table. Tab is kept in the URL (?tab=rules); ?request=<id>
 * deep-links into a request (from notifications).
 */
import { useMemo, useState, type FormEvent } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { ColumnDef } from '@tanstack/react-table';
import { Pencil, Plus, Trash2 } from 'lucide-react';
import { toast } from 'sonner';
import { useTranslation } from 'react-i18next';
import i18n from '@/i18n';
import api from '@/lib/api';
import { formatRupiah } from '@/lib/format';
import { moduleApprovalLink } from '@/lib/notificationNav';
import { can, cap } from '@/lib/permissions';
import { canOpen } from '@/lib/routeAccess';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { NumberInput } from '@/components/ui/number-input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { ConfirmDialog, DataTable, Field, PageHeader, RowActions, StatusBadge } from '@/components/shared';
import ApprovalPanel, { type ApprovalRequest } from '@/components/ApprovalPanel';
import DeliveryOrderDetailDrawer from '@/components/DeliveryOrderDetailDrawer';
import InvoiceDetailDrawer from '@/components/InvoiceDetailDrawer';
import ProductionDetailDrawer from '@/components/ProductionDetailDrawer';
import PurchaseOrderDetailDrawer from '@/components/PurchaseOrderDetailDrawer';
import PurchaseReturnModal, { type PurchaseReturnPrefill } from '@/components/PurchaseReturnModal';
import { returnResubmitDraft } from '@/components/purchase/purchase-return-lines';

interface ApprovalRule {
  id: string;
  documentType: string;
  minAmount: number | string;
  requiredRole: string;
  isActive: boolean;
}

type Tab = 'requests' | 'rules';

const TAB_PARAM = 'tab';

const AIRA_RULE_TYPE = 'AiraRequest';
/** A production run whose HPP was lowered by hand; its amount is in rupiah. Without a rule the Super Admin decides. */
const HPP_RULE_TYPE = 'ProductionRunHpp';

/**
 * Document types a rule can target (owner decision #27), the same list as the server's
 * APPROVAL_RULE_DOCUMENT_TYPES (utils/approvalRuleSchemas.ts): the types that make an approval request,
 * the director step of a payment request, and the waiting calls of AIRA (`ai_tool:*`) as one type.
 * Labels live in `approvals:ruleDocTypes.*`.
 */
const DOC_TYPES = [
  'PurchaseOrder', 'PaymentRequest', 'PurchaseInvoice', 'PurchaseInvoiceRevisePrice', 'PurchaseReturn',
  'ProductionRun', 'ProductionRunEdit', HPP_RULE_TYPE, 'DeliveryOrder', 'DeliveryOrderCloseRemainder', 'SalesReturn', 'StockOpname',
  AIRA_RULE_TYPE,
] as const;
/** What a rule for this type covers, under the choice of type. */
const TYPE_HINTS: Readonly<Partial<Record<string, 'page.form.airaHint' | 'page.form.hppHint'>>> = {
  [AIRA_RULE_TYPE]: 'page.form.airaHint', [HPP_RULE_TYPE]: 'page.form.hppHint',
};
/** Types older rules may still carry; no request uses them, so the rule has no effect. Shown, never offered. */
const UNUSED_DOC_TYPES = ['SalesInvoice', 'Payment', 'JournalEntry'] as const;
type RuleDocType = (typeof DOC_TYPES)[number] | (typeof UNUSED_DOC_TYPES)[number];
const isRuleDocType = (value: string): value is RuleDocType =>
  (DOC_TYPES as readonly string[]).includes(value) || (UNUSED_DOC_TYPES as readonly string[]).includes(value);
const isUnusedDocType = (value: string): boolean => (UNUSED_DOC_TYPES as readonly string[]).includes(value);

/** Reopened for resubmit here; the others on the approval tab of their own module, which has their form. */
const RETURN_TYPE = 'PurchaseReturn';
const MODULE_RESUBMIT_TYPES = ['PurchaseInvoice', 'ProductionRun'] as const;

const docTypeLabel = (value: string): string => (isRuleDocType(value) ? i18n.t(`approvals:ruleDocTypes.${value}`) : value);

export default function ApprovalsPage() {
  const { t } = useTranslation('approvals');
  const qc = useQueryClient();
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  // Rules endpoints are gated by the approval.manage_rules capability (server, E7-R2: Admin only by
  // default; deciding stays approval.decide); writes also need edit permission on the approvals module.
  const canViewRules = cap('approval.manage_rules');
  const canManageRules = canViewRules && can('approvals', 'edit');
  const tab: Tab = canViewRules && searchParams.get(TAB_PARAM) === 'rules' ? 'rules' : 'requests';
  const focusRequestId = searchParams.get('request') ?? undefined;

  const [showRuleForm, setShowRuleForm] = useState(false);
  const [editRule, setEditRule] = useState<ApprovalRule | null>(null);
  const [deleteRule, setDeleteRule] = useState<ApprovalRule | null>(null);
  const [viewInvoiceId, setViewInvoiceId] = useState<string | null>(null);
  const [viewSalesInvoiceId, setViewSalesInvoiceId] = useState<string | null>(null);
  const [viewDeliveryId, setViewDeliveryId] = useState<string | null>(null);
  const [viewRunId, setViewRunId] = useState<string | null>(null);
  const [viewPoId, setViewPoId] = useState<string | null>(null);
  const [returnPrefill, setReturnPrefill] = useState<PurchaseReturnPrefill | null>(null);

  const resubmitTypes = [RETURN_TYPE, ...MODULE_RESUBMIT_TYPES.filter((type) => canOpen(moduleApprovalLink(type)))];
  const resubmit = (req: ApprovalRequest) => {
    if (req.documentType !== RETURN_TYPE) {
      navigate(moduleApprovalLink(req.documentType, req.id));
      return;
    }
    const draft = returnResubmitDraft(req.payload);
    if (!draft) {
      toast.error(t('page.toast.resubmitUnreadable'));
      return;
    }
    setReturnPrefill({ kind: draft.kind, sourceId: draft.sourceId, resubmit: { requestId: req.id, draft } });
  };

  const changeTab = (next: string) => {
    setSearchParams((prev) => {
      const params = new URLSearchParams(prev);
      if (next === 'rules') params.set(TAB_PARAM, 'rules');
      else params.delete(TAB_PARAM);
      return params;
    });
  };

  const clearFocus = () => {
    const next = new URLSearchParams(searchParams);
    next.delete('request');
    setSearchParams(next, { replace: true });
  };

  const rulesQuery = useQuery<ApprovalRule[]>({
    queryKey: ['approval-rules'],
    queryFn: async () => (await api.get('/approvals/rules')).data,
    enabled: tab === 'rules',
  });

  const deleteRuleMut = useMutation({
    mutationFn: async (id: string) => (await api.delete(`/approvals/rules/${id}`)).data,
    onSuccess: () => {
      toast.success(t('page.toast.ruleDeleted'));
      qc.invalidateQueries({ queryKey: ['approval-rules'] });
    },
  });

  const columns = useMemo<ColumnDef<ApprovalRule>[]>(
    () => [
      {
        id: 'documentType',
        header: t('page.columns.documentType'),
        cell: ({ row }) => (
          <div className="flex flex-col gap-0.5">
            <span className="font-medium text-foreground">{docTypeLabel(row.original.documentType)}</span>
            {isUnusedDocType(row.original.documentType) && <span className="text-xs text-muted-foreground">{t('page.columns.unusedType')}</span>}
            {/* Mobile: role stacked here because its column is hidden. */}
            <span className="text-xs text-muted-foreground sm:hidden">{t('page.columns.byRole', { role: row.original.requiredRole })}</span>
          </div>
        ),
      },
      {
        id: 'minAmount',
        header: () => (
          <>
            {t('page.columns.minAmount')} <span className="normal-case">{t('page.columns.minAmountUnit')}</span>
          </>
        ),
        meta: { align: 'right' },
        cell: ({ row }) => (
          <div className="flex flex-col items-end gap-1">
            <span className="font-medium text-foreground">{formatRupiah(row.original.minAmount, { symbol: false })}</span>
            <StatusBadge status={row.original.isActive ? 'active' : 'inactive'} className="sm:hidden" />
          </div>
        ),
      },
      {
        id: 'requiredRole',
        header: t('page.columns.approverRole'),
        meta: { hideBelow: 'sm' },
        cell: ({ row }) => <Badge variant="neutral">{row.original.requiredRole}</Badge>,
      },
      {
        id: 'status',
        header: t('page.columns.status'),
        meta: { hideBelow: 'sm' },
        cell: ({ row }) => <StatusBadge status={row.original.isActive ? 'active' : 'inactive'} />,
      },
      {
        id: 'actions',
        header: () => <span className="sr-only">{t('page.columns.actions')}</span>,
        meta: { align: 'right', headerClassName: 'w-12', cellClassName: 'w-12 py-0' },
        cell: ({ row }) => (
          <RowActions
            label={t('page.rowActionsLabel', { type: docTypeLabel(row.original.documentType) })}
            actions={[
              { label: t('page.editRule'), icon: Pencil, hidden: !canManageRules, onSelect: () => setEditRule(row.original) },
              {
                label: t('page.deleteRule'),
                icon: Trash2,
                tone: 'danger',
                hidden: !canManageRules,
                onSelect: () => setDeleteRule(row.original),
              },
            ]}
          />
        ),
      },
    ],
    [canManageRules, t],
  );

  return (
    <Tabs value={tab} onValueChange={changeTab} activationMode="manual" className="pb-8">
      <PageHeader
        title={t('page.title')}
        description={t('page.description')}
        actions={
          tab === 'rules' && canManageRules ? (
            <Button onClick={() => setShowRuleForm(true)}>
              <Plus aria-hidden />
              {t('page.addRule')}
            </Button>
          ) : undefined
        }
      >
        {canViewRules && (
          <TabsList variant="underline" aria-label={t('page.tabsLabel')}>
            <TabsTrigger value="requests">{t('page.tabs.requests')}</TabsTrigger>
            <TabsTrigger value="rules">{t('page.tabs.rules')}</TabsTrigger>
          </TabsList>
        )}
      </PageHeader>

      <TabsContent value="requests" className="mt-1">
        <ApprovalPanel
          focusRequestId={focusRequestId}
          onFocusHandled={clearFocus}
          onResubmit={resubmit}
          resubmitTypes={resubmitTypes}
          onViewDocument={(req: ApprovalRequest) => {
            if (!req.documentId) return;
            if (req.documentType === 'PurchaseInvoice' || req.documentType === 'PurchaseInvoiceRevisePrice') setViewInvoiceId(req.documentId);
            else if (req.documentType === 'ProductionRun' || req.documentType === 'ProductionRunEdit') setViewRunId(req.documentId);
            else if (req.documentType === 'PurchaseOrder') setViewPoId(req.documentId);
            else if (req.documentType === 'SalesInvoiceCloseRemainder') setViewSalesInvoiceId(req.documentId);
            else if (req.documentType === 'DeliveryOrderCloseRemainder') setViewDeliveryId(req.documentId);
          }}
        />
      </TabsContent>

      {canViewRules && (
        <TabsContent value="rules" className="mt-1">
          <DataTable
            label={t('page.tableLabel')}
            itemLabel={t('page.itemLabel')}
            columns={columns}
            data={rulesQuery.data}
            getRowId={(row) => row.id}
            loading={rulesQuery.isLoading}
            error={rulesQuery.error}
            onRetry={() => rulesQuery.refetch()}
            stickyHeader={false}
            empty={{
              title: t('page.emptyTitle'),
              description: t('page.emptyDescription'),
              action: canManageRules ? (
                <Button size="sm" onClick={() => setShowRuleForm(true)}>
                  <Plus aria-hidden />
                  {t('page.emptyAction')}
                </Button>
              ) : undefined,
            }}
          />
          {rulesQuery.data && !rulesQuery.data.some((r) => r.isActive && r.documentType === HPP_RULE_TYPE) && (
            <p className="mt-3 text-sm text-muted-foreground">{t('page.hppDefault')}</p>
          )}
        </TabsContent>
      )}

      <RuleFormDialog open={showRuleForm} onClose={() => setShowRuleForm(false)} />
      {editRule && <RuleFormDialog key={editRule.id} open rule={editRule} onClose={() => setEditRule(null)} />}

      <ConfirmDialog
        open={deleteRule !== null}
        onOpenChange={(open) => !open && setDeleteRule(null)}
        tone="danger"
        title={t('page.deleteDialog.title')}
        description={deleteRule ? t('page.deleteDialog.description', {
          type: docTypeLabel(deleteRule.documentType), amount: formatRupiah(deleteRule.minAmount), role: deleteRule.requiredRole,
        }) : undefined}
        confirmLabel={t('page.deleteDialog.confirm')}
        onConfirm={() => {
          if (deleteRule) deleteRuleMut.mutate(deleteRule.id);
          setDeleteRule(null);
        }}
      />

      {/* Final document drawers (from "Lihat Dokumen") */}
      <InvoiceDetailDrawer type="purchase" invoiceId={viewInvoiceId} onClose={() => setViewInvoiceId(null)} />
      <InvoiceDetailDrawer type="sales" invoiceId={viewSalesInvoiceId} onClose={() => setViewSalesInvoiceId(null)} />
      {viewDeliveryId && <DeliveryOrderDetailDrawer doId={viewDeliveryId} onClose={() => setViewDeliveryId(null)} />}
      <ProductionDetailDrawer runId={viewRunId} onClose={() => setViewRunId(null)} />
      <PurchaseOrderDetailDrawer poId={viewPoId} onClose={() => setViewPoId(null)} />
      <PurchaseReturnModal open={returnPrefill !== null} prefill={returnPrefill} onClose={() => setReturnPrefill(null)} />
    </Tabs>
  );
}

/** GET /roles/assignable row: active roles, key is what a rule stores. */
interface RoleOption {
  key: string;
  name: string;
  /** Whether the role may decide requests (approval.decide). */
  canDecide?: boolean;
}

/** Decided on the payment request itself by whoever has the role of the rule; approval.decide is not needed there. */
const DECIDED_BY_ROLE = 'PaymentRequest';

interface RuleFormDialogProps {
  open: boolean;
  /** The rule to change; without it the form adds one. */
  rule?: ApprovalRule;
  onClose: () => void;
}

function RuleFormDialog({ open, rule, onClose }: RuleFormDialogProps) {
  const { t } = useTranslation('approvals');
  const qc = useQueryClient();
  const [documentType, setDocumentType] = useState<string>(rule?.documentType ?? DOC_TYPES[0]);
  const [minAmount, setMinAmount] = useState(rule ? String(Number(rule.minAmount)) : '');
  const [requiredRole, setRequiredRole] = useState(rule?.requiredRole ?? '');
  const [isActive, setIsActive] = useState(rule?.isActive ?? true);
  const [touched, setTouched] = useState(false);
  // The active roles, custom ones (e.g. Direktur) included: /roles/assignable is open to
  // approval.manage_rules. Only those that can decide are
  // offered; the server refuses any other.
  const rolesQuery = useQuery({
    queryKey: ['roles', 'assignable'],
    queryFn: async () => (await api.get('/roles/assignable')).data as RoleOption[],
    enabled: open,
    retry: false,
    staleTime: 5 * 60_000,
  });
  const roleOptions = (rolesQuery.data ?? []).filter((role) => documentType === DECIDED_BY_ROLE || role.canDecide !== false);
  /** A chosen role that is no option: the type was changed, or an older rule names it. It has to be chosen again. */
  const roleKnown = !rolesQuery.data || roleOptions.some((role) => role.key === requiredRole);
  const role = roleKnown ? requiredRole : '';
  /** Only switching the rule off, which the server always allows. */
  const switchesOff = !!rule && !isActive;

  const amountError =
    touched && (minAmount.trim() === '' || Number(minAmount) < 0) ? t('page.form.minAmountError') : undefined;
  const roleError = switchesOff ? undefined
    : requiredRole && !roleKnown ? t('page.form.roleCannotDecide', { role: requiredRole })
      : touched && !role ? t('page.form.requiredRoleError') : undefined;

  const reset = () => {
    setDocumentType(DOC_TYPES[0]);
    setMinAmount('');
    setRequiredRole('');
    setTouched(false);
  };

  const saveRuleMut = useMutation({
    mutationFn: async (data: Record<string, unknown>) => (await (rule ? api.put(`/approvals/rules/${rule.id}`, data) : api.post('/approvals/rules', data))).data,
    onSuccess: () => {
      toast.success(rule ? t('page.toast.ruleUpdated') : t('page.toast.ruleCreated'));
      qc.invalidateQueries({ queryKey: ['approval-rules'] });
      reset();
      onClose();
    },
    // The server names what is wrong (document type, amount, unknown role).
    onError: (e: { response?: { data?: { error?: string } } }) => toast.error(e?.response?.data?.error || t('page.toast.ruleCreateFailed')),
  });

  const handleSubmit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    setTouched(true);
    if (minAmount.trim() === '' || Number(minAmount) < 0 || (!role && !switchesOff)) return;
    if (!rule) return saveRuleMut.mutate({ documentType, minAmount: Number(minAmount), requiredRole: role });
    // Only what changed: an older rule can hold a type or role that is no longer accepted.
    const next = { documentType, minAmount: Number(minAmount), isActive, ...(role ? { requiredRole: role } : {}) };
    const old = { ...rule, minAmount: Number(rule.minAmount) };
    const changed = Object.fromEntries(Object.entries(next).filter(([key, value]) => value !== old[key as keyof typeof next]));
    if (Object.keys(changed).length === 0) return onClose();
    saveRuleMut.mutate(changed);
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next && !saveRuleMut.isPending) {
          reset();
          onClose();
        }
      }}
    >
      <DialogContent size="sm">
        <form onSubmit={handleSubmit} className="grid gap-4" noValidate>
          <DialogHeader>
            <DialogTitle>{rule ? t('page.form.editTitle') : t('page.form.title')}</DialogTitle>
            <DialogDescription>
              {t('page.form.description')}
            </DialogDescription>
          </DialogHeader>

          <div className="grid gap-3">
            <Field label={t('page.form.documentType')} required hint={TYPE_HINTS[documentType] && t(TYPE_HINTS[documentType])}>
              {(control) => (
                <Select value={documentType} onValueChange={setDocumentType}>
                  <SelectTrigger {...control}>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {(rule && isUnusedDocType(rule.documentType) ? [...DOC_TYPES, rule.documentType] : DOC_TYPES).map((d) => (
                      <SelectItem key={d} value={d}>
                        {docTypeLabel(d)}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              )}
            </Field>
            <Field label={t('page.form.minAmount')} required error={amountError}>
              <NumberInput
                step="0.01"
                min={0}
                inputMode="decimal"
                value={minAmount}
                onChange={(e) => setMinAmount(e.target.value)}
                onBlur={() => setTouched(true)}
                placeholder={t('page.form.minAmountPlaceholder')}
              />
            </Field>
            <Field
              label={t('page.form.requiredRole')}
              required
              error={rolesQuery.isError ? t('page.form.rolesLoadError') : roleError}
              hint={t('page.form.requiredRoleHint')}
            >
              {(control) => (
                <Select value={role} onValueChange={setRequiredRole} disabled={rolesQuery.isLoading || rolesQuery.isError}>
                  <SelectTrigger {...control}>
                    <SelectValue placeholder={rolesQuery.isLoading ? t('page.form.rolesLoading') : t('page.form.requiredRolePlaceholder')} />
                  </SelectTrigger>
                  <SelectContent>
                    {roleOptions.map((r) => (
                      <SelectItem key={r.key} value={r.key}>
                        {r.name === r.key ? r.key : `${r.name} (${r.key})`}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              )}
            </Field>
            {rule && (
              <div className="flex items-center justify-between gap-4">
                <label htmlFor="rule-active" className="text-sm font-medium text-foreground">{t('page.form.active')}</label>
                <Switch id="rule-active" checked={isActive} onCheckedChange={setIsActive} />
              </div>
            )}
          </div>

          <DialogFooter>
            <DialogClose asChild>
              <Button type="button" variant="outline" disabled={saveRuleMut.isPending}>
                {t('actions.cancel')}
              </Button>
            </DialogClose>
            <Button type="submit" loading={saveRuleMut.isPending}>
              {t('actions.save')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
