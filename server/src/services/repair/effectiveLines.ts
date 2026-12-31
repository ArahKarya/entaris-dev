import { Prisma } from '@prisma/client';
import type { EffectiveLine } from './repairManifest';
import type { Tx } from './repairPlan';

export interface PreviewLine { accountId: string; debit?: { toString(): string } | string | number | bigint | null; credit?: { toString(): string } | string | number | bigint | null }

/** Journal lines as the effective CSV shows them (RepairScript.preview). */
export async function effectiveLines(tx: Tx, lines: readonly PreviewLine[], fiscalYear: string): Promise<EffectiveLine[]> {
  const accounts = new Map((await tx.account.findMany({ where: { id: { in: lines.map((l) => l.accountId) } } })).map((a) => [a.id, a]));
  return lines.flatMap(({ accountId, debit, credit }) => {
    const a = accounts.get(accountId);
    return a ? [{
      accountNumber: a.accountNumber, accountName: a.name, rootType: a.rootType, fiscalYear,
      debit: new Prisma.Decimal(String(debit ?? 0)), credit: new Prisma.Decimal(String(credit ?? 0)),
    }] : [];
  });
}
