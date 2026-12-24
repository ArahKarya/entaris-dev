// OAuth of AI clients in the cloud (plan step 13 §2.10), feature cloud_oauth.

/** Tell a code or client id by its first letters. Masked by key, not by these (utils/redact.ts). */
export const CODE_PREFIX = 'entoac_';
export const CLIENT_ID_PREFIX = 'entcli_';

/** Reading is always part of a connection; writing only when the client asks for it. */
export const SCOPE_READ = 'entaris.baca';
export const SCOPE_WRITE = 'entaris.tulis';
export const OAUTH_SCOPES = [SCOPE_READ, SCOPE_WRITE] as const;

export const CODE_TTL_MS = 60_000;
/** After a super-admin presses "Sambungkan klien baru", this long and this many clients. */
export const REGISTRATION_WINDOW_MS = 10 * 60_000;
export const REGISTRATIONS_PER_WINDOW = 5;
/** A client nobody approved is gone after this. */
export const PENDING_CLIENT_TTL_MS = 24 * 60 * 60_000;

export const OAUTH_BODY_LIMIT = '16kb';
export const APPROVAL_REASON_MIN = 10;

// Refusals. The first five are names of the standards.
export const INVALID_REQUEST = 'invalid_request';
export const INVALID_CLIENT = 'invalid_client';
export const INVALID_REDIRECT_URI = 'invalid_redirect_uri';
export const INVALID_SCOPE = 'invalid_scope';
export const ACCESS_DENIED = 'access_denied';
export const REGISTRATION_CLOSED = 'oauth_registration_closed';
export const CLIENT_PENDING = 'oauth_client_pending';
export const CLIENT_ADDRESSES_DIFFER = 'oauth_client_addresses_differ';
export const PRIVILEGED_USER = 'oauth_privileged_user';
export const ACTOR_NOT_REGISTERED = 'oauth_actor_not_registered';
