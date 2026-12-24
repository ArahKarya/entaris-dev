// Konstanta layer MCP (AIRA). Satu tempat agar spesifikasi assertion/tier tidak tersebar.

/** Masa berlaku actor assertion (detik) sejak `ts`. */
export const ASSERTION_TTL_SEC = 120;
/** Toleransi jam: `ts` boleh lebih maju sebanyak ini dari jam server. */
export const ASSERTION_FUTURE_SKEW_SEC = 30;
/** Nonce disimpan sampai ts + TTL + skew supaya replay di dalam jendela tetap tertolak. */
export const NONCE_RETENTION_SEC = ASSERTION_TTL_SEC + ASSERTION_FUTURE_SKEW_SEC;

/** jadwal: a call no person is chatting for. A label from the engine, except on a token of kind jadwal, which always has it. */
export const ASSERTION_CHANNELS = ['whatsapp', 'telegram', 'panel', 'cli', 'jadwal'] as const;
export type AssertionChannel = (typeof ASSERTION_CHANNELS)[number];
/** Calls through a connection of a cloud client (mcp/oauth). Not a channel an assertion may name. */
export const CLOUD_CHANNEL = 'cloud';
export type McpChannel = AssertionChannel | typeof CLOUD_CHANNEL;

/** Level AIRA per user. */
export const AIRA_TIERS = ['read', 'standard', 'direct'] as const;
export type AiraTier = (typeof AIRA_TIERS)[number];
/** Highest level of a cloud connection: what would run directly waits for one press of the person. Never a level of a person. */
export const CONFIRM_LEVEL = 'confirm';

/** Batas ukuran body JSON-RPC (cukup untuk jurnal ratusan baris, menolak payload liar). */
export const MCP_BODY_LIMIT = '256kb';
/** Batas karakter hasil tool yang dikirim ke agen sebelum dipotong. */
export const MAX_RESULT_CHARS = 60_000;
/** Timeout panggilan handler internal. */
export const HANDLER_TIMEOUT_MS = 60_000;
/** Masa berlaku JWT internal untuk satu panggilan handler (detik). */
export const INTERNAL_JWT_TTL_SEC = 120;
/** Default batas panggilan per menit per token. */
export const DEFAULT_RATE_LIMIT_PER_MIN = 120;
/** Unknown tokens answered 401 per address and minute; further ones get 429. A valid token is never counted. */
export const WRONG_TOKEN_LIMIT_PER_MIN = 20;

export const TOKEN_PREFIX = 'entmcp_';
export const SECRET_PREFIX = 'entsig_';

/** documentType ApprovalRequest untuk panggilan tool agen yang menunggu persetujuan: `ai_tool:<nama>`. */
export const AI_TOOL_DOC_PREFIX = 'ai_tool:';
export const isAiToolDocumentType = (t: string): boolean => t.startsWith(AI_TOOL_DOC_PREFIX);

/** Shown for an explicit null on a `nullable` param, which clears the field. */
export const CLEARED = '(dikosongkan)';

/** Status of an `ai_tool:*` request claimed for execution (Pending -> Executing -> Approved/Pending/NeedsCheck). */
export const AI_TOOL_EXECUTING = 'Executing';
/**
 * Status of an `ai_tool:*` request whose execution ended without a certain answer (timeout, network,
 * 5xx, a restart): the call may have been recorded, so a person checks before it runs again (E7-R4).
 */
export const AI_TOOL_NEEDS_CHECK = 'NeedsCheck';
/** Idempotency-Key the execution of approval request `id` sends, so a second approve replays the first. */
export const approvalIdempotencyKey = (id: string): string => `approval:${id}`;

/** confirm_mode of an `ai_tool:*` request that only its requester runs, with one press in Entaris (mcp/ownConfirm.ts). */
export const CONFIRM_SELF = 'self';
/** How long that press is possible. */
export const CONFIRM_SELF_HOURS = 24;

/** Code of an answer that cannot say whether the data was recorded: the caller checks before repeating. */
export const OUTCOME_UNCERTAIN = 'OUTCOME_UNCERTAIN';

/** Code of a refusal because an option of the Admin leaves this to people in their own Entaris session. */
export const HUMAN_ONLY = 'HUMAN_ONLY';
