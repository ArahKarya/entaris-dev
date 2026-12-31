// Single guard for "may this account be posted to directly?". An account must exist, be a detail
// (non-group) account, be active, have an allowed root type and, unless the rule allows it, not be
// a control account whose balance is owned by a subledger (AR, AP, deposits, GRNI, inventory).
// Reads only through the caller's transaction, never the process-wide systemAccounts cache, so a
// mapping changed in the same transaction (or by another instance) is always seen.

import { Prisma, type JournalSourceType, type RootType } from '@prisma/client';
import type { SystemAccountRole } from '../../types/systemAccounts';
import { BusinessError } from '../../utils/errors';
import { ASSET_CANCELLED } from '../assets/assetJournalLink';
import { groupHoldsRole, inventoryGroupAccountIds, isInSubtree, mappedGroupId, subtreeIds } from './inventoryGroup';
import { loadFormerRoleMoves } from './partyRules';
import { ASSET_REGISTER_ROLES, ENFORCED_REGISTER_ROLES, REGISTER_ACCOUNT_ROLES, REGISTER_HINTS } from './registerRoles';

export { groupHoldsRole } from './inventoryGroup';
export { ENFORCED_REGISTER_ROLES, REGISTER_ACCOUNT_ROLES, type RegisterAccountRole } from './registerRoles';

type Tx = Prisma.TransactionClient;

/** Roles whose account balance must equal a subledger; posting there bypasses the module. */
export const CONTROL_ACCOUNT_ROLES = [
  'AR',
  'AP',
  'VENDOR_DEPOSIT',
  'CUSTOMER_DEPOSIT',
  'ACCRUED_PAYABLE',
  'INVENTORY',
] as const satisfies readonly SystemAccountRole[];

/** Not control accounts (the tax report is built from documents); opt in per rule via alsoRestrict. */
export const TAX_ACCOUNT_ROLES = ['TAX_INPUT', 'TAX_OUTPUT'] as const satisfies readonly SystemAccountRole[];

/** Filled only by the month-end accrual of unbilled deliveries (step 12): closed to every free journal, whatever the rights. */
export const ACCRUAL_ACCOUNT_ROLES = ['UNBILLED_RECEIVABLE'] as const satisfies readonly SystemAccountRole[];

/** Roles a rule for accounts people pick restricts next to the control accounts: tax, the enforced registers and the accrual. */
const PICKED_ACCOUNT_RESTRICTED: readonly SystemAccountRole[] = [...TAX_ACCOUNT_ROLES, ...ENFORCED_REGISTER_ROLES, ...ACCRUAL_ACCOUNT_ROLES];

/** Retained earnings (3.2): a line of a hand-made journal there corrects a closed year (rule 40, services/ledger/controlJournal.ts). */
export const RETAINED_EARNINGS_ROLE = 'RETAINED_EARNINGS' as const satisfies SystemAccountRole;
/** What a hand-made journal restricts: the picked accounts and retained earnings. */
const HAND_MADE_RESTRICTED: readonly SystemAccountRole[] = [...PICKED_ACCOUNT_RESTRICTED, RETAINED_EARNINGS_ROLE];

const ACCRUAL_HINT = 'Piutang Belum Ditagih hanya diisi akrual akhir bulan.';
/** Where a posting to a register or accrual account belongs, appended to the refusal. */
const MODULE_HINTS: Partial<Record<RestrictedKind, string>> = { ...REGISTER_HINTS, UNBILLED_RECEIVABLE: ACCRUAL_HINT };

/** Item inventory accounts (InventoryItem.accountId with rootType ASSET) that no role maps. */
export const INVENTORY_ITEM = 'INVENTORY_ITEM';

/** Prepaid income tax accounts, which no role maps: only the ones a rule names in denyTaxAccountNumbers. */
export const INCOME_TAX = 'INCOME_TAX';

export type ControlRole = (typeof CONTROL_ACCOUNT_ROLES)[number];
export type ControlKind = ControlRole | typeof INVENTORY_ITEM;
export type RestrictedKind = ControlKind | typeof INCOME_TAX | SystemAccountRole;

export const ACCOUNT_NOT_FOUND = 'ACCOUNT_NOT_FOUND';
export const ACCOUNT_GROUP = 'ACCOUNT_GROUP';
export const ACCOUNT_INACTIVE = 'ACCOUNT_INACTIVE';
export const ACCOUNT_ROOT_TYPE = 'ACCOUNT_ROOT_TYPE';
export const ACCOUNT_CONTROL = 'ACCOUNT_CONTROL';
export const ACCOUNT_ROLE_REQUIRED = 'ACCOUNT_ROLE_REQUIRED';

/** Indonesian names for the error message (each has an exact i18n entry). */
const KIND_LABELS: Partial<Record<RestrictedKind, string>> = {
  CASH: 'Kas & Bank',
  AR: 'Piutang Usaha',
  AP: 'Hutang Usaha',
  VENDOR_DEPOSIT: 'Uang Muka Supplier',
  CUSTOMER_DEPOSIT: 'Uang Muka Customer',
  ACCRUED_PAYABLE: 'Hutang Belum Tagih',
  INVENTORY: 'Persediaan',
  INVENTORY_ITEM: 'Persediaan item',
  TAX_INPUT: 'PPN Masukan',
  TAX_OUTPUT: 'PPN Keluaran',
  OPENING_EQUITY: 'Ekuitas Saldo Awal',
  FIXED_ASSET: 'Aset Tetap',
  ACCUM_DEPRECIATION: 'Akumulasi Penyusutan',
  DEPRECIATION_EXPENSE: 'Beban Penyusutan',
  PROJECT_GUARANTEE: 'Uang Jaminan Proyek',
  EMPLOYEE_ADVANCE: 'Uang Muka Karyawan',
  EMPLOYEE_REIMBURSE_PAYABLE: 'Hutang Reimburse Karyawan',
  ALLOWANCE_DOUBTFUL: 'Cadangan Kerugian Piutang',
  INCOME_TAX: 'Pajak Penghasilan (PPh)',
  PREPAID_EXPENSE: 'Biaya Dibayar Dimuka',
  UNBILLED_RECEIVABLE: 'Piutang Belum Ditagih',
  RETAINED_EARNINGS: 'Laba Ditahan',
};

const roleLabels = (roles: readonly SystemAccountRole[]): string => roles.map((role) => KIND_LABELS[role] ?? role).join('/');

export interface PostableRule {
  /** What the account is for, as the message prefix, e.g. "Akun lawan". */
  label: string;
  rootTypes?: readonly RootType[];
  /**
   * Accounts currently mapped to one of these roles pass even when their root type is not in
   * rootTypes (PREPAID_EXPENSE 1.5.x is an ASSET next to the expense accounts). Only the current
   * mapping counts, not one an account held before a remap. Every other check still applies.
   */
  allowRoles?: readonly SystemAccountRole[];
  /**
   * Like allowRoles, for an account the chart names but no role maps: an account with one of these
   * numbers passes even when its root type is not in rootTypes (WITHHELD_TAX_ACCOUNT_NUMBER).
   */
  allowAccountNumbers?: readonly string[];
  /**
   * The opposite, for tax accounts the chart names but no role maps: an account with one of these
   * numbers is refused with ACCOUNT_CONTROL, like the roles in TAX_ACCOUNT_ROLES (INCOME_TAX_ACCOUNT_NUMBERS).
   */
  denyTaxAccountNumbers?: readonly string[];
  /**
   * The account must be mapped to one of these roles now (CASH for a cash or bank account), matched
   * by account id, never by number prefix. Refused with ACCOUNT_ROLE_REQUIRED. Every other check
   * still applies.
   */
  requireRoles?: readonly SystemAccountRole[];
  /** true allows every control and alsoRestrict account; a list allows only those kinds. Default false. */
  allowControl?: boolean | readonly RestrictedKind[];
  /** Extra roles treated like control accounts for this rule, e.g. TAX_ACCOUNT_ROLES for manual journals. */
  alsoRestrict?: readonly SystemAccountRole[];
  /** Every account in the group of the mapped inventory accounts counts as inventory, mapped or not (rule 40). */
  inventoryGroup?: boolean;
  /** Appended to the control-account message, e.g. "Gunakan modul Pembayaran." */
  controlHint?: string;
  /** Replaces controlHint for these kinds: the module a register account belongs to (REGISTER_HINTS). */
  kindHints?: Partial<Record<RestrictedKind, string>>;
  /**
   * Accept a group or inactive account. Only the source side of a system account remap reclass
   * (REMAP_SOURCE_RULE in services/systemAccountRemap.ts) and of a repair journal (FROM_RULE in
   * services/repair/repairJournal.ts) uses it: the balance must leave the account wherever it sits.
   * Default false.
   */
  allowGroupOrInactive?: boolean;
  /**
   * The account must not be the parent group of the account mapped to `role`, nor sit anywhere
   * below it (1.4 for the INVENTORY account 1.4.0), so an unmapped sibling of the inventory
   * accounts is refused too. Without a mapping or a mapped account that has a parent, no group can
   * be named and the restriction does not apply. Refused with `code`. `unlessHolds`: the restriction
   * does not apply either when an account mapped to one of these roles sits in that group, which is
   * then not a dedicated one (INVENTORY mapped straight under 1 or 1.1, next to the cash accounts).
   */
  outsideGroupOf?: { role: SystemAccountRole; code: string; unlessHolds?: readonly SystemAccountRole[] };
  /**
   * The account must be the parent group of the account mapped to `role`, or sit anywhere below it
   * (1.4 for the INVENTORY account 1.4.0). Without a mapping or a mapped account that has a parent,
   * no group can be named and the restriction does not apply. Refused with `code`.
   */
  withinGroupOf?: { role: SystemAccountRole; code: string };
}

/**
 * Control kinds a journal.control holder may post manually. The deposit roles are never among them,
 * nor are the guarantee and employee registers: their corrections go through the module.
 */
export const MANUAL_CONTROL_KINDS = [
  'AR',
  'AP',
  'INVENTORY',
  INVENTORY_ITEM,
  'TAX_INPUT',
  'TAX_OUTPUT',
  'ACCRUED_PAYABLE',
  ...ASSET_REGISTER_ROLES,
  RETAINED_EARNINGS_ROLE,
] as const satisfies readonly RestrictedKind[];

const DEPOSIT_HINT = 'Akun uang muka hanya bisa dikoreksi lewat modul Uang Muka.';
const NO_CONTROL_RIGHT_HINT = 'Butuh hak Jurnal ke akun kontrol (journal.control); akun uang muka hanya lewat modul Uang Muka.';
const ASSET_RIGHT_HINT = 'Butuh hak Jurnal ke akun kontrol (journal.control), atau gunakan modul Aset Tetap.';
const CANCEL_CONTROL_HINT = 'Membatalkan jurnal yang memuat akun kontrol butuh hak Jurnal ke akun kontrol (journal.control).';

/**
 * Lines a person enters (manual journal, journal import). Control and tax accounts need the
 * journal.control capability, and so do the enforced fixed asset registers. Customer and supplier
 * deposit accounts are refused even then: their subledger is built from deposit documents only, so
 * corrections go through the Deposits module. The guarantee and employee registers are refused the
 * same way (owner decision step 10 #14). Retained earnings and the whole inventory group count as
 * control accounts here; the reason and the corrected year are checked in ledger/controlJournal.ts.
 */
export function manualJournalRule(canControl: boolean): PostableRule {
  return {
    label: 'Akun jurnal',
    allowControl: canControl ? MANUAL_CONTROL_KINDS : false,
    alsoRestrict: HAND_MADE_RESTRICTED,
    inventoryGroup: true,
    controlHint: canControl ? DEPOSIT_HINT : NO_CONTROL_RIGHT_HINT,
    kindHints: canControl ? MODULE_HINTS : { ...MODULE_HINTS, FIXED_ASSET: ASSET_RIGHT_HINT, ACCUM_DEPRECIATION: ASSET_RIGHT_HINT },
  };
}

/**
 * Cancelling a hand-made journal from the Journal menu reverses its lines, which moves the same
 * balances a posting would. Control, tax and register accounts therefore need journal.control here
 * too. With it every kind may be reversed, deposit accounts included: an old manual or imported
 * journal (before E2-R4) may hold deposit lines, and undoing them is the correction. The employee
 * advance line of a cash book journal needs no such right: the Journal menu is the only way to undo
 * a mistyped advance row. Retained earnings and the unmapped accounts of the inventory group are left
 * out for a cash book journal, because cashBookRule does not count them as control accounts either:
 * who may post a row may undo it.
 */
export function manualCancelRule(canControl: boolean, sourceType: JournalSourceType | null): PostableRule {
  const fromCashBook = sourceType === 'CASH_BOOK';
  return {
    label: 'Batal jurnal',
    allowControl: canControl || (fromCashBook ? ['EMPLOYEE_ADVANCE'] : false),
    alsoRestrict: fromCashBook ? PICKED_ACCOUNT_RESTRICTED : HAND_MADE_RESTRICTED,
    inventoryGroup: !fromCashBook,
    controlHint: CANCEL_CONTROL_HINT,
  };
}

/** Recurring journal templates: never control, tax or register accounts, whatever the user's rights (owner decision #3). */
export const TEMPLATE_RULE: PostableRule = {
  label: 'Akun template',
  allowControl: false,
  alsoRestrict: HAND_MADE_RESTRICTED,
  inventoryGroup: true,
  controlHint: 'Template jurnal berulang tidak boleh memakai akun kontrol atau pajak.',
  kindHints: MODULE_HINTS,
};

/**
 * Payment request and settlement journals. Their expense accounts are picked by the requester and
 * finance, not by code, so control and tax accounts are refused like a manual journal without
 * journal.control (there is no right that opens them here). Of the register accounts only a fixed
 * asset may be picked: an asset bought through a request. The advance account is set by the server
 * and posted under EMPLOYEE_REGISTER_RULE.
 */
export const PAYMENT_REQUEST_RULE: PostableRule = {
  label: 'Akun biaya',
  allowControl: ['FIXED_ASSET'],
  alsoRestrict: PICKED_ACCOUNT_RESTRICTED,
  controlHint: 'Pengajuan Pembayaran tidak boleh memakai akun kontrol atau pajak; gunakan modul Pembayaran atau Uang Muka.',
  kindHints: MODULE_HINTS,
};

/**
 * The employee advance (or reimbursement payable) account of a payment request, settlement or cash
 * book journal: set by the server from its role or from the journal that paid the advance, never
 * picked, so it stays open while the registers are closed. Pass it per account through lineRules.
 * Every register kind is allowed because the account may share or have held another register role; a
 * control or tax account is still refused, since only a wrong mapping puts it here.
 */
export const EMPLOYEE_REGISTER_RULE: PostableRule = {
  label: 'Akun uang muka atau reimburse karyawan',
  allowControl: REGISTER_ACCOUNT_ROLES,
  alsoRestrict: TAX_ACCOUNT_ROLES,
  controlHint: 'Perbaiki pemetaannya di Akun Sistem.',
};

/** The postJournal lineRules that open one server-set employee account under EMPLOYEE_REGISTER_RULE. */
export function employeeRegisterLineRules(accountId: string | null): ReadonlyMap<string, PostableRule> | undefined {
  return accountId ? new Map([[accountId, EMPLOYEE_REGISTER_RULE]]) : undefined;
}

/**
 * Accounts an opening balance may be set on (plan step 5 §2.4): asset, liability and equity detail
 * accounts, tax accounts included (owner decision #2b). Never a control account: receivable,
 * payable and deposit openings go through the party opening balance, inventory through the opening
 * stock import. The opening-balance service checks the target with it; the legacy opening audit
 * (services/ledger/openingBalanceAudit.ts) reports old openings on accounts it refuses.
 */
export const OPENING_ACCOUNT_RULE: PostableRule = {
  label: 'Akun saldo awal',
  rootTypes: ['ASSET', 'LIABILITY', 'EQUITY'],
  allowControl: false,
  alsoRestrict: ACCRUAL_ACCOUNT_ROLES,
  kindHints: MODULE_HINTS,
  controlHint: 'Saldo awal piutang, hutang, dan uang muka diisi lewat saldo awal pihak; persediaan lewat impor stok awal.',
};

/** Error code: the offset account of a manual stock movement sits in the inventory account group. */
export const STOCK_OFFSET_INVENTORY = 'STOCK_OFFSET_INVENTORY';

/**
 * The offset account of a manual stock movement (E3-R4, owner decision #7), the account a person
 * picks against inventory: a detail, active account that is no control account (receivable,
 * payable, deposits, GRNI, inventory), not the opening balance equity (opening stock goes through
 * the opening stock import), no tax or register account, and not inside the inventory account group.
 */
export const STOCK_OFFSET_RULE: PostableRule = {
  label: 'Akun lawan mutasi stok',
  allowControl: false,
  alsoRestrict: ['OPENING_EQUITY', ...PICKED_ACCOUNT_RESTRICTED],
  controlHint: 'Pilih akun lawan biasa; stok awal diisi lewat impor stok awal.',
  kindHints: { ...MODULE_HINTS, FIXED_ASSET: 'Material untuk membangun aset dikeluarkan ke akun beban, lalu dipindah ke aset dengan jurnal manual.' },
  outsideGroupOf: { role: 'INVENTORY', code: STOCK_OFFSET_INVENTORY },
};

/** Error code: a purchase invoice line account sits in the inventory account group. */
export const PURCHASE_LINE_INVENTORY = 'PURCHASE_LINE_INVENTORY';

/**
 * The account of a purchase invoice line without an inventory item and without an STT line (a
 * service, or goods by name only), and of biayaLain that is not landed cost (E5-R10, owner decision
 * #9): an active detail expense account, or an account mapped to PREPAID_EXPENSE. Never a control
 * or tax account, a fixed asset, accumulated depreciation, project guarantee or employee advance
 * account (one an asset uses without a mapping included), nor anything in the inventory account group. GET /api/coa/flat?rule=purchase_line lists the accounts it accepts. A line
 * that buys a fixed asset has PURCHASE_ASSET_LINE_RULE instead.
 */
export const PURCHASE_LINE_RULE: PostableRule = {
  label: 'Akun baris Invoice pembelian',
  rootTypes: ['EXPENSE'],
  allowRoles: ['PREPAID_EXPENSE'],
  allowControl: false,
  alsoRestrict: [...TAX_ACCOUNT_ROLES, 'FIXED_ASSET', 'ACCUM_DEPRECIATION', 'PROJECT_GUARANTEE', 'EMPLOYEE_ADVANCE'],
  controlHint: 'Pilih akun beban atau biaya dibayar dimuka.',
  outsideGroupOf: { role: 'INVENTORY', code: PURCHASE_LINE_INVENTORY },
};

/**
 * The account of such a line when it buys a fixed asset (E8-R4, plan step 10 PR-10.A5): an active
 * detail account mapped to FIXED_ASSET, never one that is a control, tax or other register account
 * too. For the line only: biayaLain keeps PURCHASE_LINE_RULE. The asset is registered from the
 * invoice afterwards (acquisition source LINK_PI). GET /api/coa/flat?rule=purchase_asset_line lists
 * the accounts it accepts.
 */
export const PURCHASE_ASSET_LINE_RULE: PostableRule = {
  label: 'Akun aset baris Invoice pembelian',
  rootTypes: ['ASSET'],
  requireRoles: ['FIXED_ASSET'],
  allowControl: ['FIXED_ASSET'],
  alsoRestrict: [...TAX_ACCOUNT_ROLES, ...REGISTER_ACCOUNT_ROLES],
  controlHint: 'Pilih akun aset tetap yang tidak dipakai untuk peran lain.',
  outsideGroupOf: { role: 'INVENTORY', code: PURCHASE_LINE_INVENTORY },
};

/**
 * The withheld income tax account (PPh 23 Penjualan). It has no role yet: the sales invoice posts
 * to it by number (services/salesInvoiceSubmit.ts), so the rules that accept it name it the same way.
 */
export const WITHHELD_TAX_ACCOUNT_NUMBER = '1.5.4';

/** The prepaid income tax accounts without a role: withheld PPh 23 and PPh Pasal 4(2) on sales (1.5.5). */
export const INCOME_TAX_ACCOUNT_NUMBERS: readonly string[] = [WITHHELD_TAX_ACCOUNT_NUMBER, '1.5.5'];

/**
 * The revenue account of a sales invoice line and of a service item (E4-R11, plan step 8 §2.9): an
 * active detail revenue account, never a control or tax account. Like SERVICE_REVENUE_RULE today, it
 * accepts the revenue accounts mapped to SALES_RETURN or SALES_DISCOUNT. GET
 * /api/coa/flat?rule=sales_line lists the accounts it accepts.
 */
export const SALES_LINE_RULE: PostableRule = {
  label: 'Akun pendapatan baris penjualan',
  rootTypes: ['REVENUE'],
  allowControl: false,
  alsoRestrict: TAX_ACCOUNT_ROLES,
  controlHint: 'Pilih akun pendapatan.',
};

/**
 * A split line of a payment (E5-R4, owner decision #11): an account mapped to CASH (by id, not by
 * number prefix) or an active detail expense or revenue account. Never a control account
 * (receivable, payable, deposits, GRNI, inventory, item inventory) nor a tax account. The caller
 * checks that at least one split is a cash account. GET /api/coa/flat?rule=payment_split lists the
 * accounts it accepts.
 */
export const PAYMENT_SPLIT_RULE: PostableRule = {
  label: 'Akun split pembayaran',
  rootTypes: ['EXPENSE', 'REVENUE'],
  allowRoles: ['CASH'],
  allowControl: false,
  alsoRestrict: TAX_ACCOUNT_ROLES,
  controlHint: 'Gunakan modul Pembayaran atau Uang Muka untuk akun kontrol; akun pajak belum boleh di split.',
};

/**
 * PAYMENT_SPLIT_RULE plus the withheld income tax account, for the debit splits of a Receive only:
 * the income tax a Customer withholds when paying (PPh 23). Pass it per account through lineRules.
 * GET /api/coa/flat?rule=payment_split_receive lists the accounts it accepts.
 */
export const PAYMENT_SPLIT_RECEIVE_DEBIT_RULE: PostableRule = {
  ...PAYMENT_SPLIT_RULE,
  allowAccountNumbers: [WITHHELD_TAX_ACCOUNT_NUMBER],
};

/**
 * The cash or bank account of a payment (body.accountId of POST /api/payments, every payment type):
 * an active detail account mapped to CASH, matched by id (never by number prefix: 1.1.10 is not a
 * cash account just because 1.1.1 is). GET /api/coa/flat?rule=payment_account lists the accounts it
 * accepts.
 */
export const PAYMENT_ACCOUNT_RULE: PostableRule = {
  label: 'Akun kas/bank pembayaran',
  requireRoles: ['CASH'],
  allowControl: false,
  alsoRestrict: TAX_ACCOUNT_ROLES,
};

const CASH_BOOK_CONTROL_HINT = 'Buku Kas tidak boleh memakai akun kontrol; gunakan modul Pembayaran, Uang Muka, atau Persediaan.';
const CASH_BOOK_NO_TAX_RIGHT_HINT = 'Buku Kas tidak boleh memakai akun kontrol; akun pajak butuh hak Jurnal ke akun kontrol (journal.control).';

/**
 * The counter account of a cash book row (E7-R7, owner decision #28). Like manualJournalRule, except
 * that control accounts are refused whatever the poster's rights, and so is every account in the
 * inventory account group (1.4.1 next to the INVENTORY account 1.4.0, even with no item on it):
 * stock is bought through Purchasing. Both are refused with ACCOUNT_CONTROL, as are the register
 * accounts; the advance rows post under EMPLOYEE_REGISTER_RULE instead. The group check is skipped
 * when the group also holds a CASH or EMPLOYEE_ADVANCE account. Tax accounts still need
 * journal.control. GET /api/coa/flat?rule=cash_book lists the accounts it accepts for the caller.
 */
export function cashBookRule(canControl: boolean): PostableRule {
  return {
    label: 'Akun Buku Kas',
    allowControl: canControl ? TAX_ACCOUNT_ROLES : false,
    alsoRestrict: PICKED_ACCOUNT_RESTRICTED,
    controlHint: canControl ? CASH_BOOK_CONTROL_HINT : CASH_BOOK_NO_TAX_RIGHT_HINT,
    kindHints: MODULE_HINTS,
    outsideGroupOf: { role: 'INVENTORY', code: ACCOUNT_CONTROL, unlessHolds: ['CASH', 'EMPLOYEE_ADVANCE'] },
  };
}

/**
 * The cash and counter lines of a cash book journal (the advance line has EMPLOYEE_REGISTER_RULE):
 * cashBookRule without the inventory group check. That check is for the counter account only, which
 * findAccountProblems runs before posting; a chart may map INVENTORY to an account straight under
 * 1 or 1.1, whose group then holds the cash account too.
 */
export function cashBookJournalRule(canControl: boolean): PostableRule {
  return { ...cashBookRule(canControl), outsideGroupOf: undefined };
}

/**
 * The GA vehicle service journal (E7-R6): debit an active detail expense account, credit an account
 * mapped to CASH (by id). Neither side takes a control or tax account.
 */
export const GA_VEHICLE_RULE = {
  debit: {
    label: 'Akun beban kendaraan',
    rootTypes: ['EXPENSE'],
    allowControl: false,
    alsoRestrict: TAX_ACCOUNT_ROLES,
  },
  credit: {
    label: 'Akun sumber dana kendaraan',
    requireRoles: ['CASH'],
    allowControl: false,
    alsoRestrict: TAX_ACCOUNT_ROLES,
  },
} as const satisfies Record<'debit' | 'credit', PostableRule>;

/**
 * The account that receives the proceeds of a fixed asset disposal (E8-R3): an active detail asset
 * account, usually cash or bank, or 1.2.4 Other receivables for a sale on credit. Never a control
 * account (owner decision #6: a receivable without its Invoice would differ from the subledger), the
 * allowance for doubtful receivables, a tax account (prepaid income tax included, #24), a register
 * account, one any fixed asset uses without a mapping included (loadFixedAssetAccounts), nor anything
 * in the inventory account group. GET /api/coa/flat?rule=disposal_proceeds lists the accounts it accepts.
 */
export const DISPOSAL_PROCEEDS_RULE: PostableRule = {
  label: 'Akun hasil pelepasan aset',
  rootTypes: ['ASSET'],
  allowControl: false,
  alsoRestrict: [...TAX_ACCOUNT_ROLES, ...REGISTER_ACCOUNT_ROLES, ...ACCRUAL_ACCOUNT_ROLES, 'ALLOWANCE_DOUBTFUL'],
  denyTaxAccountNumbers: INCOME_TAX_ACCOUNT_NUMBERS,
  controlHint: 'Pilih akun Kas & Bank, atau Piutang Lain-lain untuk penjualan kredit.',
  outsideGroupOf: { role: 'INVENTORY', code: ACCOUNT_CONTROL, unlessHolds: ['CASH', 'EMPLOYEE_ADVANCE'] },
};

/**
 * The account that takes the gain or loss of a disposal journalled after the fact (catchUp of
 * services/assets/fixedAssetDisposal.ts) when it is not ASSET_DISPOSAL_GAIN_LOSS: retained earnings for
 * a year that is closed, or another result account the accountant approved.
 */
export const CATCH_UP_GAIN_LOSS_RULE: PostableRule = {
  label: 'Akun laba/rugi pelepasan susulan',
  rootTypes: ['EQUITY', 'EXPENSE', 'REVENUE'],
  allowControl: false,
};

/** System journals whose accounts are all chosen by code (year-end close, reclass target side). Not the cash book or payment requests. */
export const DOCUMENT_RULE: PostableRule = { label: 'Akun posting', allowControl: true };

export interface AccountLite {
  id: string;
  accountNumber: string;
  name: string;
  rootType: RootType;
  isGroup: boolean;
  isActive: boolean;
}

export interface AccountProblem {
  code: string;
  message: string;
  /** ACCOUNT_CONTROL: the restricted kind the rule refuses (absent for the account group checks). */
  kind?: RestrictedKind;
}

const ACCOUNT_LITE_SELECT = {
  id: true, accountNumber: true, name: true, rootType: true, isGroup: true, isActive: true,
} as const;

/**
 * The accounts fixed assets are kept on, as claims of the asset register roles among `roles`. An
 * asset posts to the accounts on its own row whether or not they are mapped, and a multi-account
 * role leaves no move behind when an account is dropped from it. A cancelled registration claims
 * nothing: its accounts may have been the mistake.
 */
async function loadFixedAssetAccounts(tx: Tx, roles: readonly string[]): Promise<Array<{ role: string; accountId: string }>> {
  const registered = { not: ASSET_CANCELLED };
  const [cost, accumulated] = await Promise.all([
    roles.includes('FIXED_ASSET')
      ? tx.fixedAsset.findMany({ where: { status: registered, assetAccount: { rootType: 'ASSET' } }, select: { assetAccountId: true }, distinct: ['assetAccountId'] })
      : [],
    roles.includes('ACCUM_DEPRECIATION')
      ? tx.fixedAsset.findMany({ where: { status: registered, accumulatedDepAccount: { rootType: 'ASSET' } }, select: { accumulatedDepAccountId: true }, distinct: ['accumulatedDepAccountId'] })
      : [],
  ]);
  return [
    ...cost.map((a) => ({ role: 'FIXED_ASSET', accountId: a.assetAccountId })),
    ...accumulated.flatMap(({ accumulatedDepAccountId: accountId }) => (accountId ? [{ role: 'ACCUM_DEPRECIATION', accountId }] : [])),
  ];
}

/**
 * Account id -> restricted kinds for the control roles (plus extraRoles) and item inventory
 * accounts. One account can be mapped under several roles; it keeps all of them, in `roles`
 * order. Role mappings replace the item-account kind for the same account, except a register role: a
 * rule that allows FIXED_ASSET must not open an item's stock account with it. An account that held
 * one of these roles before a remap keeps that role as a kind too: a former party account still
 * counts in the party subledger (roleAccountIds includeFormer), so a former deposit account stays
 * closed to manual journals and a former AR/AP, inventory or GRNI account still needs
 * journal.control; what a voided document leaves there is the role's, and the sweep moves it. An
 * account a fixed asset uses counts as mapped to its asset role (loadFixedAssetAccounts).
 */
export async function loadControlAccountMap(
  tx: Tx,
  extraRoles: readonly SystemAccountRole[] = [],
): Promise<Map<string, readonly RestrictedKind[]>> {
  const roles = [...new Set<string>([...CONTROL_ACCOUNT_ROLES, ...extraRoles])];
  const [mappings, items, former, assetAccounts] = await Promise.all([
    tx.systemAccountMapping.findMany({ where: { role: { in: roles } }, select: { role: true, accountId: true } }),
    tx.inventoryItem.findMany({
      where: { accountId: { not: null }, account: { rootType: 'ASSET' } },
      select: { accountId: true },
      distinct: ['accountId'],
    }),
    loadFormerRoleMoves(tx),
    loadFixedAssetAccounts(tx, roles),
  ]);
  const claims = [...mappings, ...former, ...assetAccounts];
  const byRole = new Map<string, RestrictedKind[]>();
  for (const role of roles) {
    const ids = claims.filter((m) => m.role === role).map((m) => m.accountId);
    for (const id of new Set(ids)) byRole.set(id, [...(byRole.get(id) ?? []), role as RestrictedKind]);
  }
  const map = new Map<string, readonly RestrictedKind[]>();
  for (const item of items) if (item.accountId) map.set(item.accountId, [INVENTORY_ITEM]);
  for (const [id, kinds] of byRole) {
    const registerOnly = kinds.every((kind) => (REGISTER_ACCOUNT_ROLES as readonly string[]).includes(kind));
    map.set(id, registerOnly ? [...(map.get(id) ?? []), ...kinds] : kinds);
  }
  return map;
}

/** loadControlAccountMap for a rule: its extra roles, and the whole inventory group when the rule asks for it. */
export async function loadRuleControlMap(
  tx: Tx,
  rule: Pick<PostableRule, 'alsoRestrict' | 'inventoryGroup'>,
): Promise<Map<string, readonly RestrictedKind[]>> {
  const [control, group] = await Promise.all([
    loadControlAccountMap(tx, rule.alsoRestrict),
    rule.inventoryGroup ? inventoryGroupAccountIds(tx) : new Set<string>(),
  ]);
  const unmapped = [...group].filter((id) => !control.has(id)).map((id): [string, readonly RestrictedKind[]] => [id, ['INVENTORY']]);
  return new Map([...control, ...unmapped]);
}

/** The control kind of an account (the first in CONTROL_ACCOUNT_ROLES order), or null. */
export async function isControlAccount(tx: Tx, accountId: string): Promise<ControlKind | null> {
  return ((await loadControlAccountMap(tx)).get(accountId)?.[0] as ControlKind | undefined) ?? null;
}

function controlAllowed(kind: RestrictedKind, allow: PostableRule['allowControl']): boolean {
  if (allow === true) return true;
  return Array.isArray(allow) && allow.includes(kind);
}

/**
 * Why the account cannot be posted under the rule, or null. `restricted` = its kinds from the
 * control map; the account is postable only when the rule allows every one of them. `mappedRoles` =
 * the roles the account is mapped to now, read only for rule.allowRoles and rule.requireRoles
 * (loadAllowedRoleAccounts).
 */
export function postableAccountProblem(
  acc: AccountLite | null,
  rule: PostableRule,
  restricted: readonly RestrictedKind[] | null,
  mappedRoles: readonly string[] = [],
): AccountProblem | null {
  if (!acc) {
    return { code: ACCOUNT_NOT_FOUND, message: `${rule.label}: akun tidak ditemukan.` };
  }
  if (acc.isGroup && !rule.allowGroupOrInactive) {
    return { code: ACCOUNT_GROUP, message: `${rule.label}: ${acc.accountNumber} ${acc.name} adalah akun grup; pilih akun detail.` };
  }
  if (!acc.isActive && !rule.allowGroupOrInactive) {
    return { code: ACCOUNT_INACTIVE, message: `${rule.label}: akun ${acc.accountNumber} ${acc.name} tidak aktif.` };
  }
  const roleAllowed = (rule.allowRoles?.some((role) => mappedRoles.includes(role)) ?? false)
    || (rule.allowAccountNumbers?.includes(acc.accountNumber) ?? false);
  if (rule.rootTypes && !rule.rootTypes.includes(acc.rootType) && !roleAllowed) {
    const mappedAs = rule.allowRoles?.length ? ` atau akun yang dipetakan sebagai ${roleLabels(rule.allowRoles)} di Akun Sistem` : '';
    return {
      code: ACCOUNT_ROOT_TYPE,
      message: `${rule.label}: akun ${acc.accountNumber} ${acc.name} bertipe ${acc.rootType}, seharusnya ${rule.rootTypes.join('/')}${mappedAs}.`,
    };
  }
  if (rule.requireRoles && !rule.requireRoles.some((role) => mappedRoles.includes(role))) {
    return {
      code: ACCOUNT_ROLE_REQUIRED,
      message: `${rule.label}: akun ${acc.accountNumber} ${acc.name} tidak dipetakan sebagai akun ${roleLabels(rule.requireRoles)} di Akun Sistem.`,
    };
  }
  const incomeTax = rule.denyTaxAccountNumbers?.includes(acc.accountNumber) ?? false;
  return restrictedKindProblem(acc, rule, incomeTax ? [INCOME_TAX, ...(restricted ?? [])] : restricted);
}

/**
 * The control part of postableAccountProblem alone: why the rule does not allow one of the
 * account's restricted kinds, or null. Used where the account's group or active state does not
 * matter, e.g. reversing an existing journal (manualCancelRule).
 */
export function restrictedKindProblem(
  acc: Pick<AccountLite, 'accountNumber' | 'name'>,
  rule: PostableRule,
  restricted: readonly RestrictedKind[] | null,
): AccountProblem | null {
  const blocked = restricted?.find((kind) => !controlAllowed(kind, rule.allowControl));
  if (blocked) {
    const kindLabel = KIND_LABELS[blocked] ?? blocked;
    const controlHint = rule.kindHints?.[blocked] ?? rule.controlHint;
    const hint = controlHint ? ` ${controlHint}` : '';
    return {
      code: ACCOUNT_CONTROL,
      kind: blocked,
      message: `${rule.label}: akun ${acc.accountNumber} ${acc.name} adalah akun kontrol ${kindLabel} dan tidak boleh diposting langsung.${hint}`,
    };
  }
  return null;
}

export interface AssertPostableOptions {
  /**
   * Lock the account rows (FOR UPDATE, in id order) before reading them, so a COA edit or a remap
   * cannot deactivate or regroup an account between this check and the posting's writes; the lock
   * is held until the caller's transaction ends. FOR UPDATE rather than FOR SHARE: two postings to
   * the same account would both hold a share lock and then deadlock on the balance UPDATE.
   */
  lockRows?: boolean;
  /** Rule per account id, replacing `rule` for that account (the remap reclass, plan §2.3, and the opening balance). */
  lineRules?: ReadonlyMap<string, PostableRule>;
}

/** The group rule.outsideGroupOf names, or null when none applies (see its `unlessHolds`). */
async function outsideGroupId(tx: Tx, spec: NonNullable<PostableRule['outsideGroupOf']>): Promise<string | null> {
  const groupId = await mappedGroupId(tx, spec.role);
  if (!groupId || !spec.unlessHolds?.length) return groupId;
  return (await groupHoldsRole(tx, groupId, spec.unlessHolds)) ? null : groupId;
}

/** Why the account breaks rule.outsideGroupOf or rule.withinGroupOf, or null. */
async function groupProblem(tx: Tx, acc: AccountLite, rule: PostableRule): Promise<AccountProblem | null> {
  const outside = rule.outsideGroupOf;
  if (outside) {
    const groupId = await outsideGroupId(tx, outside);
    if (groupId && (await isInSubtree(tx, acc.id, groupId))) {
      return {
        code: outside.code,
        message: `${rule.label}: akun ${acc.accountNumber} ${acc.name} berada di kelompok akun ${KIND_LABELS[outside.role] ?? outside.role}.`,
      };
    }
  }
  const within = rule.withinGroupOf;
  if (within) {
    const groupId = await mappedGroupId(tx, within.role);
    if (groupId && !(await isInSubtree(tx, acc.id, groupId))) {
      return {
        code: within.code,
        message: `${rule.label}: akun ${acc.accountNumber} ${acc.name} bukan bagian dari kelompok akun ${KIND_LABELS[within.role] ?? within.role}.`,
      };
    }
  }
  return null;
}

/** Account id -> the roles of rule.allowRoles and rule.requireRoles it is mapped to now (no former mapping). */
export async function loadAllowedRoleAccounts(
  tx: Tx,
  rules: readonly PostableRule[],
): Promise<Map<string, readonly string[]>> {
  const roles = [...new Set(rules.flatMap((r) => [...(r.allowRoles ?? []), ...(r.requireRoles ?? [])]))];
  const map = new Map<string, string[]>();
  if (roles.length === 0) return map;
  const mappings = await tx.systemAccountMapping.findMany({ where: { role: { in: roles } }, select: { role: true, accountId: true } });
  for (const m of mappings) map.set(m.accountId, [...(map.get(m.accountId) ?? []), m.role]);
  return map;
}

interface AccountCheck {
  byId: Map<string, AccountLite>;
  /** The first problem of each refused account, in `ids` order; accepted accounts are absent. */
  problems: Map<string, AccountProblem>;
}

async function checkAccounts(
  tx: Tx,
  unique: readonly string[],
  ruleOf: (id: string) => PostableRule,
): Promise<AccountCheck> {
  const rules = unique.map(ruleOf);
  const needsControlMap = rules.some((r) => r.allowControl !== true);
  const alsoRestrict = [...new Set(rules.flatMap((r) => r.alsoRestrict ?? []))];
  const [accounts, control, allowed] = await Promise.all([
    tx.account.findMany({ where: { id: { in: [...unique] } }, select: ACCOUNT_LITE_SELECT }),
    needsControlMap ? loadRuleControlMap(tx, { alsoRestrict, inventoryGroup: rules.some((r) => r.inventoryGroup) }) : Promise.resolve(new Map<string, readonly RestrictedKind[]>()),
    loadAllowedRoleAccounts(tx, rules),
  ]);
  const byId = new Map(accounts.map((a) => [a.id, a]));
  const problems = new Map<string, AccountProblem>();
  for (const id of unique) {
    const acc = byId.get(id) ?? null;
    const problem = postableAccountProblem(acc, ruleOf(id), control.get(id) ?? null, allowed.get(id) ?? [])
      ?? (acc ? await groupProblem(tx, acc, ruleOf(id)) : null);
    if (problem) problems.set(id, problem);
  }
  return { byId, problems };
}

/** Loads the accounts and throws BusinessError (with an ACCOUNT_* code) on the first problem. */
export async function assertPostableAccounts(
  tx: Tx,
  ids: readonly string[],
  rule: PostableRule,
  opts: AssertPostableOptions = {},
): Promise<Map<string, AccountLite>> {
  const unique = [...new Set(ids)];
  if (opts.lockRows && unique.length > 0) {
    await tx.$queryRaw`SELECT id FROM accounts WHERE id IN (${Prisma.join([...unique].sort())}) ORDER BY id FOR UPDATE`;
  }
  const { byId, problems } = await checkAccounts(tx, unique, (id) => opts.lineRules?.get(id) ?? rule);
  const [first] = problems.values();
  if (first) throw new BusinessError(first.message, first.code);
  return byId;
}

/**
 * The same checks as assertPostableAccounts, without locking or throwing: account id -> why `rule`
 * refuses it. Accepted accounts are absent. For callers that report a problem per line instead of
 * failing the whole request (the cash book rows).
 */
export async function findAccountProblems(
  tx: Tx,
  ids: readonly string[],
  rule: PostableRule,
): Promise<Map<string, AccountProblem>> {
  const unique = [...new Set(ids)];
  if (unique.length === 0) return new Map();
  return (await checkAccounts(tx, unique, () => rule)).problems;
}

/** Single-account form of assertPostableAccounts. */
export async function assertPostableAccount(tx: Tx, accountId: string, rule: PostableRule): Promise<AccountLite> {
  const map = await assertPostableAccounts(tx, [accountId], rule);
  return map.get(accountId)!;
}

/**
 * The active accounts `rule` accepts, in the order the chart query returns them: the same checks as
 * assertPostableAccounts, for a picker that should offer only those (GET /api/coa/flat?rule=...).
 */
export async function listPostableAccountIds(tx: Tx, rule: PostableRule): Promise<Set<string>> {
  const [accounts, control, allowed] = await Promise.all([
    tx.account.findMany({ select: { ...ACCOUNT_LITE_SELECT, parentId: true } }),
    rule.allowControl === true ? Promise.resolve(new Map<string, readonly RestrictedKind[]>()) : loadRuleControlMap(tx, rule),
    loadAllowedRoleAccounts(tx, [rule]),
  ]);
  const parentOf = new Map(accounts.map((a) => [a.id, a.parentId]));
  const outsideRoot = rule.outsideGroupOf ? await outsideGroupId(tx, rule.outsideGroupOf) : null;
  const withinRoot = rule.withinGroupOf ? await mappedGroupId(tx, rule.withinGroupOf.role) : null;
  const outside = outsideRoot ? subtreeIds(parentOf, outsideRoot) : new Set<string>();
  const within = withinRoot ? subtreeIds(parentOf, withinRoot) : null;
  const ids = new Set<string>();
  for (const acc of accounts) {
    if (postableAccountProblem(acc, rule, control.get(acc.id) ?? null, allowed.get(acc.id) ?? [])) continue;
    if (outside.has(acc.id) || (within && !within.has(acc.id))) continue;
    ids.add(acc.id);
  }
  return ids;
}
