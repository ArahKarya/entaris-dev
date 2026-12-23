// The accounts whose ledger rows a repair must keep per party: the party roles, plus Hutang Belum
// Ditagih (ACCRUED_PAYABLE), which carries the Supplier of each STT although it is no party role
// (services/goodsReceiptSubmit.ts) and has a subledger check of its own (findAccruedPayableDiffs).
import type { Prisma } from '@prisma/client';
import { BusinessError } from '../../utils/errors';
import { PARTY_TYPE_MISMATCH, loadPartyRoleMap, loadPartyTypes, partyLineProblem, type PartyRole } from '../ledger/partyRules';
import { accruedPayableAccountIds } from '../purchasing/purchaseSubledgerCheck';

type Tx = Prisma.TransactionClient;

export type RepairPartyRole = PartyRole | 'ACCRUED_PAYABLE';

/** Account id -> party role, former accounts included. PARTY_ROLE_AMBIGUOUS as in loadPartyRoleMap. */
export async function loadRepairPartyRoles(tx: Tx, accountIds: readonly string[]): Promise<ReadonlyMap<string, RepairPartyRole>> {
  const accrued = await accruedPayableAccountIds(tx);
  return new Map<string, RepairPartyRole>([...accrued.map((id) => [id, 'ACCRUED_PAYABLE'] as const), ...await loadPartyRoleMap(tx, accountIds)]);
}

/**
 * Refuses a party that does not fit its account, with the PARTY_* codes of postJournal; Hutang Belum
 * Ditagih takes a Supplier, as the payable does. A line without a party is left to the caller. `lock`
 * holds the party rows, after the account rows.
 */
export async function assertRepairParties(
  tx: Tx,
  lines: readonly { accountId: string; partyId: string | null }[],
  roles: ReadonlyMap<string, RepairPartyRole>,
  { lock = false }: { lock?: boolean } = {},
): Promise<void> {
  const types = await loadPartyTypes(tx, lines.map((l) => l.partyId), { lock });
  lines.forEach(({ accountId, partyId }, index) => {
    const partyType = partyId ? types.get(partyId) ?? null : null;
    const role = roles.get(accountId);
    const accrued = role === 'ACCRUED_PAYABLE';
    const problem = partyLineProblem({ partyId, partyType }, accrued ? 'AP' : role, 'allowedOnly');
    if (!problem) return;
    const message = accrued && problem.code === PARTY_TYPE_MISMATCH
      ? `Akun Hutang Belum Tagih hanya menerima Supplier; pihak yang dipilih bertipe ${partyType}.`
      : problem.message;
    throw new BusinessError(`Baris ${index + 1}: ${message}`, problem.code);
  });
}
