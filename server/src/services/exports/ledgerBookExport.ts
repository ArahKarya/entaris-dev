/**
 * The ledger book as an Excel file: per account the opening balance, every line of the period with its
 * running balance, the totals and an empty row. The lines come in pages, so a year or the whole history
 * fits in one file (finding 73).
 */
import type { Prisma } from '@prisma/client';
import { ledgerBookAccounts } from '../reports/ledgerBook';
import { LEDGER_PAGE_MAX, ledgerLines, type DayRange, type Day } from '../ledger/ledgerQueries';
import type { Language } from '../../utils/language';
import type { ExcelExport, Pages, Row } from './excelFile';
import { exportText } from './exportText';

const BLANK: Row = ['', '', '', '', '', '', '', ''];
const showDay = (day: Day): string => day.split('-').reverse().join('/');

async function* ledgerRows(tx: Prisma.TransactionClient, range: DayRange, search: string, lang: Language): Pages<Row> {
  const x = exportText(lang).ledger;
  const q = search.toLowerCase();
  const { accounts } = await ledgerBookAccounts(tx, range);
  // The same match as the search box of the page.
  for (const account of accounts.filter((a) => !q || a.name.toLowerCase().includes(q) || a.accountNumber.includes(q))) {
    const { accountNumber, name } = account;
    let cursor: string | null = null;
    do {
      const page = await ledgerLines(tx, account, range, { cursor, limit: LEDGER_PAGE_MAX });
      if (cursor === null) yield [[accountNumber, name, '', '', x.opening, '', '', page.opening.toNumber()]];
      yield page.lines.map((l): Row => [
        accountNumber, name, showDay(l.day), l.entryNumber ?? '', l.description ?? '', l.debit.toNumber() || '', l.credit.toNumber() || '', l.balance.toNumber(),
      ]);
      cursor = page.nextCursor;
      if (cursor === null) {
        yield [[accountNumber, name, '', '', x.total, page.debit.toNumber(), page.credit.toNumber(), page.closing.toNumber()], BLANK];
      }
    } while (cursor !== null);
  }
}

export function ledgerBookExport(range: DayRange, search: string, lang: Language): ExcelExport {
  const x = exportText(lang).ledger;
  return {
    fileName: 'general-ledger',
    headers: [x.number, x.name, x.date, x.journal, x.description, x.debit, x.credit, x.balance],
    rows: (tx) => ledgerRows(tx, range, search, lang),
  };
}
