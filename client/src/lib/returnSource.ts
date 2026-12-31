import { formatDate } from './format';

/** A document a return can come from (GET /sales-returns/invoices, GET /purchase/returns/sources). */
export interface ReturnSource {
  id: string;
  number: string;
  date: string;
  /** null for an STT or a Surat Jalan. */
  status: string | null;
  /** Type of a Surat Jalan. */
  noteType?: string;
  party: { id: string; name: string };
}

export const returnSourceLabel = (r: ReturnSource): string => `${r.number} · ${r.party.name} · ${formatDate(r.date)}`;
