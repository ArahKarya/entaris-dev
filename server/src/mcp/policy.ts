// Level AIRA per user. Keputusan per panggilan (level, kelas tool, setelan tool, pilihan pengaman) ada di
// mcp/toolPolicy.ts:
//
//   read     → hanya tool risk=read (sisanya ditolak & tidak muncul di tools/list)
//   standard → baca dan kelas `bebas` langsung; sisanya antrian approval
//              (tool yang rutenya sendiri meminta persetujuan dokumen: langsung ke rute, satu persetujuan)
//   direct   → semua langsung sebagai aktor (tetap RBAC + gate normal handler)
//   setelan tool 'must_approve' (AiToolConfig) → selalu antrian; 'auto' → langsung bagi standard/direct
//   chat grup (gf=true) → level 'direct' diturunkan menjadi 'standard' (lantai grup)
//   token dengan batas level → level terendah dari orangnya dan tokennya
//   batas 'confirm' (sambungan klien cloud) → yang langsung pada level 'direct' ditekan sendiri oleh orangnya

import { CONFIRM_LEVEL, type AiraTier } from './constants';

export type ToolDecision = 'execute' | 'queue' | 'deny';
export type EffectiveTier = AiraTier | typeof CONFIRM_LEVEL;

/** `maxTier`: the highest level of the token, null or left out = no limit. A limit this code does not know leaves reading only. */
export function effectiveUserTier(tier: string | null | undefined, groupFloor: boolean, maxTier?: string | null): EffectiveTier {
  const own: AiraTier = tier === 'read' || tier === 'direct' ? tier : 'standard';
  if (own === 'read' || (maxTier != null && maxTier !== 'standard' && maxTier !== CONFIRM_LEVEL)) return 'read';
  if (own === 'standard' || maxTier === 'standard' || groupFloor) return 'standard';
  return maxTier === CONFIRM_LEVEL ? CONFIRM_LEVEL : 'direct';
}

/** Teks tier untuk deskripsi tool (dibaca agen). */
export function tierHint(decision: ToolDecision, { awaitsDocument, confirmSelf }: { awaitsDocument?: boolean; confirmSelf?: boolean } = {}): string {
  if (confirmSelf) return 'Tier: menunggu pengguna sendiri menekan Jalankan di Entaris (tidak langsung dieksekusi; hasil = pending_approval dengan konfirmasi_sendiri).';
  if (awaitsDocument) return 'Tier: menunggu persetujuan manusia atas dokumennya (hasil = status 202 dengan diteruskan_ke_persetujuan; belum tercatat sampai disetujui).';
  if (decision === 'execute') return '';
  if (decision === 'queue') return 'Tier: menunggu persetujuan manusia (tidak langsung dieksekusi; hasil = pending_approval).';
  return 'Tier: tidak diizinkan untuk level akses Anda.';
}
