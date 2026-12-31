import { describe, it, expect } from 'vitest';
import { makeAutoTx } from '../../../__tests__/helpers/autoTx';
import { BusinessError } from '../../../utils/errors';
import { translateMessage } from '../../../i18n/translateMessage';
import { sourceKeys } from '../journalSource';
import {
  ACCOUNT_CONTROL,
  ACCRUAL_ACCOUNT_ROLES,
  ACCOUNT_GROUP,
  ACCOUNT_INACTIVE,
  ACCOUNT_NOT_FOUND,
  ACCOUNT_ROLE_REQUIRED,
  ACCOUNT_ROOT_TYPE,
  CONTROL_ACCOUNT_ROLES,
  DISPOSAL_PROCEEDS_RULE,
  DOCUMENT_RULE,
  EMPLOYEE_REGISTER_RULE,
  ENFORCED_REGISTER_ROLES,
  GA_VEHICLE_RULE,
  INVENTORY_ITEM,
  MANUAL_CONTROL_KINDS,
  OPENING_ACCOUNT_RULE,
  PAYMENT_REQUEST_RULE,
  PAYMENT_SPLIT_RECEIVE_DEBIT_RULE,
  PAYMENT_SPLIT_RULE,
  PURCHASE_LINE_INVENTORY,
  PURCHASE_ASSET_LINE_RULE,
  PURCHASE_LINE_RULE,
  REGISTER_ACCOUNT_ROLES,
  SALES_LINE_RULE,
  STOCK_OFFSET_RULE,
  TEMPLATE_RULE,
  TAX_ACCOUNT_ROLES,
  WITHHELD_TAX_ACCOUNT_NUMBER,
  assertPostableAccount,
  assertPostableAccounts,
  cashBookRule,
  findAccountProblems,
  isControlAccount,
  listPostableAccountIds,
  loadControlAccountMap,
  manualCancelRule,
  manualJournalRule,
  postableAccountProblem,
  restrictedKindProblem,
  type AccountLite,
} from '../accountGuard';

const acc = (over: Partial<AccountLite> = {}): AccountLite => ({
  id: 'a-1', accountNumber: '6.16', name: 'Beban Sewa', rootType: 'EXPENSE', isGroup: false, isActive: true, ...over,
});
const rule = { label: 'Akun lawan' };

describe('control account lists', () => {
  it('holds the subledger roles, without PROJECT_GUARANTEE or tax', () => {
    expect([...CONTROL_ACCOUNT_ROLES].sort()).toEqual(
      ['ACCRUED_PAYABLE', 'AP', 'AR', 'CUSTOMER_DEPOSIT', 'INVENTORY', 'VENDOR_DEPOSIT'],
    );
    expect(CONTROL_ACCOUNT_ROLES).not.toContain('PROJECT_GUARANTEE');
    expect(TAX_ACCOUNT_ROLES).toEqual(['TAX_INPUT', 'TAX_OUTPUT']);
  });
});

describe('postableAccountProblem', () => {
  it('accepts an active detail account', () => {
    expect(postableAccountProblem(acc(), rule, null)).toBeNull();
  });

  it('rejects a missing account', () => {
    expect(postableAccountProblem(null, rule, null)?.code).toBe(ACCOUNT_NOT_FOUND);
  });

  it('rejects a group account, before the inactive check', () => {
    const p = postableAccountProblem(acc({ isGroup: true, isActive: false }), rule, null);
    expect(p?.code).toBe(ACCOUNT_GROUP);
    expect(p?.message).toMatch(/akun grup/);
  });

  it('rejects an inactive account', () => {
    const p = postableAccountProblem(acc({ isActive: false }), rule, null);
    expect(p?.code).toBe(ACCOUNT_INACTIVE);
    expect(p?.message).toMatch(/tidak aktif/);
  });

  it('rejects a root type outside the rule', () => {
    const p = postableAccountProblem(acc(), { ...rule, rootTypes: ['REVENUE'] }, null);
    expect(p).toEqual({
      code: ACCOUNT_ROOT_TYPE,
      message: 'Akun lawan: akun 6.16 Beban Sewa bertipe EXPENSE, seharusnya REVENUE.',
    });
  });

  it('rejects a control account unless allowed', () => {
    const ar = acc({ accountNumber: '1.2.1', name: 'Piutang Usaha (Dagang)', rootType: 'ASSET' });
    const p = postableAccountProblem(ar, { ...rule, controlHint: 'Gunakan modul Pembayaran.' }, ['AR']);
    expect(p?.code).toBe(ACCOUNT_CONTROL);
    expect(p?.message).toBe(
      'Akun lawan: akun 1.2.1 Piutang Usaha (Dagang) adalah akun kontrol Piutang Usaha dan tidak boleh diposting langsung. Gunakan modul Pembayaran.',
    );
    expect(postableAccountProblem(ar, { ...rule, allowControl: true }, ['AR'])).toBeNull();
    expect(postableAccountProblem(ar, { ...rule, allowControl: ['AR'] }, ['AR'])).toBeNull();
    expect(postableAccountProblem(ar, { ...rule, allowControl: ['AP'] }, ['AR'])?.code).toBe(ACCOUNT_CONTROL);
  });

  it('messages translate to English', () => {
    const p = postableAccountProblem(acc({ accountNumber: '1.4.1', name: 'Persediaan Beras', rootType: 'ASSET' }), rule, [INVENTORY_ITEM]);
    expect(translateMessage(p!.message, 'en')).toBe(
      'Akun lawan: account 1.4.1 Persediaan Beras is a control account (item inventory) and cannot be posted to directly.',
    );
  });
});

const ACCOUNTS: Record<string, AccountLite> = {
  exp: acc({ id: 'exp' }),
  ar: acc({ id: 'ar', accountNumber: '1.2.1', name: 'Piutang', rootType: 'ASSET' }),
  item: acc({ id: 'item', accountNumber: '1.4.1', name: 'Persediaan Beras', rootType: 'ASSET' }),
  ppn: acc({ id: 'ppn', accountNumber: '2.1.3', name: 'PPN Keluaran', rootType: 'LIABILITY' }),
  grp: acc({ id: 'grp', accountNumber: '6', name: 'Beban', isGroup: true }),
};

function tx() {
  return makeAutoTx({
    'account.findMany': (args: any) => args.where.id.in.map((id: string) => ACCOUNTS[id]).filter(Boolean),
    'systemAccountMapping.findMany': (args: any) =>
      [{ role: 'AR', accountId: 'ar' }, { role: 'TAX_OUTPUT', accountId: 'ppn' }].filter((m) => args.where.role.in.includes(m.role)),
    'inventoryItem.findMany': () => [{ accountId: 'item' }, { accountId: 'ar' }],
  });
}

async function codeOf(p: Promise<unknown>): Promise<string | undefined> {
  try {
    await p;
  } catch (e) {
    if (e instanceof BusinessError) return e.code;
    throw e;
  }
  return undefined;
}

describe('assertPostableAccounts', () => {
  it('returns the accounts when all are postable', async () => {
    const { tx: t } = tx();
    const map = await assertPostableAccounts(t, ['exp', 'exp', 'ppn'], rule);
    expect([...map.keys()].sort()).toEqual(['exp', 'ppn']);
  });

  it('reads the control map through tx: role and item inventory accounts', async () => {
    const { tx: t, fn } = tx();
    expect(await codeOf(assertPostableAccounts(t, ['exp', 'ar'], rule))).toBe(ACCOUNT_CONTROL);
    expect(await codeOf(assertPostableAccount(t, 'item', rule))).toBe(ACCOUNT_CONTROL);
    expect(fn('inventoryItem.findMany')).toHaveBeenCalledWith({
      where: { accountId: { not: null }, account: { rootType: 'ASSET' } },
      select: { accountId: true },
      distinct: ['accountId'],
    });
  });

  it('a role mapping wins over the item-account kind', async () => {
    const { tx: t } = tx();
    expect(await isControlAccount(t, 'ar')).toBe('AR');
    expect(await isControlAccount(t, 'item')).toBe(INVENTORY_ITEM);
    expect(await isControlAccount(t, 'exp')).toBeNull();
  });

  it('restricts tax accounts only when the rule opts in', async () => {
    const { tx: t } = tx();
    expect(await codeOf(assertPostableAccount(t, 'ppn', { ...rule, alsoRestrict: TAX_ACCOUNT_ROLES }))).toBe(ACCOUNT_CONTROL);
    await expect(assertPostableAccount(t, 'ppn', rule)).resolves.toMatchObject({ id: 'ppn' });
  });

  it('skips the control map when every control account is allowed', async () => {
    const { tx: t, fn } = tx();
    await assertPostableAccount(t, 'ar', { ...rule, allowControl: true });
    expect(fn('systemAccountMapping.findMany')).not.toHaveBeenCalled();
  });

  it('an account mapped under several roles is postable only when every role is allowed', async () => {
    // 2.1.1 doubles as AP and GRNI; rows come back in either order.
    for (const rows of [
      [{ role: 'AP', accountId: 'ap' }, { role: 'ACCRUED_PAYABLE', accountId: 'ap' }],
      [{ role: 'ACCRUED_PAYABLE', accountId: 'ap' }, { role: 'AP', accountId: 'ap' }],
    ]) {
      const { tx: t } = makeAutoTx({
        'account.findMany': () => [acc({ id: 'ap', accountNumber: '2.1.1', name: 'Hutang Usaha', rootType: 'LIABILITY' })],
        'systemAccountMapping.findMany': () => rows,
      });
      expect(await codeOf(assertPostableAccount(t, 'ap', { ...rule, allowControl: ['ACCRUED_PAYABLE'] }))).toBe(ACCOUNT_CONTROL);
      expect(await codeOf(assertPostableAccount(t, 'ap', { ...rule, allowControl: ['AP'] }))).toBe(ACCOUNT_CONTROL);
      await expect(assertPostableAccount(t, 'ap', { ...rule, allowControl: ['AP', 'ACCRUED_PAYABLE'] })).resolves.toMatchObject({ id: 'ap' });
      expect(await isControlAccount(t, 'ap')).toBe('AP');
    }
  });

  it('a former party-role account keeps its role: AR needs journal.control, a deposit is never manual', async () => {
    const { tx: t } = makeAutoTx({
      'account.findMany': (args: any) =>
        [
          acc({ id: 'old-ar', accountNumber: '1.2.9', name: 'Piutang Lama' }),
          acc({ id: 'old-dep', accountNumber: '2.1.9', name: 'Uang Muka Lama', rootType: 'LIABILITY' }),
        ].filter((a) => args.where.id.in.includes(a.id)),
      'systemAccountMapping.findMany': () => [{ role: 'AR', accountId: 'ar' }, { role: 'CUSTOMER_DEPOSIT', accountId: 'cdep' }],
      'journalEntry.findMany': () => [
        { sourceKey: sourceKeys.remap('AR', 'old-ar', 'ar', '2170-01-31'), createdAt: new Date('2170-01-31') },
        { sourceKey: sourceKeys.remap('CUSTOMER_DEPOSIT', 'old-dep', 'cdep', '2170-01-31'), createdAt: new Date('2170-01-31') },
      ],
    });
    expect(await codeOf(assertPostableAccount(t, 'old-ar', manualJournalRule(false)))).toBe(ACCOUNT_CONTROL);
    await expect(assertPostableAccount(t, 'old-ar', manualJournalRule(true))).resolves.toMatchObject({ id: 'old-ar' });
    expect(await codeOf(assertPostableAccount(t, 'old-dep', manualJournalRule(true)))).toBe(ACCOUNT_CONTROL);
    expect(await codeOf(assertPostableAccount(t, 'old-ar', TEMPLATE_RULE))).toBe(ACCOUNT_CONTROL);
    expect(await isControlAccount(t, 'old-dep')).toBe('CUSTOMER_DEPOSIT');
  });

  it('reports missing and group accounts', async () => {
    const { tx: t } = tx();
    expect(await codeOf(assertPostableAccount(t, 'nope', rule))).toBe(ACCOUNT_NOT_FOUND);
    expect(await codeOf(assertPostableAccount(t, 'grp', rule))).toBe(ACCOUNT_GROUP);
  });
});

describe('named rules', () => {
  const ar = acc({ accountNumber: '1.2.1', name: 'Piutang Usaha (Dagang)', rootType: 'ASSET' });
  const kindsOk = (r: Parameters<typeof postableAccountProblem>[1], kind: Parameters<typeof postableAccountProblem>[2]) =>
    postableAccountProblem(ar, r, kind) === null;

  it('manual journal kinds = every control role except the deposits, plus item inventory, tax, the asset registers and retained earnings', () => {
    const deposits = ['CUSTOMER_DEPOSIT', 'VENDOR_DEPOSIT'];
    expect([...MANUAL_CONTROL_KINDS].sort()).toEqual(
      [...CONTROL_ACCOUNT_ROLES.filter((r) => !deposits.includes(r)), INVENTORY_ITEM, ...TAX_ACCOUNT_ROLES, 'FIXED_ASSET', 'ACCUM_DEPRECIATION', 'RETAINED_EARNINGS'].sort(),
    );
  });

  it('manualJournalRule(false) refuses control and tax accounts, naming the journal.control right', () => {
    const r = manualJournalRule(false);
    expect(r.alsoRestrict).toEqual([...TAX_ACCOUNT_ROLES, ...ENFORCED_REGISTER_ROLES, ...ACCRUAL_ACCOUNT_ROLES, 'RETAINED_EARNINGS']);
    for (const kind of [...MANUAL_CONTROL_KINDS, 'CUSTOMER_DEPOSIT', 'VENDOR_DEPOSIT'] as const) expect(kindsOk(r, [kind]), kind).toBe(false);
    expect(postableAccountProblem(ar, r, ['AR'])?.message).toBe(
      'Akun jurnal: akun 1.2.1 Piutang Usaha (Dagang) adalah akun kontrol Piutang Usaha dan tidak boleh diposting langsung. Butuh hak Jurnal ke akun kontrol (journal.control); akun uang muka hanya lewat modul Uang Muka.',
    );
    expect(kindsOk(r, null)).toBe(true);
  });

  it('manualJournalRule(true) allows control and tax accounts but never the deposit accounts', () => {
    const r = manualJournalRule(true);
    for (const kind of MANUAL_CONTROL_KINDS) expect(kindsOk(r, [kind]), kind).toBe(true);
    expect(kindsOk(r, ['CUSTOMER_DEPOSIT'])).toBe(false);
    expect(kindsOk(r, ['VENDOR_DEPOSIT'])).toBe(false);
  });

  it('manualCancelRule: without journal.control every control, deposit and tax kind is refused; with it all may be reversed', () => {
    const all = [...MANUAL_CONTROL_KINDS, 'CUSTOMER_DEPOSIT', 'VENDOR_DEPOSIT'] as const;
    for (const kind of all) expect(restrictedKindProblem(ar, manualCancelRule(false, 'MANUAL'), [kind])?.code, kind).toBe(ACCOUNT_CONTROL);
    for (const kind of all) expect(restrictedKindProblem(ar, manualCancelRule(true, 'MANUAL'), [kind]), kind).toBeNull();
    expect(manualCancelRule(false, 'MANUAL').alsoRestrict).toEqual([...TAX_ACCOUNT_ROLES, ...ENFORCED_REGISTER_ROLES, ...ACCRUAL_ACCOUNT_ROLES, 'RETAINED_EARNINGS']);
    expect(restrictedKindProblem(ar, manualCancelRule(false, 'MANUAL'), null)).toBeNull();
    // Only the control part: an inactive or group account does not stop a reversal.
    expect(restrictedKindProblem(acc({ isActive: false, isGroup: true }), manualCancelRule(false, 'MANUAL'), null)).toBeNull();
    expect(translateMessage(restrictedKindProblem(ar, manualCancelRule(false, 'MANUAL'), ['INVENTORY'])!.message, 'en')).toBe(
      'Journal cancel: account 1.2.1 Piutang Usaha (Dagang) is a control account (Inventory) and cannot be posted to directly. Cancelling a journal that holds a control account requires the Journal to control accounts right (journal.control).',
    );
  });

  it('TEMPLATE_RULE refuses every control and tax account', () => {
    for (const kind of [...MANUAL_CONTROL_KINDS, 'CUSTOMER_DEPOSIT', 'VENDOR_DEPOSIT'] as const) expect(kindsOk(TEMPLATE_RULE, [kind]), kind).toBe(false);
    expect(TEMPLATE_RULE.alsoRestrict).toEqual([...TAX_ACCOUNT_ROLES, ...ENFORCED_REGISTER_ROLES, ...ACCRUAL_ACCOUNT_ROLES, 'RETAINED_EARNINGS']);
  });

  describe('the accrual account 1.2.6 (step 12, number 13)', () => {
    const unbilled = acc({ accountNumber: '1.2.6', name: 'Piutang Akrual', rootType: 'ASSET' });
    const problem = (r: Parameters<typeof postableAccountProblem>[1]) => postableAccountProblem(unbilled, r, ['UNBILLED_RECEIVABLE']);

    it.each([
      ['a manual journal with journal.control', manualJournalRule(true)],
      ['a manual journal', manualJournalRule(false)],
      ['a recurring template', TEMPLATE_RULE],
      ['the cash book, control rows allowed', cashBookRule(true)],
      ['the cash book', cashBookRule(false)],
      ['a payment request', PAYMENT_REQUEST_RULE],
      ['an opening balance', OPENING_ACCOUNT_RULE],
      ['the offset of a stock movement', STOCK_OFFSET_RULE],
      ['the proceeds of a disposal', DISPOSAL_PROCEEDS_RULE],
    ])('is closed to %s, and the rule asks for its mapping', (_name, r) => {
      expect(problem(r)?.code).toBe(ACCOUNT_CONTROL);
      expect(r.alsoRestrict).toContain('UNBILLED_RECEIVABLE');
    });

    it('the refusal says what fills it, in both languages', () => {
      const message = problem(manualJournalRule(true))!.message;
      expect(message).toBe('Akun jurnal: akun 1.2.6 Piutang Akrual adalah akun kontrol Piutang Belum Ditagih dan tidak boleh diposting langsung. Piutang Belum Ditagih hanya diisi akrual akhir bulan.');
      expect(translateMessage(message, 'en')).toBe('Journal account: account 1.2.6 Piutang Akrual is a control account (Unbilled Receivables) and cannot be posted to directly. Unbilled Receivables is filled only by the month-end accrual.');
    });
  });

  describe('register accounts (plan step 10 §2.9)', () => {
    const guarantee = acc({ accountNumber: '1.8', name: 'Jaminan Tender', rootType: 'ASSET' });
    const refused = (r: Parameters<typeof postableAccountProblem>[1]) =>
      REGISTER_ACCOUNT_ROLES.filter((kind) => postableAccountProblem(guarantee, r, [kind])?.code === ACCOUNT_CONTROL);

    it('enforces every register role', () => {
      expect([...ENFORCED_REGISTER_ROLES]).toEqual(['FIXED_ASSET', 'ACCUM_DEPRECIATION', 'PROJECT_GUARANTEE', 'EMPLOYEE_ADVANCE', 'EMPLOYEE_REIMBURSE_PAYABLE']);
    });

    it('each rule refuses the register kinds of the plan table', () => {
      const employeeAndGuarantee = ['PROJECT_GUARANTEE', 'EMPLOYEE_ADVANCE', 'EMPLOYEE_REIMBURSE_PAYABLE'];
      expect(refused(manualJournalRule(true))).toEqual(employeeAndGuarantee);
      expect(refused(PAYMENT_REQUEST_RULE)).toEqual(REGISTER_ACCOUNT_ROLES.filter((r) => r !== 'FIXED_ASSET'));
      for (const r of [manualJournalRule(false), TEMPLATE_RULE, cashBookRule(true), cashBookRule(false), STOCK_OFFSET_RULE]) {
        expect(refused(r), r.label).toEqual([...REGISTER_ACCOUNT_ROLES]);
      }
      expect(refused(EMPLOYEE_REGISTER_RULE)).toEqual([]);
      // A shared account still needs every one of its kinds allowed.
      expect(kindsOk(PAYMENT_REQUEST_RULE, ['FIXED_ASSET', INVENTORY_ITEM])).toBe(false);
      expect(kindsOk(EMPLOYEE_REGISTER_RULE, ['ACCRUED_PAYABLE', 'EMPLOYEE_ADVANCE'])).toBe(false);
    });

    it('a journal menu cancel without the right takes only the advance line of a cash book journal', () => {
      const cancel = (source: Parameters<typeof manualCancelRule>[1]) =>
        REGISTER_ACCOUNT_ROLES.filter((kind) => !restrictedKindProblem(guarantee, manualCancelRule(false, source), [kind]));
      expect(cancel('CASH_BOOK')).toEqual(['EMPLOYEE_ADVANCE']);
      for (const source of ['MANUAL', 'IMPORT', 'RECURRING', null] as const) expect(cancel(source), String(source)).toEqual([]);
    });

    it('the message names the module of the register, or the right that opens an asset account', () => {
      const text = (r: Parameters<typeof postableAccountProblem>[1], kind: 'PROJECT_GUARANTEE' | 'ACCUM_DEPRECIATION' | 'EMPLOYEE_REIMBURSE_PAYABLE') =>
        postableAccountProblem(guarantee, r, [kind])!.message;
      expect(text(manualJournalRule(true), 'PROJECT_GUARANTEE')).toBe(
        'Akun jurnal: akun 1.8 Jaminan Tender adalah akun kontrol Uang Jaminan Proyek dan tidak boleh diposting langsung. Setoran dan penyelesaian jaminan hanya lewat modul Uang Jaminan Proyek.',
      );
      expect(text(manualJournalRule(false), 'ACCUM_DEPRECIATION')).toContain('Butuh hak Jurnal ke akun kontrol (journal.control), atau gunakan modul Aset Tetap.');
      expect(translateMessage(text(TEMPLATE_RULE, 'EMPLOYEE_REIMBURSE_PAYABLE'), 'en')).toBe(
        'Template account: account 1.8 Jaminan Tender is a control account (Employee reimbursement payable) and cannot be posted to directly. The employee reimbursement payable is posted only through Payment Requests.',
      );
    });

    it('an account a fixed asset uses is a register account without a mapping, only for the roles asked for', async () => {
      const { tx: t, fn } = makeAutoTx({
        'fixedAsset.findMany': (args: any) => (args.distinct[0] === 'accumulatedDepAccountId' ? [{ accumulatedDepAccountId: '1.7.4' }] : [{ assetAccountId: '1.6.4' }]),
      });
      expect([...(await loadControlAccountMap(t, ['ACCUM_DEPRECIATION']))]).toEqual([['1.7.4', ['ACCUM_DEPRECIATION']]]);
      expect([...(await loadControlAccountMap(t, REGISTER_ACCOUNT_ROLES))]).toEqual([['1.6.4', ['FIXED_ASSET']], ['1.7.4', ['ACCUM_DEPRECIATION']]]);
      fn('fixedAsset.findMany').mockClear();
      expect((await loadControlAccountMap(t, TAX_ACCOUNT_ROLES)).size).toBe(0);
      expect(fn('fixedAsset.findMany')).not.toHaveBeenCalled();
    });

    it('a register role does not hide that the account also holds item stock', async () => {
      const { tx: t } = makeAutoTx({
        'account.findMany': () => [acc({ id: 'item', accountNumber: '1.6.4', name: 'Mesin', rootType: 'ASSET' })],
        'inventoryItem.findMany': () => [{ accountId: 'item' }],
        'systemAccountMapping.findMany': () => [{ role: 'FIXED_ASSET', accountId: 'item' }],
      });
      expect((await loadControlAccountMap(t, ['FIXED_ASSET'])).get('item')).toEqual([INVENTORY_ITEM, 'FIXED_ASSET']);
    });
  });

  it('DOCUMENT_RULE allows every control account but still needs an active detail account', () => {
    expect(kindsOk(DOCUMENT_RULE, ['AR', 'CUSTOMER_DEPOSIT', 'INVENTORY_ITEM'])).toBe(true);
    expect(postableAccountProblem(acc({ isGroup: true }), DOCUMENT_RULE, null)?.code).toBe(ACCOUNT_GROUP);
    expect(postableAccountProblem(acc({ isActive: false }), DOCUMENT_RULE, null)?.code).toBe(ACCOUNT_INACTIVE);
  });

  it('rule messages translate to English', () => {
    expect(translateMessage(postableAccountProblem(ar, manualJournalRule(false), ['AR'])!.message, 'en')).toBe(
      'Journal account: account 1.2.1 Piutang Usaha (Dagang) is a control account (Receivables) and cannot be posted to directly. Requires the Journal to control accounts right (journal.control); deposit accounts only through the Deposits module.',
    );
    expect(translateMessage(postableAccountProblem(ar, manualJournalRule(true), ['CUSTOMER_DEPOSIT'])!.message, 'en')).toBe(
      'Journal account: account 1.2.1 Piutang Usaha (Dagang) is a control account (Customer deposit) and cannot be posted to directly. Deposit accounts can only be corrected through the Deposits module.',
    );
    expect(translateMessage(postableAccountProblem(ar, TEMPLATE_RULE, ['TAX_OUTPUT'])!.message, 'en')).toBe(
      'Template account: account 1.2.1 Piutang Usaha (Dagang) is a control account (Output VAT) and cannot be posted to directly. Recurring journal templates cannot use control or tax accounts.',
    );
  });
});

describe('OPENING_ACCOUNT_RULE (E2-R11)', () => {
  const check = (over: Partial<AccountLite>, kinds: readonly string[] | null = null) =>
    postableAccountProblem(acc(over), OPENING_ACCOUNT_RULE, kinds as any)?.code ?? null;

  it('refuses revenue and expense accounts', () => {
    expect(check({ accountNumber: '4.1', name: 'Penjualan', rootType: 'REVENUE' })).toBe(ACCOUNT_ROOT_TYPE);
    expect(check({ accountNumber: '6.16', rootType: 'EXPENSE' })).toBe(ACCOUNT_ROOT_TYPE);
  });

  it.each([
    ['1.4.1 item inventory', INVENTORY_ITEM],
    ['1.2.1 receivable', 'AR'],
    ['2.1.1 payable', 'AP'],
    ['1.3 supplier deposit', 'VENDOR_DEPOSIT'],
    ['2.1.3 customer deposit', 'CUSTOMER_DEPOSIT'],
    ['2.2.3 GRNI', 'ACCRUED_PAYABLE'],
    ['1.4.0 inventory', 'INVENTORY'],
  ])('refuses the control account %s and points to the party / stock path', (_name, kind) => {
    const problem = postableAccountProblem(acc({ rootType: 'ASSET' }), OPENING_ACCOUNT_RULE, [kind as any]);
    expect(problem?.code).toBe(ACCOUNT_CONTROL);
    expect(problem?.message).toContain('saldo awal pihak');
  });

  it('accepts cash, input VAT, retained earnings and fixed assets', () => {
    // Tax roles are not restricted by this rule, so the control map never lists them for it.
    expect(OPENING_ACCOUNT_RULE.alsoRestrict).toEqual(ACCRUAL_ACCOUNT_ROLES);
    expect(check({ accountNumber: '1.1.1', rootType: 'ASSET' })).toBeNull();
    expect(check({ accountNumber: '1.5.1', rootType: 'ASSET' })).toBeNull();
    expect(check({ accountNumber: '3.2', rootType: 'EQUITY' })).toBeNull();
    expect(check({ accountNumber: '1.6.1', rootType: 'ASSET' })).toBeNull();
    expect(check({ accountNumber: '2.4', rootType: 'LIABILITY' })).toBeNull();
  });
});

describe('PURCHASE_LINE_RULE (E5-R10, decision #9)', () => {
  // A small chart: 1.4 holds the INVENTORY account 1.4.0; 1.5.1 is mapped to PREPAID_EXPENSE.
  const CHART: (AccountLite & { parentId: string | null })[] = [
    { ...acc({ id: 'g14', accountNumber: '1.4', name: 'Persediaan', rootType: 'ASSET', isGroup: true }), parentId: null },
    { ...acc({ id: 'inv', accountNumber: '1.4.0', name: 'Persediaan (Umum)', rootType: 'ASSET' }), parentId: 'g14' },
    { ...acc({ id: 'inv1', accountNumber: '1.4.1', name: 'Persediaan Gabah', rootType: 'ASSET' }), parentId: 'g14' },
    { ...acc({ id: 'odd', accountNumber: '1.4.9', name: 'Beban salah tempat', rootType: 'EXPENSE' }), parentId: 'g14' },
    { ...acc({ id: 'cash', accountNumber: '1.1.1', name: 'Kas Kecil', rootType: 'ASSET' }), parentId: null },
    { ...acc({ id: 'pre1', accountNumber: '1.5.1', name: 'Sewa Dibayar Dimuka', rootType: 'ASSET' }), parentId: null },
    { ...acc({ id: 'pre2', accountNumber: '1.5.2', name: 'Asuransi Dibayar Dimuka', rootType: 'ASSET' }), parentId: null },
    { ...acc({ id: 'emp', accountNumber: '1.5.6', name: 'Uang Muka Karyawan', rootType: 'ASSET' }), parentId: null },
    { ...acc({ id: 'fa', accountNumber: '1.6.1', name: 'Mesin', rootType: 'ASSET' }), parentId: null },
    { ...acc({ id: 'ppn', accountNumber: '1.7.1', name: 'PPN Masukan', rootType: 'ASSET' }), parentId: null },
    { ...acc({ id: 'exp', accountNumber: '6.5', name: 'Beban Pemeliharaan', rootType: 'EXPENSE' }), parentId: null },
    { ...acc({ id: 'exp-pf', accountNumber: '6.6', name: 'Beban Dibayar Dimuka Ganda', rootType: 'EXPENSE' }), parentId: null },
    { ...acc({ id: 'grp6', accountNumber: '6', name: 'Beban', rootType: 'EXPENSE', isGroup: true }), parentId: null },
    { ...acc({ id: 'off', accountNumber: '6.9', name: 'Beban Lama', rootType: 'EXPENSE', isActive: false }), parentId: null },
    { ...acc({ id: 'rev', accountNumber: '4.1', name: 'Penjualan', rootType: 'REVENUE' }), parentId: null },
  ];
  const MAPPINGS = [
    { role: 'INVENTORY', accountId: 'inv' },
    { role: 'PREPAID_EXPENSE', accountId: 'pre1' },
    { role: 'PREPAID_EXPENSE', accountId: 'pre2' },
    { role: 'EMPLOYEE_ADVANCE', accountId: 'emp' },
    { role: 'FIXED_ASSET', accountId: 'fa' },
    { role: 'TAX_INPUT', accountId: 'ppn' },
    // An expense account mapped as fixed asset too: restricted although its root type passes.
    { role: 'FIXED_ASSET', accountId: 'exp-pf' },
  ];

  function chartTx() {
    return makeAutoTx({
      'account.findMany': (args: any) => (args?.where?.id?.in ? CHART.filter((a) => args.where.id.in.includes(a.id)) : CHART),
      'account.findUnique': (args: any) => CHART.find((a) => a.id === args.where.id) ?? null,
      'systemAccountMapping.findMany': (args: any) => MAPPINGS.filter((m) => args.where.role.in.includes(m.role)),
      'systemAccountMapping.findFirst': (args: any) => {
        const m = MAPPINGS.find((x) => x.role === args.where.role);
        return m ? { account: { parentId: CHART.find((a) => a.id === m.accountId)?.parentId ?? null } } : null;
      },
      'inventoryItem.findMany': () => [{ accountId: 'inv1' }],
    });
  }

  it('accepts an active detail expense account and the accounts mapped to PREPAID_EXPENSE', async () => {
    const { tx: t } = chartTx();
    const map = await assertPostableAccounts(t, ['exp', 'pre1', 'pre2'], PURCHASE_LINE_RULE);
    expect([...map.keys()].sort()).toEqual(['exp', 'pre1', 'pre2']);
  });

  it.each([
    ['1.1.1 cash (ASSET, not prepaid)', 'cash', ACCOUNT_ROOT_TYPE],
    ['1.4.0 inventory', 'inv', ACCOUNT_ROOT_TYPE],
    ['1.4.1 item inventory', 'inv1', ACCOUNT_ROOT_TYPE],
    ['1.4.9 expense inside the inventory group', 'odd', PURCHASE_LINE_INVENTORY],
    ['1.5.6 employee advance', 'emp', ACCOUNT_ROOT_TYPE],
    ['1.6.1 fixed asset', 'fa', ACCOUNT_ROOT_TYPE],
    ['1.7.1 input VAT', 'ppn', ACCOUNT_ROOT_TYPE],
    ['6.6 expense mapped as fixed asset', 'exp-pf', ACCOUNT_CONTROL],
    ['6 group', 'grp6', ACCOUNT_GROUP],
    ['6.9 inactive', 'off', ACCOUNT_INACTIVE],
    ['4.1 revenue', 'rev', ACCOUNT_ROOT_TYPE],
    ['a missing account', 'nope', ACCOUNT_NOT_FOUND],
  ])('refuses %s', async (_name, id, code) => {
    const { tx: t } = chartTx();
    expect(await codeOf(assertPostableAccount(t, id, PURCHASE_LINE_RULE))).toBe(code);
  });

  it('a prepaid account is still refused when it is also a control or restricted account', () => {
    const prepaid = acc({ accountNumber: '1.5.1', name: 'Sewa Dibayar Dimuka', rootType: 'ASSET' });
    expect(postableAccountProblem(prepaid, PURCHASE_LINE_RULE, null, ['PREPAID_EXPENSE'])).toBeNull();
    expect(postableAccountProblem(prepaid, PURCHASE_LINE_RULE, null, [])?.code).toBe(ACCOUNT_ROOT_TYPE);
    expect(postableAccountProblem(prepaid, PURCHASE_LINE_RULE, ['FIXED_ASSET'], ['PREPAID_EXPENSE'])?.code).toBe(ACCOUNT_CONTROL);
    expect(PURCHASE_LINE_RULE.alsoRestrict).toContain('ACCUM_DEPRECIATION');
    expect(postableAccountProblem(prepaid, PURCHASE_LINE_RULE, ['INVENTORY'], ['PREPAID_EXPENSE'])?.code).toBe(ACCOUNT_CONTROL);
    expect(postableAccountProblem({ ...prepaid, isGroup: true }, PURCHASE_LINE_RULE, null, ['PREPAID_EXPENSE'])?.code).toBe(ACCOUNT_GROUP);
    expect(postableAccountProblem({ ...prepaid, isActive: false }, PURCHASE_LINE_RULE, null, ['PREPAID_EXPENSE'])?.code).toBe(ACCOUNT_INACTIVE);
  });

  it('allowRoles reads only the current mapping, and only for a rule that has it', async () => {
    const { tx: t, fn } = chartTx();
    await assertPostableAccount(t, 'exp', { label: 'Akun lawan', allowControl: true });
    expect(fn('systemAccountMapping.findMany')).not.toHaveBeenCalled();
    await assertPostableAccount(t, 'pre1', PURCHASE_LINE_RULE);
    expect(fn('systemAccountMapping.findMany')).toHaveBeenCalledWith({
      where: { role: { in: ['PREPAID_EXPENSE'] } }, select: { role: true, accountId: true },
    });
  });

  it('lists exactly the accounts the rule accepts (the picker of GET /coa/flat?rule=purchase_line)', async () => {
    const { tx: t } = chartTx();
    expect([...(await listPostableAccountIds(t, PURCHASE_LINE_RULE))].sort()).toEqual(['exp', 'pre1', 'pre2']);
  });

  it('PURCHASE_ASSET_LINE_RULE takes an ASSET account mapped to FIXED_ASSET only (E8-R4)', async () => {
    const { tx: t } = chartTx();
    expect([...(await listPostableAccountIds(t, PURCHASE_ASSET_LINE_RULE))]).toEqual(['fa']);
    for (const [id, code] of [
      ['exp', ACCOUNT_ROOT_TYPE], ['exp-pf', ACCOUNT_ROOT_TYPE], ['pre1', ACCOUNT_ROLE_REQUIRED], ['inv1', ACCOUNT_ROLE_REQUIRED], ['ppn', ACCOUNT_ROLE_REQUIRED],
    ] as const) expect(await codeOf(assertPostableAccount(t, id, PURCHASE_ASSET_LINE_RULE)), id).toBe(code);
    // Mapped to another register, tax or control role as well: the asset line must not move that balance.
    const mesin = acc({ accountNumber: '1.6.4', name: 'Mesin', rootType: 'ASSET' });
    expect(postableAccountProblem(mesin, PURCHASE_ASSET_LINE_RULE, ['FIXED_ASSET'], ['FIXED_ASSET'])).toBeNull();
    for (const kind of ['ACCUM_DEPRECIATION', 'TAX_INPUT', 'INVENTORY'] as const) {
      expect(postableAccountProblem(mesin, PURCHASE_ASSET_LINE_RULE, [kind, 'FIXED_ASSET'], ['FIXED_ASSET'])?.code, kind).toBe(ACCOUNT_CONTROL);
    }
    expect(translateMessage(postableAccountProblem(mesin, PURCHASE_ASSET_LINE_RULE, ['TAX_INPUT'], ['FIXED_ASSET'])!.message, 'en')).toBe(
      'Fixed asset account of a purchase invoice line: account 1.6.4 Mesin is a control account (Input VAT) and cannot be posted to directly. Choose a fixed asset account that no other role uses.',
    );
  });

  it('messages translate to English', () => {
    const fa = acc({ accountNumber: '6.6', name: 'Beban Ganda' });
    expect(translateMessage(postableAccountProblem(fa, PURCHASE_LINE_RULE, ['FIXED_ASSET'])!.message, 'en')).toBe(
      'Purchase Invoice line account: account 6.6 Beban Ganda is a control account (Fixed asset) and cannot be posted to directly. Choose an expense or prepaid expense account.',
    );
    const cash = acc({ accountNumber: '1.1.1', name: 'Kas Kecil', rootType: 'ASSET' });
    expect(postableAccountProblem(cash, PURCHASE_LINE_RULE, null)!.message).toBe(
      'Akun baris Invoice pembelian: akun 1.1.1 Kas Kecil bertipe ASSET, seharusnya EXPENSE atau akun yang dipetakan sebagai Biaya Dibayar Dimuka di Akun Sistem.',
    );
    expect(translateMessage(postableAccountProblem(cash, PURCHASE_LINE_RULE, null)!.message, 'en')).toBe(
      'Purchase Invoice line account: account 1.1.1 Kas Kecil is of type ASSET; expected EXPENSE or an account mapped as Prepaid expense in System Accounts.',
    );
  });
});

describe('step 8 account rules (plan §2.9): SALES_LINE, PAYMENT_SPLIT, cash book, GA vehicle', () => {
  // A small chart: 1.1.1 and 1.1.2 are mapped to CASH; 1.1.10 only shares the 1.1.1 prefix. 1.5.4 is
  // the withheld income tax account the chart names without a role.
  const CHART: (AccountLite & { parentId: string | null })[] = [
    { ...acc({ id: 'g11', accountNumber: '1.1', name: 'Kas dan Bank', rootType: 'ASSET', isGroup: true }), parentId: null },
    { ...acc({ id: 'cash', accountNumber: '1.1.1', name: 'Petty Cash', rootType: 'ASSET' }), parentId: 'g11' },
    { ...acc({ id: 'bank', accountNumber: '1.1.2', name: 'Bank BRI', rootType: 'ASSET' }), parentId: 'g11' },
    { ...acc({ id: 'cash10', accountNumber: '1.1.10', name: 'Kas Proyek', rootType: 'ASSET' }), parentId: 'g11' },
    { ...acc({ id: 'cashOff', accountNumber: '1.1.3', name: 'Bank Lama', rootType: 'ASSET', isActive: false }), parentId: 'g11' },
    { ...acc({ id: 'ar', accountNumber: '1.2.1', name: 'Piutang Usaha', rootType: 'ASSET' }), parentId: null },
    { ...acc({ id: 'vdep', accountNumber: '1.3.1', name: 'Uang Muka Supplier', rootType: 'ASSET' }), parentId: null },
    { ...acc({ id: 'inv', accountNumber: '1.4.0', name: 'Persediaan (Umum)', rootType: 'ASSET' }), parentId: null },
    { ...acc({ id: 'inv1', accountNumber: '1.4.1', name: 'Persediaan Gabah', rootType: 'ASSET' }), parentId: null },
    { ...acc({ id: 'ppnIn', accountNumber: '1.5.3', name: 'PPN Masukan', rootType: 'ASSET' }), parentId: null },
    { ...acc({ id: 'pph', accountNumber: '1.5.4', name: 'PPh 23 Penjualan', rootType: 'ASSET' }), parentId: null },
    { ...acc({ id: 'ap', accountNumber: '2.1.1', name: 'Hutang Usaha', rootType: 'LIABILITY' }), parentId: null },
    { ...acc({ id: 'grni', accountNumber: '2.1.2', name: 'Hutang Belum Tagih', rootType: 'LIABILITY' }), parentId: null },
    { ...acc({ id: 'cdep', accountNumber: '2.1.5', name: 'Uang Muka Customer', rootType: 'LIABILITY' }), parentId: null },
    { ...acc({ id: 'ppnOut', accountNumber: '2.2.1', name: 'PPN Keluaran', rootType: 'LIABILITY' }), parentId: null },
    { ...acc({ id: 'loan', accountNumber: '2.3.1', name: 'Hutang Bank', rootType: 'LIABILITY' }), parentId: null },
    { ...acc({ id: 'g4', accountNumber: '4', name: 'Pendapatan', rootType: 'REVENUE', isGroup: true }), parentId: null },
    { ...acc({ id: 'rev', accountNumber: '4.1', name: 'Penjualan', rootType: 'REVENUE' }), parentId: 'g4' },
    { ...acc({ id: 'revOff', accountNumber: '4.9', name: 'Penjualan Lama', rootType: 'REVENUE', isActive: false }), parentId: 'g4' },
    // Contra-revenue accounts: refused on a sales line, accepted on a payment split (a discount
    // granted when the Customer pays) and on the cash book.
    { ...acc({ id: 'ret', accountNumber: '4.3', name: 'Retur Penjualan', rootType: 'REVENUE' }), parentId: 'g4' },
    { ...acc({ id: 'disc', accountNumber: '4.4', name: 'Diskon Penjualan', rootType: 'REVENUE' }), parentId: 'g4' },
    { ...acc({ id: 'other', accountNumber: '7.1', name: 'Pendapatan Lain', rootType: 'REVENUE' }), parentId: null },
    { ...acc({ id: 'exp', accountNumber: '6.1', name: 'Beban Admin Bank', rootType: 'EXPENSE' }), parentId: null },
    // An expense account mapped as input VAT: refused by every rule that restricts tax accounts.
    { ...acc({ id: 'taxExp', accountNumber: '6.7', name: 'Beban PPN', rootType: 'EXPENSE' }), parentId: null },
  ];
  const MAPPINGS = [
    { role: 'CASH', accountId: 'cash' },
    { role: 'CASH', accountId: 'bank' },
    { role: 'CASH', accountId: 'cashOff' },
    { role: 'AR', accountId: 'ar' },
    { role: 'AP', accountId: 'ap' },
    { role: 'VENDOR_DEPOSIT', accountId: 'vdep' },
    { role: 'CUSTOMER_DEPOSIT', accountId: 'cdep' },
    { role: 'ACCRUED_PAYABLE', accountId: 'grni' },
    { role: 'INVENTORY', accountId: 'inv' },
    { role: 'TAX_INPUT', accountId: 'ppnIn' },
    { role: 'TAX_INPUT', accountId: 'taxExp' },
    { role: 'TAX_OUTPUT', accountId: 'ppnOut' },
    { role: 'SALES', accountId: 'rev' },
    { role: 'SALES_RETURN', accountId: 'ret' },
    { role: 'SALES_DISCOUNT', accountId: 'disc' },
  ];

  function chartTx() {
    return makeAutoTx({
      'account.findMany': (args: any) => (args?.where?.id?.in ? CHART.filter((a) => args.where.id.in.includes(a.id)) : CHART),
      'account.findUnique': (args: any) => CHART.find((a) => a.id === args.where.id) ?? null,
      'systemAccountMapping.findMany': (args: any) => MAPPINGS.filter((m) => args.where.role.in.includes(m.role)),
      'inventoryItem.findMany': () => [{ accountId: 'inv1' }],
    });
  }
  async function codeFor(id: string, r: Parameters<typeof assertPostableAccount>[2]) {
    const { tx: t } = chartTx();
    return codeOf(assertPostableAccount(t, id, r));
  }
  async function listed(r: Parameters<typeof listPostableAccountIds>[1]) {
    const { tx: t } = chartTx();
    return [...(await listPostableAccountIds(t, r))].sort();
  }

  describe('SALES_LINE_RULE (E4-R11)', () => {
    it.each([
      ['6.1 expense', 'exp', ACCOUNT_ROOT_TYPE],
      ['1.1.1 cash', 'cash', ACCOUNT_ROOT_TYPE],
      ['2.2.1 output VAT', 'ppnOut', ACCOUNT_ROOT_TYPE],
      ['4 group', 'g4', ACCOUNT_GROUP],
      ['4.9 inactive', 'revOff', ACCOUNT_INACTIVE],
      ['a missing account', 'nope', ACCOUNT_NOT_FOUND],
    ])('refuses %s', async (_name, id, code) => {
      expect(await codeFor(id, SALES_LINE_RULE)).toBe(code);
    });

    it('accepts active detail revenue accounts, the SALES account included; never a control or tax kind', async () => {
      expect(await codeFor('rev', SALES_LINE_RULE)).toBeUndefined();
      expect(await codeFor('other', SALES_LINE_RULE)).toBeUndefined();
      const rev = acc({ accountNumber: '4.2', name: 'Pendapatan Jasa', rootType: 'REVENUE' });
      expect(postableAccountProblem(rev, SALES_LINE_RULE, ['TAX_OUTPUT'])?.code).toBe(ACCOUNT_CONTROL);
      expect(postableAccountProblem(rev, SALES_LINE_RULE, ['AR'])?.code).toBe(ACCOUNT_CONTROL);
      expect(SALES_LINE_RULE.alsoRestrict).toEqual(TAX_ACCOUNT_ROLES);
    });

    // Plan §2.9 names no contra-revenue refusal, and the service item rule in use today
    // (routes/serviceItems.ts SERVICE_REVENUE_RULE) accepts these accounts: a service item or a draft
    // invoice line on 4.3 or 4.4 must keep saving once 8.V1 switches to this rule.
    it('accepts the revenue accounts mapped to SALES_RETURN and SALES_DISCOUNT, like the service item rule today', async () => {
      expect(await codeFor('ret', SALES_LINE_RULE)).toBeUndefined();
      expect(await codeFor('disc', SALES_LINE_RULE)).toBeUndefined();
    });

    it('lists exactly the accounts the rule accepts (GET /coa/flat?rule=sales_line)', async () => {
      expect(await listed(SALES_LINE_RULE)).toEqual(['disc', 'other', 'ret', 'rev']);
    });
  });

  describe('PAYMENT_SPLIT_RULE (E5-R4, E4-R11 split, decision #11)', () => {
    it.each([
      ['1.2.1 receivable', 'ar', ACCOUNT_ROOT_TYPE],
      ['2.1.1 payable', 'ap', ACCOUNT_ROOT_TYPE],
      ['1.3.1 supplier deposit', 'vdep', ACCOUNT_ROOT_TYPE],
      ['2.1.5 customer deposit', 'cdep', ACCOUNT_ROOT_TYPE],
      ['2.1.2 GRNI', 'grni', ACCOUNT_ROOT_TYPE],
      ['1.4.0 inventory', 'inv', ACCOUNT_ROOT_TYPE],
      ['1.4.1 item inventory', 'inv1', ACCOUNT_ROOT_TYPE],
      ['1.5.3 input VAT', 'ppnIn', ACCOUNT_ROOT_TYPE],
      ['6.7 expense mapped as input VAT', 'taxExp', ACCOUNT_CONTROL],
      ['1.5.4 withheld tax (outside a Receive debit)', 'pph', ACCOUNT_ROOT_TYPE],
      ['1.1.10, which only shares the 1.1.1 prefix', 'cash10', ACCOUNT_ROOT_TYPE],
      ['2.3.1 bank loan', 'loan', ACCOUNT_ROOT_TYPE],
      ['1.1 group', 'g11', ACCOUNT_GROUP],
      ['1.1.3 inactive cash', 'cashOff', ACCOUNT_INACTIVE],
      ['4.9 inactive revenue', 'revOff', ACCOUNT_INACTIVE],
    ])('refuses %s', async (_name, id, code) => {
      expect(await codeFor(id, PAYMENT_SPLIT_RULE)).toBe(code);
    });

    it('accepts the accounts mapped to CASH (by id) and active detail expense or revenue accounts', async () => {
      const { tx: t } = chartTx();
      const map = await assertPostableAccounts(t, ['bank', 'cash', 'exp', 'rev', 'other'], PAYMENT_SPLIT_RULE);
      expect([...map.keys()].sort()).toEqual(['bank', 'cash', 'exp', 'other', 'rev']);
    });

    it('a CASH account that is also a control kind is still refused', () => {
      const bank = acc({ accountNumber: '1.1.2', name: 'Bank BRI', rootType: 'ASSET' });
      expect(postableAccountProblem(bank, PAYMENT_SPLIT_RULE, null, ['CASH'])).toBeNull();
      expect(postableAccountProblem(bank, PAYMENT_SPLIT_RULE, ['AR'], ['CASH'])?.code).toBe(ACCOUNT_CONTROL);
      expect(postableAccountProblem(bank, PAYMENT_SPLIT_RULE, ['TAX_INPUT'], ['CASH'])?.code).toBe(ACCOUNT_CONTROL);
    });

    it('the Receive debit rule adds only 1.5.4, still active and detail; every other refusal stays', async () => {
      expect(WITHHELD_TAX_ACCOUNT_NUMBER).toBe('1.5.4');
      expect(await codeFor('pph', PAYMENT_SPLIT_RECEIVE_DEBIT_RULE)).toBeUndefined();
      for (const id of ['ppnIn', 'cash10', 'ar', 'cdep', 'loan']) {
        expect(await codeFor(id, PAYMENT_SPLIT_RECEIVE_DEBIT_RULE), id).toBe(await codeFor(id, PAYMENT_SPLIT_RULE));
      }
      const pph = acc({ accountNumber: '1.5.4', name: 'PPh 23 Penjualan', rootType: 'ASSET' });
      expect(postableAccountProblem({ ...pph, isActive: false }, PAYMENT_SPLIT_RECEIVE_DEBIT_RULE, null)?.code).toBe(ACCOUNT_INACTIVE);
      expect(postableAccountProblem({ ...pph, isGroup: true }, PAYMENT_SPLIT_RECEIVE_DEBIT_RULE, null)?.code).toBe(ACCOUNT_GROUP);
      expect(postableAccountProblem(pph, PAYMENT_SPLIT_RECEIVE_DEBIT_RULE, ['TAX_INPUT'])?.code).toBe(ACCOUNT_CONTROL);
    });

    it('a caller gives the Receive debit lines their own rule through lineRules', async () => {
      const { tx: t } = chartTx();
      const lineRules = new Map([['pph', PAYMENT_SPLIT_RECEIVE_DEBIT_RULE]]);
      const map = await assertPostableAccounts(t, ['bank', 'pph'], PAYMENT_SPLIT_RULE, { lineRules });
      expect([...map.keys()].sort()).toEqual(['bank', 'pph']);
      expect(await codeOf(assertPostableAccounts(chartTx().tx, ['bank', 'pph'], PAYMENT_SPLIT_RULE))).toBe(ACCOUNT_ROOT_TYPE);
    });

    it('lists exactly the accounts the rule accepts (GET /coa/flat?rule=payment_split), without 1.5.4', async () => {
      expect(await listed(PAYMENT_SPLIT_RULE)).toEqual(['bank', 'cash', 'disc', 'exp', 'other', 'ret', 'rev']);
      expect(await listed(PAYMENT_SPLIT_RECEIVE_DEBIT_RULE)).toEqual(['bank', 'cash', 'disc', 'exp', 'other', 'pph', 'ret', 'rev']);
    });
  });

  describe('cashBookRule (E7-R7, decision #28)', () => {
    const controls = ['ar', 'ap', 'vdep', 'cdep', 'grni', 'inv', 'inv1'];

    it('refuses every control account, with or without journal.control', async () => {
      for (const canControl of [false, true]) {
        for (const id of controls) expect(await codeFor(id, cashBookRule(canControl)), `${id} ${canControl}`).toBe(ACCOUNT_CONTROL);
      }
      // The difference from a manual journal: journal.control opens AR there, never here.
      expect(await codeFor('ar', manualJournalRule(true))).toBeUndefined();
    });

    it('tax accounts follow journal.control, as on a manual journal', async () => {
      for (const id of ['ppnIn', 'ppnOut', 'taxExp']) {
        expect(await codeFor(id, cashBookRule(false)), id).toBe(ACCOUNT_CONTROL);
        expect(await codeFor(id, cashBookRule(true)), id).toBeUndefined();
      }
    });

    it('accepts any other active detail account, whatever its root type', async () => {
      for (const id of ['cash', 'bank', 'cash10', 'pph', 'loan', 'rev', 'exp']) {
        expect(await codeFor(id, cashBookRule(false)), id).toBeUndefined();
      }
      expect(await codeFor('g11', cashBookRule(true))).toBe(ACCOUNT_GROUP);
      expect(await codeFor('revOff', cashBookRule(true))).toBe(ACCOUNT_INACTIVE);
    });

    it('lists exactly the accounts the rule accepts (GET /coa/flat?rule=cash_book)', async () => {
      const plain = ['bank', 'cash', 'cash10', 'disc', 'exp', 'loan', 'other', 'pph', 'ret', 'rev'];
      expect(await listed(cashBookRule(false))).toEqual(plain);
      expect(await listed(cashBookRule(true))).toEqual([...plain, 'ppnIn', 'ppnOut', 'taxExp'].sort());
    });

    describe('the inventory account group (E7-R7 acceptance: 1.4.1 fails)', () => {
      // 1.4 holds the INVENTORY account 1.4.0 and 1.4.1, which no item and no role names.
      const GROUP_CHART: (AccountLite & { parentId: string | null })[] = [
        { ...acc({ id: 'g14', accountNumber: '1.4', name: 'Persediaan', rootType: 'ASSET', isGroup: true }), parentId: null },
        { ...acc({ id: 'inv', accountNumber: '1.4.0', name: 'Persediaan (Umum)', rootType: 'ASSET' }), parentId: 'g14' },
        { ...acc({ id: 'raw', accountNumber: '1.4.1', name: 'Persediaan Bahan Baku', rootType: 'ASSET' }), parentId: 'g14' },
        { ...acc({ id: 'emp', accountNumber: '1.5.6', name: 'Uang Muka Karyawan', rootType: 'ASSET' }), parentId: null },
        { ...acc({ id: 'ar', accountNumber: '1.2.1', name: 'Piutang Usaha', rootType: 'ASSET' }), parentId: null },
        { ...acc({ id: 'exp', accountNumber: '6.1', name: 'Beban Internet', rootType: 'EXPENSE' }), parentId: null },
        { ...acc({ id: 'expOff', accountNumber: '6.9', name: 'Beban Lama', rootType: 'EXPENSE', isActive: false }), parentId: null },
      ];
      const GROUP_MAPPINGS = [
        { role: 'INVENTORY', accountId: 'inv' },
        { role: 'AR', accountId: 'ar' },
        { role: 'EMPLOYEE_ADVANCE', accountId: 'emp' },
      ];
      const groupTx = () => makeAutoTx({
        'account.findMany': (args: any) => (args?.where?.id?.in ? GROUP_CHART.filter((a) => args.where.id.in.includes(a.id)) : GROUP_CHART),
        'account.findUnique': (args: any) => GROUP_CHART.find((a) => a.id === args.where.id) ?? null,
        'systemAccountMapping.findMany': (args: any) => GROUP_MAPPINGS.filter((m) => args.where.role.in.includes(m.role)),
        'systemAccountMapping.findFirst': (args: any) => {
          const m = GROUP_MAPPINGS.find((x) => x.role === args.where.role);
          return m ? { account: { parentId: GROUP_CHART.find((a) => a.id === m.accountId)?.parentId ?? null } } : null;
        },
      }).tx;

      it('refuses 1.4.1 with ACCOUNT_CONTROL whatever the rights; the expense account passes, the closed employee advance account does not', async () => {
        for (const canControl of [false, true]) {
          await expect(assertPostableAccount(groupTx(), 'raw', cashBookRule(canControl)))
            .rejects.toMatchObject({ code: ACCOUNT_CONTROL, message: 'Akun Buku Kas: akun 1.4.1 Persediaan Bahan Baku berada di kelompok akun Persediaan.' });
          await expect(assertPostableAccounts(groupTx(), ['exp'], cashBookRule(canControl))).resolves.toBeInstanceOf(Map);
          await expect(assertPostableAccount(groupTx(), 'emp', cashBookRule(canControl)))
            .rejects.toMatchObject({ code: ACCOUNT_CONTROL, message: expect.stringContaining('baris kasbon Buku Kas') });
        }
        expect(translateMessage('Akun Buku Kas: akun 1.4.1 Persediaan Bahan Baku berada di kelompok akun Persediaan.', 'en'))
          .toBe('Cash book account: account 1.4.1 Persediaan Bahan Baku sits in the Inventory account group.');
        expect(await listPostableAccountIds(groupTx(), cashBookRule(true))).toEqual(new Set(['exp']));
      });

      it('findAccountProblems reports each refused account without throwing; accepted ones are absent', async () => {
        const problems = await findAccountProblems(groupTx(), ['exp', 'raw', 'ar', 'emp', 'expOff', 'nope', 'raw'], cashBookRule(true));
        expect(Object.fromEntries([...problems].map(([id, p]) => [id, p.code]))).toEqual({
          raw: ACCOUNT_CONTROL,
          ar: ACCOUNT_CONTROL,
          emp: ACCOUNT_CONTROL,
          expOff: ACCOUNT_INACTIVE,
          nope: ACCOUNT_NOT_FOUND,
        });
        expect(problems.get('ar')?.message).toContain('adalah akun kontrol Piutang Usaha');
        expect(await findAccountProblems(groupTx(), [], cashBookRule(true))).toEqual(new Map());
      });

      it('skips the group check when INVENTORY sits in a group that also holds a cash or employee advance account', async () => {
        // A forked chart: Persediaan 1.1.5 straight under 1.1, next to Kas 1.1.1 and a prepaid account.
        const shallow: (AccountLite & { parentId: string | null })[] = [
          { ...acc({ id: 'g11', accountNumber: '1.1', name: 'Aset Lancar', rootType: 'ASSET', isGroup: true }), parentId: null },
          { ...acc({ id: 'kas', accountNumber: '1.1.1', name: 'Kas', rootType: 'ASSET' }), parentId: 'g11' },
          { ...acc({ id: 'bca', accountNumber: '1.1.3', name: 'Bank BCA', rootType: 'ASSET' }), parentId: 'g11' },
          { ...acc({ id: 'pre', accountNumber: '1.1.4', name: 'Sewa Dibayar di Muka', rootType: 'ASSET' }), parentId: 'g11' },
          { ...acc({ id: 'inv', accountNumber: '1.1.5', name: 'Persediaan', rootType: 'ASSET' }), parentId: 'g11' },
        ];
        const shallowTx = (mappings: { role: string; accountId: string }[]) => makeAutoTx({
          'account.findMany': (args: any) => (args?.where?.id?.in ? shallow.filter((a) => args.where.id.in.includes(a.id)) : shallow),
          'account.findUnique': (args: any) => shallow.find((a) => a.id === args.where.id) ?? null,
          'systemAccountMapping.findMany': (args: any) => mappings.filter((m) => args.where.role.in.includes(m.role)),
          'systemAccountMapping.findFirst': (args: any) => {
            const m = mappings.find((x) => x.role === args.where.role);
            return m ? { account: { parentId: shallow.find((a) => a.id === m.accountId)?.parentId ?? null } } : null;
          },
        }).tx;
        const withCash = [{ role: 'INVENTORY', accountId: 'inv' }, { role: 'CASH', accountId: 'kas' }];
        await expect(assertPostableAccounts(shallowTx(withCash), ['bca', 'pre'], cashBookRule(true))).resolves.toBeInstanceOf(Map);
        expect(await findAccountProblems(shallowTx(withCash), ['bca', 'pre', 'inv'], cashBookRule(true)))
          .toEqual(new Map([['inv', expect.objectContaining({ code: ACCOUNT_CONTROL, message: expect.stringContaining('akun kontrol Persediaan') })]]));
        expect(await listPostableAccountIds(shallowTx(withCash), cashBookRule(true))).toEqual(new Set(['kas', 'bca', 'pre']));
        // Without a cash or employee advance account in it, the group is the inventory group again.
        await expect(assertPostableAccount(shallowTx([{ role: 'INVENTORY', accountId: 'inv' }]), 'pre', cashBookRule(true)))
          .rejects.toMatchObject({ code: ACCOUNT_CONTROL, message: expect.stringContaining('berada di kelompok akun Persediaan') });
      });

      it('assertPostableAccounts still throws the first problem in the order the ids are given', async () => {
        await expect(assertPostableAccounts(groupTx(), ['exp', 'raw', 'ar'], cashBookRule(true))).rejects.toMatchObject({ message: expect.stringContaining('1.4.1') });
        await expect(assertPostableAccounts(groupTx(), ['exp', 'ar', 'raw'], cashBookRule(true))).rejects.toMatchObject({ message: expect.stringContaining('1.2.1') });
      });
    });
  });

  describe('GA_VEHICLE_RULE (E7-R6)', () => {
    it.each([
      ['4.1 revenue', 'rev', ACCOUNT_ROOT_TYPE],
      ['1.1.1 cash', 'cash', ACCOUNT_ROOT_TYPE],
      ['6.7 expense mapped as input VAT', 'taxExp', ACCOUNT_CONTROL],
      ['4 group', 'g4', ACCOUNT_GROUP],
    ])('debit refuses %s', async (_name, id, code) => {
      expect(await codeFor(id, GA_VEHICLE_RULE.debit)).toBe(code);
    });

    it.each([
      ['1.1.10, which only shares the 1.1.1 prefix', 'cash10', ACCOUNT_ROLE_REQUIRED],
      ['6.1 expense', 'exp', ACCOUNT_ROLE_REQUIRED],
      ['1.2.1 receivable', 'ar', ACCOUNT_ROLE_REQUIRED],
      ['1.1.3 inactive cash', 'cashOff', ACCOUNT_INACTIVE],
      ['1.1 group', 'g11', ACCOUNT_GROUP],
    ])('credit refuses %s', async (_name, id, code) => {
      expect(await codeFor(id, GA_VEHICLE_RULE.credit)).toBe(code);
    });

    it('debit takes an active detail expense account, credit an account mapped to CASH', async () => {
      expect(await codeFor('exp', GA_VEHICLE_RULE.debit)).toBeUndefined();
      expect(await codeFor('cash', GA_VEHICLE_RULE.credit)).toBeUndefined();
      expect(await codeFor('bank', GA_VEHICLE_RULE.credit)).toBeUndefined();
      expect(await listed(GA_VEHICLE_RULE.credit)).toEqual(['bank', 'cash']);
    });

    it('requireRoles reads only the current mapping', () => {
      const bank = acc({ accountNumber: '1.1.2', name: 'Bank BRI', rootType: 'ASSET' });
      expect(postableAccountProblem(bank, GA_VEHICLE_RULE.credit, null, ['CASH'])).toBeNull();
      expect(postableAccountProblem(bank, GA_VEHICLE_RULE.credit, null, [])?.code).toBe(ACCOUNT_ROLE_REQUIRED);
      expect(postableAccountProblem(bank, GA_VEHICLE_RULE.credit, ['AR'], ['CASH'])?.code).toBe(ACCOUNT_CONTROL);
    });
  });

  it('messages translate to English', () => {
    const exp = acc({ accountNumber: '6.1', name: 'Beban Admin Bank' });
    const ar = acc({ accountNumber: '1.2.1', name: 'Piutang Dagang', rootType: 'ASSET' });
    const ppn = acc({ accountNumber: '1.5.3', name: 'PPN Masukan Impor', rootType: 'ASSET' });
    const en = (p: ReturnType<typeof postableAccountProblem>) => translateMessage(p!.message, 'en');
    expect(en(postableAccountProblem(exp, SALES_LINE_RULE, null))).toBe(
      'Sales line revenue account: account 6.1 Beban Admin Bank is of type EXPENSE; expected REVENUE.',
    );
    const vatRev = acc({ accountNumber: '4.8', name: 'PPN Jual', rootType: 'REVENUE' });
    expect(en(postableAccountProblem(vatRev, SALES_LINE_RULE, ['TAX_OUTPUT']))).toBe(
      'Sales line revenue account: account 4.8 PPN Jual is a control account (Output VAT) and cannot be posted to directly. Choose a revenue account.',
    );
    expect(en(postableAccountProblem(ar, PAYMENT_SPLIT_RULE, null))).toBe(
      'Payment split account: account 1.2.1 Piutang Dagang is of type ASSET; expected EXPENSE/REVENUE or an account mapped as Cash & Bank in System Accounts.',
    );
    expect(en(postableAccountProblem(ar, cashBookRule(true), ['AR']))).toBe(
      'Cash book account: account 1.2.1 Piutang Dagang is a control account (Receivables) and cannot be posted to directly. The cash book cannot use control accounts; use the Payments, Deposits or Inventory module.',
    );
    expect(en(postableAccountProblem(ppn, cashBookRule(false), ['TAX_INPUT']))).toBe(
      'Cash book account: account 1.5.3 PPN Masukan Impor is a control account (Input VAT) and cannot be posted to directly. The cash book cannot use control accounts; tax accounts require the Journal to control accounts right (journal.control).',
    );
    expect(en(postableAccountProblem(exp, GA_VEHICLE_RULE.credit, null))).toBe(
      'Vehicle funding account: account 6.1 Beban Admin Bank is not mapped as a Cash & Bank account in System Accounts.',
    );
    expect(en(postableAccountProblem(ar, GA_VEHICLE_RULE.debit, null))).toBe(
      'Vehicle expense account: account 1.2.1 Piutang Dagang is of type ASSET; expected EXPENSE.',
    );
  });
});

describe('DISPOSAL_PROCEEDS_RULE (E8-R3, plan step 10 §2.4)', () => {
  const asset = (id: string, accountNumber: string, name: string) => ({ ...acc({ id, accountNumber, name, rootType: 'ASSET' }), parentId: null });
  // 1.6.6 and 1.7.9 have no role: only the asset register uses them.
  const CHART = [
    asset('cash', '1.1.1', 'Petty Cash'), asset('ar', '1.2.1', 'Piutang Usaha'), asset('other', '1.2.4', 'Piutang Lain-lain'),
    asset('allowance', '1.2.5', 'Penyisihan'), asset('ppnIn', '1.5.3', 'PPN Masukan'), asset('pph23', '1.5.4', 'PPh 23 Penjualan'),
    asset('pph42', '1.5.5', 'PPh Ps.4(2) Penjualan'), asset('machine', '1.6.4', 'Mesin'), asset('heavy', '1.6.6', 'Alat Berat'),
    asset('heavyDep', '1.7.9', 'Akumulasi Alat Berat'),
  ];
  const MAPPINGS = [
    { role: 'CASH', accountId: 'cash' }, { role: 'AR', accountId: 'ar' }, { role: 'ALLOWANCE_DOUBTFUL', accountId: 'allowance' },
    { role: 'TAX_INPUT', accountId: 'ppnIn' }, { role: 'FIXED_ASSET', accountId: 'machine' },
  ];
  const chartTx = () => makeAutoTx({
    'account.findMany': (args: any) => (args?.where?.id?.in ? CHART.filter((a) => args.where.id.in.includes(a.id)) : CHART),
    'systemAccountMapping.findMany': (args: any) => MAPPINGS.filter((m) => args.where.role.in.includes(m.role)),
    'fixedAsset.findMany': (args: any) =>
      (args.distinct[0] === 'accumulatedDepAccountId' ? [{ accumulatedDepAccountId: 'heavyDep' }] : [{ assetAccountId: 'machine' }, { assetAccountId: 'heavy' }]),
  }).tx;

  it('takes cash and other receivables only: no allowance, income tax account or account an asset uses', async () => {
    expect([...(await listPostableAccountIds(chartTx(), DISPOSAL_PROCEEDS_RULE))].sort()).toEqual(['cash', 'other']);
    for (const { id } of CHART) {
      expect(await codeOf(assertPostableAccount(chartTx(), id, DISPOSAL_PROCEEDS_RULE)), id).toBe(['cash', 'other'].includes(id) ? undefined : ACCOUNT_CONTROL);
    }
  });

  it('the refusal names why, also in English', async () => {
    const problems = await findAccountProblems(chartTx(), ['pph42', 'allowance', 'heavy'], DISPOSAL_PROCEEDS_RULE);
    const en = (id: string) => translateMessage(problems.get(id)!.message, 'en');
    expect(en('pph42')).toBe(
      'Asset disposal proceeds account: account 1.5.5 PPh Ps.4(2) Penjualan is a control account (Income tax) and cannot be posted to directly. Choose a cash or bank account, or Other receivables for a sale on credit.',
    );
    expect(en('allowance')).toContain('(Allowance for doubtful accounts)');
    expect(en('heavy')).toContain('(Fixed asset)');
  });

  it('other rules keep taking the income tax accounts, and one without register roles does not read the asset register', async () => {
    const { tx: t, fn } = makeAutoTx({ 'account.findMany': () => CHART.filter((a) => a.id === 'pph42') });
    await expect(assertPostableAccount(t, 'pph42', manualJournalRule(false))).resolves.toMatchObject({ id: 'pph42' });
    fn('fixedAsset.findMany').mockClear();
    await expect(assertPostableAccount(t, 'pph42', OPENING_ACCOUNT_RULE)).resolves.toMatchObject({ id: 'pph42' });
    expect(fn('fixedAsset.findMany')).not.toHaveBeenCalled();
  });
});
