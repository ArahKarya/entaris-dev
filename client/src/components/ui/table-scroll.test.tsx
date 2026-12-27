import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import type { ColumnDef } from '@tanstack/react-table';
import { Markdown } from '@/components/aira/Markdown';
import { MonthAmounts } from '@/components/fixed-assets/DisposalPreviewPanel';
import { DataTable } from '@/components/shared/data-table';
import { ReportDataTable, ReportTable } from '@/components/report-kit';
import { Sheet, SheetBody, SheetContent, SheetTitle } from './sheet';
import { Table, TableBody, TableCell, TableRow } from './table';

// Findings 36 and 91: a table wider than its box says so, keeps its row menu in view, and scrolls from the keyboard.

interface Size { scrollWidth: number; clientWidth: number; scrollHeight: number; clientHeight: number }

/** jsdom has no layout: every element gets this size. */
function layout(size: Partial<Size>) {
  for (const [key, value] of Object.entries({ scrollWidth: 0, clientWidth: 0, scrollHeight: 0, clientHeight: 0, ...size }))
    vi.spyOn(Element.prototype, key as keyof Size, 'get').mockReturnValue(value);
}
const WIDE = { scrollWidth: 1312, clientWidth: 1110 };

interface Row { id: string; name: string }
const ROWS: Row[] = [{ id: '1', name: 'Budi' }];
const columns: ColumnDef<Row>[] = [
  { id: 'name', header: 'Nama', cell: ({ row }) => row.original.name },
  { id: 'actions', header: 'Aksi', cell: () => <button type="button">Menu</button> },
];
const cellOf = (el: HTMLElement) => el.closest('td, th')!;

beforeEach(() => vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} }));
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('wide DataTable', () => {
  it('keeps the action column at the right edge, header and rows', () => {
    layout(WIDE);
    render(<DataTable label="Pengguna" columns={columns} data={ROWS} />);
    for (const cell of [cellOf(screen.getByRole('button', { name: 'Menu' })), screen.getByRole('columnheader', { name: 'Aksi' })])
      expect(cell).toHaveClass('sm:sticky', 'sm:right-0');
    expect(cellOf(screen.getByText('Budi'))).not.toHaveClass('sm:sticky');
  });

  it('marks the edge behind which columns are hidden, and follows the scrolling', () => {
    layout(WIDE);
    render(<DataTable label="Pengguna" columns={columns} data={ROWS} />);
    const region = screen.getByRole('region', { name: 'Pengguna' });
    expect(region).toHaveAttribute('data-more', 'end');
    region.scrollLeft = 100;
    fireEvent.scroll(region);
    expect(region).toHaveAttribute('data-more', 'both');
    region.scrollLeft = 202;
    fireEvent.scroll(region);
    expect(region).toHaveAttribute('data-more', 'start');
  });

  it('marks nothing when every column fits', () => {
    layout({ scrollWidth: 1110, clientWidth: 1110 });
    render(<DataTable label="Pengguna" columns={columns} data={ROWS} />);
    expect(screen.getByRole('region', { name: 'Pengguna' })).not.toHaveAttribute('data-more');
  });
});

describe('printing', () => {
  it('leaves out the shadows and the sticky column: on paper the whole table shows', () => {
    layout(WIDE);
    render(
      <>
        <DataTable label="Pengguna" columns={columns} data={ROWS} />
        <ReportDataTable caption="Modal" columns={[{ key: 'a', header: 'A', render: () => '1' }]} rows={ROWS} getRowKey={(r) => r.id} />
      </>,
    );
    for (const name of ['Pengguna', 'Modal']) {
      const region = screen.getByRole('region', { name });
      region.scrollLeft = 100;
      fireEvent.scroll(region);
      const shadows = region.parentElement!.querySelectorAll(':scope > span[aria-hidden]');
      expect(shadows).toHaveLength(2);
      for (const shadow of shadows) expect(shadow).toHaveClass('print:hidden');
    }
    for (const cell of [cellOf(screen.getByRole('button', { name: 'Menu' })), screen.getByRole('columnheader', { name: 'Aksi' })])
      expect(cell).toHaveClass('print:static', 'print:before:hidden');
  });
});

describe('DataTable on a laptop (36)', () => {
  it('lets a long column name wrap, and can keep a column for wide screens only', () => {
    const [name, actions] = columns;
    render(<DataTable label="Rekonsiliasi" columns={[{ ...name, meta: { align: 'right' } }, { id: 'extra', header: 'Telegram', cell: () => 'x', meta: { hideBelow: '2xl' } }, actions]} data={ROWS} />);
    expect(screen.getByRole('columnheader', { name: 'Nama' })).toHaveClass('sm:whitespace-normal');
    expect(cellOf(screen.getByText('x'))).toHaveClass('hidden', '2xl:table-cell');
  });
});

describe('DataTable on a phone', () => {
  it('lets the text column shrink, so amounts and the row menu stay in view (37)', () => {
    const [name, actions] = columns;
    render(<DataTable label="Pengguna" columns={[{ ...name, meta: { phoneFill: true } }, actions]} data={ROWS} />);
    expect(cellOf(screen.getByText('Budi'))).toHaveClass('max-sm:w-full', 'max-sm:max-w-0');
    expect(cellOf(screen.getByRole('button', { name: 'Menu' }))).not.toHaveClass('max-sm:w-full');
  });
});

describe('wide report tables', () => {
  it('mark the hidden columns too', () => {
    layout(WIDE);
    render(
      <>
        <ReportTable caption="Neraca" columns={[{ key: 'a', label: 'A' }]} rows={[{ key: 'r', label: 'Kas', values: [1] }]} />
        <ReportDataTable caption="Modal" columns={[{ key: 'a', header: 'A', render: () => '1' }]} rows={ROWS} getRowKey={(r) => r.id} />
      </>,
    );
    for (const name of ['Neraca', 'Modal']) expect(screen.getByRole('region', { name })).toHaveAttribute('data-more', 'end');
  });

  it('dense leaves the currency to the header', () => {
    render(<ReportTable dense caption="Neraca" columns={[{ key: 'a', label: 'Debit (Rp)' }]} rows={[{ key: 'r', label: 'Kas', values: [-1500000] }]} />);
    expect(screen.getByRole('cell')).toHaveTextContent(/^\(1\.500\.000\)$/);
  });
});

describe('plain Table', () => {
  const table = (label?: string) => (
    <Table aria-label={label}>
      <TableBody><TableRow><TableCell>isi</TableCell></TableRow></TableBody>
    </Table>
  );

  it('can be reached by keyboard, with a name, when it scrolls', () => {
    layout(WIDE);
    render(table('Piutang jatuh tempo'));
    expect(screen.getByRole('region', { name: 'Piutang jatuh tempo' })).toHaveAttribute('tabindex', '0');
  });

  it('is no extra Tab stop when it fits', () => {
    layout({ scrollWidth: 300, clientWidth: 300 });
    render(table('Piutang jatuh tempo'));
    expect(screen.queryByRole('region')).not.toBeInTheDocument();
  });
});

describe('SheetBody', () => {
  const sheet = (body: React.ReactNode) => (
    <Sheet open>
      <SheetContent aria-describedby={undefined}><SheetTitle>WO-1</SheetTitle><SheetBody data-testid="body">{body}</SheetBody></SheetContent>
    </Sheet>
  );

  it('can be reached by keyboard when it scrolls and holds nothing to focus', () => {
    layout({ scrollHeight: 1200, clientHeight: 700 });
    render(sheet(<p>Rincian</p>));
    expect(screen.getByTestId('body')).toHaveAttribute('tabindex', '0');
    expect(screen.getByTestId('body')).toHaveAccessibleName('Isi panel, bisa digulir');
  });

  it('adds no Tab stop when its content can be focused, or when it fits', () => {
    layout({ scrollHeight: 1200, clientHeight: 700 });
    const { unmount } = render(sheet(<button type="button">Ubah</button>));
    expect(screen.getByTestId('body')).not.toHaveAttribute('tabindex');
    unmount();
    vi.restoreAllMocks();
    render(sheet(<p>Rincian</p>));
    expect(screen.getByTestId('body')).not.toHaveAttribute('tabindex');
  });
});

describe('lists and code that scroll on their own', () => {
  const months = [{ entryId: 'e1', periodDate: '2026-01-31', amount: 1000 }];

  it('a long list is a named Tab stop only while it scrolls', () => {
    layout({ scrollHeight: 600, clientHeight: 160 });
    const { unmount } = render(<MonthAmounts label="Penyusutan ikut diposting" months={months} />);
    expect(screen.getByRole('region', { name: 'Penyusutan ikut diposting' })).toHaveAttribute('tabindex', '0');
    unmount();
    vi.restoreAllMocks();
    render(<MonthAmounts label="Penyusutan ikut diposting" months={months} />);
    expect(screen.queryByRole('region')).not.toBeInTheDocument();
    expect(screen.getByRole('list', { name: 'Penyusutan ikut diposting' })).toBeInTheDocument();
  });

  it('wide tables and code in an AIRA answer can be scrolled with the keyboard', () => {
    layout(WIDE);
    render(<Markdown text={'| A | B |\n| --- | --- |\n| 1 | 2 |\n\n```\nkode\n```'} />);
    const regions = screen.getAllByRole('region');
    expect(regions).toHaveLength(2);
    for (const r of regions) expect(r).toHaveAttribute('tabindex', '0');
  });
});
