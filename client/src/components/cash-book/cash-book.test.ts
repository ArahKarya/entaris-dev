import { describe, it, expect } from 'vitest';
import {
  awaitsLedgerAck,
  counterAccountOptions,
  errorLines,
  liveBalance,
  liveTotals,
  mergeEdit,
  pendingRows,
  rowAccountOptions,
  toPatches,
  typeFitsDirection,
  typesFor,
  withEdit,
  type CounterAccount,
  type DraftRow,
} from './cash-book';
import { hasBlockingProblems, isBlankAmount, parseCashBookText, toCreateRows, tokenize, withPreviewLine } from './cash-book-parse';

const row = (over: Partial<DraftRow> = {}): DraftRow => ({
  id: 'r1', idx: 1, rowDate: '2026-10-05', description: 'Beli ATK', amount: 100, direction: 'keluar', txnType: 'pengeluaran',
  accountId: 'a-atk', accountCode: '6.1', accountLabel: '6.1 ATK', confidence: 0.5, needsReview: true, reason: null, isDuplicate: false,
  duplicateRef: null, duplicateAckAt: null, duplicateAckByName: null, employeeId: null, employeeName: null, suggestedEmployee: null, paymentRequestId: null, paymentRequestNumber: null,
  skip: false, userEdited: false, journalEntryId: null, journalNumber: null, postedAt: null, error: null, ...over,
});
const label = (id: string) => (id === 'a-bbm' ? '6.2 BBM' : null);

describe('type/direction rules (preview)', () => {
  it('lists only the types that fit', () => {
    expect(typesFor('keluar')).toEqual(['pengeluaran', 'uang_muka', 'lainnya']);
    expect(typesFor('masuk')).toEqual(['pemasukan', 'terima_kasbon', 'lainnya']);
    expect(typeFitsDirection('pemasukan', 'keluar')).toBe(false);
  });
});

describe('awaitsLedgerAck (E7-R8)', () => {
  it('is true only for an unconfirmed ledger match that will be posted', () => {
    expect(awaitsLedgerAck(row({ duplicateRef: 'JV-PAY-1' }))).toBe(true);
    expect(awaitsLedgerAck(row())).toBe(false);
    expect(awaitsLedgerAck(row({ duplicateRef: 'JV-PAY-1', duplicateAckAt: '2026-10-10T01:00:00Z' }))).toBe(false);
    expect(awaitsLedgerAck(row({ duplicateRef: 'JV-PAY-1', skip: true }))).toBe(false);
    expect(awaitsLedgerAck(row({ duplicateRef: 'JV-PAY-1', journalEntryId: 'je1' }))).toBe(false);
  });
});

describe('withEdit', () => {
  it('returns the row untouched without an edit', () => {
    const r = row();
    expect(withEdit(r, undefined, 'adv', label)).toBe(r);
  });
  it('choosing an account clears needsReview and marks it user-edited, without mutating', () => {
    const r = row();
    const n = withEdit(r, { accountId: 'a-bbm' }, 'adv', label);
    expect(n).toMatchObject({ accountId: 'a-bbm', accountLabel: '6.2 BBM', needsReview: false, userEdited: true });
    expect(r.needsReview).toBe(true);
  });
  it('advance types force the advance account; leaving them clears it', () => {
    expect(withEdit(row(), { txnType: 'uang_muka' }, 'adv', label).accountId).toBe('adv');
    const adv = row({ txnType: 'uang_muka', accountId: 'adv' });
    expect(withEdit(adv, { txnType: 'pengeluaran' }, 'adv', label)).toMatchObject({ accountId: null, needsReview: true });
  });
  it('amount / description / skip / reviewed', () => {
    expect(withEdit(row(), { amount: 5, description: 'x', skip: true }, null, label)).toMatchObject({ amount: 5, description: 'x', skip: true });
    expect(withEdit(row(), { reviewed: true }, null, label)).toMatchObject({ needsReview: false, userEdited: true });
  });
});

describe('patches', () => {
  it('merges edits immutably and drops empty ones', () => {
    const a = mergeEdit({}, 'r1', { skip: true });
    const b = mergeEdit(a, 'r1', { accountId: 'x' });
    expect(a).toEqual({ r1: { skip: true } });
    expect(b).toEqual({ r1: { skip: true, accountId: 'x' } });
    expect(toPatches({ ...b, r2: {} })).toEqual([{ id: 'r1', skip: true, accountId: 'x' }]);
  });
});

describe('live totals and balance', () => {
  const rows = [row({ amount: 1000.1, direction: 'masuk' }), row({ amount: 250.05 }), row({ amount: 999, skip: true })];
  it('ignores skipped rows and keeps 2 decimals', () => {
    expect(liveTotals(rows)).toEqual({ masuk: 1000.1, keluar: 250.05, rowCount: 3, activeCount: 2 });
  });
  it('balance ok / mismatch / unchecked', () => {
    const t = liveTotals(rows);
    expect(liveBalance(100, 850.05, t)).toMatchObject({ checked: true, ok: true, difference: 0 });
    expect(liveBalance(100, 900, t)).toMatchObject({ ok: false, difference: 49.95, warning: 'Saldo akhir tidak cocok' });
    expect(liveBalance(null, 900, t).checked).toBe(false);
  });
  it('pendingRows excludes skipped and posted', () => {
    expect(pendingRows([row(), row({ skip: true }), row({ journalEntryId: 'j' })])).toHaveLength(1);
  });
});

describe('errorLines', () => {
  it('prefers rowErrors, then error, then the fallback', () => {
    expect(errorLines({ response: { data: { error: 'x', rowErrors: ['Baris 1: a', 'Baris 2: b'] } } }, 'f')).toEqual(['Baris 1: a', 'Baris 2: b']);
    expect(errorLines({ response: { data: { error: 'boom' } } }, 'f')).toEqual(['boom']);
    expect(errorLines(new Error('net'), 'gagal')).toEqual(['gagal']);
  });
});

describe('parseCashBookText', () => {
  it('parses a tab separated paste with a header (Excel copy)', () => {
    const r = parseCashBookText('Tanggal\tKeterangan\tMasuk\tKeluar\n05/10/2026\tBeli ATK\t\t125.000\n06/10/2026\tSetoran\t500.000\t');
    expect(r.hasHeader).toBe(true);
    expect(r.problems).toEqual([]);
    expect(r.rows).toEqual([
      { line: 2, date: '05/10/2026', description: 'Beli ATK', masuk: '', keluar: '125.000', error: null },
      { line: 3, date: '06/10/2026', description: 'Setoran', masuk: '500.000', keluar: '', error: null },
    ]);
    expect(hasBlockingProblems(r)).toBe(false);
    expect(toCreateRows(r.rows)).toEqual([
      { date: '05/10/2026', description: 'Beli ATK', keluar: '125.000' },
      { date: '06/10/2026', description: 'Setoran', masuk: '500.000' },
    ]);
  });
  it('parses semicolon CSV with quotes and debit/kredit synonyms in any order', () => {
    const r = parseCashBookText('Uraian;Kredit;Debit;Tgl\n"Bensin; motor";75000;;2026-10-02\n"Sewa ""gudang""";;1.000.000;2026-10-03');
    expect(r.rows[0]).toMatchObject({ description: 'Bensin; motor', keluar: '75000', masuk: '', date: '2026-10-02' });
    expect(r.rows[1]).toMatchObject({ description: 'Sewa "gudang"', masuk: '1.000.000', keluar: '' });
  });
  it('defaults to tanggal, keterangan, masuk, keluar without a header (comma CSV, CRLF, BOM)', () => {
    const r = parseCashBookText('﻿2026-10-01,Parkir,,5000\r\n2026-10-01,Setor,20000,\r\n');
    expect(r.hasHeader).toBe(false);
    expect(r.rows).toHaveLength(2);
    expect(r.rows[0]).toMatchObject({ line: 1, keluar: '5000' });
  });
  it('flags rows with no amount, both amounts, or no description; treats "-" and 0 as blank', () => {
    const r = parseCashBookText('Tanggal,Keterangan,Masuk,Keluar\n2026-10-01,A,-,0\n2026-10-01,B,5,5\n2026-10-01,,5,\n2026-10-01,C,,7');
    expect(r.rows.map((x) => x.error)).toEqual(['Isi nominal masuk atau keluar', 'Isi salah satu saja: masuk atau keluar', 'Keterangan kosong', null]);
    expect(hasBlockingProblems(r)).toBe(true);
    expect(isBlankAmount('0,00')).toBe(true);
    expect(isBlankAmount('1')).toBe(false);
  });
  it('reports empty input, missing data rows and the 300 row limit', () => {
    expect(parseCashBookText('   ').problems[0]).toMatch(/Belum ada data/);
    expect(parseCashBookText('Tanggal,Keterangan,Masuk,Keluar').problems.join()).toMatch(/Tidak ada baris data/);
    const big = Array.from({ length: 301 }, (_, i) => `2026-10-01,r${i},,1`).join('\n');
    expect(parseCashBookText(big).problems.join()).toMatch(/Maksimal 300/);
  });
  it('marks a wrong date, text and a minus in the preview row (62)', () => {
    const r = parseCashBookText('Tanggal\tKeterangan\tMasuk\tKeluar\n32/13/2026\tA\t\t125.000\n24/12/2026\tB\t\tabc\n24/12/2026\tC\t\t-5000\n24-12-2026\tD\t(500)\t\n24/12/2026\tE\tRp 1.250.000,50\t\n2026-02-31\tF\t\t5');
    expect(r.rows.map((x) => [x.line, x.error])).toEqual([
      [2, 'Tanggal "32/13/2026" tidak valid. Pakai 05/10/2026 atau 2026-10-05.'],
      [3, 'Nominal "abc" bukan angka'],
      [4, 'Nominal "-5000" negatif. Tulis tanpa minus di kolom masuk atau keluar.'],
      [5, 'Nominal "(500)" negatif. Tulis tanpa minus di kolom masuk atau keluar.'],
      [6, null],
      [7, 'Tanggal "2026-02-31" tidak valid. Pakai 05/10/2026 atau 2026-10-05.'],
    ]);
  });
  it('gives a server error the row number of the preview (62)', () => {
    const { rows } = parseCashBookText('Tanggal,Keterangan,Masuk,Keluar\n2026-10-01,A,,1\n2026-10-01,B,,1');
    expect(withPreviewLine('Baris 2: keterangan maksimal 500 karakter.', rows)).toBe('Baris 3: keterangan maksimal 500 karakter.');
    expect(withPreviewLine('Row 1: too long', rows)).toBe('Row 2: too long');
    expect(withPreviewLine('Akun kas tidak valid.', rows)).toBe('Akun kas tidak valid.');
  });
  it('knows the English column names, credit included (62)', () => {
    const bank = parseCashBookText('Date\tDescription\tDebit\tCredit\n24/12/2026\tParking\t\t5000');
    expect(bank.rows).toEqual([{ line: 2, date: '24/12/2026', description: 'Parking', masuk: '', keluar: '5000', error: null }]);
    expect(parseCashBookText('date,description,in,out\n24/12/2026,Deposit,7000,')).toMatchObject({ hasHeader: true, rows: [{ masuk: '7000', error: null }] });
  });
  it('tokenizes newlines inside quotes', () => {
    expect(tokenize('a,"b\nc",d', ',')).toEqual([['a', 'b\nc', 'd']]);
  });
});

describe('counterAccountOptions (E7-R7)', () => {
  const acc = (id: string, code: string, name: string): CounterAccount => ({ id, code, name, type: 'ASSET', isCash: false, role: null });
  const catalog = [acc('exp', '6.1', 'Beban Internet'), acc('ar', '1.2.1', 'Piutang Usaha'), acc('raw', '1.4.1', 'Persediaan Bahan Baku')];

  it('offers only the accounts the cash book rule accepts', () => {
    expect(counterAccountOptions(catalog, new Set(['exp']))).toEqual([{ value: 'exp', label: '6.1 · Beban Internet' }]);
  });

  it('offers the whole catalog until the rule list is loaded', () => {
    expect(counterAccountOptions(catalog, null).map((o) => o.value)).toEqual(['exp', 'ar', 'raw']);
  });
});

describe('rowAccountOptions (E7-R7)', () => {
  const allowed = [{ value: 'exp', label: '6.1 · Beban Internet' }];

  it('keeps a stored refused account in the row list, named and marked', () => {
    const res = rowAccountOptions(allowed, { accountId: 'ar', accountCode: '1.2.1', accountLabel: '1.2.1 Piutang Usaha' }, true, 'tidak diizinkan');
    expect(res.refused).toBe(true);
    expect(res.options[0]).toEqual({ value: 'ar', label: '1.2.1 Piutang Usaha', hint: 'tidak diizinkan' });
    expect(res.options.slice(1)).toEqual(allowed);
  });

  it('falls back to the code, then the id, when the row has no label', () => {
    expect(rowAccountOptions(allowed, { accountId: 'ar', accountCode: '1.2.1', accountLabel: null }, true, 'x').options[0].label).toBe('1.2.1');
    expect(rowAccountOptions(allowed, { accountId: 'ar', accountCode: null, accountLabel: null }, true, 'x').options[0].label).toBe('ar');
  });

  it('marks nothing for an allowed account, an empty row or while the lists load', () => {
    expect(rowAccountOptions(allowed, { accountId: 'exp', accountCode: '6.1', accountLabel: '6.1 Beban Internet' }, true, 'x')).toEqual({ options: allowed, refused: false });
    expect(rowAccountOptions(allowed, { accountId: null, accountCode: null, accountLabel: null }, true, 'x').refused).toBe(false);
    expect(rowAccountOptions([], { accountId: 'ar', accountCode: '1.2.1', accountLabel: null }, false, 'x')).toEqual({ options: [], refused: false });
  });
});
