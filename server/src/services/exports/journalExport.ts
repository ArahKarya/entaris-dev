/** The journal list as an Excel file, one row per journal line, with the reason and corrected year of rule 40. */
import type { Prisma } from '@prisma/client';
import type { Language } from '../../utils/language';
import { offsetPages, type ExcelExport, type Row } from './excelFile';
import { dateText } from './exportText';

const HEADERS: Record<Language, readonly string[]> = {
  id: ['Nomor', 'Tanggal', 'Keterangan', 'Status', 'No. akun', 'Nama akun', 'Keterangan baris', 'Pihak', 'Debit', 'Kredit', 'Alasan akun kontrol', 'Koreksi tahun', 'Dibuat oleh'],
  en: ['Number', 'Date', 'Narration', 'Status', 'Account no.', 'Account name', 'Line description', 'Party', 'Debit', 'Credit', 'Control account reason', 'Year corrected', 'Created by'],
};
const CANCELLED: Record<Language, string> = { id: 'Dibatalkan', en: 'Cancelled' };
const POSTED: Record<Language, string> = { id: 'Diposting', en: 'Posted' };

const INCLUDE = {
  items: { include: { account: { select: { accountNumber: true, name: true } } } },
  user: { select: { fullName: true } },
  originFiscalYear: { select: { name: true } },
} satisfies Prisma.JournalEntryInclude;

type JournalRow = Prisma.JournalEntryGetPayload<{ include: typeof INCLUDE }>;

export function journalExport(where: Prisma.JournalEntryWhereInput, orderBy: Prisma.JournalEntryOrderByWithRelationInput[], lang: Language): ExcelExport {
  const { date } = dateText(lang);
  const status = (s: string) => (s === 'Cancelled' ? CANCELLED[lang] : s === 'Submitted' ? POSTED[lang] : s);
  const rowsOf = (j: JournalRow, partyName: (id: string | null) => string): Row[] => j.items.map((i) => [
    j.entryNumber, date(j.date), j.narration ?? '', status(j.status), i.account.accountNumber, i.account.name, i.description ?? '', partyName(i.partyId),
    Number(i.debit), Number(i.credit), j.controlReason ?? '', j.originFiscalYear?.name ?? '', j.user?.fullName ?? '',
  ]);
  return {
    fileName: 'journals',
    headers: HEADERS[lang],
    rows: async function* pages(tx) {
      for await (const page of offsetPages((skip, take) => tx.journalEntry.findMany({ where, orderBy, skip, take, include: INCLUDE }))) {
        const ids = [...new Set(page.flatMap((j) => j.items.flatMap((i) => i.partyId ?? [])))];
        const names = new Map((await tx.party.findMany({ where: { id: { in: ids } }, select: { id: true, name: true } })).map((p) => [p.id, p.name]));
        yield page.flatMap((j) => rowsOf(j, (id) => (id && names.get(id)) || ''));
      }
    },
  };
}
