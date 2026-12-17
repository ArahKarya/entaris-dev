// Source guard (E4-R1): after an invoice is created, only services/salesInvoiceStatus.ts writes a
// sales invoice's outstanding or status, so the status always follows the outstanding. A writer
// added elsewhere (a new payment or deposit service, a repair) must call
// setSalesInvoiceOutstandingInTx instead. Checks the source text with the TypeScript AST: a
// salesInvoice.update / updateMany / upsert, or a claimCancel on tx.salesInvoice, whose `data`
// holds `outstanding` or `status` (or cannot be read statically), and raw `UPDATE sales_invoices`.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { SRC, findOutstandingWriters as scan, sourceFiles } from './outstandingWriterScan';

/**
 * Files allowed to write those keys, with the reason. Prefixes end in '/'.
 * routes/settings/dummyData.ts goes once the legacy dummy generator is removed (PR-3.12).
 */
const ALLOWED: Record<string, string> = {
  'services/salesInvoiceStatus.ts': 'the single writer',
  'services/invoiceCancellation.ts': 'claimCancel writes the final Cancelled state with outstanding 0',
  'services/salesInvoiceSubmit.ts': 'creates the invoice (outstanding = grand total)',
  'routes/settings/dummyData.ts': 'legacy dev dummy-data generator',
  'services/demoData/': 'demo data generator',
};

const findOutstandingWriters = (file: string, text: string) =>
  scan({ delegate: 'salesInvoice', table: 'sales_invoices' }, file, text);

const allowed = (rel: string) => Object.keys(ALLOWED).some((k) => (k.endsWith('/') ? rel.startsWith(k) : rel === k));

describe('sales invoice outstanding / status writers', () => {
  it('only the allowed files write them', () => {
    const offenders: string[] = [];
    for (const full of sourceFiles(SRC)) {
      const rel = relative(SRC, full).split(sep).join('/');
      if (allowed(rel)) continue;
      for (const line of findOutstandingWriters(rel, readFileSync(full, 'utf8'))) offenders.push(`${rel}:${line}`);
    }
    expect(offenders, 'Use setSalesInvoiceOutstandingInTx (services/salesInvoiceStatus.ts)').toEqual([]);
  });

  it('every allowlist entry still exists', () => {
    const files = sourceFiles(SRC).map((f) => relative(SRC, f).split(sep).join('/'));
    for (const k of Object.keys(ALLOWED)) {
      expect(files.some((f) => (k.endsWith('/') ? f.startsWith(k) : f === k)), k).toBe(true);
    }
  });

  it('lets a metadata-only edit through (routes/sales.ts PUT /:id)', () => {
    const text = readFileSync(join(SRC, 'routes/sales.ts'), 'utf8');
    expect(text).toContain('prisma.salesInvoice.update({ where: { id: invoice.id }, data })');
    expect(findOutstandingWriters('routes/sales.ts', text)).toEqual([]);
  });

  it('catches each kind of writer', () => {
    const src = [
      "await tx.salesInvoice.update({ where: { id }, data: { outstanding: 0 } });",
      "await tx.salesInvoice.updateMany({ where: { id }, data: { status: 'Paid' } });",
      "await tx.salesInvoice.update({ where: { id }, data: { ...patch } });",
      "const d = { status: 'Paid' }; await tx.salesInvoice.update({ where: { id }, data: d });",
      "const e: any = {}; e.outstanding = 1; await tx.salesInvoice.update({ where: { id }, data: e });",
      "await claimCancel(tx.salesInvoice, id, { status: 'Cancelled', outstanding: 0 });",
      'await tx.$executeRaw`UPDATE sales_invoices SET outstanding = 0 WHERE id = ${id}`;',
      "await tx.salesInvoice.update({ where: { id }, data: { notes: 'x' } });",
    ].join('\n');
    expect(findOutstandingWriters('x.ts', src)).toEqual([1, 2, 3, 4, 5, 6, 7]);
  });
});
