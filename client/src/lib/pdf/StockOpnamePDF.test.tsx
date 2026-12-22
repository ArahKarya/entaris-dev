import { describe, expect, it } from 'vitest';
import type { ReactElement, ReactNode } from 'react';
import StockOpnamePDF from './StockOpnamePDF';
import '@/i18n';
import { pdfRp, pdfT } from './pdfFormat';

const company = { name: 'PT Contoh Pangan', address: 'Indramayu', logoUrl: null };
// Surplus 1 jt, deficit 3 jt (E3-R14 acceptance).
const items = [
  { code: 'A', name: 'Gabah', unit: 'Kg', systemStock: 1000, actualStock: 1100, difference: 100, unitCost: 10000, totalValue: 1000000 },
  { code: 'B', name: 'Bekatul', unit: 'Kg', systemStock: 1000, actualStock: 750, difference: -250, unitCost: 12000, totalValue: 3000000 },
];
const base = { opnameNumber: 'SO-1', date: '2420-03-31', status: 'Submitted', items, company };

type Props = Parameters<typeof StockOpnamePDF>[0];

/** Every string rendered under the root (function components are not rendered; enough for the summary boxes). */
function texts(node: ReactNode, out: string[] = []): string[] {
  if (typeof node === 'string' || typeof node === 'number') out.push(String(node));
  else if (Array.isArray(node)) node.forEach((n) => texts(n, out));
  else if (node && typeof node === 'object' && 'props' in node) texts((node as ReactElement<{ children?: ReactNode }>).props.children, out);
  return out;
}

const render = (props: Props) => texts((StockOpnamePDF as unknown as (p: Props) => ReactElement)(props));

describe('StockOpnamePDF summary (E3-R14)', () => {
  it('surplus 1 jt and deficit 3 jt: net −2 jt, no revaluation box', () => {
    const out = render(base);
    expect(out).toContain(pdfRp(1000000));
    expect(out).toContain(pdfRp(3000000));
    expect(out.join('')).toContain(`-${pdfRp(2000000)}`);
    expect(out).not.toContain(pdfT()('stockOpname.revaluation'));
  });

  it('a count revaluation of 250 rb is shown and is part of the net', () => {
    const out = render({ ...base, revaluation: 250000 });
    expect(out).toContain(pdfT()('stockOpname.revaluation'));
    expect(out).toContain(pdfRp(250000));
    expect(out.join('')).toContain(`-${pdfRp(1750000)}`);
  });
});
