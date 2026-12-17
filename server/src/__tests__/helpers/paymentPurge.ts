import type { Prisma, PrismaClient } from '@prisma/client';

/**
 * Deletes a test's own committed payments with their allocations. payment_allocations is append-only
 * (trigger, E7-R14), and deleting a payment cascades to its allocations; like the dummy-data delete,
 * the cleanup sets entaris.audit_purge for its own transaction only (pattern of auditPurge.ts).
 * Test code only: production code never deletes allocations.
 */
export async function purgePayments(prisma: PrismaClient, where: Prisma.PaymentWhereInput): Promise<number> {
  return prisma.$transaction(async (tx) => {
    await tx.$executeRawUnsafe(`SELECT set_config('entaris.audit_purge', 'on', true)`);
    await tx.paymentAllocation.deleteMany({ where: { payment: where } });
    return (await tx.payment.deleteMany({ where })).count;
  });
}
