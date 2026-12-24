// What a switch-on or switch-off of cloud_oauth empties (services/airaFeatures.ts): it starts from nothing,
// so clients register and are approved again, and people give permission again. Imports no switch: they
// import this.

import type { Prisma } from '@prisma/client';
import { endGrantsInTx } from './grants';
import { closeWindow } from './window';

export async function clearCloudOauthInTx(tx: Prisma.TransactionClient): Promise<void> {
  closeWindow();
  await tx.mcpOauthCode.deleteMany(); // before the connections, see revokeOauthGrantsForUser
  await tx.mcpOauthClient.deleteMany({ where: { approvedAt: null } });
  await tx.mcpOauthClient.updateMany({ where: { revokedAt: null }, data: { revokedAt: new Date() } });
  await endGrantsInTx(tx, {}, 'feature_switched');
}
