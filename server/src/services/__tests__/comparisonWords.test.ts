// What an edit changes, in the language of whoever reads it (UI/UX 46). The stored request stays as it is.
import { describe, expect, it, vi } from 'vitest';

vi.hoisted(() => { process.env.JWT_SECRET = 'unit-test-jwt-secret-value-0123456789'; });
vi.mock('../../lib/prisma', () => ({ prisma: {} }));

import { translateFields } from '../../i18n/translateFields';
import type { Language } from '../../utils/language';
import { BEFORE_KEY, buildApprovalComparison, type ComparisonRow } from '../approvalEditRequests';
import { detailInWords } from '../comparisonWords';

const RUN = {
  documentType: 'ProductionRunEdit', documentId: 'r', documentNumber: 'PRD-1',
  payload: {
    date: '2026-12-22', inputs: [{ itemId: 'a', quantity: 6000 }], outputs: [{ itemId: 'b', quantity: 100, isByProduct: true }],
    [BEFORE_KEY]: {
      kind: 'ProductionRunEdit', runNumber: 'PRD-1', date: '2026-12-21', inputs: [], outputs: [], computedHpp: 5000, itemNames: { a: 'GKP', b: 'Sekam' },
      details: {
        before: { notes: 'mulai 21/12/2026 07.00, 5 menit' },
        after: {
          notes: 'mulai 21/12/2026 07.00, 5 menit', window: '21/12/2026 07.00 – …', machines: 'M-1 Huller (21/12/2026 07.00 – 21/12/2026 15.30); M-2 Polisher',
          downtimes: 'Lain 1.030,5 menit, M-1 Huller, macet 5 menit; Setup 12,5 menit', costs: 'Listrik: 1.250,5 (InputQty, InputSide); Upah: 300 (Fixed, -)', hppOverride: '7.250,25',
        },
      },
    },
  },
};
const REVISION = {
  documentType: 'PurchaseInvoiceRevisePrice', documentId: 'i', documentNumber: 'PI-1',
  payload: {
    lines: [{ itemId: 'l', newRate: 11 }], reason: 'x', previewTotalDelta: 6000, previewToCredit: 10, previewToInputVat: 6,
    previewLines: [{ itemId: 'l', itemName: 'GKP', old: { rate: 10, vatTreatment: 'CREDITABLE' }, new: { rate: 11, discount: 1, taxPct: 11, pphPct: 2, potonganItem: 5, vatTreatment: 'SHARED', vatCredited: 6 } }],
    [BEFORE_KEY]: { kind: 'PurchaseInvoiceRevisePrice', invoiceNumber: 'PI-1', grandTotal: 60000, lines: [{ itemId: 'l', itemName: 'GKP', quantity: 6000.5, unit: 'kg', rate: 10 }] },
  },
};
const { previewLines: _lines, previewTotalDelta: _delta, ...queuedBeforePreview } = REVISION.payload;
const CLOSE = {
  documentType: 'SalesInvoiceCloseRemainder', documentId: 's', documentNumber: 'SI-1',
  payload: { amount: '6500', reason: 'x', [BEFORE_KEY]: { kind: 'SalesInvoiceCloseRemainder', invoiceNumber: 'SI-1', customerName: 'CV A', grandTotal: 9, outstanding: 6500 } },
};
const rest = (action: 'close' | 'reopen') => ({
  documentType: 'DeliveryOrderCloseRemainder', documentId: 'd', documentNumber: 'DO-1',
  payload: {
    action, reason: 'x', [BEFORE_KEY]: {
      kind: 'DeliveryOrderCloseRemainder', action, doNumber: 'DO-1', customerName: 'CV A', closeKind: 'NOT_CHARGED', vat: '396000.00',
      lines: [{ itemName: 'GKP', unit: 'kg', quantity: '40' }], closedDay: action === 'reopen' ? '2026-12-10' : null,
    },
  },
});
type Request = Parameters<typeof buildApprovalComparison>[0];

const read = (request: Request, lang: Language | null) => translateFields(buildApprovalComparison(request, lang), lang, ['title', 'label', 'note', 'amountLabel'])!;
const rows = (request: Request, lang: Language | null): ComparisonRow[] => read(request, lang).sections.flatMap((s) => s.rows);
/** Every text of the server in it: what it names, not what a person typed. */
const texts = (request: Request, lang: Language) => {
  const { title, amountLabel, sections } = read(request, lang);
  return [title, amountLabel, ...sections.flatMap((s) => [s.title, ...s.rows.flatMap((r) => [r.label, r.note ?? ''])])].filter(Boolean);
};

/** The same in both languages, or named by the item. */
const SAME = new Set(['Total input', 'Customer', 'GKP', 'GKP (kg)', 'Shift', 'Downtime']);
/** Named by the screen from its key. */
const BY_KEY = new Set(['Catatan', 'Jam kerja shift', 'Mesin', 'Biaya konversi', 'HPP manual (per kg)']);

describe('a comparison in the language of the reader', () => {
  it.each([['production edit', RUN], ['price revision', REVISION], ['price revision without a preview', { ...REVISION, payload: queuedBeforePreview }], ['close of a balance', CLOSE],
    ['close of a rest', rest('close')], ['reopening of a rest', rest('reopen')]] as [string, Request][])('%s has no Indonesian name in English', (_name, request) => {
    const [id, en] = [texts(request, 'id'), texts(request, 'en')];
    expect(en).toHaveLength(id.length);
    expect(id.filter((text, i) => en[i] === text && !SAME.has(text) && !BY_KEY.has(text))).toEqual([]);
  });

  it('names the amount, and hands days over as days', () => {
    expect([read(RUN, 'en'), read(REVISION, 'en'), read(CLOSE, 'en')].map((c) => c.amountLabel)).toEqual(['Total input (new)', 'Invoice total (new)', 'Balance to close']);
    expect(rows(RUN, 'en')[0]).toMatchObject({ label: 'Production date', before: '2026-12-21', after: '2026-12-22', kind: 'date' });
    const day = (request: Request, lang: Language) => rows(request, lang).find((r) => r.kind === 'date')?.after;
    expect([day(CLOSE, 'id'), day(CLOSE, 'en')]).toEqual(['hari ini saat disetujui', 'today, on approval']);
    expect(day({ ...CLOSE, payload: { ...CLOSE.payload, date: '2026-12-21' } }, 'en')).toBe('2026-12-21');
  });

  it('writes quantities, times and minutes as the reader does, and leaves notes and reasons alone', () => {
    expect(rows(REVISION, 'en').at(-1)?.label).toBe('GKP · value (6,000.5 kg)');
    expect(rows(REVISION, 'id').at(-1)?.label).toBe('GKP · nilai (6.000,5 kg)');
    const after = (lang: Language | null) => Object.fromEntries(rows(RUN, lang).filter((r) => r.key).map((r) => [r.key, r.after]));
    expect(after('en')).toEqual({
      notes: 'mulai 21/12/2026 07.00, 5 menit', window: 'Dec 21, 2026 07:00 – …', machines: 'M-1 Huller (Dec 21, 2026 07:00 – Dec 21, 2026 15:30); M-2 Polisher',
      downtimes: 'Other 1,030.5 minutes, M-1 Huller, macet 5 menit; Setup 12.5 minutes', costs: 'Listrik: 1,250.5 (InputQty, InputSide); Upah: 300 (Fixed, -)', hppOverride: '7,250.25',
    });
    expect(after('id')).toEqual({ ...RUN.payload[BEFORE_KEY].details.after, window: '21 Des 2026 07.00 – …', machines: 'M-1 Huller (21 Des 2026 07.00 – 21 Des 2026 15.30); M-2 Polisher' });
    expect(after(null)).toEqual(RUN.payload[BEFORE_KEY].details.after);
    expect(rows(RUN, 'en').find((r) => r.key === 'notes')?.changed).toBe(false);
  });

  it('names the input VAT treatment in the language of the reader', () => {
    const row = (lang: Language) => rows(REVISION, lang).find((r) => r.kind === 'text' && r.changed);
    expect(row('id')).toMatchObject({ label: 'GKP · PPN masukan', before: 'Dikreditkan', after: 'Dipakai bersama' });
    expect(row('en')).toMatchObject({ label: 'GKP · input VAT', before: 'Creditable', after: 'Shared' });
  });

  it('an empty side stays empty', () => {
    expect(detailInWords('window', null, 'en')).toBeNull();
  });
});
