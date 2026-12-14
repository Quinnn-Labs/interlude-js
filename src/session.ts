import { InterludeError } from "./errors"
import type { StorageAdapter } from "./storage-adapter"

/**
 * The token half of a session, shared by both authentication planes.
 *
 * Extracted because it was previously written twice — once in AuthClient for
 * Interlude accounts, once in EndUserAuthClient for a project's own users —
 * and the two copies drifted. Three bugs were found and fixed in one of them
 * while the other kept all three: a refresh that cleared the session on any
 * error at all (so a 503 signed everyone out), a sign-out during an in-flight
 * refresh that let the refresh write its tokens back afterwards, and a
 * sign-out that raced startup restore and lost.
 *
 * This class holds no identity. Who the tokens belong to, how a user is
 * loaded, and which endpoints exist stay with each client; only the parts that
 * were identical in both live here.
 */

/** Renew a little before real expiry, so a slow request never races the token
 * dying mid-flight. */
export const REFRESH_SKEW_MS = 60_000

export interface TokenPair {
  accessToken: string
  refreshToken: string
  /** Seconds until the access token expires, as the API reports it. */
  expiresIn: number
}

export interface SessionOptions {
  storage: StorageAdapter
  /** Namespaces this session's keys. Two planes, and two projects, must never
   * read each other's tokens out of one storage adapter. */
  keyPrefix: string
  /** Exchanges a refresh token for a new pair. Each plane has its own endpoint
   * and its own response shape, so it supplies the call. */
  refresh: (refreshToken: string) => Promise<TokenPair>
  /** Called after a refresh succeeds, so a client that learns the user from
   * that response can use it. Skipped when the session was cleared meanwhile. */
  onRefreshed?: () => void
  /** Called whenever the session ends, so the client can drop its user and
   * notify listeners. */
  onCleared: () => void
}

export class Session {
  readonly #storage: StorageAdapter
  readonly #keyPrefix: string
  readonly #doRefresh: (refreshToken: string) => Promise<TokenPair>
  readonly #onRefreshed?: () => void
  readonly #onCleared: () => void

  #accessToken: string | null = null
  #refreshToken: string | null = null
  #expiresAt = 0

  /** The refresh currently in flight, if any. Instance state, never module
   * state: two clients (two planes, or two projects) each rotate their own
   * session and must not share this slot. */
  #inFlight: Promise<void> | null = null

  /**
   * Bumped every time the session is torn down.
   *
   * A refresh already in flight when someone signs out would otherwise finish
   * afterwards and write its new pair to storage — leaving a user who is
   * signed out in memory with a live session on disk, which the next page load
   * would restore. Anything that completes across a clear compares this
   * against the value it started with and discards its result.
   */
  #generation = 0

  constructor(options: SessionOptions) {
    this.#storage = options.storage
    this.#keyPrefix = options.keyPrefix
    this.#doRefresh = options.refresh
    this.#onRefreshed = options.onRefreshed
    this.#onCleared = options.onCleared
  }

  get accessToken(): string | null {
    return this.#accessToken
  }

  get refreshToken(): string | null {
    return this.#refreshToken
  }

  /** Whether the stored access token can still be spent.
   *
   * A missing token, or an unparseable stored expiry (NaN — every comparison
   * against it is false), both count as not fresh, so the caller refreshes
   * rather than sending a token that will be rejected. */
  get isFresh(): boolean {
    return this.#accessToken !== null && Date.now() < this.#expiresAt - REFRESH_SKEW_MS
  }

  /** Adopts a freshly issued pair and writes it to storage. */
  async adopt(pair: TokenPair): Promise<void> {
    this.#accessToken = pair.accessToken
    this.#refreshToken = pair.refreshToken
    this.#expiresAt = Date.now() + pair.expiresIn * 1000
    await this.#persist()
  }

  /**
   * Refreshes the pair, collapsing concurrent callers onto one request.
   *
   * The server rotates refresh tokens and revokes the presented one, so two
   * overlapping refreshes would race: the second would present a token the
   * first had just revoked, fail, and clear a session that was in fact
   * perfectly healthy. Whoever arrives first performs the refresh; everyone
   * else awaits the same promise and observes the same result.
   */
  refresh(): Promise<void> {
    if (this.#inFlight) return this.#inFlight

    const inFlight = this.#perform().finally(() => {
      // Only clear the slot if it is still ours: a later refresh may already
      // have replaced it.
      if (this.#inFlight === inFlight) this.#inFlight = null
    })
    this.#inFlight = inFlight
    return inFlight
  }

  async #perform(): Promise<void> {
    if (!this.#refreshToken) return
    const generation = this.#generation

    try {
      const pair = await this.#doRefresh(this.#refreshToken)
      // Someone signed out while this was in flight. The pair is valid, and
      // storing it would undo their sign-out — so drop it.
      if (this.#generation !== generation) return
      await this.adopt(pair)
      this.#onRefreshed?.()
    } catch (err) {
      if (this.#generation !== generation) return
      // Only a token the server actually rejected ends the session. A 404 from
      // a misconfigured baseUrl, a 503, or a dropped connection says nothing
      // about whether the refresh token is good, and clearing on those throws
      // away a week-long session over a transient failure.
      if (err instanceof InterludeError && (err.status === 401 || err.status === 403)) {
        await this.clear()
      }
    }
  }

  /** The current access token, renewed first if it is at or near expiry. */
  async validAccessToken(): Promise<string | null> {
    if (this.isFresh) return this.#accessToken
    if (this.#refreshToken) await this.refresh()
    return this.#accessToken
  }

  /** Ends the session locally and forgets it. */
  async clear(): Promise<void> {
    this.#generation++
    this.#accessToken = null
    this.#refreshToken = null
    this.#expiresAt = 0
    await Promise.all([
      this.#storage.remove(this.#key("access_token")),
      this.#storage.remove(this.#key("refresh_token")),
      this.#storage.remove(this.#key("access_token_expires_at")),
    ])
    this.#onCleared()
  }

  /**
   * Reads a stored session back into memory.
   *
   * Returns false when there is nothing to restore. The refresh token is what
   * makes a session restorable: without one there is nothing to recover, even
   * if an access token is still stored.
   */
  async restore(): Promise<boolean> {
    const generation = this.#generation
    const [accessToken, refreshToken, expiresAt] = await Promise.all([
      this.#storage.get(this.#key("access_token")),
      this.#storage.get(this.#key("refresh_token")),
      this.#storage.get(this.#key("access_token_expires_at")),
    ])
    if (!refreshToken) return false
    // Anything that tore the session down while storage was being read wins:
    // restoring over it would resurrect a session the user just ended.
    if (this.#generation !== generation) return false

    this.#accessToken = accessToken
    this.#refreshToken = refreshToken
    this.#expiresAt = expiresAt ? Number(expiresAt) : 0
    return true
  }

  async #persist(): Promise<void> {
    if (this.#accessToken) await this.#storage.set(this.#key("access_token"), this.#accessToken)
    if (this.#refreshToken) await this.#storage.set(this.#key("refresh_token"), this.#refreshToken)
    await this.#storage.set(this.#key("access_token_expires_at"), String(this.#expiresAt))
  }

  #key(suffix: string): string {
    return this.#keyPrefix + suffix
  }
}
