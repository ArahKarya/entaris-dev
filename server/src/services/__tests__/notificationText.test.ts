import fs from 'fs';
import path from 'path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => { process.env.JWT_SECRET = 'unit-test-jwt-secret-value-0123456789'; });

const m = vi.hoisted(() => ({ findMany: vi.fn() }));
vi.mock('../../lib/prisma', () => ({ prisma: { approvalRequest: { findMany: m.findMany } } }));

import { POSTING_TOOLS } from '../../mcp/postedFacts';
import { WARNINGS } from '../../mcp/requestSummary';
import { FREQUENCY_NAMES } from '../../i18n/messages/notifications';
import { summaryInEnglish } from '../airaSummaryEnglish';
import { GATED_LABELS } from '../approvalGate';
import { DECISION_TEXT } from '../airaDailySummary';
import { inReaderLanguage, notificationInEnglish, wordsIn } from '../notificationText';

const english = (message: string, title = 'x') => notificationInEnglish({ type: 'x', title, message }).message;

describe('notifications in the language of the reader', () => {
  beforeEach(() => m.findMany.mockReset());

  it('stay as they are for an agent, and have written dates for an Indonesian reader', async () => {
    const rows = [{ type: 'low_stock', title: 'Stok Rendah', message: 'x', metadata: { requestId: 'r' } }];
    expect(await inReaderLanguage(rows, 'id')).toEqual(rows);
    const dated = [{ ...rows[0], message: 'Tanggal: 2026-12-05, nilai Rp 1.500,5\nJV-2026-12-05-1 http://x/2026-12-05' }];
    expect((await inReaderLanguage(dated, 'id'))[0].message).toBe('Tanggal: 5 Des 2026, nilai Rp 1.500,5\nJV-2026-12-05-1 http://x/2026-12-05');
    expect(await inReaderLanguage(dated, null)).toBe(dated);
    expect(await inReaderLanguage(rows, null)).toBe(rows);
    expect(m.findMany).not.toHaveBeenCalled();
  });

  it('about an AIRA request compose its title from the data, with every line in English', async () => {
    const confirm = 'Batalkan Surat Jalan SJ-1. Stok kembali dan jurnal HPP-nya dibatalkan';
    m.findMany.mockResolvedValue([{ id: 'r', payload: { tool: 'do_cancel', confirm, title: { values: { id: 'SJ-1' } } } }]);
    const [row] = await inReaderLanguage([{
      type: 'approval_pending', title: '🔔 Persetujuan: Permintaan AIRA', metadata: { requestId: 'r' },
      message: `Ani (via AIRA/telegram) meminta: ${confirm}\nPihak: CV A\nTanggal: 2026-12-05\n- 2026-12-05, masuk, Beras, 5 Kg, gudang Utama\n… dan 2 baris lain\n⚠️ ${WARNINGS.tidak_seimbang}\n\n🔗 Buka & proses: http://x`,
    }], 'en');
    expect(row.title).toBe('🔔 Approval: AIRA request');
    expect(row.message).toBe('Ani (via AIRA/telegram) requests: Cancel delivery order SJ-1. The stock comes back and its cost journal is cancelled\nParty: CV A\nDate: 5 Dec 2026\n- 5 Dec 2026, in, Beras, 5 Kg, warehouse Utama\n… and 2 more lines\n⚠️ Debit and credit are not equal.\n\n🔗 Open and process: http://x');
  });

  it('of the CRM reminder and of a payment request are in English too', () => {
    expect(english('2 pertanyaan Customer, 1 Penawaran tanpa jawaban.\n- Penawaran QT-1: CV A (lewat 3 hari)\nBuka menu Tindak Lanjut di Entaris.'))
      .toBe('2 customer inquiries, 1 quotations without an answer.\n- Quotation QT-1: CV A (3 days late)\nOpen the Follow-ups menu in Entaris.');
    expect(english('PR-1 (Rp 5.000) disetujui dan siap dibayar. Catatan: cepat')).toBe('PR-1 (Rp 5,000) is approved and ready to be paid. Note: cepat');
  });

  it('of an edit that waits say in English what the edit does, also those stored under the old name', () => {
    for (const name of ['Ubah', 'Edit']) {
      expect(english(`${name} Data Produksi PRD-1 (6.000 kg input baru) dari Rina menunggu persetujuan Anda.`))
        .toBe('The edit of production record PRD-1 (6,000 kg new input) from Rina is waiting for your approval.');
    }
    expect(english('Ubah Data Produksi PRD-1 (1.250,5 kg input baru) dari staf (diajukan lewat AIRA) menunggu persetujuan Anda.'))
      .toBe('The edit of production record PRD-1 (1,250.5 kg new input) from staff (submitted through AIRA) is waiting for your approval.');
    expect(english('Data Produksi (6.000 kg input) dari Rina menunggu persetujuan Anda.')).toContain('(6,000 kg input) from Rina');
    expect(english('Revisi Harga Invoice Pembelian PI-1 (selisih Rp -1.000) dari Rina menunggu persetujuan Anda.'))
      .toBe('The price revision of purchase invoice PI-1 (difference Rp -1,000) from Rina is waiting for your approval.');
    expect(english('Revisi Harga Invoice Pembelian PI-1 (selisih Rp -1.000, menjadi kredit Supplier Rp 500) dari Rina menunggu persetujuan Anda.'))
      .toBe('The price revision of purchase invoice PI-1 (difference Rp -1,000, becomes supplier credit Rp 500) from Rina is waiting for your approval.');
    expect(english('Tutup Sisa Invoice Penjualan SI-1 (tutup sisa Rp 2.000) dari Rina menunggu persetujuan Anda.'))
      .toBe('Closing the balance of sales invoice SI-1 (Rp 2,000) from Rina is waiting for your approval.');
  });

  it('about an AIRA request name its documents, fields and unknown arguments in English; what a person wrote stays', () => {
    expect(english('Ditulis agen, baca di layar Persetujuan: notes, argumen lain')).toBe('Written by the agent, read it on the Approvals screen: notes, unknown arguments');
    expect(english('Ditulis agen, baca di layar Persetujuan: argumen lain')).toBe('Written by the agent, read it on the Approvals screen: unknown arguments');
    expect(english('Pengajuan Pembayaran: PB-1, Rp 5.000\nUang muka: UM-1\nDraft opname: OPN-1, versi 2, 5 baris\nJatuh tempo terakhir: 2026-12-05'))
      .toBe('Payment Request: PB-1, Rp 5,000\nDeposit: UM-1\nStock count draft: OPN-1, version 2, 5 lines\nLast due date: 5 Dec 2026');
    expect(Object.keys(FREQUENCY_NAMES).map((name) => english(`Frekuensi: ${name}`))).toEqual(['daily', 'weekly', 'monthly', 'quarterly', 'yearly'].map((name) => `Frequency: ${name}`));
    expect(english('isWapu: ya\npartial: tidak\nphone: (dikosongkan)\nAlasan: ya')).toBe('isWapu: yes\npartial: no\nphone: (cleared)\nReason: ya');
  });

  it('write amounts as an English reader does', () => {
    expect(english('Nilai: Rp 1.234.567,5\nx Rp 300000, Rp -1.550.000. Rp 12,25')).toBe('Value: Rp 1,234,567.5\nx Rp 300,000, Rp -1,550,000. Rp 12.25');
    expect(notificationInEnglish({ type: 'aira_daily_summary', title: 'x', message: '- Ani: Pembayaran ke Supplier 2, Rp 5.000' }).message).toBe('- Ani: Payment to supplier 2, Rp 5,000');
  });

  it('every document that waits for approval has an English name in the title', () => {
    const names = Object.values(GATED_LABELS).map((name) => `🔔 Persetujuan: ${name}`);
    const src = path.join(__dirname, '../..');
    const written = fs.readdirSync(src, { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.ts') && !f.includes('__tests__') && !f.startsWith('i18n'))
      .flatMap((f) => [...fs.readFileSync(path.join(src, f), 'utf8').matchAll(/['`](🔔 Persetujuan: [^'`$]+)['`]/g)].map((m) => m[1]));
    expect(written.length).toBeGreaterThan(5);
    const same = [...new Set([...names, ...written])].filter((title) => {
      const shown = notificationInEnglish({ type: 'x', title, message: '' }).title;
      return shown === title || shown === title.replace('Persetujuan', 'Approval');
    });
    expect(same).toEqual([]);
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
    const labels = [...new Set([...Object.values(POSTING_TOOLS).map((t) => t.label), ...Object.values(GATED_LABELS), ...Object.values(DECISION_TEXT)])];
    expect(labels.filter((label) => summaryInEnglish(label) === label)).toEqual([]);
    expect(summaryInEnglish('9 Des 17:00 s.d. 10 Des 17:00 WIB. 3 diposting, 1 dibatalkan.\n\nDIPOSTING (3)\n- Ani: Pembayaran ke Supplier 2, Rp 5.000; 1 lewat persetujuan'))
      .toBe('9 Dec 17:00 to 10 Dec 17:00 WIB. 3 posted, 1 cancelled.\n\nPOSTED (3)\n- Ani: Payment to supplier 2, Rp 5.000; 1 through approval');
  });
});

describe('a moved recurring journal', () => {
  it('names the way back of each year in English when one run moved journals of a reopened and an open year', () => {
    const message = 'Template "Sewa": 2 jurnal diposting di hari pertama periode terbuka karena periode jatuh temponya sudah dikunci atau ditutup: '
      + '2026-12-31 -> 2028-01-01 (JV-1), 2027-12-31 -> 2028-01-01 (JV-2). Jurnal JV-1 berasal dari tahun buku yang sedang dibuka kembali untuk koreksi, '
      + 'tempat transaksi berulang tidak pernah masuk: bila jurnalnya harus masuk tahun itu, batalkan jurnalnya, lalu catat jurnal manual bertanggal di masa koreksinya. '
      + 'Jurnal JV-2 berasal dari tahun buku yang masih terbuka: bila jurnalnya harus masuk tahun itu, batalkan jurnalnya, mundurkan kunci periode, lalu jalankan ulang jatuh temponya.';
    const text = english(message, 'Jurnal Berulang Pindah Tanggal');
    expect(text).toContain('Journals JV-1 come from a fiscal year reopened for corrections');
    expect(text).toContain('Journals JV-2 come from a fiscal year that is still open');
    expect(text).not.toMatch(/berasal|tahun buku/);
  });
});
