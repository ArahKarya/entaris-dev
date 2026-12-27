import { afterEach, describe, it, expect } from 'vitest';
import i18n from '@/i18n';
import { agentText } from './ai-request-summary';
import { formatComparisonValue } from './comparison';
import { isEditApprovalType } from './approval-utils';

afterEach(async () => { await i18n.changeLanguage('id'); });

describe('formatComparisonValue', () => {
  it('formats by kind and shows a dash for empty', () => {
    expect(formatComparisonValue(null, 'number')).toBe('—');
    expect(formatComparisonValue(1234.5, 'number')).toBe('1.234,5');
    expect(formatComparisonValue(60, 'percent')).toBe('60%');
    expect(formatComparisonValue(10500, 'currency')).toContain('10.500');
    expect(formatComparisonValue('2026-10-01', 'text')).toBe('2026-10-01');
  });
  it('writes a day out in the language of the screen (46)', async () => {
    expect(formatComparisonValue('2026-12-21', 'date')).toBe('21 Des 2026');
    expect(formatComparisonValue('hari ini saat disetujui', 'date')).toBe('hari ini saat disetujui');
    expect(formatComparisonValue('', 'date')).toBe('—');
    await i18n.changeLanguage('en');
    expect(formatComparisonValue('2026-12-21', 'date')).toBe('Dec 21, 2026');
  });
  it('counts the arguments that are not shown in the language of the screen (46)', async () => {
    const rest = { kolom: 'argumen lain', isi: '3 lagi' };
    expect(agentText(rest)).toBe('3 lagi');
    await i18n.changeLanguage('en');
    expect(agentText(rest)).toBe('3 more');
    expect(agentText({ kolom: 'notes', isi: '3 lagi' })).toBe('3 lagi');
  });
  it('recognises edit approval types only', () => {
    expect(isEditApprovalType('ProductionRunEdit')).toBe(true);
    expect(isEditApprovalType('PurchaseInvoiceRevisePrice')).toBe(true);
    expect(isEditApprovalType('ProductionRun')).toBe(false);
  });
});
