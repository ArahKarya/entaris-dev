// Journal import, control part (rule 40): the columns alasan and koreksi_tahun of each journal are checked
// before anything is posted, with the rule of a journal typed by hand (ledger/controlJournal.ts). Accounts the
// importer has no right for are reported per row by the account check of the route, so not here.
import type { Prisma } from '@prisma/client';
import { fiscalYearRange } from '../utils/periodGuard';
import { BusinessError } from '../utils/errors';
import type { CheckedGroup, ImportRowError } from './journalImport';
import { checkControlJournal, JOURNAL_ORIGIN_YEAR_REQUIRED, loadManualControlKinds } from './ledger/controlJournal';

type Tx = Prisma.TransactionClient;

export interface ImportControl {
  errors: ImportRowError[];
  /** groupKey -> the fiscal year koreksi_tahun names. */
  originYearIds: ReadonlyMap<string, string>;
}

/** Year text -> fiscal year id: its name, or the calendar year when one fiscal year only ends in it. */
async function loadYearIds(tx: Tx, texts: readonly string[]): Promise<Map<string, string>> {
  if (texts.length === 0) return new Map();
  const years = await tx.fiscalYear.findMany({ select: { id: true, name: true, startDate: true, endDate: true } });
  const idOf = (text: string): string | null => {
    const named = years.find((y) => y.name.trim().toLowerCase() === text.toLowerCase());
    if (named) return named.id;
    const ending = years.filter((y) => fiscalYearRange(y).endDay.startsWith(`${text}-`));
    return ending.length === 1 ? ending[0]!.id : null;
  };
  return new Map([...new Set(texts)].flatMap((text): [string, string][] => {
    const id = idOf(text);
    return id ? [[text, id]] : [];
  }));
}

/** The problem of one journal, or null. */
async function controlProblem(check: () => Promise<unknown>): Promise<{ message: string; code?: string } | null> {
  try {
    await check();
    return null;
  } catch (err) {
    if (!(err instanceof BusinessError)) throw err;
    return { message: err.message, code: err.code };
  }
}

export async function resolveImportControl(
  tx: Tx,
  groups: readonly CheckedGroup[],
  accountIds: ReadonlyMap<string, string>,
  canControl: boolean,
): Promise<ImportControl> {
  const yearIds = await loadYearIds(tx, groups.flatMap((g) => g.group.originYear ?? []));
  const originYearIds = new Map(groups.flatMap(({ group }): [string, string][] => {
    const id = group.originYear ? yearIds.get(group.originYear) : undefined;
    return id ? [[group.groupKey, id]] : [];
  }));
  if (!canControl || groups.length === 0) return { errors: [], originYearIds };

  const kinds = await loadManualControlKinds(tx);
  const errors: ImportRowError[] = [];
  for (const { group } of groups) {
    const [first] = group.items;
    const problem = group.originYear && !originYearIds.has(group.groupKey)
      ? { message: `Tahun buku "${group.originYear}" di kolom "koreksi_tahun" tidak ditemukan.`, code: JOURNAL_ORIGIN_YEAR_REQUIRED }
      : await controlProblem(() => checkControlJournal(tx, {
        accountIds: group.items.flatMap((i) => accountIds.get(i.accountNumber) ?? []),
        canControl,
        controlReason: group.controlReason,
        originFiscalYearId: originYearIds.get(group.groupKey),
      }, kinds));
    if (problem && first) errors.push({ row: first.rowNum, ...problem });
  }
  return { errors, originYearIds };
}
