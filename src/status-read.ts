/**
 * The time limit on the requests `crew status` makes (CREW-4538). A tracker
 * that accepts a request and never answers would otherwise hold the command
 * until the Mac app, which gives it 20 s, drops it with nothing printed.
 *
 * The limit is per request, not for the whole command: `status` does slow local
 * work between its reads, which must not count against the tracker. Once one
 * request to a server runs out of time, every later one to it fails at once, so
 * a stalled tracker costs one limit however many reads follow.
 *
 * It wraps `fetch` itself because the reads go through the client library and
 * several direct calls, and many of them turn a failure into an empty answer:
 * `timedOut` is how the caller learns that empty meant unread. For a one-shot
 * process that only reads; nothing restores the wrapped `fetch`.
 */

export const STATUS_REQUEST_TIMEOUT_MS = 8_000;

export interface StatusReads {
  /** Why a request to this server was cut off, or undefined while none was. */
  timedOut(baseUrl: string): string | undefined;
}

export function limitStatusReads(timeoutMs = STATUS_REQUEST_TIMEOUT_MS): StatusReads {
  const real = globalThis.fetch;
  const stalled = new Set<string>();
  const why = `the tracker did not answer within ${timeoutMs / 1000}s`;
  globalThis.fetch = async (input, init) => {
    const { origin } = new URL(input instanceof Request ? input.url : input);
    if (stalled.has(origin)) throw new Error(why);
    const limit = new AbortController();
    const timer = setTimeout(() => { stalled.add(origin); limit.abort(new Error(why)); }, timeoutMs);
    try {
      const res = await real(input, { ...init, signal: init?.signal ? AbortSignal.any([init.signal, limit.signal]) : limit.signal });
      // The body is read here so the limit covers a response that starts and never ends.
      const body = await res.arrayBuffer();
      return new Response([204, 205, 304].includes(res.status) ? null : body, res);
    } finally {
      clearTimeout(timer);
    }
  };
  return { timedOut: (baseUrl) => (stalled.has(new URL(baseUrl).origin) ? why : undefined) };
}
