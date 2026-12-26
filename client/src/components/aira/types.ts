// Tipe panel chat AIRA (kontrak /api/ai/chat/* — server menyimpan sesi & pesan).

import type { ApprovalRequest } from '@/components/ApprovalPanel';

export type SessionStatus = 'active' | 'archived';

export interface ChatSessionDto {
  id: string;
  title: string | null;
  titleSource: 'auto' | 'user';
  status: SessionStatus;
  messageCount: number;
  lastMessageAt: string;
  lastOpenedAt: string | null;
  createdAt: string;
  busy: boolean;
}

export type MessageStatus = 'ok' | 'error' | 'aborted' | 'streaming';

export interface CardPart {
  kind:
    | 'cash_book_draft'
    | 'production_draft'
    | 'payment_request_draft'
    | 'purchase_order_draft'
    | 'quotation_draft'
    | 'sales_order_draft'
    | 'approval'
    | 'link';
  title: string;
  summary?: string;
  /** path internal Entaris */
  href: string;
  status?: string;
  entityId?: string;
  facts?: Array<{ label: string; value: string }>;
  /** Request `entityId` waits for the user to press Jalankan (RunCard). */
  run?: true;
}

/** SummaryLine of the server; RunSummary shows every field. */
export interface RunSummaryLine {
  nama?: string;
  pihak?: string;
  tanggal?: string;
  qty?: string;
  satuan?: string;
  gudang?: string;
  akun?: string;
  harga?: string;
  jumlah?: string;
  arah?: 'masuk' | 'keluar' | 'debit' | 'kredit';
  teks?: string;
}

export interface RunSummaryPart {
  kode: 'subtotal' | 'ppn' | 'pph' | 'potongan' | 'biaya_lain' | 'kas_masuk' | 'kas_keluar';
  jumlah: string;
}

/** What a request does, as the server states it (mcp/requestSummary.ts; the title is `confirm`). */
export interface RunSummaryDto {
  pihak?: string;
  tanggal?: string;
  baris: RunSummaryLine[];
  barisLain?: number;
  total?: string;
  rincian?: RunSummaryPart[];
  efekStok?: 'masuk' | 'keluar';
  akun?: Array<{ akun: string; arah: 'masuk' | 'keluar' }>;
  rujukan?: Array<{ jenis: string; nomor: string; jumlah?: string }>;
  rekeningTujuan?: string;
  /** The account number as typed, when it is not only digits. */
  rekeningKetikan?: string;
  penerima?: string;
  lampiran?: number;
  kolom?: Array<{ nama: string; nilai: string }>;
  peringatan: Array<{ code: string; message: string }>;
  teksAgen: Array<{ kolom: string; isi: string }>;
}

/** GET /ai/chat/sessions/:id/run/:requestId. */
export type RunRequest = Omit<ApprovalRequest, 'payload'> & {
  amountState?: string | null;
  payload: { confirm?: string; summary?: RunSummaryDto; lastError?: string; lastErrorAt?: string; result?: { status?: number; approvalId?: string } };
};

export interface ToolChip {
  name: string;
  label: string;
  state: 'start' | 'done' | 'error';
}

export interface AttachmentDto {
  id: string;
  fileName: string;
  mimeType: string;
  size: number;
}

export interface ChatMessageDto {
  id: string;
  seq?: number;
  turnId?: string;
  role: 'user' | 'assistant';
  content: string;
  status: MessageStatus;
  error?: string | null;
  durationMs?: number | null;
  createdAt?: string;
  attachments: AttachmentDto[];
  parts?: { tools?: ToolChip[]; cards?: CardPart[]; clarify?: ClarifyPart; confirm?: ConfirmPart } | null;
}

/** Pertanyaan balik AIRA: pilihan ditampilkan sebagai tombol selama ini pesan terakhir. */
export interface ClarifyPart {
  question: string;
  choices: string[];
}

/** Kartu konfirmasi aksi tulis dari AIRA: aksi baru dijalankan setelah pengguna menekan Ya. */
export interface ConfirmPart {
  id: string;
  tool: string;
  /** persetujuan | langsung | konfirmasi_sendiri */
  tindakan: string;
  konfirmasi: string;
  efek: string;
  rincian: Array<{ label: string; value: string }>;
  expiresAt: string;
  answered?: ConfirmChoice;
}

export type ConfirmChoice = 'ya' | 'batal';

/** Pesan di layar: DTO server + status lokal saat streaming. */
export interface ViewMessage extends ChatMessageDto {
  tools: ToolChip[];
  cards: CardPart[];
  clarify?: ClarifyPart | null;
  confirm?: ConfirmPart | null;
  /** attachment yang baru dipilih (belum ada id server) */
  localAttachment?: { name: string; size: number; previewUrl?: string };
}

export interface Paged<T> {
  data: T[];
  total: number;
  page: number;
  limit: number;
}

export interface EngineHealth {
  configured: boolean;
  online: boolean;
  /** False when an admin switched the AIRA service off (kill switch). */
  agenticEnabled?: boolean;
  /** False when the user has no AIRA access: every message is refused. */
  airaAccess?: boolean;
  latencyMs: number | null;
  reason?: string;
  acceptsPdf: boolean;
  checkedAt: string;
  url?: string;
}

/** Event SSE dari POST /api/ai/chat/stream. */
export type StreamEvent =
  | { event: 'session'; data: { session_id: string; title: string | null } }
  | { event: 'turn'; data: { turn_id: string; message_id: string; user_message_id: string } }
  | { event: 'delta'; data: { text: string } }
  | { event: 'tool'; data: ToolChip }
  | { event: 'card'; data: CardPart }
  | { event: 'clarify'; data: ClarifyPart }
  | { event: 'confirm'; data: ConfirmPart }
  | { event: 'title'; data: { title: string } }
  | { event: 'done'; data: { message_id: string; duration_ms: number } }
  | { event: 'error'; data: { message: string; code: string; message_id?: string } };
