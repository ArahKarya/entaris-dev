import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../lib/prisma', () => ({ prisma: {} }));

import { approvalFailureHtml } from '../telegramService';
import { PI_MATCH_APPROVAL_NOTE_REQUIRED } from '../purchaseInvoiceMatch';

describe('approvalFailureHtml', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('keeps a plain warning for other failures', () => {
    expect(approvalFailureHtml('Stok <kurang>', 'PERIOD_CLOSED', 'req-1')).toBe('⚠️ Stok &lt;kurang&gt;');
  });

  it('points to the web approval dialog when an approval note is required', () => {
    vi.stubEnv('APP_BASE_URL', 'https://erp.example.test/');
    const html = approvalFailureHtml('Catatan wajib', PI_MATCH_APPROVAL_NOTE_REQUIRED, 'req-1');
    expect(html).toContain('⚠️ Catatan wajib');
    expect(html).toContain('href="https://erp.example.test/approvals?request=req-1"');
    expect(html).toContain('tidak bisa diisi lewat Telegram');
  });

  it('names the menu without a link when no base URL is set', () => {
    vi.stubEnv('APP_BASE_URL', '');
    const html = approvalFailureHtml('Catatan wajib', PI_MATCH_APPROVAL_NOTE_REQUIRED, 'req-1');
    expect(html).not.toContain('href=');
    expect(html).toContain('menu Persetujuan');
  });
});
