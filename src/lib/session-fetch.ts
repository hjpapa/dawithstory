// auth-js 2.117.2 clears an expired session on a non-retryable refresh
// error, including HTTP 429 and 408. Its retryable failures keep the session
// for a later attempt. Limit this adapter to the refresh grant.
export function createSessionFetch(): typeof fetch {
  let retryAt = 0;
  const unavailable = () => Response.json({ message: "Temporary refresh failure" }, { status: 503 });
  return async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input, globalThis.location?.href);
    if (!url.pathname.endsWith("/auth/v1/token") || url.searchParams.get("grant_type") !== "refresh_token")
      return fetch(input, init);

    // The SDK retries with backoff. Keep those retries local while throttled.
    if (Date.now() < retryAt) return unavailable();
    const response = await fetch(input, init);
    if (response.status === 429) {
      const value = response.headers.get("Retry-After")?.trim() ?? "";
      const until = /^\d+$/.test(value) ? Date.now() + Number(value) * 1000 : Date.parse(value);
      retryAt = Number.isFinite(until) ? until : Date.now() + 60_000;
      return unavailable();
    }
    if (response.status === 408 || response.status >= 500) return unavailable();
    return response;
  };
}
