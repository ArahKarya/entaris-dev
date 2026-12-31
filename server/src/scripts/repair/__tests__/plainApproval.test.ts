import { describe, expect, it } from 'vitest';
import { parseOpeningAuditArgs } from '../../../services/ledger/openingBalanceAuditArgs';
import { parseSttCancelArgs } from '../../../services/ledger/sttCancelLegacyArgs';
import { BusinessError } from '../../../utils/errors';
import { RepairRefusal } from '../lib/approvalRequest';
import { legacyArgv, repairErrorText, requestPlainApproval, takeApprovalFlags } from '../lib/plainApproval';

const legacy = (...all: string[]) => {
  const { argv, approval } = takeApprovalFlags(all);
  return legacyArgv(argv, approval);
};

describe('approval flags of the older scripts', () => {
  it('refuses an approver written on the command line, and an apply without an approval', () => {
    expect(() => takeApprovalFlags(['--apply', '--approved-by', 'Bu Sari'])).toThrow(/--approved-by is gone/);
    expect(() => takeApprovalFlags(['--apply'])).toThrow(/needs --approval/);
  });

  it('the parsers that ask for an approver take an apply and a request; a dry run stays a dry run', () => {
    expect(parseOpeningAuditArgs(legacy())).toMatchObject({ apply: false });
    expect(parseOpeningAuditArgs(legacy('--apply', '--approval', 'a1', '--key-journal', 'JV-1'))).toMatchObject({ apply: true, keyJournals: ['JV-1'] });
    expect(parseSttCancelArgs(legacy('--request-approval', '--operator-user', 'op', '--include-ale-fix'))).toMatchObject({ includeAleFix: true });
  });
});

describe('errors of the older scripts', () => {
  it('a refusal is one line without a stack trace; anything else keeps its stack', async () => {
    const asked = { requestApproval: true, approvalId: null, operatorUser: 'op' };
    const empty = requestPlainApproval(asked, { script: 'e9-uji', rows: [], show: () => ({ key: '', action: '' }) });
    await expect(empty).rejects.toBeInstanceOf(RepairRefusal);
    const refused = await empty.catch((e: unknown) => e);
    expect(repairErrorText(refused)).toBe('e9-uji has nothing to write, so there is nothing to approve.');
    expect(repairErrorText(new BusinessError('Persetujuan sudah dipakai.', 'REPAIR_APPROVAL_USED'))).toBe('Persetujuan sudah dipakai. (REPAIR_APPROVAL_USED)');
    expect(() => takeApprovalFlags(['--apply'])).toThrow(RepairRefusal);
    const bug = new TypeError('x is undefined');
    expect(repairErrorText(bug)).toContain('TypeError: x is undefined\n    at ');
  });
});
