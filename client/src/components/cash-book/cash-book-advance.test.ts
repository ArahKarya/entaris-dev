// Employee of the cash book advance rows (E8-R11, plan step 10 PR-10.E3): previews of unsaved edits.
import { describe, it, expect } from 'vitest';
import { mergeEdit, toPatches, withEdit, type DraftRow } from './cash-book';
import { advanceInDraft, advanceSpentRows, advancesInDraft, employeeOptions } from './cash-book-advance';

const ADV = 'a-adv';
const label = () => '1.5.6 Uang Muka Karyawan';
const row = (over: Partial<DraftRow> = {}): DraftRow => ({
  id: 'r1', idx: 1, rowDate: '2026-12-10', description: 'Kasbon Andi', amount: 500_000, direction: 'keluar', txnType: 'uang_muka',
  accountId: ADV, accountCode: '1.5.6', accountLabel: label(), confidence: 0.9, needsReview: true, reason: 'karyawan belum dipilih',
  isDuplicate: false, duplicateRef: null, duplicateAckAt: null, duplicateAckByName: null,
  employeeId: null, employeeName: null, suggestedEmployee: { id: 'u-andi', fullName: 'Andi' }, paymentRequestId: null, paymentRequestNumber: null,
  skip: false, userEdited: false, journalEntryId: null, journalNumber: null, postedAt: null, error: null, ...over,
});

describe('withEdit: employee of an advance row', () => {
  it('choosing the employee settles the review, unless another question is open', () => {
    expect(withEdit(row(), { employeeId: 'u-andi' }, ADV, label)).toMatchObject({ employeeId: 'u-andi', needsReview: false, accountId: ADV });
    expect(withEdit(row({ isDuplicate: true }), { employeeId: 'u-andi' }, ADV, label).needsReview).toBe(true);
    expect(withEdit(row({ confidence: 0.4 }), { employeeId: 'u-andi' }, ADV, label).needsReview).toBe(true);
    expect(withEdit(row({ duplicateRef: 'JV-1' }), { employeeId: 'u-andi' }, ADV, label).needsReview).toBe(true);
  });

  it('a row that becomes an advance needs an employee; clearing it brings the review back', () => {
    const expense = row({ txnType: 'pengeluaran', accountId: 'a-atk', needsReview: false });
    expect(withEdit(expense, { txnType: 'uang_muka' }, ADV, label)).toMatchObject({ accountId: ADV, needsReview: true });
    expect(withEdit(expense, { txnType: 'uang_muka', employeeId: 'u-andi' }, ADV, label).needsReview).toBe(false);
    expect(withEdit(row({ employeeId: 'u-andi', needsReview: false }), { employeeId: null }, ADV, label).needsReview).toBe(true);
  });

  it('another employee, or leaving the advance types, drops the request', () => {
    const linked = row({ employeeId: 'u-andi', employeeName: 'Andi', paymentRequestId: 'pr-1', paymentRequestNumber: 'PB-1', needsReview: false });
    expect(withEdit(linked, { employeeId: 'u-budi' }, ADV, label)).toMatchObject({ employeeId: 'u-budi', employeeName: null, paymentRequestId: null });
    expect(withEdit(linked, { paymentRequestId: null }, ADV, label)).toMatchObject({ employeeId: 'u-andi', employeeName: 'Andi', paymentRequestId: null });
    expect(withEdit(linked, { txnType: 'pengeluaran' }, ADV, label)).toMatchObject({ employeeId: null, paymentRequestId: null, accountId: null });
    expect(withEdit(linked, { description: 'x' }, ADV, label)).toMatchObject({ employeeId: 'u-andi', paymentRequestNumber: 'PB-1', needsReview: false });
  });
});

describe('mergeEdit: employee', () => {
  it('leaving the advance types drops the employee picked before, which the server refuses there', () => {
    const picked = mergeEdit(mergeEdit({}, 'r1', { txnType: 'uang_muka' }), 'r1', { employeeId: 'u-andi' });
    expect(toPatches(picked)).toEqual([{ id: 'r1', txnType: 'uang_muka', employeeId: 'u-andi' }]);
    expect(toPatches(mergeEdit(picked, 'r1', { amount: 5 }))).toEqual([{ id: 'r1', txnType: 'uang_muka', employeeId: 'u-andi', amount: 5 }]);
    expect(toPatches(mergeEdit(picked, 'r1', { txnType: 'pengeluaran' }))).toEqual([{ id: 'r1', txnType: 'pengeluaran' }]);
  });
});

describe('advanceInDraft', () => {
  const back = (over: Partial<DraftRow>) => row({ direction: 'masuk', txnType: 'terima_kasbon', employeeId: 'u-andi', ...over });
  const rows = [
    row({ id: 'a', idx: 1, employeeId: 'u-andi', amount: 500_000.1 }),
    back({ id: 'b', idx: 2, amount: 200_000.2 }),
    back({ id: 'c', idx: 3, amount: 100_000 }),
    row({ id: 'd', idx: 4, employeeId: 'u-andi', rowDate: '2026-12-12', amount: 900_000 }),
    row({ id: 'e', idx: 5, employeeId: 'u-budi', amount: 700_000 }),
    row({ id: 'f', idx: 6, employeeId: 'u-andi', amount: 40_000, skip: true }),
    row({ id: 'g', idx: 7, employeeId: 'u-andi', amount: 30_000, journalEntryId: 'j-1' }),
  ];

  it('counts the advances up to the day less the returns before the row, in posting order', () => {
    expect(advanceInDraft(rows, 'u-andi', '2026-12-10', 2)).toBe(500_000.1);
    expect(advanceInDraft(rows, 'u-andi', '2026-12-10', 3)).toBe(299_999.9);
    expect(advanceInDraft(rows, 'u-andi', '2026-12-09', 1)).toBe(0);
    // Without a row of its own every return of the draft counts.
    expect(advanceInDraft(rows, 'u-andi', '2026-12-10')).toBe(199_999.9);
  });

  it('is listed for every return still to be posted', () => {
    expect([...advancesInDraft(rows)]).toEqual([['b', 500_000.1], ['c', 299_999.9]]);
  });
});

describe('advanceSpentRows (open question #15)', () => {
  const input = { employeeId: 'u-andi', employeeName: 'Andi', date: '2026-12-10', advance: 500_000, spent: 300_000, description: ' Solar ', accountId: 'a-bbm' };

  it('records the whole advance as returned and the receipts as an expense', () => {
    expect(advanceSpentRows(input)).toEqual([
      { date: '2026-12-10', employeeId: 'u-andi', masuk: 500_000, txnType: 'terima_kasbon', confidence: 1, description: 'Kasbon dibelanjakan Andi' },
      { date: '2026-12-10', keluar: 300_000, txnType: 'pengeluaran', description: 'Solar', accountId: 'a-bbm', confidence: 1 },
    ]);
  });

  it('without an account leaves the proposal, and its review, to the server', () => {
    expect(advanceSpentRows({ ...input, accountId: '' })[1]).toEqual({ date: '2026-12-10', keluar: 300_000, txnType: 'pengeluaran', description: 'Solar' });
  });
});

describe('employeeOptions', () => {
  it('names the advance still open and an inactive user', () => {
    const base = { openRequests: [], isActive: true, cashBookRemaining: 0 };
    expect(employeeOptions([
      { ...base, id: '1', fullName: 'Andi' },
      { ...base, id: '2', fullName: 'Budi', isActive: false, cashBookRemaining: 200_000 },
    ])).toEqual([{ value: '1', label: 'Andi' }, { value: '2', label: 'Budi', hint: expect.stringMatching(/200\.000 · nonaktif$/) }]);
  });
});
