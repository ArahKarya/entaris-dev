import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import i18n from '@/i18n';
import { LoadError } from './load-error';

const answered = (status: number, error?: string) => ({ response: { status, data: { error } } });

describe('LoadError', () => {
  afterEach(() => i18n.changeLanguage('id'));

  it('says that loading failed and tries again', () => {
    const onRetry = vi.fn();
    render(<LoadError error={answered(500, 'Internal server error')} onRetry={onRetry} notFound={{ title: 'Dokumen tidak ditemukan' }} />);
    expect(screen.getByRole('alert')).toHaveTextContent('Data gagal dimuat');
    expect(screen.getByRole('alert')).not.toHaveTextContent('tidak ditemukan');
    fireEvent.click(screen.getByRole('button', { name: 'Coba lagi' }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it('says not found only when the server answered so, and then does not offer another try', () => {
    render(<LoadError error={answered(404)} onRetry={() => {}} notFound={{ title: 'Dokumen tidak ditemukan' }} action={<button>Kembali</button>} />);
    expect(screen.getByText('Dokumen tidak ditemukan')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Coba lagi' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Kembali' })).toBeInTheDocument();
  });

  it('names a refusal with the reason of the server', () => {
    render(<LoadError error={answered(403, 'Role Anda tidak boleh membuka ini.')} onRetry={() => {}} />);
    expect(screen.getByRole('alert')).toHaveTextContent('Role Anda tidak boleh membuka ini.');
    expect(screen.queryByRole('button', { name: 'Coba lagi' })).toBeNull();
  });

  it('is in English too', async () => {
    await i18n.changeLanguage('en');
    render(<LoadError onRetry={() => {}} />);
    expect(screen.getByRole('alert')).toHaveTextContent('Could not load the data');
    expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument();
  });
});
