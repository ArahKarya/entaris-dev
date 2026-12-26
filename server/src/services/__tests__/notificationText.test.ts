import fs from 'fs';
import path from 'path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => { process.env.JWT_SECRET = 'unit-test-jwt-secret-value-0123456789'; });

const m = vi.hoisted(() => ({ findMany: vi.fn() }));
vi.mock('../../lib/prisma', () => ({ prisma: { approvalRequest: { findMany: m.findMany } } }));

import { POSTING_TOOLS } from '../../mcp/postedFacts';
import { WARNINGS } from '../../mcp/requestSummary';
import { summaryInEnglish } from '../airaSummaryEnglish';
import { DECISION_TEXT } from '../airaDailySummary';
import { inReaderLanguage, notificationInEnglish, wordsIn } from '../notificationText';

const english = (message: string, title = 'x') => notificationInEnglish({ type: 'x', title, message }).message;

describe('notifications in the language of the reader', () => {
  beforeEach(() => m.findMany.mockReset());

  it('stay as they are for an Indonesian reader and for an agent', async () => {
    const rows = [{ type: 'low_stock', title: 'Stok Rendah', message: 'x', metadata: { requestId: 'r' } }];
    expect(await inReaderLanguage(rows, 'id')).toBe(rows);
    expect(await inReaderLanguage(rows, null)).toBe(rows);
    expect(m.findMany).not.toHaveBeenCalled();
  });

  it('about an AIRA request compose its title from the data, with every line in English', async () => {
    const confirm = 'Batalkan Surat Jalan SJ-1. Stok kembali';
    m.findMany.mockResolvedValue([{ id: 'r', payload: { tool: 'do_cancel', confirm, title: { values: { id: 'SJ-1' } } } }]);
    const [row] = await inReaderLanguage([{
      type: 'approval_pending', title: '🔔 Persetujuan: Permintaan AIRA', metadata: { requestId: 'r' },
      message: `Ani (via AIRA/telegram) meminta: ${confirm}\nPihak: CV A\nTanggal: 2026-12-05\n- 2026-12-05, masuk, Beras, 5 Kg, gudang Utama\n… dan 2 baris lain\n⚠️ ${WARNINGS.tidak_seimbang}\n\n🔗 Buka & proses: http://x`,
    }], 'en');
    expect(row.title).toBe('🔔 Approval: AIRA request');
    expect(row.message).toBe('Ani (via AIRA/telegram) requests: Cancel delivery order SJ-1. The stock comes back\nParty: CV A\nDate: 2026-12-05\n- 2026-12-05, in, Beras, 5 Kg, warehouse Utama\n… and 2 more lines\n⚠️ Debit and credit are not equal.\n\n🔗 Open and process: http://x');
  });

  it('of the CRM reminder and of a payment request are in English too', () => {
    expect(english('2 pertanyaan Customer, 1 Penawaran tanpa jawaban.\n- Penawaran QT-1: CV A (lewat 3 hari)\nBuka menu Tindak Lanjut di Entaris.'))
      .toBe('2 customer inquiries, 1 quotations without an answer.\n- Quotation QT-1: CV A (3 days late)\nOpen the Follow-ups menu in Entaris.');
    expect(english('PR-1 (Rp 5.000) disetujui dan siap dibayar. Catatan: cepat')).toBe('PR-1 (Rp 5.000) is approved and ready to be paid. Note: cepat');
  });

  it('every warning on a request exists in English', () => {
    expect(Object.values(WARNINGS).filter((text) => english(`⚠️ ${text}`) === `⚠️ ${text}`)).toEqual([]);
  });

  it('every answer of the Telegram bot exists in English', () => {
    const source = ['telegramService.ts', 'telegramRunButton.ts'].map((f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8')).join('\n');
    const said = [...source.matchAll(/\b(?:say|answer)\((['`])((?:(?!\1).)+)\1\)/g)].map((m) => m[2].replace(/\$\{(?:[^{}]|\{[^}]*\})*\}/g, 'X').replace(/\\n/g, '\n'));
    expect(said.length).toBeGreaterThan(20);
    expect(said.filter((text) => wordsIn('en')(text) === text)).toEqual([]);
  });

  it('the daily summary has English for everything it names', () => {
    const labels = [...new Set([...Object.values(POSTING_TOOLS).map((t) => t.label), ...Object.values(DECISION_TEXT)])];
    expect(labels.filter((label) => summaryInEnglish(label) === label)).toEqual([]);
    expect(summaryInEnglish('9 Des 17:00 s.d. 10 Des 17:00 WIB. 3 diposting, 1 dibatalkan.\n\nDIPOSTING (3)\n- Ani: Pembayaran ke Supplier 2, Rp 5.000; 1 lewat persetujuan'))
      .toBe('9 Dec 17:00 to 10 Dec 17:00 WIB. 3 posted, 1 cancelled.\n\nPOSTED (3)\n- Ani: Payment to supplier 2, Rp 5.000; 1 through approval');
  });
});
