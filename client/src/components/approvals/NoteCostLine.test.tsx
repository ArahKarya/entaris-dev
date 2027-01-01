import { afterEach, describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import i18n from '@/i18n';
import { NoteCostLine } from './NoteCostLine';
import { approverName } from './approverName';

afterEach(() => { void i18n.changeLanguage('id'); });

describe('a free-goods Surat Jalan on Approvals (screen check M4)', () => {
  it('names its type and cost account in both languages', async () => {
    const noteCost = { noteType: 'SAMPLE' as const, account: { accountNumber: '6.42', name: 'Sampel dan Promosi' } };
    const { unmount } = render(<NoteCostLine noteCost={noteCost} />);
    expect(screen.getByText('Jenis Sampel, tidak ditagih. Biayanya ke akun 6.42 Sampel dan Promosi.')).toBeInTheDocument();
    unmount();
    await i18n.changeLanguage('en');
    render(<NoteCostLine noteCost={{ noteType: 'DONATION', account: null }} />);
    expect(screen.getByText('Type Donation, not billed. Its cost account is not mapped in System Accounts yet.')).toBeInTheDocument();
  });

  it('the requester is told who decides: the role of the rule, else whoever may approve', () => {
    expect(approverName({ request: { requiredRole: 'Direktur' } })).toBe('peran Direktur');
    expect(approverName({ request: { requiredRole: null } })).toBe('pemegang hak persetujuan');
    expect(approverName(undefined)).toBe('pemegang hak persetujuan');
  });
});
