// Checks of lane L7 (step 12): VAT status and output VAT.
import type { Prisma } from '@prisma/client';
import Decimal from 'decimal.js';
import { CLOSE_CHECK_ITEM_LIMIT, type CloseCheck, type CloseCheckItem, type CloseCheckYear } from '../fiscalYearCloseTypes';
import { businessDay } from '../../utils/periodGuard';
import { loadVatSettings, regimeOf, type VatSettings } from '../vat/regime';
import type { LaneChecks } from './types';

type Tx = Prisma.TransactionClient;

/** Warning: the company has not said whether it is PKP. */
export const VAT_STATUS_UNSET = 'vat-status-unset';
/** Warning: items and services sold in the period, on PKP days, that have no VAT status. */
export const VAT_ITEM_STATUS_MISSING = 'vat-item-status-missing';
/** Warning: taxable goods or services billed at 0% to a customer that does not collect the VAT itself (not WAPU). */
export const VAT_TAXABLE_ZERO = 'vat-taxable-zero';

const outcome = (items: CloseCheckItem[]) => ({ count: items.length, items: items.slice(0, CLOSE_CHECK_ITEM_LIMIT) });

const statusUnset: CloseCheck = {
  id: VAT_STATUS_UNSET,
  severity: 'warn',
  async run(tx) {
    const company = await tx.companySettings.findFirst({ where: { slug: 'default' }, select: { companyName: true, taxStatus: true } });
    return outcome(company?.taxStatus ? [] : [{ key: 'company', kind: 'CompanySettings', label: company?.companyName || '-' }]);
  },
};

const period = ({ gte, lt }: Pick<CloseCheckYear, 'gte' | 'lt'>) => ({ gte, lt });

/** Billed lines of the period on days the company is PKP; goods count by the day of their Surat Jalan. */
async function pkpInvoiceLines(tx: Tx, fy: CloseCheckYear, settings: VatSettings, where: Prisma.SalesInvoiceItemWhereInput) {
  const lines = await tx.salesInvoiceItem.findMany({
    where: { ...where, amount: { gt: 0 }, salesInvoice: { date: period(fy), status: { notIn: ['Draft', 'Cancelled'] }, ...(where.salesInvoice as object) } },
    select: {
      amount: true, itemName: true, deliveryOrderItem: { select: { deliveryOrder: { select: { date: true } } } },
      inventoryItem: { select: { id: true, name: true, vatStatus: true } }, serviceItem: { select: { id: true, name: true, vatStatus: true } },
      salesInvoice: { select: { id: true, invoiceNumber: true, date: true } },
    },
    orderBy: [{ salesInvoice: { date: 'asc' } }, { id: 'asc' }],
  });
  return lines.filter((l) => regimeOf(settings, businessDay(l.deliveryOrderItem?.deliveryOrder.date ?? l.salesInvoice.date)) === 'PKP');
}

const itemStatusMissing: CloseCheck = {
  id: VAT_ITEM_STATUS_MISSING,
  severity: 'warn',
  async run(tx, fy) {
    const settings = await loadVatSettings(tx);
    if (settings.taxStatus === null) return outcome([]);
    const billed = await pkpInvoiceLines(tx, fy, settings, { OR: [{ inventoryItem: { vatStatus: null } }, { serviceItem: { vatStatus: null } }] });
    const delivered = await tx.deliveryOrderItem.findMany({
      where: { inventoryItem: { vatStatus: null }, deliveryOrder: { date: period(fy), status: 'Submitted', noteType: 'SALES' } },
      select: { inventoryItem: { select: { id: true, name: true } }, deliveryOrder: { select: { date: true } } },
    });
    const goods = [
      ...billed.flatMap((l) => l.inventoryItem ?? []),
      ...delivered.filter((l) => regimeOf(settings, businessDay(l.deliveryOrder.date)) === 'PKP').flatMap((l) => l.inventoryItem ?? []),
    ];
    const rows = [
      ...goods.map((i): [string, CloseCheckItem] => [i.id, { key: `InventoryItem:${i.id}`, kind: 'InventoryItem', label: i.name }]),
      ...billed.flatMap((l) => l.serviceItem ?? []).map((s): [string, CloseCheckItem] => [s.id, { key: `ServiceItem:${s.id}`, kind: 'ServiceItem', label: s.name }]),
    ];
    return outcome([...new Map(rows).values()].sort((a, b) => a.label.localeCompare(b.label)));
  },
};

const taxableZero: CloseCheck = {
  id: VAT_TAXABLE_ZERO,
  severity: 'warn',
  async run(tx, fy) {
    const settings = await loadVatSettings(tx);
    if (settings.taxStatus === null) return outcome([]);
    const lines = await pkpInvoiceLines(tx, fy, settings, { vatStatus: 'TAXABLE', taxPct: 0, salesInvoice: { customer: { isWapu: false } } });
    const invoices = new Map(lines.map((l) => [l.salesInvoice.id, l.salesInvoice]));
    return outcome([...invoices.values()].map((i) => ({
      key: `SalesInvoice:${i.id}`, kind: 'SalesInvoice', label: i.invoiceNumber, date: businessDay(i.date),
      amount: lines.filter((l) => l.salesInvoice.id === i.id).reduce((sum, l) => sum.plus(l.amount.toString()), new Decimal(0)).toFixed(2),
    })));
  },
};

export const salesVatChecks: LaneChecks = { yearClose: [statusUnset, itemStatusMissing, taxableZero], monthEnd: [] };
