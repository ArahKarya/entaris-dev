import { afterEach, describe, expect, it } from 'vitest';
import { listTools } from '../../ai/registry';
import { TOOLSETS } from '../../ai/types';
import { docForTool, docForToolset, openToolsets, resetCatalogCache, withoutTools } from '../catalogDocs';
import { changedListView, shownTools } from '../listView';

const names = (toolset: string) => listTools().filter((t) => t.toolset === toolset).map((t) => t.name);
const mentions = (text: string | null, hidden: ReadonlySet<string>) => (text ?? '').match(/\w+/g)?.filter((w) => hidden.has(w)) ?? [];

describe('list view', () => {
  it('shows everything unless the token or the request asks for less', () => {
    expect(shownTools({ listView: 'penuh', listToolsets: [] }, false)).toEqual({ view: 'penuh' });
    expect(shownTools({ listView: 'lain', listToolsets: ['laporan'] }, false)).toEqual({ view: 'penuh' });
    expect(shownTools({ listView: 'toolset', listToolsets: ['laporan'] }, false)).toEqual({ view: 'toolset', toolsets: ['laporan'] });
    for (const listView of ['penuh', 'ringkas', 'toolset']) expect(shownTools({ listView, listToolsets: ['laporan'] }, true)).toEqual({ view: 'ringkas' });
  });

  it('changes only when asked, and never to a view without toolsets', () => {
    const before = { listView: 'toolset', listToolsets: ['laporan'] };
    expect(changedListView(before, {})).toBeUndefined();
    expect(changedListView(null, {})).toBeUndefined();
    expect(changedListView(before, { listToolsets: ['penjualan'] })).toEqual({ listView: 'toolset', listToolsets: ['penjualan'] });
    expect(changedListView(before, { listView: 'ringkas' })).toEqual({ listView: 'ringkas', listToolsets: [] });
    expect(() => changedListView(before, { listToolsets: [] })).toThrow(/minimal satu toolset/);
    expect(() => changedListView(null, { listView: 'toolset' })).toThrow(/minimal satu toolset/);
  });
});

describe('documentation without hidden tools', () => {
  afterEach(() => { delete process.env.AI_CATALOG_PATH; resetCatalogCache(); });

  it('drops rows and bullets about them and keeps sentences that only mention them', () => {
    const text = [
      '| `do_create`, `so_generate_do` | Keluar |', '| `do_create`, `si_create` | Masuk |', '- `do_create` memotong stok.', '- `do_create` → `do_cancel` membatalkan.',
      '- **SJ**: dibuat (`do_create`) lalu ditagih.', '1. `do_create` dulu.', 'Lihat [`do_create`](penjualan.md#do_create) dan do_create_lain.',
    ].join('\n');
    expect(withoutTools(text, new Set(['do_create', 'so_generate_do'])).split('\n')).toEqual([
      '| (tool tidak tersedia), `si_create` | Masuk |', '- (tool tidak tersedia) → `do_cancel` membatalkan.',
      '- **SJ**: dibuat ((tool tidak tersedia)) lalu ditagih.', '1. (tool tidak tersedia) dulu.', 'Lihat (tool tidak tersedia) dan do_create_lain.',
    ]);
    expect(withoutTools(text, new Set())).toBe(text);
  });

  it.each([['catalog.json', undefined], ['the registry only', '/tidak/ada/catalog.json']])('no guide or tool page names a hidden tool (%s)', (_label, path) => {
    if (path) process.env.AI_CATALOG_PATH = path;
    resetCatalogCache();
    // Every third tool, and one toolset as a whole.
    const hidden = new Set([...listTools().map((t) => t.name).filter((_n, i) => i % 3 === 0), ...names('kas-bank')]);
    expect(openToolsets(hidden)).toEqual(TOOLSETS.filter((t) => t !== 'kas-bank'));
    expect(docForToolset('kas-bank', hidden)).toBeNull();
    for (const id of openToolsets(hidden)) expect(mentions(docForToolset(id, hidden), hidden), id).toEqual([]);
    const pages = listTools().filter((t) => !hidden.has(t.name)).filter((t) => mentions(docForTool(t.name, hidden), hidden).length > 0);
    expect(pages.map((t) => t.name)).toEqual([]);
    for (const id of TOOLSETS) expect(docForToolset(id), id).toBeTruthy();
  });
});
