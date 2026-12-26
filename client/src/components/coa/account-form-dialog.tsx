/**
 * Add/edit account dialog. The server derives rootType from the number prefix and
 * enforces uniqueness and group/child rules; its error is shown inline.
 */
import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Loader2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import api from '@/lib/api';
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
import { Input } from '@/components/ui/input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Field } from '@/components/shared';
import {
  cashFlowCategoriesFor, fromSelectValue, INHERIT, isValidAccountNumber, normalizeAccountNumber, prefixChanged, reportGroupsFor, toSelectValue,
} from '@/lib/accountRules';
import { apiErrorMessage, rootTypeFromNumber, rootTypeLabel, walkTree, type CoaNode } from './coa-tree';
import { SystemAccountBadge } from './coa-tree-table';
import { offersCashMapping } from './cash-mapping';
import { CASH_ACCOUNTS_QUERY_KEY } from '@/hooks/useCashAccounts';
import { ReportAttributeFields } from './report-attribute-fields';

const NO_PARENT = '__root__';

export type AccountDialogState = { mode: 'create'; parent: CoaNode | null } | { mode: 'edit'; node: CoaNode } | null;

export interface AccountFormDialogProps {
  state: AccountDialogState;
  onClose: () => void;
  tree: readonly CoaNode[];
  systemRoles: ReadonlyMap<string, string[]>;
  /** Accounts mapped to CASH (Settings > System Accounts), in their order. */
  cashAccountIds?: readonly string[];
}

function Checkbox({
  checked,
  onChange,
  label,
  hint,
  disabled,
}: {
  checked: boolean;
  onChange: (v: boolean) => void;
  label: string;
  hint?: string;
  disabled?: boolean;
}) {
  return (
    <label
      className={`flex items-start gap-2.5 rounded-md border border-border bg-muted/40 p-3 text-sm ${disabled ? 'cursor-not-allowed opacity-70' : 'cursor-pointer'}`}
    >
      <input
        type="checkbox"
        checked={checked}
        disabled={disabled}
        onChange={(e) => onChange(e.target.checked)}
        className="mt-0.5 size-4 shrink-0 rounded accent-primary"
      />
      <span>
        <span className="font-medium text-foreground">{label}</span>
        {hint && <span className="mt-0.5 block text-xs text-muted-foreground">{hint}</span>}
      </span>
    </label>
  );
}

export function AccountFormDialog({ state, onClose, tree, systemRoles, cashAccountIds = [] }: AccountFormDialogProps) {
  const { t } = useTranslation('finance');
  const queryClient = useQueryClient();
  const open = state !== null;
  const isEdit = state?.mode === 'edit';
  const editNode = state?.mode === 'edit' ? state.node : null;

  const groups = useMemo(() => walkTree(tree).filter((n) => n.isGroup), [tree]);

  const [parentId, setParentId] = useState<string>(NO_PARENT);
  const [accountNumber, setAccountNumber] = useState('');
  const [name, setName] = useState('');
  const [rootType, setRootType] = useState<string>('ASSET');
  const [isGroup, setIsGroup] = useState(false);
  const [isActive, setIsActive] = useState(true);
  const [mapAsCash, setMapAsCash] = useState(false);
  const [reportGroup, setReportGroup] = useState(INHERIT);
  const [cashFlowCategory, setCashFlowCategory] = useState(INHERIT);
  const [error, setError] = useState('');
  const [fieldErrors, setFieldErrors] = useState<{
    accountNumber?: string;
    name?: string;
  }>({});

  // Hydrate whenever the dialog opens for a (new) target.
  const stateKey = state ? (state.mode === 'edit' ? `e:${state.node.id}` : `c:${state.parent?.id ?? ''}`) : '';
  useEffect(() => {
    if (!state) return;
    setError('');
    setFieldErrors({});
    if (state.mode === 'edit') {
      setAccountNumber(state.node.accountNumber);
      setName(state.node.name);
      setRootType(state.node.rootType);
      setIsGroup(state.node.isGroup);
      setIsActive(state.node.isActive);
      setReportGroup(toSelectValue(state.node.account.reportGroup));
      setCashFlowCategory(toSelectValue(state.node.account.cashFlowCategory));
    } else {
      const p = state.parent;
      setParentId(p?.id ?? NO_PARENT);
      setAccountNumber(p ? `${p.accountNumber}.` : '');
      setName('');
      setRootType(p?.rootType ?? 'ASSET');
      setIsGroup(false);
      setMapAsCash(false);
      setReportGroup(INHERIT);
      setCashFlowCategory(INHERIT);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stateKey]);

  const parent = parentId === NO_PARENT ? null : (groups.find((g) => g.id === parentId) ?? null);

  const changeParent = (id: string) => {
    const prevPrefix = parent ? `${parent.accountNumber}.` : '';
    const next = id === NO_PARENT ? null : (groups.find((g) => g.id === id) ?? null);
    setParentId(id);
    // Re-prefix the number only while the user has not typed past the old prefix.
    if (accountNumber === '' || accountNumber === prevPrefix) setAccountNumber(next ? `${next.accountNumber}.` : '');
    if (next) {
      setRootType(next.rootType);
    }
  };

  const changeNumber = (value: string) => {
    setAccountNumber(value);
    if (!parent) {
      const derived = rootTypeFromNumber(value);
      if (derived) {
        setRootType(derived);
      }
    }
  };

  const offerCash = !isEdit && offersCashMapping(parent, isGroup, cashAccountIds);
  // The root type the account will have: a number change without ledger rows re-derives it.
  const effectiveRootType =
    isEdit && editNode && prefixChanged(editNode.accountNumber, normalizeAccountNumber(accountNumber))
      ? (rootTypeFromNumber(accountNumber) ?? rootType)
      : rootType;
  // A chosen value that no longer fits the root type falls back to "inherit".
  const shownReportGroup = (reportGroupsFor(effectiveRootType) as readonly string[]).includes(reportGroup) ? reportGroup : INHERIT;
  const shownCashFlowCategory = (cashFlowCategoriesFor(effectiveRootType) as readonly string[]).includes(cashFlowCategory) ? cashFlowCategory : INHERIT;

  const mutation = useMutation({
    mutationFn: (payload: Record<string, unknown>) =>
      isEdit ? api.put(`/coa/${editNode!.id}`, payload) : api.post('/coa', payload),
    onSuccess: (_data, payload) => {
      queryClient.invalidateQueries({ queryKey: ['coa'] });
      if (payload.mapAsCash) {
        queryClient.invalidateQueries({ queryKey: ['system-accounts'] });
        // The cash pickers (useCashAccounts) list the CASH accounts.
        queryClient.invalidateQueries({ queryKey: CASH_ACCOUNTS_QUERY_KEY });
      }
      toast.success(isEdit ? t('accountFormDialog.toast.updated') : t('accountFormDialog.toast.created'));
      onClose();
    },
    onError: (e) => setError(apiErrorMessage(e, isEdit ? t('accountFormDialog.toast.updateFailed') : t('accountFormDialog.toast.createFailed'))),
  });

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    setError('');
    const number = normalizeAccountNumber(accountNumber);
    const next = {
      accountNumber: !number
        ? t('accountFormDialog.errors.accountNumber')
        : changesNumber && !isValidAccountNumber(number)
          ? t('accountFormDialog.errors.accountNumberFormat')
          : locked && editNode && prefixChanged(editNode.accountNumber, number)
            ? t('accountFormDialog.errors.prefixLocked')
            : undefined,
      name: name.trim() ? undefined : t('accountFormDialog.errors.name'),
    };
    setFieldErrors(next);
    if (next.accountNumber || next.name) return;
    if (isEdit && editNode) {
      // Only the fields that changed, so a rename never re-sends (or re-derives) the structure.
      const changes: Record<string, unknown> = {};
      if (number !== editNode.accountNumber) changes.accountNumber = number;
      if (name !== editNode.name) changes.name = name;
      if (isGroup !== editNode.isGroup) changes.isGroup = isGroup;
      if (isActive !== editNode.isActive) changes.isActive = isActive;
      const sendGroup = fromSelectValue(shownReportGroup);
      const sendCategory = fromSelectValue(shownCashFlowCategory);
      if (sendGroup !== (editNode.account.reportGroup ?? null)) changes.reportGroup = sendGroup;
      if (sendCategory !== (editNode.account.cashFlowCategory ?? null)) changes.cashFlowCategory = sendCategory;
      if (Object.keys(changes).length === 0) return onClose();
      mutation.mutate(changes);
    } else {
      mutation.mutate({
        accountNumber: number,
        name,
        isGroup,
        parentId: parent?.id || null,
        // Added on the server next to the accounts mapped already, in the same transaction.
        ...(offerCash && mapAsCash ? { mapAsCash: true } : {}),
        reportGroup: fromSelectValue(shownReportGroup),
        cashFlowCategory: fromSelectValue(shownCashFlowCategory),
      });
    }
  };

  const locked = !!editNode?.account.locked;
  const changesNumber = !isEdit || normalizeAccountNumber(accountNumber) !== editNode?.accountNumber;
  const editRoles = editNode ? systemRoles.get(editNode.id) : undefined;

  return (
    <Dialog open={open} onOpenChange={(o) => !o && !mutation.isPending && onClose()}>
      <DialogContent size="sm">
        <form onSubmit={handleSubmit} className="grid gap-4" noValidate>
          <DialogHeader>
            <DialogTitle>{isEdit ? t('accountFormDialog.title.edit') : parent ? t('accountFormDialog.title.createChild') : t('accountFormDialog.title.create')}</DialogTitle>
            <DialogDescription>
              {isEdit && editNode ? (
                <>
                  <span className="font-mono">{editNode.accountNumber}</span> · {rootTypeLabel(editNode.rootType)} ·{' '}
                  {editNode.isGroup ? t('accountFormDialog.group') : t('accountFormDialog.detail')}
                </>
              ) : (
                t('accountFormDialog.description')
              )}
            </DialogDescription>
          </DialogHeader>

          {editRoles && editRoles.length > 0 && (
            <div className="flex items-start gap-2 rounded-md border border-border bg-muted/40 p-3 text-xs text-muted-foreground">
              <SystemAccountBadge roles={editRoles} />
              <p>
                {t('accountFormDialog.systemNote', { roles: editRoles.join(', ') })}
              </p>
            </div>
          )}

          <div className="grid gap-3">
            {!isEdit && (
              <Field label={t('accountFormDialog.parent')} hint={t('accountFormDialog.parentHint')}>
                {(ctl) => (
                  <Select value={parentId} onValueChange={changeParent}>
                    <SelectTrigger {...ctl}>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value={NO_PARENT}>{t('accountFormDialog.noParent')}</SelectItem>
                      {groups.map((g) => (
                        <SelectItem key={g.id} value={g.id}>
                          <span className="font-mono text-xs">{g.accountNumber}</span> {g.name}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                )}
              </Field>
            )}

            <div className="grid grid-cols-2 gap-3">
              <Field label={t('accountFormDialog.accountNumber')} required error={fieldErrors.accountNumber}>
                <Input
                  value={accountNumber}
                  onChange={(e) => changeNumber(e.target.value)}
                  placeholder="1.1.6"
                  autoComplete="off"
                  className="font-mono"
                />
              </Field>
              <Field
                label={t('accountFormDialog.rootType')}
                hint={
                  isEdit
                    ? locked
                      ? t('accountFormDialog.rootTypeHint.locked')
                      : t('accountFormDialog.rootTypeHint.edit')
                    : parent
                      ? t('accountFormDialog.rootTypeHint.parent')
                      : t('accountFormDialog.rootTypeHint.auto')
                }
              >
                {(ctl) => (
                  <Input
                    {...ctl}
                    value={rootTypeLabel(isEdit && locked ? rootType : effectiveRootType)}
                    disabled
                    readOnly
                  />
                )}
              </Field>
            </div>

            <Field label={t('accountFormDialog.name')} required error={fieldErrors.name}>
              <Input value={name} onChange={(e) => setName(e.target.value)} placeholder={t('accountFormDialog.namePlaceholder')} />
            </Field>

            <ReportAttributeFields
              mode={isEdit ? 'edit' : 'create'}
              rootType={effectiveRootType}
              reportGroup={shownReportGroup}
              cashFlowCategory={shownCashFlowCategory}
              onReportGroupChange={setReportGroup}
              onCashFlowCategoryChange={setCashFlowCategory}
              effective={isEdit ? editNode?.account.reportAttributes : (parent?.account.reportAttributes ?? null)}
            />

            <Checkbox
              checked={isGroup}
              onChange={setIsGroup}
              label={t('accountFormDialog.isGroup')}
              hint={locked ? t('accountFormDialog.lockedHint') : t('accountFormDialog.isGroupHint')}
              disabled={locked}
            />
            {offerCash && (
              <Checkbox
                checked={mapAsCash}
                onChange={setMapAsCash}
                label={t('accountFormDialog.mapAsCash')}
                hint={t('accountFormDialog.mapAsCashHint')}
              />
            )}
            {isEdit && (
              <Checkbox
                checked={isActive}
                onChange={setIsActive}
                label={t('accountFormDialog.isActive')}
                hint={t('accountFormDialog.isActiveHint')}
              />
            )}

            {error && (
              <p
                role="alert"
                className="rounded-md border border-danger/30 bg-danger-subtle px-3 py-2 text-sm text-danger-text"
              >
                {error}
              </p>
            )}
          </div>

          <DialogFooter>
            <DialogClose asChild>
              <Button type="button" variant="outline" disabled={mutation.isPending}>
                {t('accountFormDialog.cancel')}
              </Button>
            </DialogClose>
            <Button type="submit" disabled={mutation.isPending}>
              {mutation.isPending && <Loader2 className="animate-spin" aria-hidden />}
              {isEdit ? t('accountFormDialog.saveChanges') : t('accountFormDialog.save')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
