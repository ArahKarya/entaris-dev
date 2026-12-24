import { describe, expect, it } from 'vitest';
import { getRoute } from '@/app/routes';
import { airaDocumentLink } from './airaDocumentLink';

const link = (tool: string, docNumber: string | null = 'X-1', docId: string | null = 'id-1') => airaDocumentLink({ tool, docNumber, docId });

describe('airaDocumentLink', () => {
  it('opens the list of the document, or the document itself', () => {
    expect(link('pay_record', 'PAY-1 A')).toBe('/payments?q=PAY-1%20A');
    expect(link('so_generate_do')).toBe('/delivery-orders?q=X-1');
    expect(link('fa_depreciate')).toBe('/gl?q=X-1');
    expect(link('fa_create')).toBe('/fixed-assets?q=X-1');
    expect(link('kas_draft_posting')).toBe('/cash-book-drafts/id-1');
    expect(link('payreq_pay', null)).toBe('/payment-requests/id-1');
  });

  it('gives no link without a number, an id or a screen', () => {
    for (const [tool, number, id] of [['pay_cancel', null, 'x'], ['payreq_pay', 'PR-1', null], ['si_close_remainder', 'ARJ-1', 'x'], ['party_create', 'x', 'x'], ['payreqtype_create', 'x', 'x']] as const) {
      expect(link(tool, number, id), tool).toBeNull();
    }
  });

  it('only leads to screens that exist', () => {
    for (const tool of ['pay_record', 'je_create', 'do_create', 'si_create', 'sret_create', 'pi_create', 'pret_create', 'gr_create', 'quot_create', 'proforma_create', 'so_create', 'po_create', 'stf_create', 'opn_create', 'pg_create', 'fa_create']) {
      expect(getRoute(link(tool)!.split('?')[0]), tool).toBeDefined();
    }
  });
});
