// @vitest-environment node
import { afterAll, beforeAll, expect, it } from 'vitest';
import { renderToBuffer } from '@react-pdf/renderer';
import i18n from '@/i18n';
import { DisposalReportPDF } from './DisposalReportPDF';
import type { DisposalReport } from '@/components/fixed-assets/disposalReport';

const row = {
  assetId: '1', assetNumber: 'FA-1', name: 'Mesin giling', category: 'Mesin', kind: 'SALE' as const, disposalDate: '2405-06-10', journalDate: '2405-06-10',
  entryNumber: 'JV-1', buyerName: 'PT Pembeli', disposalProof: 'INV-77', cost: 100, accumulated: 60, bookValue: 40, proceeds: 45, gainLoss: 5,
};
const report: DisposalReport = {
  startDate: '2405-01-01', endDate: '2405-12-31', account: { id: 'a', accountNumber: '8.6', name: 'Laba Rugi Pelepasan' },
  rows: [row], totals: { count: 1, cost: 100, accumulated: 60, bookValue: 40, proceeds: 45, gain: 5, loss: 0, net: 5 },
  elsewhere: [{ ...row, assetId: '2' }], unjournaled: [{ ...row, assetId: '3', disposalDate: null }],
  reconciliation: { movement: 7, disposalsNet: 5, difference: 2, otherEntries: [{ journalEntryId: null, entryNumber: null, date: null, narration: null, amount: 2 }] },
};

beforeAll(() => i18n.loadNamespaces(['pdf', 'assetTax', 'finance']));
afterAll(() => i18n.changeLanguage('id'));

it.each(['id', 'en'])('renders every section in %s', async (lang) => {
  await i18n.changeLanguage(lang);
  const pdf = await renderToBuffer(<DisposalReportPDF company={{ name: 'PT Contoh' }} period="2405" report={report} />);
  expect(pdf.subarray(0, 5).toString()).toBe('%PDF-');
}, 60_000);
