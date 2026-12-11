// Source guard (plan step 8 §2.3, PR-8.P3b): after a purchase invoice is created, its outstanding and
// status move only through setPurchaseInvoiceOutstandingInTx (services/purchaseInvoiceStatus.ts),
// which refuses a result outside [0, grand total] and derives the status in one place. Same scanner
// as the sales side (outstandingWriterScan.ts): a purchaseInvoice.update / updateMany / upsert, or a
// claimCancel on tx.purchaseInvoice, whose `data` holds `outstanding` or `status`, and raw
// `UPDATE purchase_invoices`.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { SRC, findOutstandingWriters as scan, sourceFiles } from './outstandingWriterScan';

/**
 * Files allowed to write those keys: at most `sites` writes each, with the reason. The deposit
 * writers leave with PR-8.D1a (apply and apply cancel) and PR-8.D2 (offset); this list only shrinks.
 */
const ALLOWED: Record<string, { sites: number; reason: string }> = {
  'services/purchaseInvoiceStatus.ts': { sites: 1, reason: 'the single writer' },
  'services/invoiceCancellation.ts': { sites: 1, reason: 'claimCancel writes the final Cancelled state with outstanding 0' },
  'services/gaFinance.ts': { sites: 3, reason: 'cancelling an EAM bill posting cancels its unpaid purchase invoice (Cancelled, outstanding 0)' },
  'routes/vendorDeposits.ts': { sites: 3, reason: 'deposit apply, apply cancel and offset: move to the helper with PR-8.D1a / PR-8.D2' },
};

const findOutstandingWriters = (file: string, text: string) =>
  scan({ delegate: 'purchaseInvoice', table: 'purchase_invoices' }, file, text);

describe('purchase invoice outstanding / status writers', () => {
  it('only the allowed files write them, each at most its listed number of times', () => {
    const offenders: string[] = [];
    for (const full of sourceFiles(SRC)) {
      const rel = relative(SRC, full).split(sep).join('/');
      const lines = findOutstandingWriters(rel, readFileSync(full, 'utf8'));
      const allowance = ALLOWED[rel]?.sites ?? 0;
      if (lines.length > allowance) offenders.push(...lines.map((line) => `${rel}:${line}`));
    }
    expect(offenders, 'Use setPurchaseInvoiceOutstandingInTx (services/purchaseInvoiceStatus.ts)').toEqual([]);
  });

  it('every allowlist entry is still used as listed, so the list cannot hide a new writer', () => {
    for (const [rel, { sites }] of Object.entries(ALLOWED)) {
      const text = readFileSync(join(SRC, rel), 'utf8');
      expect(findOutstandingWriters(rel, text).length, rel).toBe(sites);
    }
  });

  it('lets a metadata-only edit through (routes/purchase.ts PUT /invoices/:id)', () => {
    const text = readFileSync(join(SRC, 'routes/purchase.ts'), 'utf8');
    expect(text).toContain('prisma.purchaseInvoice.update({ where: { id: invoice.id }, data })');
    expect(findOutstandingWriters('routes/purchase.ts', text)).toEqual([]);
  });

  it('payment, its cancel and the vendor refund write through the helper', () => {
    for (const rel of ['services/paymentSubmit.ts', 'routes/payments.ts', 'services/paymentAllocation.ts']) {
      expect(findOutstandingWriters(rel, readFileSync(join(SRC, rel), 'utf8')), rel).toEqual([]);
    }
  });

  it('catches each kind of writer', () => {
    const src = [
      "await tx.purchaseInvoice.update({ where: { id }, data: { outstanding: 0 } });",
      "await tx.purchaseInvoice.updateMany({ where: { id }, data: { status: 'Paid' } });",
      "await tx.purchaseInvoice.update({ where: { id }, data: { ...patch } });",
      "await claimCancel(tx.purchaseInvoice, id, { status: 'Cancelled', outstanding: 0 });",
      'await tx.$executeRaw`UPDATE purchase_invoices SET outstanding = 0 WHERE id = ${id}`;',
      "await tx.purchaseInvoice.update({ where: { id }, data: { notes: 'x' } });",
      "await tx.purchaseInvoiceItem.update({ where: { id }, data: { status: 'x' } });",
      "await tx.salesInvoice.update({ where: { id }, data: { outstanding: 0 } });",
    ].join('\n');
    expect(findOutstandingWriters('x.ts', src)).toEqual([1, 2, 3, 4, 5]);
  });
});
