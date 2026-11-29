/**
 * The options of every request this service sends to seemuehub-backend with
 * the shared CHAT_INTERNAL_KEY (chat-push, org-chat-auth, agency-chat).
 *
 * `maxRedirects: 0`: a redirect is never followed, so the key can never be
 * forwarded to wherever a 3xx points (a misconfigured proxy, a BACKEND_URL
 * that moved, an open redirect on the backend). axios then rejects the 3xx
 * like any other non-2xx answer, and each caller treats that as the backend
 * being unavailable: the push is logged and dropped, the authorize calls
 * fail closed.
 */
export interface InternalRequestOptions {
  timeout: number;
  maxRedirects: 0;
  headers: Record<string, string>;
}

export const internalRequestOptions = (internalKey: string, timeout: number): InternalRequestOptions => ({
  timeout,
  maxRedirects: 0,
  headers: { "X-Internal-Key": internalKey },
});
