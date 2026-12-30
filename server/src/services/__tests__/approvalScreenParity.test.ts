// What the Approvals screen knows about requests (client/src) against the server that makes them (PR-13.A2).
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';

vi.hoisted(() => { process.env.JWT_SECRET = 'unit-test-jwt-secret-value-0123456789'; });
vi.mock('../../lib/prisma', () => ({ prisma: {} }));

import { WARNINGS } from '../../mcp/requestSummary';
import { REFERENCE_NAMES } from '../../i18n/messages/notifications';
import { comesBackAfterRevision, resubmitAmount } from '../approvalResubmit';

const repo = path.resolve(__dirname, '../../../..');
const read = (file: string): string => fs.readFileSync(path.join(repo, file), 'utf8');
const texts = (language: string) => JSON.parse(read(`client/src/locales/${language}/approvals.json`)).aiTool as Record<'warning' | 'reference', Record<string, string>>;

describe('the Approvals screen and the server', () => {
  it('agree on the types that can be sent in again after a revision', async () => {
    const list = /TYPES_THAT_COME_BACK[^=]*= \[([^\]]+)\]/.exec(read('client/src/components/approvals/approval-utils.ts'))![1];
    const onScreen = [...list.matchAll(/'(\w+)'/g)].map((m) => m[1]);
    const known = ['PurchaseInvoice', 'PurchaseReturn', 'ProductionRun', 'PurchaseOrder', 'SalesReturn', 'DeliveryOrder', 'ProductionRunEdit', 'PurchaseInvoiceRevisePrice', 'SalesInvoiceCloseRemainder', 'DeliveryOrderCloseRemainder', 'StockOpname', 'ai_tool:pay_record'];
    expect(known.filter(comesBackAfterRevision).sort()).toEqual([...onScreen].sort());
    // Every other type than a Purchase Order, which is edited as a draft, comes back through the resubmit.
    for (const type of known.filter((t) => t !== 'PurchaseOrder')) {
      expect(await resubmitAmount({} as never, type, {}) !== null, type).toBe(comesBackAfterRevision(type));
    }
  });

  it.each(['id', 'en'])('every warning and document kind of a request summary has a text (%s)', (language) => {
    const families = fs.readdirSync(path.join(repo, 'server/src/mcp')).filter((f) => /^request\w+\.ts$/.test(f)).map((f) => read(`server/src/mcp/${f}`)).join('\n');
    // `jenis: 'X'`, `jenis: a ? 'X' : 'Y'`, and the third argument of offer() in requestCancels.ts.
    const kinds = [...families.matchAll(/\bjenis: (?:[^,'{}]*(?:'\w+' )?\? )?'([^']+)'(?: : '([^']+)')?|\boffer\([^']*, '([^']+)'/g)].flatMap((m) => m.slice(1).filter(Boolean));
    expect(kinds).toEqual(expect.arrayContaining(['STT', 'Penawaran', 'Uang muka', 'Draft opname']));
    const shown = texts(language);
    expect(Object.keys(shown.warning).sort()).toEqual(Object.keys(WARNINGS).sort());
    expect(kinds.filter((k) => !shown.reference[k])).toEqual([]);
    // The notices use the names of the screen.
    if (language === 'en') expect(REFERENCE_NAMES).toEqual(shown.reference);
  });
});
