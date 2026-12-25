// The pure rules of e11-ale-stale-void (plan step 11, PR-11.L1): class and cause of a journal, and when
// another journal already cancels its ledger rows out.
import { describe, expect, it, vi } from 'vitest';
import { Prisma } from '@prisma/client';

vi.mock('../../../lib/prisma', () => ({ prisma: {} }));

import { isNeutralized, type CounterJournal, type StaleLedgerRow } from '../aleStaleFacts';
import { classifyStaleVoid, type StaleVoidFacts } from '../aleStaleVoid';

const facts: StaleVoidFacts = {
  status: 'Cancelled', legacyPair: false, documentType: 'SalesInvoice', documentActive: false, neutralized: false, reversed: false,
  documentTyped: false, worse: false, cash: false,
};

describe('classifyStaleVoid', () => {
  const cases: [string, Partial<StaleVoidFacts>, string, string[]?][] = [
    ['cancelled document', {}, 'repair cancelled-active-ale'],
    ['no document', { documentType: null, documentActive: null }, 'repair cancelled-active-ale'],
    ['draft journal of a cancelled document', { status: 'Draft' }, 'repair draft-with-ale'],
    ['STT pair, even without a net', { legacyPair: true, documentType: 'GoodsReceipt', neutralized: true }, 'handled-elsewhere legacy-stt-pair'],
    ['other -CXL pair', { legacyPair: true, neutralized: true }, 'review legacy-cxl-other'],
    ['-CXL pair of an unknown document', { legacyPair: true, documentType: 'Unknown', documentActive: null }, 'review legacy-cxl-other'],
    ['cancelled out', { neutralized: true, reversed: true }, 'review already-neutral'],
    ['reversal of other amounts', { reversed: true }, 'review reversal-differs'],
    ['document in force', { documentActive: true }, 'review source-active'],
    ['document unknown', { documentType: 'Unknown', documentActive: null }, 'review source-unknown'],
    ['document with ledger rows of its own', { documentTyped: true, cash: true, worse: true }, 'review doc-typed-ale'],
    ['impact worse: the accountant decides, and a blank line skips it', { worse: true }, 'review impact-worse', ['skip', 'apply']],
    ['impact worse on a cash row', { worse: true, cash: true }, 'review cash-lines', ['skip', 'apply']],
    ['manual draft', { status: 'Draft', documentType: null, documentActive: null, cash: true, worse: true }, 'review manual-draft', ['skip', 'void-ale']],
    ['cash book journal, cancelled from the Journal menu', { documentType: 'CashBookDraft', documentActive: null, cash: true }, 'review cash-lines', ['skip', 'apply']],
    ['cash book journal without a cash row', { documentType: 'CashBookDraft', documentActive: null }, 'review source-unknown'],
    ['cash row', { cash: true }, 'review cash-lines', ['skip', 'apply']],
  ];
  it.each(cases)('%s', (_name, over, expected, choices) => {
    const verdict = classifyStaleVoid({ ...facts, ...over });
    expect(`${verdict.cls} ${verdict.cause}`).toBe(expected);
    expect(verdict.choices).toEqual(choices);
  });
});

describe('isNeutralized', () => {
  const row = (accountNumber: string, debit: number, credit: number) =>
    ({ accountNumber, debit: new Prisma.Decimal(debit), credit: new Prisma.Decimal(credit) }) as StaleLedgerRow;
  const sale = [row('1.1.3', 100, 0), row('4.1', 0, 100)];
  const back = (amount: number) => [row('1.1.3', 0, amount), row('4.1', amount, 0)];
  const other = (reversal: boolean, ledger: StaleLedgerRow[]) => ({ id: 'x', entryNumber: 'x', status: 'Cancelled', reversal, ledger }) as CounterJournal;
  const cogs = [row('5.1', 60, 0), row('1.1.5', 0, 60)];

  it.each([
    ['nothing against it', [], false],
    ['its reversal', [other(true, back(100))], true],
    ['a reversal of less', [other(true, back(90))], false],
    ['two reversals of a part each', [other(true, back(90)), other(true, back(10))], true],
    ['one journal of the document, next to another that stays', [other(false, cogs), other(false, back(100))], true],
    ['only an unrelated journal of the document', [other(false, cogs)], false],
  ])('%s', (_name, counterparts, expected) => {
    expect(isNeutralized({ ledger: sale, counterparts })).toBe(expected);
  });
});
