/** Messages of refused GA input (14.65): they name the field and the limit, in both languages. */
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { GA_FIELD_LABELS, gaIssueMessage } from '../inputMessages';
import { translateMessage } from '../../../i18n/translateMessage';

const Schema = z.object({
  tahunProduksi: z.number().int().min(1900).max(2100).optional(),
  description: z.string().min(1).optional(),
  estimatedCost: z.number().nonnegative().optional(),
  liters: z.number().positive().optional(),
  jenisBBM: z.enum(['SOLAR']).optional(),
  items: z.array(z.object({ quantity: z.number() })).optional(),
  code: z.string().max(5, 'Kode maksimal 5 huruf.').optional(),
  name: z.string(),
});
const message = (body: Record<string, unknown>) => {
  const parsed = Schema.safeParse({ name: 'x', ...body });
  if (parsed.success) throw new Error('expected a refusal');
  return gaIssueMessage(parsed.error.issues[0]);
};

describe('gaIssueMessage', () => {
  it.each([
    [{ tahunProduksi: 3000 }, 'Kolom Tahun produksi maksimal 2100.', 'Production year can be at most 2100.'],
    [{ tahunProduksi: 12 }, 'Kolom Tahun produksi minimal 1900.', 'Production year must be at least 1900.'],
    [{ tahunProduksi: 2000.5 }, 'Kolom Tahun produksi harus bilangan bulat.', 'Production year must be a whole number.'],
    [{ description: '' }, 'Kolom Deskripsi wajib diisi.', 'Description is required.'],
    [{ name: undefined }, 'Kolom Nama wajib diisi.', 'Name is required.'],
    [{ estimatedCost: -1 }, 'Kolom Estimasi biaya tidak boleh negatif.', 'Estimated cost cannot be negative.'],
    [{ liters: 0 }, 'Kolom Liter BBM harus lebih dari 0.', 'Fuel liters must be greater than 0.'],
    [{ liters: 'a' }, 'Kolom Liter BBM harus berupa angka.', 'Fuel liters must be a number.'],
    [{ jenisBBM: 'X' }, 'Kolom Jenis BBM: pilihannya tidak dikenal.', 'Fuel type: unknown choice.'],
    [{ items: [{}] }, 'Kolom Jumlah wajib diisi.', 'Quantity is required.'],
  ])('%j', (body, id, en) => {
    expect(message(body)).toBe(id);
    expect(translateMessage(id, 'en')).toBe(en);
  });

  it('keeps a message the schema wrote itself', () => {
    expect(message({ code: '123456' })).toBe('Kode maksimal 5 huruf.');
  });

  it('every label has an English text', () => {
    const same = new Set(['Checklist', 'Cost center', 'Driver', 'Interval (km)', 'Item', 'Odometer', 'SKU', 'Status', 'Supplier', 'Volume']);
    const missing = GA_FIELD_LABELS.filter((l) => !same.has(l) && translateMessage(`Kolom ${l} wajib diisi.`, 'en') === `${l} is required.`);
    expect(missing).toEqual([]);
  });
});
