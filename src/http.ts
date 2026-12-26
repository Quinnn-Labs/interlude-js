import type { TokenSource } from "./auth"
import { InterludeError } from "./errors"

export interface RequestOptions {
  method?: string
  /** JWT access token — sent as Authorization: Bearer <token>. */
  token?: string
  /** Project API key — sent as X-API-Key. Both may be set at once; the
   * API itself decides precedence (JWT wins) when they disagree, same as
   * every other Interlude client. */
  apiKey?: string
  /** Publishable key — sent as X-Publishable-Key. Public by design: it names
   * the project and authorises nothing, so it is safe in a browser bundle. A
   * separate field from apiKey because the two must never be confused; the
   * API reads them from different headers for exactly that reason. */
  publishableKey?: string
  body?: unknown
  /** A body already encoded as JSON, sent as it is. For values JSON.parse
   * would change, such as integers past 2^53 in a row an import copies. */
  rawBody?: string
  /** Sent as User-Agent where the runtime allows it (Node does; browsers
   * keep their own). The API labels an account's sessions with it. */
  userAgent?: string
}

// Every Interlude response is wrapped as {"data": ...} on success or
// {"error": {"code", "message"}} on failure — this is the one place that
// envelope gets unwrapped, so nothing else in the SDK needs to know it
// exists.
interface Envelope<T> {
  data?: T
  meta?: ResponseMeta
  error?: { code: string; message: string; details?: unknown }
}

/** Facts about a response rather than its content. Today only list paging's
 * has_more (there is no total, by design). */
export interface ResponseMeta {
  has_more?: boolean
}

/**
 * One path segment, encoded. Table names, row IDs and object IDs come from
 * the caller, and an unencoded "/", "?", "#" or "../" in one would send the
 * request, credentials and all, to a different endpoint than the method
 * names. Encoding keeps every value inside the segment it was meant for.
 */
export function segment(value: string): string {
  return encodeURIComponent(value)
}

/** The base URL without trailing slashes, so "https://host/" + "/auth"
 * cannot become "https://host//auth", which the API does not route. */
export function normalizeBaseUrl(baseUrl: string): string {
  return baseUrl.replace(/\/+$/, "")
}

export async function request<T>(baseUrl: string, path: string, opts: RequestOptions = {}): Promise<T> {
  return (await requestWithMeta<T>(baseUrl, path, opts)).data
}

/** Like request(), but also returns the envelope's meta. */
export async function requestWithMeta<T>(
  baseUrl: string,
  path: string,
  opts: RequestOptions = {}
): Promise<{ data: T; meta: ResponseMeta }> {
  const headers: Record<string, string> = { "Content-Type": "application/json" }
  if (opts.token) headers.Authorization = `Bearer ${opts.token}`
  if (opts.apiKey) headers["X-API-Key"] = opts.apiKey
  if (opts.publishableKey) headers["X-Publishable-Key"] = opts.publishableKey
  if (opts.userAgent) headers["User-Agent"] = opts.userAgent

  let response: Response
  try {
    response = await fetch(`${baseUrl}${path}`, {
      method: opts.method ?? "GET",
      headers,
      body: opts.rawBody ?? (opts.body !== undefined ? JSON.stringify(opts.body) : undefined),
    })
  } catch {
    throw new InterludeError("could not reach the Interlude API — check your network connection and baseUrl", "network_error", 0)
  }

  // 204 No Content (logout, delete, ...) has no body to parse.
  const raw = response.status === 204 ? null : await response.json().catch(() => null)
  const envelope = (raw ?? {}) as Envelope<T>

  if (!response.ok) {
    throw new InterludeError(
      envelope.error?.message ?? `request failed with status ${response.status}`,
      envelope.error?.code ?? "unknown_error",
      response.status,
      envelope.error?.details
    )
  }

  return { data: envelope.data as T, meta: envelope.meta ?? {} }
}

/** What one request authenticates with, and how to renew its token. */
export interface Credentials {
  token?: string | null
  apiKey?: string
  publishableKey?: string
  /** Who issued `token`: asked for a new one if the API refuses it. */
  issuer?: TokenSource
}

/** A browser app's end user: the project's publishable key and their session. */
export interface EndUserCredentials {
  publishableKey: string
  session: TokenSource
}

/**
 * Who a data-plane call (`.table()`, `.storage`) acts as, in order: a secret
 * API key (a server), a signed-in end user (a browser app), the developer's
 * own account session (a setup script), or nobody, with only the publishable
 * key.
 */
export async function pickCredentials(
  apiKey: string | undefined,
  account: TokenSource,
  endUser: EndUserCredentials | undefined
): Promise<Credentials> {
  if (apiKey) {
    return { apiKey, token: await account.getAccessToken(), issuer: account }
  }
  if (endUser) {
    const token = await endUser.session.getAccessToken()
    if (token) return { token, publishableKey: endUser.publishableKey, issuer: endUser.session }
  }
  const token = await account.getAccessToken()
  if (token) return { token, issuer: account }
  return { publishableKey: endUser?.publishableKey }
}

/**
 * Sends a request with the given credentials, and if the API refuses the
 * access token, renews it and sends the request once more.
 *
 * The token's expiry is judged on this machine's clock, which can be wrong or
 * jump, and a token can be invalidated before it expires. Without the retry a
 * client trusted its own clock and every request failed until the stored
 * expiry passed. The retry is safe for writes too: a 401 comes from the API's
 * middleware, before any handler ran. There is exactly one retry and no loop.
 */
export async function requestAs<T>(
  credentials: Credentials,
  baseUrl: string,
  path: string,
  opts: Omit<RequestOptions, "token" | "apiKey" | "publishableKey"> = {}
): Promise<{ data: T; meta: ResponseMeta }> {
  const { token, apiKey, publishableKey, issuer } = credentials
  const send = (t: string | null | undefined) =>
    requestWithMeta<T>(baseUrl, path, { ...opts, token: t ?? undefined, apiKey, publishableKey })
  try {
    return await send(token)
  } catch (err) {
    if (!token || !issuer?.renewAccessToken || !(err instanceof InterludeError) || err.status !== 401) throw err
    const renewed = await issuer.renewAccessToken(token)
    if (!renewed || renewed === token) throw err
    return await send(renewed)
  }
}
