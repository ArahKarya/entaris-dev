/** Shape of GET /reports/daily (only the fields the page renders). */
export interface LineItem { itemName: string }

export interface TradeInvoice {
  invoiceNumber: string;
  customerName?: string;
  supplierName?: string;
  items: LineItem[];
  totalQty: number;
  /** Sales invoices: lines − header discount + other charges, without PPN / PPh. */
  dpp?: number;
  grandTotal: number;
  outstanding: number;
}

export interface RunInput { itemName: string; quantity: number; unit: string }
export interface RunOutput extends RunInput { isByProduct?: boolean }
/** outputs: main outputs, then by-products (isByProduct). kg figures through the mass units (kg, ton, kuintal). */
export interface ProductionRun {
  runNumber: string;
  inputs: RunInput[];
  outputs: RunOutput[];
  yieldPct: number | null;
  inputKg: number;
  outputKg: number;
  byProductKg: number;
}

/** averageCost and value are as of the report day; null before the item's value-ledger opening value. */
export interface StockItem { code: string; name: string; unit: string; qty: number; averageCost: number | null; value: number | null }
export interface StockWarehouse {
  code: string;
  name: string;
  isDefault?: boolean;
  itemCount: number;
  totalValue: number;
  items: StockItem[];
}

export interface PaymentLine { paymentNumber: string; partyName: string; amount: number }
/** Balance at the end of the report day, from the ledger. */
export interface CashBankBalance { accountId: string; accountNumber: string; accountName: string; balance: number }

/** One party as of the report day; total = the party's GL balance, unaged = adjustments + difference against the GL. */
export interface AgingRow {
  partyId: string | null;
  customerName?: string;
  supplierName?: string;
  current: number;
  d1_30: number;
  d31_60: number;
  d61_90: number;
  d91_plus: number;
  unaged: number;
  total: number;
}

/** A party's deposit balance at the end of the report day, from the ledger. */
export interface DepositRow {
  partyId: string | null;
  supplierName?: string;
  customerName?: string;
  remaining: number;
}

export interface DepositBlock {
  summary: { totalDeposits: number; totalApplied: number; totalRefunded: number; totalRemaining: number };
  deposits: DepositRow[];
}

export interface AgingSummary { totalOutstanding: number; totalOverdue: number; unaged: number }

export interface DailyData {
  sales: {
    /** totalRevenue: DPP of the day's invoices less the DPP of the day's returns (returnRevenue).
     *  accruedRevenue: posted beside it by the month-end accrual, negative on the day it is taken back. */
    summary: { count: number; totalQty: number; totalRevenue: number; returnRevenue: number; accruedRevenue?: number; totalNewReceivables: number };
    invoices: TradeInvoice[];
  };
  purchases: {
    summary: { count: number; totalQty: number; totalSpend: number; totalNewPayables: number };
    invoices: TradeInvoice[];
  };
  production: {
    /** avgYield: Σ kg main output / Σ kg input of the kg-based runs; null without one. totalOutputKg excludes by-products. */
    summary: { totalRuns: number; totalInputKg: number; totalOutputKg: number; totalByProductKg: number; avgYield: number | null; runsWithYield: number };
    runs: ProductionRun[];
  };
  stock?: {
    /** unassignedValue: book value no warehouse holds (stock <= 0, item vs warehouse drift), included in grandTotalValue. */
    summary: { totalWarehouses: number; totalItemLines: number; totalNegative: number; grandTotalValue: number; unassignedValue: number };
    valuationNote: string;
    warehouses: StockWarehouse[];
  };
  finance: {
    /** Ledger cash movement of the day without opening journals; other* = what no listed payment carries. */
    summary: { totalIn: number; totalOut: number; netCashFlow: number; otherIn: number; otherOut: number; totalCash: number };
    manualJournals: number;
    cashBankBalances: CashBankBalance[];
    paymentsIn: PaymentLine[];
    paymentsOut: PaymentLine[];
  };
  receivables: {
    summary: AgingSummary & { totalCustomers: number };
    byCustomer: AgingRow[];
  };
  payables: {
    summary: AgingSummary & { totalSuppliers: number };
    bySupplier: AgingRow[];
  };
  vendorDeposits: DepositBlock;
  customerDeposits: DepositBlock;
}
