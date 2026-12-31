/**
 * A Surat Jalan that gives goods away (Sampel, Sumbangan, Pengganti) waits for approval without a price, so its card
 * says nothing about money. The approver is told its type and the account its cost goes to (screen check M4).
 */
import type { Prisma } from '@prisma/client';
import { isFreeGoodsNote, NOTE_COST_ROLE, NOTE_TYPES, type NoteType } from './deliveryCost';

type Db = Pick<Prisma.TransactionClient, 'systemAccountMapping'>;

export interface NoteCost {
  noteType: NoteType;
  /** The account mapped to the type's role now; null while the role has no account. */
  account: { accountNumber: string; name: string } | null;
}

interface RequestRow {
  documentType: string;
  payload: unknown;
}

const isNoteType = (value: unknown): value is NoteType => typeof value === 'string' && (NOTE_TYPES as readonly string[]).includes(value);

/** The free-goods type of a waiting Surat Jalan, else null. */
export function freeNoteTypeOf(row: RequestRow): NoteType | null {
  if (row.documentType !== 'DeliveryOrder' || row.payload === null || typeof row.payload !== 'object') return null;
  const { noteType } = row.payload as { noteType?: unknown };
  return isNoteType(noteType) && isFreeGoodsNote(noteType) ? noteType : null;
}

/** Each row with `noteCost` when it is a free-goods Surat Jalan; others unchanged. One read per role. */
export async function withNoteCost<T extends RequestRow>(db: Db, rows: readonly T[]): Promise<(T & { noteCost?: NoteCost })[]> {
  const types = [...new Set(rows.flatMap((r) => freeNoteTypeOf(r) ?? []))];
  if (types.length === 0) return [...rows];
  const roles = types.map((type) => NOTE_COST_ROLE[type]);
  const mappings = await db.systemAccountMapping.findMany({
    where: { role: { in: roles } },
    orderBy: { sortOrder: 'asc' },
    select: { role: true, account: { select: { accountNumber: true, name: true } } },
  });
  const accountOf = (type: NoteType) => mappings.find((m) => m.role === NOTE_COST_ROLE[type])?.account ?? null;
  return rows.map((row) => {
    const noteType = freeNoteTypeOf(row);
    return noteType ? { ...row, noteCost: { noteType, account: accountOf(noteType) } } : row;
  });
}
