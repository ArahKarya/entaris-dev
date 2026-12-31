/**
 * Buat / ubah Pengajuan Pembayaran (/payment-requests/new, /payment-requests/:id/edit).
 * Save = create or update the draft, upload picked files, then (for "Ajukan")
 * submit. Editable only by the requester while DRAFT or REVISION (server-enforced).
 */
import { useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertCircle, AlertTriangle, Paperclip, Save, Send } from 'lucide-react';
import { Trans, useTranslation } from 'react-i18next';
import { currentUserId } from '@/lib/crm';
import { toast } from 'sonner';
import api from '@/lib/api';
import { useSaveQuestions } from '@/hooks/useSaveQuestions';
import { unusualDates } from '@/lib/unusual-dates';
import { useIdempotencyKey } from '@/hooks/useIdempotencyKey';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { DateInput, Field, LoadingState, PageHeader, withValidDates } from '@/components/shared';
import { ComboField } from '@/components/fixed-assets/ComboField';
import { apiError } from '@/components/fixed-assets/errors';
import { AttachmentPicker } from '@/components/payment-requests/AttachmentPicker';
import { InvoicePaymentFields, PaysSwitch, type InvoiceTarget, type InvoiceTargetErrors } from '@/components/payment-requests/InvoicePayment';
import { LinesEditor } from '@/components/payment-requests/LinesEditor';
import { RequestLoadError } from '@/components/payment-requests/RequestLoadError';
import { storeAnswer } from '@/components/payment-requests/requestAnswer';
import { TravelLinesEditor } from '@/components/payment-requests/TravelLinesEditor';
import { TravelSection } from '@/components/payment-requests/TravelSection';
import { EMPTY_TRAVEL, validateTravelValue, type TravelErrors, type TravelValue } from '@/components/payment-requests/travel';
import { expenseDates, linesTotal, missingDateRow, newLine, type DraftLine } from '@/components/payment-requests/lines';
import { usePartyPicker } from '@/hooks/usePartyPicker';
import { can } from '@/lib/permissions';
import { useUnsavedChanges } from '@/lib/unsavedChanges';
import {
  KIND_LABEL,
  PR_ENDPOINT,
  formatMoney,
  isAdvanceKind,
  needsAttachment,
  tripDays,
  type PaymentRequestDetail,
  type PaymentRequestMeta,
  type PaymentRequestType,
} from '@/components/payment-requests/payment-request';

type PayeeKind = 'EMPLOYEE' | 'VENDOR';

interface FormState {
  typeId: string;
  payeeKind: PayeeKind;
  partyId: string;
  payeeName: string;
  vendorInvoiceNo: string;
  bankName: string;
  bankAccountNo: string;
  bankAccountHolder: string;
  department: string;
  purpose: string;
  neededBy: string;
}

const EMPTY: FormState = {
  typeId: '',
  payeeKind: 'EMPLOYEE',
  partyId: '',
  payeeName: '',
  vendorInvoiceNo: '',
  bankName: '',
  bankAccountNo: '',
  bankAccountHolder: '',
  department: '',
  purpose: '',
  neededBy: '',
};

type BankAccount = Pick<FormState, 'bankName' | 'bankAccountNo' | 'bankAccountHolder'>;
const NO_ACCOUNT: BankAccount = { bankName: '', bankAccountNo: '', bankAccountHolder: '' };
const accountOf = ({ bankName, bankAccountNo, bankAccountHolder }: FormState): BankAccount => ({ bankName, bankAccountNo, bankAccountHolder });

const isoDay = (d: string | null | undefined) => (d ? String(d).slice(0, 10) : '');

type Errors = Partial<Record<keyof FormState | 'lines' | 'expenseDates' | 'attachments', string>> & InvoiceTargetErrors;

function initialForm(detail: PaymentRequestDetail | undefined, meta: PaymentRequestMeta | undefined): FormState {
  if (detail) {
    return {
      typeId: detail.type.id,
      payeeKind: detail.payeeKind,
      partyId: detail.party?.id ?? '',
      payeeName: detail.payeeName,
      vendorInvoiceNo: detail.vendorInvoiceNo ?? '',
      bankName: detail.bankName ?? '',
      bankAccountNo: detail.bankAccountNo ?? '',
      bankAccountHolder: detail.bankAccountHolder ?? '',
      department: detail.department ?? '',
      purpose: detail.purpose,
      neededBy: isoDay(detail.neededBy),
    };
  }
  // New request: the requester by default, with the bank details they used last time.
  return {
    ...EMPTY,
    payeeName: meta?.me?.fullName ?? '',
    bankName: meta?.lastPayee?.bankName ?? '',
    bankAccountNo: meta?.lastPayee?.bankAccountNo ?? '',
    bankAccountHolder: meta?.lastPayee?.bankAccountHolder ?? meta?.me?.fullName ?? '',
    department: meta?.lastPayee?.department ?? '',
  };
}

function initialLines(detail: PaymentRequestDetail | undefined): DraftLine[] {
  if (!detail?.lines.length) return [newLine()];
  return detail.lines.map((l) =>
    newLine({
      description: l.description,
      amount: Number(l.amount),
      expenseDate: isoDay(l.expenseDate),
      expenseAccountId: l.expenseAccountId,
      category: l.category,
      quantity: l.quantity === null ? null : Number(l.quantity),
      unitAmount: l.unitAmount === null ? null : Number(l.unitAmount),
    }),
  );
}

const NO_INVOICE: InvoiceTarget = { enabled: false, invoiceId: '', amount: null };

const initialInvoice = (detail: PaymentRequestDetail | undefined): InvoiceTarget =>
  detail?.purchaseInvoice ? { enabled: true, invoiceId: detail.purchaseInvoice.id, amount: Number(detail.totalAmount) } : NO_INVOICE;

function initialTravel(detail: PaymentRequestDetail | undefined): TravelValue {
  if (!detail) return EMPTY_TRAVEL;
  return {
    destination: detail.travelDestination ?? '',
    startDate: isoDay(detail.travelStartDate),
    endDate: isoDay(detail.travelEndDate),
    participants: detail.travelParticipants ?? '',
  };
}

const metaQueryOptions = {
  queryKey: ['payment-requests', 'meta'],
  queryFn: async () => (await api.get<PaymentRequestMeta>(`${PR_ENDPOINT}/meta`)).data,
};
const detailQueryOptions = (id: string | undefined) => ({
  queryKey: ['payment-requests', 'detail', id],
  queryFn: async () => (await api.get<PaymentRequestDetail>(`${PR_ENDPOINT}/${id}`)).data,
  enabled: !!id,
});

/** Loads the request (edit) / user context (new), then mounts the form with its initial state. */
export const PaymentRequestForm = () => {
  const { t } = useTranslation('finance');
  const { id } = useParams<{ id: string }>();
  const metaQuery = useQuery(metaQueryOptions);
  const detailQuery = useQuery(detailQueryOptions(id));
  if ((id && detailQuery.isLoading) || metaQuery.isLoading) return <LoadingState label={t('paymentRequestForm.loading')} />;
  // The form body reads the same queries: mounted without their data it would start them again, and the
  // loading state above would unmount it, without end.
  const missing = [metaQuery, ...(id ? [detailQuery] : [])].filter((q) => !q.data);
  if (missing.length > 0) {
    return <RequestLoadError error={missing.find((q) => q.error)?.error} onRetry={() => missing.forEach((q) => void q.refetch())} />;
  }
  return <PaymentRequestFormBody key={id ?? 'new'} id={id} initialDetail={detailQuery.data} initialMeta={metaQuery.data} />;
};

function PaymentRequestFormBody({
  id,
  initialDetail,
  initialMeta,
}: {
  id: string | undefined;
  initialDetail: PaymentRequestDetail | undefined;
  initialMeta: PaymentRequestMeta | undefined;
}) {
  const { t } = useTranslation('finance');
  const { key: idempotencyKey } = useIdempotencyKey();
  // The draft exists once its POST succeeds: a retry after a failed upload or submit updates it.
  const [createdId, setCreatedId] = useState<string>();
  const requestId = id ?? createdId;
  const isEdit = !!requestId;
  const navigate = useNavigate();
  const qc = useQueryClient();
  const [form, setForm] = useState<FormState>(() => initialForm(initialDetail, initialMeta));
  const [lines, setLines] = useState<DraftLine[]>(() => initialLines(initialDetail));
  const [travel, setTravel] = useState<TravelValue>(() => initialTravel(initialDetail));
  const [invoice, setInvoice] = useState<InvoiceTarget>(() => initialInvoice(initialDetail));
  const [travelErrors, setTravelErrors] = useState<TravelErrors>({});
  const [pending, setPending] = useState<File[]>([]);
  const [errors, setErrors] = useState<Errors>({});
  const [serverError, setServerError] = useState('');
  const set = <K extends keyof FormState>(key: K, value: FormState[K]) => setForm((f) => ({ ...f, [key]: value }));

  const typed = JSON.stringify([form, lines, travel, invoice]);
  const [initial] = useState(typed);
  useUnsavedChanges(typed !== initial || pending.length > 0);

  const metaQuery = useQuery(metaQueryOptions);
  // The bank account belongs to the payee: the employee's own account never stays on a Supplier.
  const setPayeeKind = (payeeKind: PayeeKind) => {
    const own = initialForm(undefined, metaQuery.data);
    setForm((f) => ({
      ...f,
      ...(payeeKind === 'EMPLOYEE' ? accountOf(own) : NO_ACCOUNT),
      payeeKind,
      partyId: '',
      payeeName: payeeKind === 'EMPLOYEE' ? own.payeeName || f.payeeName : '',
    }));
    setInvoice((i) => ({ ...NO_INVOICE, enabled: i.enabled }));
  };
  const typesQuery = useQuery({
    queryKey: ['payment-request-types', 'active'],
    queryFn: async () => (await api.get<PaymentRequestType[]>('/payment-request-types')).data,
  });
  const detailQuery = useQuery(detailQueryOptions(requestId));

  const types = typesQuery.data ?? [];
  const selectedType = types.find((type) => type.id === form.typeId) ?? (detailQuery.data?.type.id === form.typeId ? detailQuery.data?.type : undefined);
  const isTravel = selectedType?.kind === 'TRAVEL';
  const isVendorPayment = selectedType?.kind === 'VENDOR_PAYMENT';
  // Offered to users who may see purchase invoices, as the server requires.
  const mayPayInvoice = isVendorPayment && form.payeeKind === 'VENDOR' && (invoice.enabled || can('purchase_invoice'));
  const paysInvoice = mayPayInvoice && invoice.enabled;
  // An advance or a trip only plans its costs; their dates come with the settlement.
  const dateRequired = !!selectedType && !isAdvanceKind(selectedType.kind);
  // The Supplier's bill number: required on a vendor payment; an advance or a trip has no bill yet, and a
  // purchase invoice already names its bill.
  const hasVendorBill = !paysInvoice && form.payeeKind === 'VENDOR' && !isAdvanceKind(selectedType?.kind);
  const days = tripDays(travel.startDate, travel.endDate);
  const savedAttachments = (detailQuery.data?.attachments ?? []).filter((a) => a.scope !== 'SETTLEMENT');
  const vendorPicker = usePartyPicker({
    selectedId: form.payeeKind === 'VENDOR' ? form.partyId || null : null,
    known: detailQuery.data?.party,
    enabled: form.payeeKind === 'VENDOR',
  });

  const removeAttachment = useMutation({
    mutationFn: (attId: string) => api.delete(`${PR_ENDPOINT}/${requestId}/attachments/${attId}`),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['payment-requests', 'detail', requestId] }),
    onError: (e) => toast.error(apiError(e, t('paymentRequestForm.toast.deleteAttachmentFailed'))),
  });

  const validate = (forSubmit: boolean): Errors => {
    const e: Errors = {};
    if (!form.typeId) e.typeId = t('paymentRequestForm.errors.type');
    if (form.purpose.trim().length < 3) e.purpose = t('paymentRequestForm.errors.purpose');
    if (!form.payeeName.trim()) e.payeeName = t('paymentRequestForm.errors.payeeName');
    if (form.payeeKind === 'VENDOR' && !form.partyId) e.partyId = t('paymentRequestForm.errors.supplier');
    if (forSubmit && isVendorPayment) {
      if (form.payeeKind !== 'VENDOR') e.payeeKind = t('paymentRequestForm.errors.vendorPayee');
      else if (!paysInvoice && !form.vendorInvoiceNo.trim()) e.vendorInvoiceNo = t('paymentRequestForm.errors.vendorInvoiceNo');
    }
    const filled = lines.filter((l) => l.description.trim() || l.amount);
    if (paysInvoice) {
      if (!invoice.invoiceId) e.invoiceId = t('requestInvoice.errors.invoice');
      if (!invoice.amount) e.invoiceAmount = t('requestInvoice.errors.amount');
    } else if (filled.some((l) => !l.description.trim() || !l.amount || l.amount <= 0)) e.lines = t('paymentRequestForm.errors.lineIncomplete');
    else if (forSubmit && filled.length === 0) e.lines = t('paymentRequestForm.errors.noLines');
    const undated = forSubmit && dateRequired && !paysInvoice ? missingDateRow(lines) : null;
    if (undated !== null) e.expenseDates = t('paymentRequestForm.errors.expenseDate', { n: undated });
    if (isTravel) setTravelErrors(validateTravelValue(travel, forSubmit));
    if (forSubmit && selectedType && needsAttachment(selectedType) && savedAttachments.length + pending.length === 0) {
      e.attachments = t('paymentRequestForm.errors.attachmentRequired');
    }
    return e;
  };
  const travelInvalid = () => isTravel && Object.keys(validateTravelValue(travel, false)).length > 0;

  const save = useMutation({
    mutationFn: async (submit: boolean) => {
      const payload = {
        typeId: form.typeId,
        payeeKind: form.payeeKind,
        partyId: form.payeeKind === 'VENDOR' ? form.partyId : null,
        payeeName: form.payeeName.trim(),
        vendorInvoiceNo: hasVendorBill ? form.vendorInvoiceNo.trim() || null : null,
        bankName: form.bankName.trim() || null,
        bankAccountNo: form.bankAccountNo.trim() || null,
        bankAccountHolder: form.bankAccountHolder.trim() || null,
        department: form.department.trim() || null,
        purpose: form.purpose.trim(),
        neededBy: form.neededBy || null,
        ...(isTravel
          ? {
              travelDestination: travel.destination.trim() || null,
              travelStartDate: travel.startDate || null,
              travelEndDate: travel.endDate || null,
              travelParticipants: travel.participants.trim() || null,
            }
          : {}),
        purchaseInvoiceId: paysInvoice ? invoice.invoiceId : null,
        invoiceAmount: paysInvoice ? invoice.amount : null,
        lines: (paysInvoice ? [] : lines)
          .filter((l) => l.description.trim() && l.amount)
          .map((l) => ({
            description: l.description.trim(),
            amount: l.amount as number,
            expenseDate: l.expenseDate || null,
            expenseAccountId: l.expenseAccountId,
            ...(isTravel
              ? {
                  category: l.category ?? 'OTHER',
                  quantity: l.quantity && l.unitAmount ? l.quantity : null,
                  unitAmount: l.quantity && l.unitAmount ? l.unitAmount : null,
                }
              : {}),
          })),
      };
      const res = isEdit ? await api.put(`${PR_ENDPOINT}/${requestId}`, payload) : await api.post(PR_ENDPOINT, payload, { idempotencyKey });
      const savedId: string = res.data.id;
      if (!isEdit) setCreatedId(savedId);
      if (pending.length) {
        const fd = new FormData();
        pending.forEach((f) => fd.append('files', f));
        await api.post(`${PR_ENDPOINT}/${savedId}/attachments`, fd, { headers: { 'Content-Type': 'multipart/form-data' } });
        setPending([]);
      }
      const sent = submit ? await api.post<PaymentRequestDetail>(`${PR_ENDPOINT}/${savedId}/submit`) : null;
      return { savedId, submit, answer: sent?.data };
    },
    onSuccess: async ({ savedId, submit, answer }) => {
      toast.success(submit ? t('paymentRequestForm.toast.submitted') : t('paymentRequestForm.toast.draftSaved'));
      answer?.warnings?.forEach((w) => toast.warning(w));
      await storeAnswer(qc, savedId, answer);
      qc.invalidateQueries({ queryKey: ['payment-requests'] });
      navigate(`${PR_ENDPOINT}/${savedId}`);
    },
    onError: (e) => {
      setServerError(apiError(e, t('paymentRequestForm.toast.saveFailed')));
      qc.invalidateQueries({ queryKey: ['payment-requests'] });
    },
  });

  const questions = useSaveQuestions();
  const onSave = (submit: boolean) => {
    setServerError('');
    const e = validate(submit);
    setErrors(e);
    const tErrors = isTravel ? validateTravelValue(travel, submit) : {};
    if (Object.keys(e).length || Object.keys(tErrors).length || (!submit && travelInvalid())) return;
    const dates = submit && dateRequired && !paysInvoice ? expenseDates(lines, (n) => t('linesEditor.rowDate', { n })) : [];
    questions.ask(unusualDates(dates), () => save.mutate(submit));
  };

  if (isEdit && detailQuery.data && !detailQuery.data.actions.edit) {
    const { requesterId, requester } = detailQuery.data;
    const foreign = requesterId !== currentUserId();
    return (
      <div className="space-y-4">
        <PageHeader title={t('paymentRequestForm.editTitle')} description={detailQuery.data.number} />
        <p className="text-sm text-muted-foreground">{foreign ? t('paymentRequestForm.notRequester', { name: requester.fullName }) : t('paymentRequestForm.notEditable')}</p>
        <Button variant="outline" onClick={() => navigate(`${PR_ENDPOINT}/${requestId}`)}>{t('paymentRequestForm.backToDetail')}</Button>
      </div>
    );
  }

  const title = isEdit
    ? detailQuery.data?.number
      ? t('paymentRequestForm.editTitleNumber', { number: detailQuery.data.number })
      : t('paymentRequestForm.editTitle')
    : t('paymentRequestForm.createTitle');
  const supervisor = metaQuery.data?.me?.supervisor;

  return (
    <form
      className="space-y-5 pb-24"
      onSubmit={(e) => {
        e.preventDefault();
        onSave(true);
      }}
      noValidate
    >
      <PageHeader
        title={title}
        description={
          supervisor?.isActive
            ? t('paymentRequestForm.flow.supervisor', { name: supervisor.fullName })
            : t('paymentRequestForm.flow.finance')
        }
      />

      {!isEdit && (metaQuery.data?.openAdvances.overdueCount ?? 0) > 0 && (
        <div role="status" className="flex gap-2 rounded-lg border border-warning/40 bg-warning/10 p-3 text-sm text-foreground">
          <AlertTriangle className="mt-0.5 size-4 shrink-0 text-warning" aria-hidden />
          <p>
            <Trans
              t={t}
              i18nKey="paymentRequestForm.overdueAdvances"
              count={metaQuery.data?.openAdvances.overdueCount ?? 0}
              values={{
                days: metaQuery.data?.overdueDays,
                amount: formatMoney(metaQuery.data?.openAdvances.overdueAmount ?? 0),
              }}
              components={{ b: <span className="font-medium" /> }}
            />
          </p>
        </div>
      )}

      {detailQuery.data?.status === 'REVISION' && detailQuery.data.lastNote && (
        <div role="status" className="flex gap-2 rounded-lg border border-warning/40 bg-warning/10 p-3 text-sm text-foreground">
          <AlertCircle className="mt-0.5 size-4 shrink-0 text-warning" aria-hidden />
          <p>
            <span className="font-medium">{t('paymentRequestForm.revisionNote')}</span> {detailQuery.data.lastNote}
          </p>
        </div>
      )}

      <div className="grid gap-5 lg:grid-cols-[minmax(0,1fr)_22rem]">
        <div className="min-w-0 space-y-5">
          <Card>
            <CardHeader>
              <CardTitle>{t('paymentRequestForm.info.title')}</CardTitle>
            </CardHeader>
            <CardContent className="grid gap-4 sm:grid-cols-2">
              <Field label={t('paymentRequestForm.info.type')} required error={errors.typeId} className="sm:col-span-2">
                {(control) => (
                  <Select
                    value={form.typeId}
                    onValueChange={(v) => {
                      set('typeId', v);
                      const kind = types.find((type) => type.id === v)?.kind;
                      if (kind === 'VENDOR_PAYMENT' && form.payeeKind !== 'VENDOR') setPayeeKind('VENDOR');
                    }}
                  >
                    <SelectTrigger {...control}>
                      <SelectValue placeholder={t('paymentRequestForm.info.typePlaceholder')} />
                    </SelectTrigger>
                    <SelectContent>
                      {types.map((type) => (
                        <SelectItem key={type.id} value={type.id}>
                          {type.name}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                )}
              </Field>
              {selectedType && (
                <div className="space-y-1 rounded-lg bg-muted/60 p-3 text-sm sm:col-span-2">
                  <p className="font-medium text-foreground">
                    {selectedType.name}
                    {KIND_LABEL[selectedType.kind] !== selectedType.name && (
                      <span className="font-normal text-muted-foreground"> · {KIND_LABEL[selectedType.kind]}</span>
                    )}
                  </p>
                  {selectedType.description && <p className="text-muted-foreground">{selectedType.description}</p>}
                  <ul className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
                    <li className="inline-flex items-center gap-1">
                      <Paperclip className="size-3.5" aria-hidden />
                      {needsAttachment(selectedType) ? t('paymentRequestForm.info.attachmentRequired') : t('paymentRequestForm.info.attachmentOptional')}
                    </li>
                    {(selectedType.requiresSettlement || isAdvanceKind(selectedType.kind)) && <li>{t('paymentRequestForm.info.requiresSettlement')}</li>}
                  </ul>
                </div>
              )}
              {mayPayInvoice && <PaysSwitch value={invoice.enabled} onChange={(enabled) => setInvoice((i) => ({ ...i, enabled }))} />}
              <Field label={isTravel ? t('paymentRequestForm.info.travelPurpose') : t('paymentRequestForm.info.purpose')} required error={errors.purpose} className="sm:col-span-2">
                <Textarea
                  rows={3}
                  maxLength={1000}
                  placeholder={t('paymentRequestForm.info.purposePlaceholder')}
                  value={form.purpose}
                  onChange={(e) => set('purpose', e.target.value)}
                />
              </Field>
              <Field label={t('paymentRequestForm.info.neededBy')} hint={t('paymentRequestForm.info.neededByHint')}>
                {(control) => <DateInput id={control.id} value={form.neededBy} onChange={(v) => set('neededBy', v)} />}
              </Field>
              <Field label={t('paymentRequestForm.info.department')} hint={t('paymentRequestForm.info.optional')}>
                <Input maxLength={100} value={form.department} onChange={(e) => set('department', e.target.value)} />
              </Field>
            </CardContent>
          </Card>

          {isTravel && <TravelSection value={travel} onChange={setTravel} errors={travelErrors} />}

          {paysInvoice ? <InvoicePaymentFields partyId={form.partyId} value={invoice} onChange={setInvoice} errors={errors} /> : (
          <Card>
            <CardHeader>
              <CardTitle>{isTravel ? t('paymentRequestForm.lines.travelTitle') : t('paymentRequestForm.lines.title')}</CardTitle>
              <CardDescription>
                {isTravel
                  ? t('paymentRequestForm.lines.travelHint')
                  : t('paymentRequestForm.lines.hint')}
                {dateRequired && ` ${t('paymentRequestForm.lines.dateRequired')}`}
              </CardDescription>
            </CardHeader>
            <CardContent>
              {isTravel ? (
                <TravelLinesEditor lines={lines} onChange={setLines} error={errors.lines} days={days} />
              ) : (
                <LinesEditor
                  lines={lines}
                  onChange={setLines}
                  error={errors.lines ?? (dateRequired ? errors.expenseDates : undefined)}
                  dateRequired={dateRequired}
                  showMissingDates={dateRequired && !!errors.expenseDates}
                />
              )}
            </CardContent>
          </Card>
          )}

          <Card>
            <CardHeader>
              <CardTitle>{t('paymentRequestForm.attachments.title')}</CardTitle>
              <CardDescription>{t('paymentRequestForm.attachments.hint')}</CardDescription>
            </CardHeader>
            <CardContent>
              <AttachmentPicker
                saved={savedAttachments}
                pending={pending}
                onPendingChange={setPending}
                onRemoveSaved={isEdit ? (attId) => removeAttachment.mutate(attId) : undefined}
                removingId={removeAttachment.isPending ? (removeAttachment.variables ?? null) : null}
                required={selectedType ? needsAttachment(selectedType) : false}
                error={errors.attachments}
              />
            </CardContent>
          </Card>
        </div>

        <Card className="h-fit">
          <CardHeader>
            <CardTitle>{t('paymentRequestForm.payee.title')}</CardTitle>
          </CardHeader>
          <CardContent className="grid gap-4">
            <Field label={t('paymentRequestForm.payee.kind')} required error={errors.payeeKind}>
              {(control) => (
                <Select
                  value={form.payeeKind}
                  onValueChange={(v) => setPayeeKind(v as PayeeKind)}
                >
                  <SelectTrigger {...control}>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="EMPLOYEE">{t('paymentRequestForm.payee.employee')}</SelectItem>
                    <SelectItem value="VENDOR">{t('paymentRequestForm.payee.supplier')}</SelectItem>
                  </SelectContent>
                </Select>
              )}
            </Field>
            {form.payeeKind === 'VENDOR' && (
              <ComboField
                label={t('paymentRequestForm.payee.supplierLabel')}
                required
                value={form.partyId}
                onChange={(v) => {
                  const name = vendorPicker.options.find((o) => o.value === v)?.label ?? '';
                  // An account typed before the first Supplier is chosen is for that Supplier.
                  setForm((f) => ({ ...f, ...(f.partyId && f.partyId !== v ? NO_ACCOUNT : {}), partyId: v, payeeName: name || f.payeeName }));
                  setInvoice((i) => ({ ...NO_INVOICE, enabled: i.enabled }));
                }}
                {...vendorPicker.pickerProps}
                placeholder={t('paymentRequestForm.payee.supplierPlaceholder')}
                searchPlaceholder={t('paymentRequestForm.payee.supplierSearch')}
                error={errors.partyId}
              />
            )}
            <Field label={t('paymentRequestForm.payee.name')} required error={errors.payeeName}>
              <Input maxLength={200} value={form.payeeName} onChange={(e) => set('payeeName', e.target.value)} />
            </Field>
            {hasVendorBill && (
              <Field
                label={t('paymentRequestForm.payee.vendorInvoiceNo')}
                required={isVendorPayment}
                hint={t('paymentRequestForm.payee.vendorInvoiceNoHint')}
                error={errors.vendorInvoiceNo}
              >
                <Input maxLength={100} value={form.vendorInvoiceNo} onChange={(e) => set('vendorInvoiceNo', e.target.value)} />
              </Field>
            )}
            <Field label={t('paymentRequestForm.payee.bank')}>
              <Input maxLength={100} placeholder={t('paymentRequestForm.payee.bankPlaceholder')} value={form.bankName} onChange={(e) => set('bankName', e.target.value)} />
            </Field>
            <Field label={t('paymentRequestForm.payee.accountNo')}>
              <Input maxLength={50} inputMode="numeric" className="num" value={form.bankAccountNo} onChange={(e) => set('bankAccountNo', e.target.value)} />
            </Field>
            <Field label={t('paymentRequestForm.payee.accountHolder')}>
              <Input maxLength={200} value={form.bankAccountHolder} onChange={(e) => set('bankAccountHolder', e.target.value)} />
            </Field>
          </CardContent>
        </Card>
      </div>

      {serverError && (
        <p role="alert" className="flex items-start gap-2 rounded-lg border border-danger/40 bg-danger/10 p-3 text-sm text-danger">
          <AlertCircle className="mt-0.5 size-4 shrink-0" aria-hidden />
          {serverError}
        </p>
      )}

      <div className="sticky bottom-0 z-10 -mx-3 flex flex-wrap items-center justify-end gap-2 border-t border-border bg-background/95 px-3 py-3 backdrop-blur sm:mx-0 sm:rounded-lg sm:border">
        <p className="mr-auto text-sm text-muted-foreground">
          {t('paymentRequestForm.footer.total')} <span className="num ml-1 font-semibold text-foreground">{formatMoney(paysInvoice ? invoice.amount ?? 0 : linesTotal(lines))}</span>
        </p>
        <Button type="button" variant="outline" onClick={() => navigate(isEdit ? `${PR_ENDPOINT}/${requestId}` : PR_ENDPOINT)}>
          {t('paymentRequestForm.footer.cancel')}
        </Button>
        <Button type="button" variant="secondary" data-saves onClick={withValidDates(() => onSave(false))} loading={save.isPending && save.variables === false}>
          <Save aria-hidden />
          {t('paymentRequestForm.footer.saveDraft')}
        </Button>
        <Button type="submit" loading={save.isPending && save.variables === true}>
          <Send aria-hidden />
          {t('paymentRequestForm.footer.submit')}
        </Button>
      </div>
      {questions.dialog}
    </form>
  );
}
