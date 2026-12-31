/**
 * One request to repair data: its rows, decisions and effect per account, and the decision of a Super Admin
 * (approve with a memo number, reject, revoke, or confirm a repair of the upgrade).
 */
import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import api from '@/lib/api';
import { formatDateTime, formatRupiah } from '@/lib/format';
import { isSuperAdmin } from '@/lib/permissions';
import { Field, LoadError, LoadingState, StatusBadge } from '@/components/shared';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { APPROVAL_TONE, isUnconfirmed, readableCode, REPAIR_APPROVALS_ENDPOINT, statusKey, type RepairApprovalDetail, type RepairManifest } from './repairRequests';

type Decision = 'approve' | 'reject' | 'revoke' | 'confirm';

export default function RepairApprovalDialog({ id, onClose }: { id: string; onClose: () => void }) {
  const { t } = useTranslation('yearRepair');
  const query = useQuery({
    queryKey: ['audit-logs', 'repair-approvals', id],
    queryFn: async () => (await api.get<RepairApprovalDetail>(`${REPAIR_APPROVALS_ENDPOINT}/${id}`)).data,
  });
  const request = query.data;
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent size="lg">
        <DialogHeader>
          <DialogTitle>{request ? `${t(`approvals.action.${request.action}`)}: ${request.script}` : t('approvals.detailLabel')}</DialogTitle>
          <DialogDescription>{request?.summary ?? t('approvals.loading')}</DialogDescription>
        </DialogHeader>
        {query.isLoading ? (
          <LoadingState label={t('approvals.loading')} />
        ) : !request ? (
          <LoadError compact error={query.error} onRetry={() => void query.refetch()} />
        ) : (
          <>
            <Facts request={request} />
            <Manifest manifest={request.manifest ?? {}} />
            <DecisionForm request={request} onClose={onClose} />
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}

function Facts({ request: r }: { request: RepairApprovalDetail }) {
  const { t } = useTranslation('yearRepair');
  return (
    <div className="space-y-1 text-sm text-muted-foreground">
      <StatusBadge label={t(`approvals.status.${statusKey(r)}`)} tone={APPROVAL_TONE[statusKey(r)]} />
      <p>{t('approvals.requestedBy', { name: r.requestedBy, date: formatDateTime(r.requestedAt) })}</p>
      {r.approvedBy && r.approvedAt && <p>{t('approvals.decidedBy', { name: r.approvedBy, date: formatDateTime(r.approvedAt) })}</p>}
      {r.memoNumber && <p>{t('baseline.memo', { number: r.memoNumber })}</p>}
      {r.status === 'Approved' && r.expiresAt && <p>{t('approvals.validUntil', { date: formatDateTime(r.expiresAt) })}</p>}
      {r.note && <p>{t('approvals.note', { note: r.note })}</p>}
      {isUnconfirmed(r) && <p className="text-warning-text">{t('approvals.unconfirmedHint')}</p>}
    </div>
  );
}

const HEAD = 'px-3 py-2 text-xs font-semibold text-muted-foreground';
const CELL = 'px-3 py-1.5 align-top text-xs';

function PlainTable({ label, heads, rows }: { label: string; heads: { text: string; right?: boolean }[]; rows: { key: string; cells: string[] }[] }) {
  return (
    // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- scrollable
    <div className="max-h-64 overflow-auto rounded-md border border-border" role="region" aria-label={label} tabIndex={0}>
      <table className="w-full">
        <caption className="sr-only">{label}</caption>
        <thead>
          <tr className="bg-muted/50">{heads.map((h) => <th key={h.text} scope="col" className={`${HEAD} ${h.right ? 'text-right' : 'text-left'}`}>{h.text}</th>)}</tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row.key} className="border-t border-border">
              {row.cells.map((value, i) => <td key={heads[i]!.text} className={`${CELL} ${heads[i]!.right ? 'num text-right whitespace-nowrap' : 'break-words'}`}>{value}</td>)}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function Manifest({ manifest: { rows = [], omitted = 0, accounts = [] } }: { manifest: RepairManifest }) {
  const { t } = useTranslation('yearRepair');
  const money = (value?: string | null) => (value ? formatRupiah(value) : '—');
  const code = (value: string) => readableCode(value, (key, fallback) => t(key, { defaultValue: fallback }), formatDateTime);
  return (
    <div className="space-y-3">
      {accounts.length > 0 && (
        <PlainTable
          label={t('approvals.accounts')}
          heads={[{ text: t('approvals.account') }, { text: t('approvals.debit'), right: true }, { text: t('approvals.credit'), right: true }]}
          rows={accounts.map((a) => ({ key: a.account, cells: [`${a.account} ${a.name}`, money(a.debit), money(a.credit)] }))}
        />
      )}
      {rows.length > 0 && (
        <PlainTable
          label={t('approvals.list')}
          heads={[{ text: t('approvals.document') }, { text: t('approvals.step') }, { text: t('approvals.decision') }, { text: t('approvals.columns.amount'), right: true }]}
          rows={rows.map((r, i) => ({ key: `${r.key} ${i}`, cells: [
            [r.document ?? r.key, r.detail].filter((v): v is string => !!v).map(code).join(' · '), code(r.action), r.decision ? code(r.decision) : '—', money(r.amount),
          ] }))}
        />
      )}
      {omitted > 0 && <p className="text-xs text-muted-foreground">{t('approvals.omitted', { count: omitted })}</p>}
    </div>
  );
}

const DECISIONS: Partial<Record<ReturnType<typeof statusKey>, readonly Decision[]>> = {
  Pending: ['reject', 'approve'], unconfirmed: ['confirm'], Approved: ['revoke'],
};

function DecisionForm({ request, onClose }: { request: RepairApprovalDetail; onClose: () => void }) {
  const { t } = useTranslation('yearRepair');
  const queryClient = useQueryClient();
  const [memo, setMemo] = useState('');
  const [note, setNote] = useState('');
  const [missing, setMissing] = useState<'memo' | 'note' | null>(null);
  const decisions = isSuperAdmin() ? DECISIONS[statusKey(request)] ?? [] : [];

  const mutation = useMutation({
    mutationFn: (decision: Decision) => api.post(`${REPAIR_APPROVALS_ENDPOINT}/${request.id}/${decision}`, {
      ...(decision === 'approve' ? { memoNumber: memo.trim() } : {}), ...(note.trim() ? { note: note.trim() } : {}),
    }),
    onSuccess: () => {
      toast.success(t('approvals.saved'));
      void queryClient.invalidateQueries({ queryKey: ['audit-logs'] });
      onClose();
    },
    onError: (err: { response?: { data?: { error?: string } } }) => {
      toast.error(err.response?.data?.error || t('approvals.saveFailed'));
      void queryClient.invalidateQueries({ queryKey: ['audit-logs', 'repair-approvals'] });
    },
  });

  const decide = (decision: Decision) => {
    const lacks = decision === 'approve' && !memo.trim() ? 'memo' : (decision === 'reject' || decision === 'revoke') && !note.trim() ? 'note' : null;
    setMissing(lacks);
    if (!lacks) mutation.mutate(decision);
  };

  return (
    <>
      {decisions.length > 0 ? (
        <div className="space-y-3">
          {decisions.includes('approve') && (
            <Field label={t('approvals.memoNumber')} error={missing === 'memo' ? t('approvals.memoRequired') : undefined}>
              <Input value={memo} maxLength={100} onChange={(e) => setMemo(e.target.value)} />
            </Field>
          )}
          <Field label={t('approvals.noteLabel')} hint={decisions.includes('confirm') ? undefined : t('approvals.noteHint')} error={missing === 'note' ? t('approvals.noteRequired') : undefined}>
            <Textarea value={note} rows={2} maxLength={500} onChange={(e) => setNote(e.target.value)} />
          </Field>
        </div>
      ) : (
        !isSuperAdmin() && DECISIONS[statusKey(request)] && <p className="text-sm text-muted-foreground">{t('approvals.superAdminOnly')}</p>
      )}
      <DialogFooter>
        <Button variant="outline" onClick={onClose} disabled={mutation.isPending}>{t('approvals.close')}</Button>
        {decisions.map((decision) => (
          <Button
            key={decision}
            variant={decision === 'reject' || decision === 'revoke' ? 'danger' : 'default'}
            loading={mutation.isPending && mutation.variables === decision}
            disabled={mutation.isPending}
            onClick={() => decide(decision)}
          >
            {t(`approvals.${decision}`)}
          </Button>
        ))}
      </DialogFooter>
    </>
  );
}
