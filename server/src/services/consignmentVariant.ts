// The item that holds one Customer's consigned stock of a base item (rule 21): one variant per base item and owner.
import type { Prisma } from '@prisma/client';
import { pendingLane } from './step12Pending';

/** Finds or creates the variant ("<base item>, Titipan: <Customer>"). */
export async function consignmentVariantInTx(
  _tx: Prisma.TransactionClient, _input: { baseItemId: string; ownerId: string },
): Promise<{ itemId: string }> {
  return pendingLane('consignmentVariantInTx', 'L9');
}
