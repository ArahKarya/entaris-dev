// Response shapes of GET /reports/hpp and /reports/profitability-per-sku from postedSalesCost. Money
// stays Decimal until here; the fields the client, AIRA and older readers know keep their names:
// totalQty, totalRevenue and totalCogs are net of the period's returns and include the month-end accrual
// (accruedQty, accruedRevenue), totalRevenue is DPP neto
// and totalCogs / loadedCogs the posted COGS (no longer qty x today's average).
import Decimal from 'decimal.js';
import type { PostedSalesCost } from './postedSalesCost';

type Row = PostedSalesCost['items'][number];

const money = (d: Decimal): number => Number(d.toFixed(2));
const qty = (d: Decimal): number => Number(d.toFixed(3));
const pct = (part: Decimal, whole: Decimal): number =>
  (whole.gt(0) ? Number(part.div(whole).times(100).toFixed(1)) : 0);
const sum = (rows: Row[], f: (r: Row) => Decimal): Decimal => rows.reduce((s, r) => s.plus(f(r)), new Decimal(0));

const netRevenue = (r: Row) => r.salesRevenue.plus(r.accruedRevenue).minus(r.returnRevenue);
const netCogs = (r: Row) => r.salesCogs.minus(r.returnCogs);
const netQty = (r: Row) => r.soldQty.plus(r.accruedQty).minus(r.returnedQty);

/** COGS-role ledger movement of the period vs the report COGS, by origin (the difference rows). */
function glCheck(data: PostedSalesCost, reportCogs: Decimal) {
  return {
    glCogs: money(data.gl.total),
    salesGlCogs: money(data.gl.sales),
    reportCogs: money(reportCogs),
    /** Every COGS posting of the period that is not a sale or return (production, true-up, count, manual). */
    difference: money(data.gl.total.minus(reportCogs)),
    /** Delivery note, old Invoice and return COGS journals vs the movements the report read; 0 unless a posting drifted. */
    salesDifference: money(data.gl.sales.minus(reportCogs)),
    sources: data.gl.sources.map((s) => ({ source: s.source, amount: money(s.amount) })),
  };
}

/** accrualFrom: first day the month-end accrual covers, null while it is off. headerTaxInRevenue: header PPN of old invoices that their journal posted as revenue, left out here. */
const meta = (data: PostedSalesCost) => ({
  basis: 'posted' as const,
  invoiceTotalMismatch: data.invoiceTotalMismatch,
  headerTaxInRevenue: data.headerTaxInRevenue.map((h) => ({ invoiceNumber: h.invoiceNumber, amount: money(h.amount) })),
  accrualFrom: data.accrualFrom,
});

export function hppResponse(data: PostedSalesCost, period: { start: string; end: string }) {
  const totalRevenue = sum(data.items, netRevenue);
  const totalCogs = sum(data.items, netCogs);
  return {
    period,
    items: data.items.map((r) => ({
      itemId: r.itemId,
      itemCode: r.itemCode,
      itemName: r.itemName,
      category: r.category,
      unit: r.unit,
      totalQty: qty(netQty(r)),
      soldQty: qty(r.soldQty),
      returnedQty: qty(r.returnedQty),
      accruedQty: qty(r.accruedQty),
      totalRevenue: money(netRevenue(r)),
      salesRevenue: money(r.salesRevenue),
      returnRevenue: money(r.returnRevenue),
      accruedRevenue: money(r.accruedRevenue),
      totalCogs: money(netCogs(r)),
      salesCogs: money(r.salesCogs),
      returnCogs: money(r.returnCogs),
      grossMargin: money(netRevenue(r).minus(netCogs(r))),
      marginPct: pct(netRevenue(r).minus(netCogs(r)), netRevenue(r)),
    })),
    summary: {
      totalRevenue: money(totalRevenue),
      accruedRevenue: money(sum(data.items, (r) => r.accruedRevenue)),
      totalCogs: money(totalCogs),
      grossProfit: money(totalRevenue.minus(totalCogs)),
      grossMarginPct: pct(totalRevenue.minus(totalCogs), totalRevenue),
    },
    glCheck: glCheck(data, totalCogs),
    meta: meta(data),
  };
}

/** materialCogs stays as a labelled comparator: net quantity x today's average cost of the item. */
export function profitabilityResponse(data: PostedSalesCost, period: { start: string; end: string }) {
  const material = (r: Row) => netQty(r).times(r.averageCost).toDecimalPlaces(2);
  const totalRevenue = sum(data.items, netRevenue);
  const totalMaterial = sum(data.items, material);
  const totalPosted = sum(data.items, netCogs);
  return {
    period,
    items: data.items.map((r) => {
      const revenue = netRevenue(r);
      return {
        itemId: r.itemId,
        itemCode: r.itemCode,
        itemName: r.itemName,
        unit: r.unit,
        category: r.category,
        totalQty: qty(netQty(r)),
        totalRevenue: money(revenue),
        accruedRevenue: money(r.accruedRevenue),
        materialCogs: money(material(r)),
        loadedCogs: money(netCogs(r)),
        postedCogs: money(netCogs(r)),
        materialMargin: money(revenue.minus(material(r))),
        loadedMargin: money(revenue.minus(netCogs(r))),
        materialMarginPct: pct(revenue.minus(material(r)), revenue),
        loadedMarginPct: pct(revenue.minus(netCogs(r)), revenue),
        linesWithBatch: r.postedLines,
        totalLines: r.totalLines,
        coveragePct: r.totalLines > 0 ? Math.round((r.postedLines / r.totalLines) * 100) : 0,
      };
    }),
    summary: {
      totalRevenue: money(totalRevenue),
      accruedRevenue: money(sum(data.items, (r) => r.accruedRevenue)),
      totalMaterialCogs: money(totalMaterial),
      totalLoadedCogs: money(totalPosted),
      materialGrossProfit: money(totalRevenue.minus(totalMaterial)),
      loadedGrossProfit: money(totalRevenue.minus(totalPosted)),
      materialMarginPct: pct(totalRevenue.minus(totalMaterial), totalRevenue),
      loadedMarginPct: pct(totalRevenue.minus(totalPosted), totalRevenue),
    },
    glCheck: glCheck(data, totalPosted),
    meta: meta(data),
  };
}
