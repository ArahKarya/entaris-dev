import { describe, expect, it } from 'vitest';
import { Prisma } from '@prisma/client';
import { classifyNote, noteFacts, type BilledNote, type NoteFacts } from '../deliveryOrderFacts';

const SPLITTABLE: NoteFacts = {
  accepted: false, fromInvoice: false, active: true, anyBilled: true, unlinked: false, moved: true, journalled: false, ledgerShort: false, period: null, todayOpen: true,
};
const verdict = (over: Partial<NoteFacts>): string => {
  const { cls, cause, choices } = classifyNote({ ...SPLITTABLE, ...over });
  return [cls, cause, choices?.join('|')].filter(Boolean).join(' ');
};

describe('class of a partly billed Surat Jalan', () => {
  it.each<[string, Partial<NoteFacts>, string]>([
    ['open year', {}, 'repair partly-billed split|accept'],
    ['closed year', { period: 'closed-year' }, 'closed-year partly-billed accept|split-today'],
    ['locked period', { period: 'period-locked' }, 'period-locked partly-billed accept|split-today'],
    ['closed year, today in no open period', { period: 'closed-year', todayOpen: false }, 'closed-year partly-billed accept'],
    ['no fiscal year', { period: 'no-fiscal-year' }, 'no-fiscal-year partly-billed'],
    ['made from its invoice, also in a closed year', { fromInvoice: true, period: 'closed-year' }, 'handled-elsewhere from-invoice'],
    ['accepted before', { accepted: true, period: 'closed-year' }, 'handled-elsewhere accepted'],
    ['cancelled invoice', { active: false }, 'review document-inactive skip|accept'],
    ['no billed line', { anyBilled: false }, 'review no-line-billed skip|accept'],
    ['invoice line without a link', { unlinked: true }, 'review billed-without-link skip|accept'],
    ['no stock-out', { moved: false }, 'review no-movement skip|accept'],
    ['stock-out with a journal', { journalled: true }, 'review movement-journal skip|accept'],
    ['a doubt in a closed year is never accepted by default', { unlinked: true, period: 'closed-year' }, 'closed-year billed-without-link skip|accept'],
    ['cost not in the ledger', { ledgerShort: true }, 'review ledger-short skip|split|accept'],
    ['cost not in the ledger, closed year', { ledgerShort: true, period: 'closed-year' }, 'closed-year partly-billed accept|split-today'],
  ])('%s', (_label, over, expected) => {
    expect(verdict(over)).toBe(expected);
  });
});

describe('facts of a note', () => {
  const out = (over: object = {}) => ({
    id: 'm', movementType: 'Out', isCancelled: false, referenceType: 'DeliveryOrder', referenceId: 'note', journalEntryId: null, valueDelta: new Prisma.Decimal(-20), ...over,
  });
  const note = (line: object, direct: object[] = []) => ({
    id: 'note', status: 'Submitted', invoice: { status: 'Paid', items: direct },
    items: [
      { id: 'a', inventoryItemId: 'beras', itemName: 'Beras', invoiceItem: { id: 'i' }, stockMovement: out() },
      { id: 'b', inventoryItemId: 'bekatul', itemName: 'Bekatul', invoiceItem: null, stockMovement: out(), ...line },
    ],
  }) as unknown as BilledNote;

  it('a plain partly billed note', () => {
    expect(noteFacts(note({}))).toEqual({ fromInvoice: false, active: true, anyBilled: true, unlinked: false, moved: true, journalled: false });
  });

  it.each([
    ['cancelled', { isCancelled: true }], ['of another note', { referenceId: 'other' }], ['of another type', { movementType: 'AdjustmentOut' }],
  ])('a stock-out %s is not the note\'s own', (_label, over) => {
    expect(noteFacts(note({ stockMovement: out(over) })).moved).toBe(false);
  });

  it('a line without an item needs no stock-out, and matches an unlinked invoice line by name', () => {
    const sack = { inventoryItemId: null, itemName: 'Karung', stockMovement: null };
    expect(noteFacts(note(sack))).toMatchObject({ moved: true, unlinked: false });
    expect(noteFacts(note(sack, [{ inventoryItemId: null, itemName: ' karung ' }])).unlinked).toBe(true);
    expect(noteFacts(note({}, [{ inventoryItemId: 'beras', itemName: 'Bekatul' }])).unlinked).toBe(false);
    expect(noteFacts(note({}, [{ inventoryItemId: 'bekatul', itemName: 'x' }])).unlinked).toBe(true);
  });
});
