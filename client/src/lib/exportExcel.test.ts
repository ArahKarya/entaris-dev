import { beforeEach, describe, expect, it, vi } from 'vitest';

const { get } = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock('./api', () => ({ default: { get, post: vi.fn() } }));

import { downloadExcel } from './exportExcel';

beforeEach(() => {
  get.mockReset();
  window.URL.createObjectURL = vi.fn(() => 'blob:x');
  window.URL.revokeObjectURL = vi.fn();
});

describe('downloadExcel', () => {
  it('asks the server once for the whole list and saves the file under the given name', async () => {
    get.mockResolvedValue({ data: new Blob(['x']) });
    const names: string[] = [];
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function click(this: HTMLAnchorElement) { names.push(this.download); });
    await downloadExcel('/parties/export', { type: 'Supplier', sort: 'name' }, 'mitra');
    expect(get.mock.calls).toEqual([['/parties/export', { params: { type: 'Supplier', sort: 'name' }, responseType: 'blob' }]]);
    expect(names).toEqual(['mitra.xlsx']);
    click.mockRestore();
  });

  it('rejects when the server refuses, so the page can say so', async () => {
    get.mockRejectedValue(new Error('403'));
    await expect(downloadExcel('/x', {}, 'x')).rejects.toThrow('403');
    expect(window.URL.createObjectURL).not.toHaveBeenCalled();
  });
});
