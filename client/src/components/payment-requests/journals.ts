/** Journals of a payment request, from GET /payment-requests/:id. No API client here: the server PDF bundle uses it. */

export type RequestJournalKind = 'SETTLEMENT' | 'ACCRUAL';

/** An active journal besides the payment. A settlement has one per expense month. */
export interface RequestJournal {
  id: string;
  kind: RequestJournalKind;
  /** Day the entry belongs to; the journal is dated later when that period was locked or closed. */
  originDay: string;
  journalEntry: { entryNumber: string; date: string; status: string };
}

export interface LinkedJournal {
  kind: 'PAYMENT' | RequestJournalKind;
  entryNumber: string;
  /** YYYY-MM-DD */
  date: string | null;
  /** The origin day, only when the journal was moved to the open period. */
  movedFrom: string | null;
}

interface JournalSource {
  paymentDate?: string | null;
  journalEntry?: { entryNumber: string } | null;
  settlementDate?: string | null;
  /** The latest settlement journal: the only link of settlements posted before `journals` existed. */
  settlementJournal?: { entryNumber: string } | null;
  journals?: ReadonlyArray<Omit<RequestJournal, 'id'>>;
}

const dayOf = (value: string | null | undefined): string | null => (value ? value.slice(0, 10) : null);

const linked = (j: Omit<RequestJournal, 'id'>): LinkedJournal => {
  const date = dayOf(j.journalEntry.date);
  const origin = dayOf(j.originDay);
  return { kind: j.kind, entryNumber: j.journalEntry.entryNumber, date, movedFrom: origin === date ? null : origin };
};

export function settlementJournals(pr: JournalSource): LinkedJournal[] {
  const settled = (pr.journals ?? []).filter((j) => j.kind === 'SETTLEMENT').map(linked);
  if (settled.length > 0 || !pr.settlementJournal) return settled;
  return [{ kind: 'SETTLEMENT', entryNumber: pr.settlementJournal.entryNumber, date: dayOf(pr.settlementDate), movedFrom: null }];
}

/** Every journal of the request: the payment, accruals, then the settlement. */
export function requestJournals(pr: JournalSource): LinkedJournal[] {
  return [
    ...(pr.journalEntry ? [{ kind: 'PAYMENT' as const, entryNumber: pr.journalEntry.entryNumber, date: dayOf(pr.paymentDate), movedFrom: null }] : []),
    ...(pr.journals ?? []).filter((j) => j.kind === 'ACCRUAL').map(linked),
    ...settlementJournals(pr),
  ];
}
