import path from 'path';
import { describe, expect, it } from 'vitest';
import { scanDir } from './messageScanner';
import { hasTranslation } from '../translateMessage';

/**
 * Every user-facing message literal in the server (`error:` / `message:` properties, thrown errors,
 * handleRouteError fallbacks, Zod messages) must have an English entry in src/i18n/messages, so a
 * new Indonesian message cannot ship untranslated. Add the entry, or list the text below with a reason.
 */
const IGNORED = new Set<string>([
  // Step 12 function whose lane has not filled it yet (services/step12Pending.ts); nothing calls one.
  '{0} is not built yet (step 12, lane {1})',
  // Programming error of the callers of purchaseLineCostSql (services/vat/inputVat.ts), never reaches a client.
  '"{0}" is not a table alias',
  // Already English: internal/diagnostic text, never shown as Indonesian copy.
  'CORS: origin {0} not allowed',
  'Token has been revoked.',
  'Invalid CSRF token.',
  '{0} timed out',
  '{0} spawn error: {1}',
  'File write error: {0}',
  '{0} exited {1}: {2}',
  'restore timed out',
  '{0} error: {1}',
  'Bot detected.',
  'No Admin user available to attribute public inquiry to',
  'Inventory item {0} not found during COGS backfill settle.',
  'HTTP {0}',
  // Stops `npm run ai-tools:docs` (ai/catalog/generatedFacts.ts), never reaches a client.
  'docs generator: a guide asks for the unknown table {0}',
  // Programming errors of the value ledger's callers (services/inventory/inventoryLedger.ts), never reach a client.
  '{0}: quantity must be above 0',
  'postInbound: {0} is not an inbound type',
  'postOutbound: {0} is not an outbound type',
  'postInbound: value must be 0 or more',
  'reverseMovement: {0} rows are not reversed by this function',
  'linkMovementJournal: movement {0} is missing, cancelled or already linked',
  'postTransfer: source and destination are the same warehouse',
  'reverseMovement: transfer leg {0} has no warehouse',
  'postRevaluation: delta must be a non-zero amount',
  'placeUnplacedStock: quantity must be a non-zero amount',
  'reviseOutbound: movement {0} has no warehouse',
  'reviseOutbound: {0} is not an outbound type',
  // Programming errors of the partial billing callers (services/purchaseBilling.ts), never reach a client.
  'planReceiptBilling: billed quantity must be above 0',
  'planReceiptBilling: billed quantity exceeds the unbilled remainder (check assertWithinUnbilled first)',
  'syncReceiptBillingInTx: goods receipt line {0} is billed past its quantity',
  // Programming errors of the note cost callers (services/deliveryCost.ts), never reach a client.
  'ensureNoteCostInTx: note {0} is {1}',
  'stampCost: the cost of note {0} is already posted',
  // Programming errors of the purchase price variance callers (services/purchasePriceVariance.ts), never reach a client.
  'postPurchaseVarianceInTx: revaluation moved {0}, expected {1}',
  'splitPriceVariance: stock must be a finite amount',
  'splitPriceVariance: line {0} delta must be an amount of at most 2 decimals',
  'splitPriceVariance: line {0} qtyBasis must be above 0',
  // Programming error of the deposit credit callers (services/depositCredit.ts), never reaches a client.
  'createDepositCreditInTx: a {0} credit is not a {1} credit',
  // Programming errors of the sales invoice and return math callers (services/salesInvoiceMath.ts), never reach a client.
  'allocateLargestRemainder: negative weight',
  'allocateLargestRemainder: nonzero total over zero weights',
  'allocateToLargest: nonzero total over no lines',
  'splitReturnCredit: negative return total',
  'releaseDepositCreditInTx: part {0} of credit {1} is not within (0, {2})',
  // Programming errors of the depreciation schedule callers (services/assets/monthlySchedule.ts), never reach a client.
  'buildMonthlySchedule: invalid firstPeriod "{0}"',
  'buildMonthlySchedule: invalid months {0}',
  'buildMonthlySchedule: negative total {0}',
  // Programming error at module load (duplicate year-close check id), never reaches a client.
  'Close check {0} is already registered',
  // Programming error of the reserveDocumentNumbers callers (utils/documentNumber.ts), never reaches a client.
  'reserveDocumentNumbers: count "{0}" must be a whole number >= 0',
  // Programming errors of the sourceKey builders (services/ledger/journalSource.ts sourceKeys), never reach a client.
  'sourceKey part "{0}" must be non-empty and contain no ":"',
  'sourceKey day "{0}" must be YYYY-MM-DD',
  'sourceKey import hash must be lowercase SHA-256 hex',
  'sourceKey import group "{0}" must be a positive integer',
  'sourceKey remap part "{0}" must be a positive integer',
  'sourceKey number "{0}" must be a positive integer',
  // Programming error of the legacy cancel pair SQL fragment (services/ledger/legacyCxlPair.ts), never reaches a client.
  'Invalid SQL alias {0}',
  // Refusals of the one-time baseline capture script (scripts/repair/e1-close-baseline.ts), CLI only.
  '{0} is not a baseline-aware close check (known: {1})',
  '--allow-existing only goes with --check <id>',
  'The baseline already has rows for {0}; a check is captured once.',
  'The baseline already has {0} row(s); it is captured once. To capture a check added later, pass --check <id> --allow-existing.',
  // Refusals of the --apply repairs without an approver (services/salesInvoiceAudit.ts,
  // scripts/repair/e5-pi-approval-amount.ts, scripts/repair/e2-rupiah-only-check.ts), and the audit
  // user of the party side recalculation (services/ledger/partySides.ts), CLI only.
  '--apply needs --approved-by "<accountant name>"',
  'No active Admin user to record the audit rows under.',
  // Refusals of the read-only ledger audit command line (scripts/repair/e2-ledger-audit.ts,
  // services/ledger/ledgerAudit/args.ts), of the read-only purchase audit command line
  // (scripts/repair/e5-purchase-audit.ts, services/purchasing/purchaseAudit.ts) and of the read-only
  // sales, payment and deposit audit (scripts/repair/e8-sales-payment-audit.ts,
  // services/audit/salesPaymentAudit.ts), of the read-only controls audit
  // (scripts/repair/e8-controls-audit.ts, services/audit/controlsAudit.ts), of the read-only
  // reports audit (scripts/repair/e9-reports-audit.ts, services/audit/reportsAudit.ts) and of the
  // read-only registers audit (scripts/repair/e10-registers-audit.ts, services/audit/registersAudit.ts), CLI only.
  '{0} needs a value',
  'Unknown section {0} (known: {1})',
  '--since needs a date as YYYY-MM-DD, got {0}',
  '--gate must be one of: {0}',
  'Unknown argument: {0}',
  // Refusals of the opening-balance audit command line (scripts/repair/e2-opening-balance-audit.ts,
  // services/ledger/openingBalanceAuditArgs.ts) and of scripts/repair/e2-party-side-recalc.ts, CLI only.
  'Use either --apply or --dry-run.',
  '--check-duplicates takes no other argument',
  // Refusal of the legacy STT cancel command line (services/ledger/sttCancelLegacyArgs.ts), CLI only.
  '--include-ale-fix only goes with --apply',
  // Party opening audit (scripts/repair/e2-party-opening-audit.ts, services/ledger/partyOpeningAudit.ts),
  // CLI only: its other refusals are the shared ones above; this one rolls an --apply batch back.
  'Party {0} is {1} after the {2} repair; nothing was applied.',
  // Item vs warehouse drift repair (services/inventory/stockDriftRepair.ts, run by
  // scripts/repair/e3-stock-drift.ts), CLI only; its other refusals are the shared ones above.
  'Unknown warehouse_code: {0}. Nothing was applied.',
  'The plan is stale; nothing was applied. {0}',
  'Drift left after the repair on {0}; nothing was applied.',
  // Reader of the value-ledger migration's data part (services/inventory/valueBaselineSql.ts, run by
  // scripts/repair/e3-value-baseline.ts), CLI and tests only.
  'Value-ledger data markers not found in {0}',
  'Value-ledger data part of {0} is not a single DO block',
  // legacy repair (step 11)
  // Run framework of the step-11 repair scripts (services/repair/), CLI only.
  'The queue cannot be settled: {0}',
  'The cost of {0} cannot be posted: {1}: {2}',
  'Invoice {0} has no cost journal after the transition year',
  'Fiscal year {0}, the transition year of an earlier run of {1}, no longer exists',
  'company_settings has no default row',
  'The decisions CSV needs the columns key and decision.',
  'The decisions CSV decides a row twice: {0}',
  'The connection holding the run lock is gone; another run may have started.',
  'This run cannot recognize its own connections: remove application_name from DATABASE_URL.',
  'Other sessions are connected; stop the application first: {0}',
  'Ledger postcondition failed, the batch was rolled back: {0}',
  'Rows without an approval reached the batch: {0}',
  'Undo refused: {0}',
  'Close refused: {0}',
  '{0} has a run without an end; resume, undo or close it first: {1}',
  'corrections CSV line {0}: {1}',
  'DATABASE_URL is not set.',
  'Repair plan keys repeat or hold ":" or a space: {0}',
  'periodStatusNoLock: no dates to check',
  // Programming error of the repair key builder (services/ledger/journalSource.ts sourceKeys.repair), never reaches a client.
  'sourceKey repair part "{0}" must match {1}',
  // Refusals of the closed-year snapshot and comparison (scripts/repair/e11-legacy-audit.ts,
  // e11-closed-year-compare.ts, services/audit/legacyClosedYearCompare.ts), CLI only.
  'Usage: e11-closed-year-compare --before <out>.closed-years.csv',
  'Not a closed-year snapshot (expected the <out>.closed-years.csv of e11-legacy-audit)',
  'The closed-year snapshot does not match its own hash: it was edited or is incomplete',
  'None of the fiscal years in the snapshot exist here: it was taken from another database',
  '{0} already exists and is not overwritten, it may be the snapshot of the first run (R0): use another --out',
  // Prune of the year-close baseline (services/repair/baselinePrune.ts), CLI only.
  'Close check {0} is not registered',
  'The baseline row {0} {1} is not {2} any more',
  'The baseline of {0} was captured before and pruned since; a check is captured once.',
  'Undo refused: the baseline of a closed year is not changed: {0}',
  // Input files of e11-inventory-value-correction (services/repair/inventoryValue*.ts), CLI only.
  'The plan file lacks the columns: {0}',
  'The plan file cannot be used: {0}',
  'The audit CSV lacks the columns: {0}',
  // Answers file and safety stops of e11-fixed-asset-register (services/repair/fixedAsset*.ts), CLI only.
  'The answers file lacks the columns: {0}',
  'The answers file cannot be used: line {0}: {1}',
  'The answers file names assets that do not exist: {0}',
  '{0} would move account {1} away from the register: {2} -> {3}',
  '{0}: the services arrived at cost / accumulated / gain {1}, the approved plan at {2}',
  '{0}: there is no account {1}',
  '{0}: {1} adjusted this account today already',
  '{0}: this counter account would move away from its own register',
  '{0}: the decision names the counter account {1}, the column counter {2}',
  '{0}: only the {1} rows take a counter account',
  '{0}: the difference changed while the run was writing, {1} would be left; make a new dry run',
  // Split of partly billed Surat Jalan (services/repair/deliveryOrderSplit.ts), CLI only.
  'Lines of {0} changed under the lock: {1} of {2} left',
  'relinkDeliveryMovements: {0} of {1} movements are not active Out rows of note {2}',
  // Revisions on cancelled purchase invoices (services/repair/cancelledPiRevisions.ts), CLI only.
  'The stock value of {0} no longer holds its part of {1}',
  '{0} is not of a closed year',
  '"{0}" names no account of the chart',
  '"{0}" of {1} would be refused: {2}',
  'These decisions do not fit together, skip one or more of them: {0}',
  // Alignment of the inventory ledger (services/repair/inventoryGlAlign.ts), CLI only.
  'The inventory ledger cannot be aligned yet: {0}',
  '{0} has no day to post it on',
  'These decisions take an account further from its value book, decide its other rows as well or skip more of them: {0}',
  // Guarantees file and safety stops of e11-guarantee-register (services/repair/guarantee*.ts), CLI only.
  'The guarantees file lacks the columns: {0}',
  'The guarantees file cannot be used: {0}',
  '{0}: the guarantee is {1} after its status was recomputed',
  '{0}: the service registered it on account {1}, the approved plan on {2}',
  '{0}: {1} is the account itself',
  '{0}: the journal would move its counter account away from the register of that account, which changed since the dry run; make a new dry run',
  // scripts/repair/e11-ale-stale-void.ts (services/repair/aleStaleVoid.ts), CLI only.
  'Ledger rows to void or reactivate changed under the lock: {0} of {1} left',
  'The audit row of {0} names no ledger rows to reactivate',
  'Refused: with these decisions the void would widen the difference of a party or register, decide skip for: {0}',
  // scripts/repair/e11-ale-resync.ts (services/repair/aleResync.ts), CLI only.
  'Ledger rows to resync changed under the lock: {0} of {1} left',
  'The audit row of {0} names no ledger rows to take back',
  // Held purchase Invoices of the upgrade and the consignment conversion (services/repair/purchaseUpgradeHolds.ts,
  // services/repair/consignmentConversion.ts), CLI only.
  'Not a row of the upgrade holds: {0}',
  '{0}: shares needs {1} amounts with at most 2 decimals, separated by ";"',
  '{0}: unknown decision "{1}"',
  '{0}: the hold is decided or gone since the plan',
  'The audit row of {0} names no hold to restore',
  'items file line {0}: write "<item code>;<Customer name>" or "<item code>;{1}"',
  '{0} needs --items <file>: the items the owner names as goods of a Customer',
  '{0}: cannot be converted any more',
  'Refused: with these decisions the resync would widen the difference of a party or register, decide skip for: {0}',
  // scripts/repair/e11-fiscal-year-retag.ts (services/repair/fiscalYearRetag.ts), CLI only.
  'Journal {0} changed under the lock: {1} journal and {2} of {3} ledger rows left to move',
  'No fiscal year holds the date of journal {0}',
  'The audit row of {0} names no fiscal year to restore',
  // scripts/repair/e11-correction-journals.ts (services/repair/correctionJournals.ts, correctionGroups.ts), CLI only.
  'Refused: the corrections CSV has no line',
  'Refused: the corrections CSV cannot be posted, nothing was: {0}',
  'Not a row of {0}: {1}',
  '{0} has no journal to post',
  '{0} was posted by another run meanwhile',
  'Refused: with these decisions other keys are judged differently and would not be posted: {0}. Decide skip for them, or write skip for the keys left out into the corrections CSV and start again',
  // scripts/repair/e11-overpayment-to-deposit.ts (services/repair/overpaymentToDeposit.ts), CLI only.
  '{0} already has repair journal {1}',
  'More was moved than the party had too much, the batch was rolled back: {0}',
  // Answers file and safety stops of e11-employee-advance (services/repair/employeeAdvance*.ts), CLI only.
  'The answers file names users that do not exist: {0}',
  '{0} is no longer a paid request without a settlement',
  '{0} is named as the closing journal of {1} and {2}; it can settle only one request',
  '{0} depends on rows that are not written: {1}; skip it as well, or approve them',
  '{0}: linking {1} changes this rest; link it first and decide the rest in the next dry run',
]);

/** Machine-readable error codes (`engine_busy`, `turn_in_progress`) are mapped to text by the client. */
const isErrorCode = (text: string) => /^[a-z0-9_]+$/.test(text);

const SRC = path.resolve(__dirname, '../..');

describe('server message dictionary coverage', () => {
  const messages = scanDir(SRC);

  it('finds the message literals', () => {
    expect(messages.length).toBeGreaterThan(1000);
    expect(messages.some((m) => m.file.startsWith('routes/'))).toBe(true);
  });

  it('has an English entry for every message', () => {
    const missing = [
      ...new Set(
        messages
          .filter((m) => !isErrorCode(m.text) && !IGNORED.has(m.text) && !hasTranslation(m.text))
          .map((m) => `${m.file}:${m.line}  ${m.text}`),
      ),
    ];
    expect(missing, `Add these to src/i18n/messages/*.ts:\n${missing.join('\n')}`).toEqual([]);
  });

  it('keeps the ignore list free of stale entries', () => {
    const texts = new Set(messages.map((m) => m.text));
    expect([...IGNORED].filter((t) => !texts.has(t))).toEqual([]);
  });
});
