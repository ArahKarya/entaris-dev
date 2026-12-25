import { describe, expect, it, vi } from 'vitest';

vi.hoisted(() => { process.env.JWT_SECRET = 'unit-test-jwt-secret-value-0123456789'; });
vi.mock('../../lib/prisma', () => ({ prisma: {} }));

import { getTool } from '../../ai/registry';
import { PDF_DOCS, type PdfKind } from '../../services/documentPdf';
import { ATTACHMENT_READ_TOOLS, DEPOSIT_READ_TOOLS, PDF_READ_TOOLS, SEARCH_LIST_TOOLS } from '../toolsetScope';

const DOC_ID: Partial<Record<PdfKind, string>> = { report_balance_sheet: '2026-01-31', report_daily: '2026-01-31', report_aging: 'Customer' };

describe('toolsetScope', () => {
  it.each(Object.keys(PDF_READ_TOOLS) as PdfKind[])('the PDF %s is judged by the tool that reads the same address', (kind) => {
    const path = PDF_DOCS[kind].path(DOC_ID[kind] ?? (kind.startsWith('report_') ? '2026-01-01..2026-01-31' : ':id'));
    const tool = getTool(PDF_READ_TOOLS[kind]);
    expect(tool?.handler).toBe(`GET ${path!.split('?')[0]}`);
    expect(tool?.toolset).toBeTruthy();
  });

  it('attachments of every type are judged by read tools with a toolset, never by the attachment tools themselves', () => {
    for (const name of [...Object.values(ATTACHMENT_READ_TOOLS).flat(), ...Object.values(DEPOSIT_READ_TOOLS)]) {
      expect(getTool(name), name).toMatchObject({ risk: 'read', toolset: expect.not.stringMatching(/^sistem$/) });
    }
  });

  it('every type of the search is judged by a list tool with a toolset', () => {
    for (const name of Object.values(SEARCH_LIST_TOOLS)) expect(getTool(name), name).toMatchObject({ risk: 'read', toolset: expect.any(String) });
  });
});
