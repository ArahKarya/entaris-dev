import type { DisposalKind } from './disposal';

/** One disposed asset of GET /fixed-assets/disposals (server services/assets/disposalReport.ts). */
export interface DisposalReportRow {
  assetId: string;
  assetNumber: string;
  name: string;
  category: string;
  kind: DisposalKind | null;
  disposalDate: string | null;
  journalDate: string;
  entryNumber: string | null;
  buyerName: string | null;
  disposalProof: string | null;
  cost: number;
  accumulated: number;
  bookValue: number;
  proceeds: number;
  gainLoss: number;
}

/** Disposed of without a journal: no gain or loss was ever booked. */
export type UnjournaledDisposal = Pick<
  DisposalReportRow,
  'assetId' | 'assetNumber' | 'name' | 'category' | 'kind' | 'disposalDate' | 'cost' | 'accumulated' | 'bookValue' | 'proceeds'
>;

export interface OtherDisposalEntry {
  journalEntryId: string | null;
  entryNumber: string | null;
  date: string | null;
  narration: string | null;
  amount: number;
}

export interface DisposalReport {
  startDate: string;
  endDate: string;
  account: { id: string; accountNumber: string; name: string };
  rows: DisposalReportRow[];
  totals: { count: number; cost: number; accumulated: number; bookValue: number; proceeds: number; gain: number; loss: number; net: number };
  /** Booked to another account than the disposal account, such as a catch-up to retained earnings. */
  elsewhere: DisposalReportRow[];
  unjournaled: UnjournaledDisposal[];
  /** Always of the whole company, whatever the filters. */
  reconciliation: { movement: number; disposalsNet: number; difference: number; otherEntries: OtherDisposalEntry[] };
}
