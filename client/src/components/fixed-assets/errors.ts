/** Server error message (`{ error }` body) or a fallback. */
export function apiError(err: unknown, fallback: string): string {
  const data = (err as { response?: { data?: { error?: unknown } } })?.response?.data;
  return typeof data?.error === 'string' && data.error ? data.error : fallback;
}

/** Stable server error code (`{ error, code }` body), when there is one. */
export function apiErrorCode(err: unknown): string | undefined {
  const data = (err as { response?: { data?: { code?: unknown } } })?.response?.data;
  return typeof data?.code === 'string' ? data.code : undefined;
}
