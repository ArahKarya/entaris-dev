import { describe, expect, it } from 'vitest';
import { listTools } from '../../ai/registry';
import { CLEARED_LABELS } from '../args';
import { composeTitle, inReadersWords, requestTitle } from '../requestTitle';

const writes = listTools().filter((t) => t.confirm_template);
const placeholders = (text: string) => [...new Set([...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1]))].sort();

describe('titles of AIRA requests', () => {
  it('exist in both languages, with the same data', () => {
    const bad = writes.filter((t) => !t.confirm_template_en || String(placeholders(t.confirm_template!)) !== String(placeholders(t.confirm_template_en)));
    expect(bad.map((t) => t.name)).toEqual([]);
  });

  it('are statements in plain words', () => {
    const bad = writes.flatMap((t) => [t.confirm_template!, t.confirm_template_en ?? '']).filter((text) => /\?|Setujui\.|\b(GL|WAC|void|role|SJS|MR|DR|CR|statement|offset|payload|input)\b/.test(text.replace(/bank statement line|statement balance|\{\w+\}/g, '')));
    expect(bad).toEqual([]);
    expect(writes.filter((t) => /^[A-Z]{4,}/.test(t.confirm_template!)).map((t) => t.name)).toEqual([]);
  });

  it('are written with dates, amounts and choices of the reader', () => {
    const payload = { tool: 'pay_record', args: {}, confirm: 'lama', title: { values: { paymentType: 'Receive', amount: '1500000', partyId: 'CV Lumbung', date: '2026-12-05', accountId: '1.1.1 Kas' } } };
    expect(requestTitle(payload, 'id')).toBe('Catat penerimaan dari Customer Rp 1.500.000 untuk CV Lumbung tanggal 5 Des 2026 lewat 1.1.1 Kas');
    expect(requestTitle(payload, 'en')).toBe('Record a payment from a customer of Rp 1,500,000 for CV Lumbung on 5 Dec 2026 through 1.1.1 Kas');
  });

  it('leave out the part whose value is missing or cleared, and name what is cleared', () => {
    expect(composeTitle('Buat Sales Order untuk {partyId}[ tanggal {date}]', { partyId: 'CV A' }, 'id')).toBe('Buat Sales Order untuk CV A');
    const payload = { tool: 'quot_update', args: {}, confirm: 'x', title: { values: { id: 'QT-1' }, cleared: ['dueDate', 'notes'] } };
    expect(requestTitle(payload, 'id')).toBe('Ubah Penawaran QT-1 (dikosongkan: jatuh tempo, catatan)');
    expect(requestTitle(payload, 'en')).toBe('Edit quotation QT-1 (cleared: due date, notes)');
  });

  it('of a request from before the data was kept are the stored sentence without the filler', () => {
    expect(requestTitle({ tool: 'x', confirm: 'Buat mitra baru "[teks agen]" bertipe Customer. Setujui?' }, 'en')).toBe('Buat mitra baru bertipe Customer.');
  });

  it('of a request from before the data was kept are composed from its call, without a gap', () => {
    const journal = { tool: 'je_create', args: { narration: 'x' }, confirm: 'Posting jurnal manual tanggal () dengan 0 baris?' };
    expect(requestTitle(journal, 'id')).toBe('Posting jurnal manual, 0 baris');
    expect(requestTitle(journal, 'en')).toBe('Post a manual journal, 0 lines');
    const payment = { tool: 'pay_record', args: { paymentType: 'Receive', amount: 300000, partyId: 'c123', date: '2026-12-05' }, summary: { pihak: 'CV A' }, confirm: 'Catat Receive Rp 300000 untuk pihak CV A tanggal 2026-12-05 lewat akun . Jurnal akan diposting. Setujui?' };
    expect(requestTitle(payment, 'id')).toBe('Catat penerimaan dari Customer Rp 300.000 untuk CV A tanggal 5 Des 2026');
    expect(requestTitle(payment, 'en')).toBe('Record a payment from a customer of Rp 300,000 for CV A on 5 Dec 2026');
    expect(requestTitle({ tool: 'so_cancel', args: { id: 'c1' }, confirm: 'Batalkan SO SO-2026-0001?' }, 'en')).toBe('Cancel sales order SO-2026-0001');
  });

  it('of an old request with an unknown part stay as stored, without the empty brackets', () => {
    expect(requestTitle({ tool: 'x', confirm: 'Posting jurnal manual tanggal () dengan 0 baris?' }, 'id')).toBe('Posting jurnal manual dengan 0 baris');
    expect(requestTitle({ tool: 'so_cancel', args: { id: 'evil' }, confirm: 'Batalkan SO?' }, 'en')).toBe('Batalkan SO');
  });

  it('every field that can be cleared has an English name', () => {
    const payload = (name: string) => ({ tool: 'party_update', args: {}, confirm: '', title: { values: { id: 'A' }, cleared: [name] } });
    const same = new Set(['bengkel', 'email', 'model', 'odometer', 'PIC', 'NPWP', 'work order', 'cost center']);
    const bad = Object.entries(CLEARED_LABELS).filter(([name, label]) => !same.has(label) && requestTitle(payload(name), 'en').includes(`: ${label})`));
    expect(bad).toEqual([]);
  });

  it('replace the stored title of a request a screen reads', () => {
    const request = { id: 'r', documentType: 'ai_tool:so_cancel', payload: { tool: 'so_cancel', confirm: 'Batalkan Sales Order SO-1', title: { values: { id: 'SO-1' } } } };
    expect(inReadersWords(request, 'en').payload.confirm).toBe('Cancel sales order SO-1');
    expect(inReadersWords(request, null)).toBe(request);
    const document = { id: 'd', documentType: 'PurchaseInvoice', payload: { confirm: 'x' } };
    expect(inReadersWords(document, 'en')).toBe(document);
  });
});
