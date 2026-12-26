import { beforeEach, describe, expect, it } from 'vitest';
import i18n from '@/i18n';
import { categoryDisplayName, categoryGroupLabel, groupByCategory, sortCategories } from './stockCategories';

describe('stock categories (88)', () => {
  beforeEach(() => i18n.changeLanguage('id'));

  it('trading goods, packaging and a category of the company itself keep their own name', () => {
    expect(['Barang Dagang', 'Kemasan', 'Suku Cadang'].map(categoryGroupLabel)).toEqual(['Barang Dagang', 'Kemasan', 'Suku Cadang']);
  });

  it('only an item without a category is "Lainnya"', () => {
    expect([null, undefined, '  ', 'Lainnya'].map(categoryGroupLabel)).toEqual(['Lainnya', 'Lainnya', 'Lainnya', 'Lainnya']);
  });

  it('spelling with other capitals is the same category', () => {
    expect(categoryGroupLabel('produk samping ')).toBe('Produk Samping');
  });

  it('known categories first, then the others by name, then "Lainnya"', () => {
    expect(sortCategories(['Lainnya', 'Suku Cadang', 'Kemasan', 'Alat', 'Bahan Baku'])).toEqual(['Bahan Baku', 'Kemasan', 'Alat', 'Suku Cadang', 'Lainnya']);
    expect(groupByCategory([{ c: null }, { c: 'Alat' }, { c: 'Bahan Baku' }], (r) => r.c).map((g) => g.label)).toEqual(['Bahan Baku', 'Alat', 'Lainnya']);
  });

  it('known names follow the language of the user, others are shown as typed', async () => {
    await i18n.changeLanguage('en');
    expect(['Barang Dagang', 'Kemasan', 'Produk Jadi', 'Lainnya', 'Suku Cadang'].map(categoryDisplayName)).toEqual(['Trading goods', 'Packaging', 'Finished goods', 'Other', 'Suku Cadang']);
  });
});
