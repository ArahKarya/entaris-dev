// Register accounts (plan step 10 §2.9): the accounts whose balance must equal a register kept by a
// module (fixed assets, project guarantees, employee advances and reimbursements). accountGuard.ts
// closes the enforced ones to free journals; nothing else decides which roles those are.

import type { SystemAccountRole } from '../../types/systemAccounts';

/**
 * Roles whose accounts must equal a register. They are not control accounts for every rule: a role
 * counts only while it is in ENFORCED_REGISTER_ROLES.
 */
export const REGISTER_ACCOUNT_ROLES = [
  'FIXED_ASSET',
  'ACCUM_DEPRECIATION',
  'PROJECT_GUARANTEE',
  'EMPLOYEE_ADVANCE',
  'EMPLOYEE_REIMBURSE_PAYABLE',
] as const satisfies readonly SystemAccountRole[];

export type RegisterAccountRole = (typeof REGISTER_ACCOUNT_ROLES)[number];

/**
 * Register roles closed to free journals. A role is added in the change that brings the module flow
 * replacing those journals, never earlier: FIXED_ASSET came with the acquisition sources and opening
 * balance (10.A4b), EMPLOYEE_ADVANCE with the opening balance per employee (10.E2b).
 */
export const ENFORCED_REGISTER_ROLES: readonly RegisterAccountRole[] = [
  'FIXED_ASSET',
  'ACCUM_DEPRECIATION',
  'PROJECT_GUARANTEE',
  'EMPLOYEE_ADVANCE',
  'EMPLOYEE_REIMBURSE_PAYABLE',
];

/** The register roles a journal.control holder may still post to by hand (owner decision step 10 #14). */
export const ASSET_REGISTER_ROLES = ['FIXED_ASSET', 'ACCUM_DEPRECIATION'] as const satisfies readonly RegisterAccountRole[];

/** Where a posting to each register belongs, appended to the refusal (each has an exact i18n entry). */
export const REGISTER_HINTS: Readonly<Record<RegisterAccountRole, string>> = {
  FIXED_ASSET: 'Akun aset tetap hanya lewat modul Aset Tetap.',
  ACCUM_DEPRECIATION: 'Penyusutan hanya lewat modul Aset Tetap.',
  PROJECT_GUARANTEE: 'Setoran dan penyelesaian jaminan hanya lewat modul Uang Jaminan Proyek.',
  EMPLOYEE_ADVANCE: 'Uang muka karyawan hanya lewat Pengajuan Pembayaran, baris kasbon Buku Kas, atau saldo awal per karyawan.',
  EMPLOYEE_REIMBURSE_PAYABLE: 'Hutang reimburse karyawan hanya lewat Pengajuan Pembayaran.',
};
