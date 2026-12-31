/** Every request fails (or answers "not found"): no screen may say that there is nothing, that the value is zero, or load forever. */
import type { ComponentType, ReactElement } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { TooltipProvider } from '@/components/ui/tooltip';
import { ThemeProvider } from '@/contexts/ThemeContext';

const { get } = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock('@/lib/api', () => ({ default: { get, post: vi.fn(), put: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
vi.mock('@/lib/permissions', () => ({
  can: () => true, cap: () => true, canImport: () => true, isSuperAdmin: () => true, getStoredUser: () => ({ id: 'u1', username: 'uji', role: 'Admin' }),
}));

const failWith = (status: number) => get.mockImplementation(() => Promise.reject({ response: { status, data: { error: 'Uji' } } }));
const WAIT = { timeout: 10_000 };

beforeAll(() => {
  Element.prototype.scrollIntoView = vi.fn();
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  window.matchMedia = ((q: string) => ({ matches: false, media: q, addEventListener: () => {}, removeEventListener: () => {} })) as unknown as typeof window.matchMedia;
});
beforeEach(() => { get.mockReset(); failWith(500); });

function show(ui: ReactElement, url = '/', path = '*') {
  return render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <ThemeProvider>
        <TooltipProvider>
          <MemoryRouter initialEntries={[url]}><Routes><Route path={path} element={ui} /></Routes></MemoryRouter>
        </TooltipProvider>
      </ThemeProvider>
    </QueryClientProvider>,
  );
}

type Loader = () => Promise<ComponentType>;
const named = <M,>(load: () => Promise<M>, key: keyof M): Loader => async () => (await load())[key] as unknown as ComponentType;
type Screen = [name: string, load: Loader, url?: string, path?: string];

const LISTS: Screen[] = [
  ['Persetujuan', named(() => import('@/components/ApprovalPanel'), 'default')],
  ['Pengajuan, persetujuan', named(() => import('./PaymentRequests'), 'PaymentRequests'), '/payment-requests?tab=approvals'],
  ['Pengajuan, siap dibayar', named(() => import('./PaymentRequests'), 'PaymentRequests'), '/payment-requests?tab=payable'],
  ['Pajak', named(() => import('./settings/TaxConfigTab'), 'TaxConfigTab')],
  ['Tahun buku', named(() => import('./settings/FiscalYearsTab'), 'FiscalYearsTab')],
  ['Jenis pengajuan', named(() => import('./settings/PaymentRequestTypesTab'), 'PaymentRequestTypesTab')],
  ['Cadangan', named(() => import('./settings/BackupTab'), 'BackupTab')],
  ['Role', named(() => import('./settings/RolePermissionsTab'), 'RolePermissionsTab')],
  ['Notifikasi', named(() => import('./settings/NotificationsTab'), 'NotificationsTab')],
  ['Profil perusahaan', named(() => import('./settings/CompanySettingsTab'), 'CompanySettingsTab')],
  ['CRM', named(() => import('./settings/CrmTab'), 'CrmTab')],
];

describe('a failed load is not "there is nothing"', { timeout: 30_000 }, () => {
  it.each(LISTS)('%s', async (_name, load, url, path) => {
    const Screen = await load();
    show(<Screen />, url, path);
    expect((await screen.findAllByText(/gagal dimuat/i, {}, WAIT)).length).toBeGreaterThan(0);
    expect(screen.queryByText(/^(Tidak ada|Belum ada)/)).toBeNull();
    const before = get.mock.calls.length;
    fireEvent.click(screen.getAllByRole('button', { name: 'Coba lagi' })[0]);
    await waitFor(() => expect(get.mock.calls.length).toBeGreaterThan(before));
  });

  it.each([
    ['Notifikasi', named(() => import('./settings/NotificationsTab'), 'NotificationsTab')],
    ['Profil perusahaan', named(() => import('./settings/CompanySettingsTab'), 'CompanySettingsTab')],
  ] as Screen[])('%s: the defaults cannot be saved over the real settings', async (_name, load) => {
    const Screen = await load();
    show(<Screen />);
    await screen.findAllByText(/gagal dimuat/i, {}, WAIT);
    expect(screen.queryByRole('button', { name: /^Simpan/ })).toBeNull();
    expect(screen.queryByRole('switch')).toBeNull();
  });
});

describe('attachments that failed to load', () => {
  const open = async () => {
    const { default: AttachmentPreview } = await import('@/components/AttachmentPreview');
    return show(<AttachmentPreview referenceType="payment" referenceId="p1" />);
  };
  it('are not passed over in silence', async () => {
    await open();
    expect(await screen.findByRole('alert')).toHaveTextContent('Lampiran gagal dimuat');
    expect(screen.getByRole('button', { name: 'Coba lagi' })).toBeInTheDocument();
  });
  it('stay out of view for someone without access', async () => {
    failWith(403);
    const { container } = await open();
    await waitFor(() => expect(container.textContent).toBe(''), WAIT);
  });
});

describe('records of an asset or a customer that failed to load', { timeout: 30_000 }, () => {
  it.each([
    ['Dokumen aset', () => import('./ga/assets/AssetDocumentsDrawer'), 'AssetDocumentsDrawer', { assetId: 'a1', assetCode: 'A-1', assetName: 'Truk', onClose: () => {} }],
    ['Aktivitas customer', () => import('@/components/crm/ActivityTimeline'), 'ActivityTimeline', { partyId: 'p1' }],
    ['Foto aset', () => import('@/components/AssetPhotoSection'), 'AssetPhotoSection', { assetId: 'a1', canEdit: true }],
  ] as Drawer[])('%s: not shown as nothing there', async (_name, load, key, props) => {
    const Screen = ((await load()) as Record<string, unknown>)[key] as ComponentType<Record<string, unknown>>;
    show(<Screen {...props} />);
    expect((await screen.findAllByText(/gagal dimuat/i, {}, WAIT)).length).toBeGreaterThan(0);
    expect(screen.queryByText(/(tidak ada|belum ada|pertama)/i)).toBeNull();
    const before = get.mock.calls.length;
    fireEvent.click(screen.getByRole('button', { name: 'Coba lagi' }));
    await waitFor(() => expect(get.mock.calls.length).toBeGreaterThan(before));
  });
});

describe('a batch list that failed to load', () => {
  it('does not say that there is no batch, and can be tried again', async () => {
    const { BatchSelect } = await import('@/components/overlays/BatchSelect');
    show(<BatchSelect itemId="i1" warehouseId="w1" value="" onChange={() => {}} label="Batch" />);
    expect(await screen.findByRole('alert')).toHaveTextContent('Batch gagal dimuat');
    expect(screen.queryByText(/Tidak ada batch/)).toBeNull();
    const before = get.mock.calls.length;
    fireEvent.click(screen.getByRole('button', { name: 'Coba lagi' }));
    await waitFor(() => expect(get.mock.calls.length).toBeGreaterThan(before));
  });
});

const page = (load: () => Promise<{ default: unknown }>): Loader => named(load, 'default');
const FIGURES: Screen[] = [
  ['Laba Rugi', page(() => import('./reports/ProfitLoss'))],
  ['Arus Kas', page(() => import('./reports/CashFlow'))],
  ['Umur piutang', page(() => import('./reports/AgingAnalysis'))],
  ['Pajak', page(() => import('./reports/TaxReport'))],
  ['Pelepasan aset', page(() => import('./reports/AssetDisposals'))],
  ['Persediaan vs Buku Besar', page(() => import('./reports/InventoryVsLedger'))],
  ['HPP', page(() => import('./reports/HppReport'))],
  ['Profit per SKU', page(() => import('./reports/ProfitabilityPerSku'))],
  ['Jadwal hutang', page(() => import('./reports/PayableSchedule'))],
  ['Jadwal piutang', page(() => import('./reports/ReceivableSchedule'))],
  ['PO outstanding', page(() => import('./reports/PoOutstanding'))],
  ['Biaya produksi', page(() => import('./reports/ProductionCostSummary'))],
  ['Neraca', page(() => import('./reports/BalanceSheet'))],
  ['OEE', page(() => import('./reports/OeeReport'))],
  ['Aset & Pemeliharaan', named(() => import('./ga/GaDashboardPage'), 'GaDashboardPage')],
  ['Perawatan, jadwal', named(() => import('./ga/GaMaintenancePage'), 'GaMaintenancePage'), '/ga/maintenance?tab=schedules'],
  ['Perawatan, permintaan', named(() => import('./ga/GaMaintenancePage'), 'GaMaintenancePage'), '/ga/maintenance?tab=requests'],
  ['Perawatan, work order', named(() => import('./ga/GaMaintenancePage'), 'GaMaintenancePage'), '/ga/maintenance'],
  ['Permintaan barang', named(() => import('./ga/GaMaterialRequestPage'), 'GaMaterialRequestPage')],
  ['Dokumen aset', named(() => import('./ga/GaDocumentsPage'), 'GaDocumentsPage')],
  ['Laporan armada', named(() => import('./ga/GaFleetReportPage'), 'GaFleetReportPage')],
  ['Draft buku kas', named(() => import('./CashBookDrafts'), 'CashBookDrafts')],
  ['Audit trail', named(() => import('./AuditTrail'), 'AuditTrail')],
  ['Uang muka Supplier', named(() => import('./VendorDeposits'), 'VendorDeposits')],
  ['Jaminan proyek', named(() => import('./ProjectGuarantees'), 'ProjectGuarantees')],
  ['Aset tetap', page(() => import('./FixedAssetsPage'))],
];

/** The big figure of every StatCard on the screen. */
const figures = (root: HTMLElement) => [...root.querySelectorAll('p.font-heading.num')].map((p) => p.textContent ?? '');
const ZERO = /^\(?(Rp\s*)?0([.,]0+)?(\s*(%|Kg|run|menit|jam|m)?)?\)?$/i;

describe('a failed load is not zero', { timeout: 30_000 }, () => {
  it.each(FIGURES)('%s', async (_name, load, url, path) => {
    const Screen = await load();
    const { container } = show(<Screen />, url, path);
    expect((await screen.findAllByText(/gagal dimuat/i, {}, WAIT)).length).toBeGreaterThan(0);
    await waitFor(() => expect(container.querySelector('p.font-heading.num, [role="alert"]')).not.toBeNull());
    await waitFor(() => expect(container.querySelector('.animate-pulse')).toBeNull(), WAIT);
    expect(figures(container).filter((text) => ZERO.test(text.trim()))).toEqual([]);
    expect(screen.queryByText(/kondisi baik/)).toBeNull();
    expect(screen.getAllByRole('button', { name: 'Coba lagi' }).length).toBeGreaterThan(0);
  });
});

type Drawer = [name: string, load: () => Promise<{ default: unknown } | Record<string, unknown>>, key: string, props: Record<string, unknown>];
const DRAWERS: Drawer[] = [
  ['Surat Jalan', () => import('@/components/DeliveryOrderDetailDrawer'), 'default', { doId: 'x' }],
  ['STT', () => import('@/components/GoodsReceiptDetailDrawer'), 'default', { sttId: 'x' }],
  ['Invoice Penjualan', () => import('@/components/InvoiceDetailDrawer'), 'default', { type: 'sales', invoiceId: 'x' }],
  ['Invoice Pembelian', () => import('@/components/InvoiceDetailDrawer'), 'default', { type: 'purchase', invoiceId: 'x' }],
  ['Jurnal', () => import('@/components/JournalDetailDrawer'), 'default', { journalEntryId: 'x' }],
  ['Produksi', () => import('@/components/ProductionDetailDrawer'), 'default', { runId: 'x' }],
  ['Proforma', () => import('@/components/ProformaDetailDrawer'), 'default', { proformaId: 'x' }],
  ['PO', () => import('@/components/PurchaseOrderDetailDrawer'), 'default', { poId: 'x' }],
  ['Penawaran', () => import('@/components/QuotationDetailDrawer'), 'default', { quotationId: 'x' }],
  ['SO', () => import('@/components/SalesOrderDetailDrawer'), 'default', { soId: 'x' }],
  ['Permintaan masuk', () => import('@/components/InquiryDetailDrawer'), 'default', { inquiryId: 'x' }],
  ['Opname', () => import('@/components/stock-opname/StockOpnameDetailView'), 'StockOpnameDetailView', { id: 'x' }],
  ['Transfer', () => import('@/components/WarehouseTransferDrawer'), 'default', { transferId: 'x' }],
  ['Surat jalan sementara', () => import('@/components/TemporaryDeliveryNoteDrawer'), 'default', { noteId: 'x' }],
  ['Pembayaran', () => import('@/components/PaymentDetailDrawer'), 'default', { paymentId: 'x' }],
  ['Retur penjualan', () => import('@/components/sales-return/SalesReturnDetailDrawer'), 'SalesReturnDetailDrawer', { returnId: 'x' }],
  ['Retur pembelian', () => import('@/components/purchase/PurchaseReturnDetailDrawer'), 'PurchaseReturnDetailDrawer', { returnId: 'x' }],
  ['Pengajuan', () => import('./PaymentRequestDetail'), 'PaymentRequestDetailPage', {}],
  ['Draft buku kas', () => import('./CashBookDraftReview'), 'CashBookDraftReview', {}],
  ['Kendaraan', () => import('./ga/GaVehiclePage'), 'GaVehiclePage', {}],
  ['Work order', () => import('@/components/ga/maintenance/WorkOrderDetailSheet'), 'WorkOrderDetailSheet', { id: 'x' }],
  ['Detail permintaan barang', () => import('./ga/materialRequest/MrDetailDrawer'), 'MrDetailDrawer', { id: 'x' }],
];
const openDrawer = async ([name, load, key, props]: Drawer) => {
  const Screen = ((await load()) as Record<string, unknown>)[key] as ComponentType<Record<string, unknown>>;
  show(<Screen {...props} onClose={() => {}} />, name === 'Kendaraan' ? '/ga/vehicle?vehicle=x' : '/x', name === 'Kendaraan' ? '*' : '/:id');
};

describe('a document that could not be read is not "not found"', { timeout: 30_000 }, () => {
  it.each(DRAWERS)('%s, server failed', async (...drawer) => {
    await openDrawer(drawer);
    expect((await screen.findAllByText(/gagal dimuat/i, {}, WAIT)).length).toBeGreaterThan(0);
    expect(screen.queryByText(/tidak ditemukan/i)).toBeNull();
    expect(screen.queryByText(/^Memuat/)).toBeNull();
    const before = get.mock.calls.length;
    fireEvent.click(screen.getAllByRole('button', { name: 'Coba lagi' })[0]);
    await waitFor(() => expect(get.mock.calls.length).toBeGreaterThan(before));
  });

  it.each(DRAWERS)('%s, server says not found', async (...drawer) => {
    failWith(404);
    await openDrawer(drawer);
    expect((await screen.findAllByText(/tidak ditemukan/i, {}, WAIT)).length).toBeGreaterThan(0);
    cleanup();
  });
});

describe('a panel that opens with the row of its list', { timeout: 30_000 }, () => {
  it.each([
    ['Aset tetap', () => import('@/components/fixed-assets/FixedAssetDetailSheet'), 'FixedAssetDetailSheet', { assetId: 'x', fallback: { id: 'x', assetNumber: 'FA-1', name: 'Truk', status: 'Active', category: 'Kendaraan' } }],
    ['Aset EAM', () => import('@/components/ga/assets/AssetDetailSheet'), 'AssetDetailSheet', { assetId: 'x', fallback: { id: 'x', code: 'A-1', name: 'Truk', status: 'active' } }],
  ] as Drawer[])('%s: says which part failed, and can be tried again', async (...drawer) => {
    await openDrawer(drawer);
    expect(await screen.findByText(/Data gagal dimuat/, {}, WAIT)).toBeInTheDocument();
    expect(screen.getByText('Truk')).toBeInTheDocument();
    expect(screen.queryByText(/Belum ada foto/)).toBeNull();
    expect(document.querySelector('.animate-pulse')).toBeNull();
    const before = get.mock.calls.length;
    fireEvent.click(screen.getByRole('button', { name: 'Coba lagi' }));
    await waitFor(() => expect(get.mock.calls.length).toBeGreaterThan(before));
  });

  it('Bagan akun: the type chips do not count zero accounts', async () => {
    const { COAPage } = await import('./COAPage');
    show(<COAPage />);
    await screen.findAllByText(/gagal dimuat/i, {}, WAIT);
    expect(screen.getByRole('button', { name: /^Aset/ })).toHaveTextContent('—');
    expect(screen.queryByRole('button', { name: /^(Semua|Aset|Liabilitas|Ekuitas|Pendapatan|Beban)\s*0$/ })).toBeNull();
  });
});
