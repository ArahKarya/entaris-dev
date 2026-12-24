// OAuth of AI clients in the cloud (plan step 13 §2.10), feature cloud_oauth.

/** Tell a code, token or client id by its first letters. Masked by key, not by these (utils/redact.ts). */
export const CODE_PREFIX = 'entoac_';
export const CLIENT_ID_PREFIX = 'entcli_';
export const ACCESS_TOKEN_PREFIX = 'entoat_';
export const REFRESH_TOKEN_PREFIX = 'entort_';

/** mcp_tokens.token_kind of the row behind a connection. Its limits are rules of the code, not settings. */
export const OAUTH_TOKEN_KIND = 'oauth';

/** Reading is always part of a connection; writing only when the client asks for it. */
export const SCOPE_READ = 'entaris.baca';
export const SCOPE_WRITE = 'entaris.tulis';
export const OAUTH_SCOPES = [SCOPE_READ, SCOPE_WRITE] as const;

export const CODE_TTL_MS = 60_000;
/** A used code is remembered this long, so using it again still finds the connection it became. */
export const USED_CODE_KEPT_MS = 24 * 60 * 60_000;
export const ACCESS_TOKEN_TTL_MS = 15 * 60_000;
export const REFRESH_TOKEN_TTL_MS = 30 * 24 * 60 * 60_000;
/** A connection ends after this; renewing does not move it. */
export const GRANT_TTL_MS = 90 * 24 * 60 * 60_000;
/** After a super-admin presses "Sambungkan klien baru", this long and this many clients. */
export const REGISTRATION_WINDOW_MS = 10 * 60_000;
export const REGISTRATIONS_PER_WINDOW = 5;
/** A client nobody approved is gone after this. */
export const PENDING_CLIENT_TTL_MS = 24 * 60 * 60_000;

export const OAUTH_BODY_LIMIT = '16kb';
export const APPROVAL_REASON_MIN = 10;

// Refusals. The first eight are names of the standards.
export const INVALID_REQUEST = 'invalid_request';
export const INVALID_CLIENT = 'invalid_client';
export const INVALID_REDIRECT_URI = 'invalid_redirect_uri';
export const INVALID_SCOPE = 'invalid_scope';
export const ACCESS_DENIED = 'access_denied';
export const INVALID_GRANT = 'invalid_grant';
export const INVALID_TARGET = 'invalid_target';
export const UNSUPPORTED_GRANT_TYPE = 'unsupported_grant_type';
export const REGISTRATION_CLOSED = 'oauth_registration_closed';
export const CLIENT_PENDING = 'oauth_client_pending';
export const CLIENT_ADDRESSES_DIFFER = 'oauth_client_addresses_differ';
export const PRIVILEGED_USER = 'oauth_privileged_user';
export const ACTOR_NOT_REGISTERED = 'oauth_actor_not_registered';
