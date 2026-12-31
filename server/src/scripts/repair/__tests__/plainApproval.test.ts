import { describe, expect, it } from 'vitest';
import { parseOpeningAuditArgs } from '../../../services/ledger/openingBalanceAuditArgs';
import { parseSttCancelArgs } from '../../../services/ledger/sttCancelLegacyArgs';
import { legacyArgv, takeApprovalFlags } from '../lib/plainApproval';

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
