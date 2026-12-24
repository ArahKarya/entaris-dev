// What a switch-on or switch-off of cloud_oauth empties (services/airaFeatures.ts): it starts from nothing,
// so clients register and are approved again. 13.L1b adds the connections. Imports no switch: they import this.

import type { Prisma } from '@prisma/client';
import { closeWindow } from './window';

export async function clearCloudOauthInTx(tx: Prisma.TransactionClient): Promise<void> {
  closeWindow();
  await tx.mcpOauthCode.deleteMany();
  await tx.mcpOauthClient.deleteMany({ where: { approvedAt: null } });
  await tx.mcpOauthClient.updateMany({ where: { revokedAt: null }, data: { revokedAt: new Date() } });
}
