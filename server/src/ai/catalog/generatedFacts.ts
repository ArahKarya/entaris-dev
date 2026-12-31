// Tables and numbers in docs/ai-tools that are read from the code, so no guide can fall behind it. A
// guide asks for one with {{NAME}}. The two hand-written pages keep the number of tools between marks
// (<!--jumlah-tool-->538<!--/-->), which the generator rewrites in place.

import { AIRA_SWITCHES } from '../../services/airaSwitches';
import { GATED_DOCUMENT_TYPES, GATED_LABELS, type GatedDocumentType } from '../../services/approvalGate';
import { BUILTIN_ROLES, CAPABILITIES, DEFAULT_CAPS } from '../../constants/modules';

interface ApprovalFact {
  /** Tools whose call makes such a request. */
  tools: readonly string[];
  /** When the call does; by default for every role without `approval.bypass`. */
  when?: string;
  /** What the call leaves until someone decides; by default a 202 and nothing recorded. */
  until?: string;
  /** What approving it does. */
  effect: string;
  /** Whether the requester can send it again after "minta revisi" (services/approvalResubmit.ts). */
  resubmit: boolean;
}

type DescribedType = 'PurchaseOrder' | GatedDocumentType;
const DESCRIBED_TYPES: readonly DescribedType[] = ['PurchaseOrder', ...GATED_DOCUMENT_TYPES];

const OR_LOWERED_HPP = 'oleh peran tanpa `approval.bypass`; juga oleh pemegangnya bila HPP atau harga hasil utama diketik di bawah hitungan sistem dan ia bukan penyetujunya';

/** A new gated type does not compile until it is described here. */
const APPROVAL_FACTS: Record<DescribedType, ApprovalFact> = {
  PurchaseOrder: {
    tools: ['po_create', 'po_submit'], when: 'bila grand total mencapai ambang aturan persetujuan yang aktif, juga bagi pemegang `approval.bypass`',
    until: 'PO tetap Draft dengan `approvalStatus` Pending', effect: 'Draft menjadi Submitted, tanpa jurnal', resubmit: false,
  },
  PurchaseInvoice: {
    tools: ['pi_create'],
    effect: 'Invoice dibuat dan diposting seperti `pi_create`: baris STT membalik Hutang Belum Tagih, baris jasa/biaya ke akunnya sendiri, biaya perolehan disebar ke baris STT menurut DPP; stok tidak pernah masuk lewat Invoice',
    resubmit: true,
  },
  ProductionRun: { tools: ['prod_draft_post'], when: OR_LOWERED_HPP, effect: 'Produksi diposting (stok bahan keluar, hasil masuk, nilai persediaan)', resubmit: true },
  SalesReturn: { tools: ['sret_create'], effect: 'Retur diposting (stok masuk, pembalikan HPP, dan pembalikan penjualan bila sudah ditagih)', resubmit: false },
  DeliveryOrder: {
    tools: ['do_create'], when: 'hanya untuk barang tanpa ditagih (sampel, sumbangan, pengganti) oleh peran tanpa `approval.bypass`, dan untuk stok minus (`allowNegativeStock`) oleh peran tanpa `inventory.negative_stock`, juga bila ia memegang `approval.bypass`',
    effect: 'Surat Jalan dibuat (stok keluar, HPP atau bebannya dijurnal)', resubmit: false,
  },
  PurchaseReturn: { tools: ['pret_create'], effect: 'Retur diposting seperti `pret_create` (stok keluar, hutang turun); nilainya dihitung ulang saat disetujui', resubmit: true },
  ProductionRunEdit: { tools: ['prod_run_update'], when: OR_LOWERED_HPP, effect: 'Efek lama dibalik, efek baru diposting', resubmit: false },
  PurchaseInvoiceRevisePrice: { tools: ['pi_revise_price'], effect: 'Harga direvisi dengan satu jurnal selisih', resubmit: false },
  DeliveryOrderCloseRemainder: {
    tools: ['do_close_remainder', 'do_reopen_remainder'],
    effect: 'Sisa Surat Jalan ditutup atau dibuka lagi; ditolak bila PPN sisanya berubah sejak diajukan', resubmit: false,
  },
  StockOpname: {
    tools: ['opn_create', 'opn_draft_post'],
    effect: 'Stok Opname diposting (stok dan jurnal selisih); ditolak bila stok sistemnya berubah sejak dihitung', resubmit: false,
  },
  SalesInvoiceCloseRemainder: { tools: ['si_close_remainder'], effect: 'Sisa tagihan ditutup sebesar yang disimpan saat diajukan', resubmit: false },
};

const whenAsked = ({ when }: ApprovalFact): string => when ?? 'oleh peran tanpa `approval.bypass`';

/** When the route of `tool` asks for a document approval on every AIRA level, and what its call leaves then. */
export function documentApproval(tool: string): string | undefined {
  const fact = Object.values(APPROVAL_FACTS).find((f) => f.tools.includes(tool));
  return fact && `${whenAsked(fact)}. ${fact.until ?? 'Jawabannya 202 `pendingApproval`, dan belum ada yang tercatat'} sampai disetujui.`;
}

const table = (head: readonly string[], rows: readonly (readonly string[])[]): string =>
  [head, head.map(() => '---'), ...rows].map((cells) => `| ${cells.join(' | ')} |`).join('\n');

const approvalTypes = (): string => table(
  ['documentType', 'Dokumen', 'Diajukan oleh', 'Saat disetujui', 'Ajukan ulang (`appr_resubmit`)'],
  DESCRIBED_TYPES.map((type) => {
    const fact = APPROVAL_FACTS[type];
    const from = `${fact.tools.map((t) => `\`${t}\``).join(' atau ')}, ${whenAsked(fact)}`;
    return [`\`${type}\``, type === 'PurchaseOrder' ? 'Purchase Order' : GATED_LABELS[type], from, fact.effect, fact.resubmit ? 'bisa' : 'tidak'];
  }),
);

const holders = (cap: string): string =>
  BUILTIN_ROLES.filter((r) => r.isSuperAdmin || DEFAULT_CAPS[r.key]?.includes(cap)).map((r) => r.key).join(', ');

const capabilityHolders = (): string =>
  table(['Capability', 'Hak', 'Pemegang bawaan'], CAPABILITIES.map((c) => [`\`${c.key}\``, c.label, holders(c.key)]));

const guardOptions = (): string =>
  table(['Kunci', 'Nama di layar'], Object.entries(AIRA_SWITCHES).filter(([, s]) => s.kind === 'pengaman').map(([key, s]) => [`\`${key}\``, s.name]));

const TABLES: Readonly<Record<string, () => string>> = {
  APPROVAL_TYPES: approvalTypes, CAPABILITY_HOLDERS: capabilityHolders, GUARD_OPTIONS: guardOptions,
};

/** Fills the {{NAME}} places of a guide. An unknown name stops the generator instead of reaching a reader. */
export function fillGuide(text: string, extra: Readonly<Record<string, string>>): string {
  return text.replace(/\{\{([A-Z_]+)\}\}/g, (_m, name: string) => {
    const value = extra[name] ?? TABLES[name]?.();
    if (value === undefined) throw new Error(`docs generator: a guide asks for the unknown table ${name}`);
    return value;
  });
}

/** Hand-written pages in docs/ai-tools that quote the number of tools. */
export const COUNTED_PAGES = ['ARSITEKTUR-MCP.md', 'PANDUAN-KLIEN-MCP.md'] as const;

export const writeToolCount = (page: string, count: number): string =>
  page.replace(/(<!--jumlah-tool-->).*?(<!--\/-->)/g, (_m, open: string, close: string) => `${open}${count}${close}`);
