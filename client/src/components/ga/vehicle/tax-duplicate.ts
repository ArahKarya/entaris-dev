interface ApiFailure {
  response?: { data?: { error?: string; code?: string } };
}

/** The server's text when it refused a repeated tax, else null. */
export function taxDuplicateMessage(error: unknown): string | null {
  const data = (error as ApiFailure | undefined)?.response?.data;
  return data?.code === 'GA_VEHICLE_TAX_DUPLICATE' ? (data.error ?? '') : null;
}
