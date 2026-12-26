import { InterludeError } from "./errors"
import { request, segment } from "./http"
import { Session } from "./session"
import type { StorageAdapter } from "./storage-adapter"
import type { InterludeUser } from "./types"

interface AuthResponseBody {
  access_token: string
  refresh_token: string
  expires_in: number
  account_id: string
  display_name?: string
}

interface RefreshResponseBody {
  access_token: string
  refresh_token: string
  expires_in: number
}

interface MeResponseBody {
  account_id: string
  email?: string
  display_name?: string
  avatar_url?: string
}

interface DeviceStartBody {
  device_code: string
  user_code: string
  verification_uri: string
  verification_uri_complete: string
  expires_in: number
  interval: number
}

interface ProjectBody {
  id: string
  name: string
  slug: string
  region: string
  created_at: string
}

/** A project the signed-in account belongs to. */
export interface AccountProject {
  id: string
  name: string
  slug: string
  region: string
  createdAt: string
}

/** What to show while a terminal waits to be approved (`signInWithDevice`). */
export interface DeviceCode {
  /** Eight letters as XXXX-XXXX, to type on the approval page. */
  userCode: string
  /** The dashboard page that approves it. */
  verificationUri: string
  /** The same page with the code filled in: the link to open. */
  verificationUriComplete: string
  /** Seconds left to approve it. */
  expiresIn: number
}

export interface DeviceSignInOptions {
  /** What is signing in, shown on the approval page, e.g. "Interlude CLI on maya-mbp". */
  clientName: string
  /** Called once with the code to show; sign-in waits for approval after. */
  onCode: (code: DeviceCode) => void | Promise<void>
  /** Stops waiting; the promise rejects with code `aborted`. */
  signal?: AbortSignal
}

type Provider = "google" | "apple" | "github"
type NativeProvider = "google" | "apple"

/** Providers that can be connected to an account with a redirect. Email and
 * password is not one of them — that identity is created by signing up. */
export type LinkableProvider = "google" | "apple" | "github"

/** A sign-in method attached to an account. */
export interface Identity {
  provider: "email" | LinkableProvider
  /** Present only on the email identity, whose provider_id is the address. */
  email?: string
  has_password: boolean
  created_at: string
}

/** The account's sign-in methods. `can_unlink_any` is false while one
 * remains, so a settings UI can disable the control instead of offering it
 * and failing. */
export interface IdentityList {
  identities: Identity[]
  can_unlink_any: boolean
}

type AuthChangeListener = (user: InterludeUser | null) => void

/** The minimal surface TableClient/StorageClient actually need from
 * AuthClient — narrowed to an interface (rather than depending on the
 * concrete class) so they stay easy to unit-test with a plain mock, and
 * so their coupling to auth is explicit: "a way to get the current
 * user's token," nothing about sign-in/sign-out. */
export interface TokenSource {
  getAccessToken(): Promise<string | null>
  /** Called after the API refused `rejected`. Renews the session unless that
   * already happened since, and returns the token to retry with, or null when
   * the session is over. Optional, so a plain mock needs only the getter. */
  renewAccessToken?(rejected: string): Promise<string | null>
}

export class AuthClient implements TokenSource {
  readonly #baseUrl: string
  readonly #listeners = new Set<AuthChangeListener>()
  readonly #ready: Promise<void>
  readonly #session: Session
  readonly #userAgent?: string

  #user: InterludeUser | null = null

  constructor(baseUrl: string, storage: StorageAdapter, options: { userAgent?: string } = {}) {
    this.#baseUrl = baseUrl
    this.#userAgent = options.userAgent
    this.#session = new Session({
      storage,
      // Unprefixed, unlike the end-user plane's interlude.enduser.<project>.
      // keys — the two must never read each other's tokens out of one adapter.
      keyPrefix: "interlude.",
      refresh: async (refreshToken) => {
        const body = await request<RefreshResponseBody>(this.#baseUrl, "/auth/refresh", {
          method: "POST",
          body: { refresh_token: refreshToken },
          userAgent: this.#userAgent,
        })
        return {
          accessToken: body.access_token,
          refreshToken: body.refresh_token,
          expiresIn: body.expires_in,
        }
      },
      onCleared: () => this.#setUser(null),
    })
    this.#ready = this.#restore()
  }

  /** The currently signed-in user, or null. Populated asynchronously on
   * load if a session was already stored — see `ready`. */
  get user(): InterludeUser | null {
    return this.#user
  }

  /** Resolves once the SDK has finished checking storage for an existing
   * session on startup. Await this before reading `user` synchronously
   * right after creating a client. */
  get ready(): Promise<void> {
    return this.#ready
  }

  /** Subscribes to sign-in/sign-out changes. Returns an unsubscribe function. */
  onChange(listener: AuthChangeListener): () => void {
    this.#listeners.add(listener)
    return () => this.#listeners.delete(listener)
  }

  async signUp(input: { email: string; password: string; displayName?: string }): Promise<InterludeUser> {
    const body = await request<AuthResponseBody>(this.#baseUrl, "/auth/register", {
      method: "POST",
      body: { email: input.email, password: input.password, display_name: input.displayName },
    })
    return this.#completeAuth(body)
  }

  async signIn(input: { email: string; password: string }): Promise<InterludeUser> {
    const body = await request<AuthResponseBody>(this.#baseUrl, "/auth/login", {
      method: "POST",
      body: { email: input.email, password: input.password },
    })
    return this.#completeAuth(body)
  }

  /**
   * Signs in from a device with no browser of its own, such as a terminal
   * (RFC 8628). `onCode` is given a short code and a link; the account holder
   * opens the link on any signed-in browser and approves, and this resolves
   * with them signed in. Rejects with `device_login_denied` or
   * `device_login_expired` if that does not happen.
   */
  async signInWithDevice(options: DeviceSignInOptions): Promise<InterludeUser> {
    const start = await request<DeviceStartBody>(this.#baseUrl, "/auth/device", {
      method: "POST",
      body: { client_name: options.clientName },
      userAgent: this.#userAgent,
    })
    await options.onCode({
      userCode: start.user_code,
      verificationUri: start.verification_uri,
      verificationUriComplete: start.verification_uri_complete,
      expiresIn: start.expires_in,
    })

    let interval = Math.max(1, start.interval) * 1000
    for (;;) {
      await sleep(interval, options.signal)
      try {
        const body = await request<AuthResponseBody>(this.#baseUrl, "/auth/device/token", {
          method: "POST",
          body: { device_code: start.device_code },
          userAgent: this.#userAgent,
        })
        return this.#completeAuth(body)
      } catch (err) {
        if (!(err instanceof InterludeError)) throw err
        if (err.code === "device_login_pending") continue
        // RFC 8628 §3.5: wait five seconds longer from now on.
        if (err.code === "device_login_slow_down") {
          interval += 5000
          continue
        }
        // A dropped connection says nothing about the login; try again.
        if (err.code === "network_error") continue
        throw err
      }
    }
  }

  /** The projects the signed-in account is a member of. */
  async projects(): Promise<AccountProject[]> {
    const token = await this.getAccessToken()
    if (!token) throw new InterludeError("sign in to your Interlude account first", "unauthenticated", 401)
    const list = await request<ProjectBody[]>(this.#baseUrl, "/projects", { method: "GET", token })
    return list.map((p) => ({ id: p.id, name: p.name, slug: p.slug, region: p.region, createdAt: p.created_at }))
  }

  /** Redirects the browser to Google's consent screen. Browser-only — use
   * signInWithGoogleNative() from React Native or any non-browser client. */
  signInWithGoogle(): void {
    this.#redirectTo("google")
  }

  /** Redirects the browser to Apple's consent screen. Browser-only — use
   * signInWithAppleNative() from React Native or any non-browser client. */
  signInWithApple(): void {
    this.#redirectTo("apple")
  }

  /** Redirects the browser to GitHub's consent screen. Browser-only —
   * GitHub has no native mobile SDK; use it via an in-app browser instead. */
  signInWithGithub(): void {
    this.#redirectTo("github")
  }

  /** The sign-in methods attached to the signed-in account. */
  async identities(): Promise<IdentityList> {
    const token = await this.getAccessToken()
    if (!token) {
      throw new InterludeError("not signed in", "unauthenticated", 401)
    }
    return request<IdentityList>(this.#baseUrl, "/auth/identities", { token })
  }

  /**
   * Connects another sign-in method to the account that is already signed in,
   * by redirecting to that provider's consent screen.
   *
   * This is the supported way past the guard that refuses to auto-link on a
   * matching email address: an account created with a password cannot use
   * "Continue with Google" for the same address until the two are linked
   * from a signed-in session, because a provider's word that it owns an email
   * is not by itself grounds to hand over an existing Interlude account.
   *
   * Browser-only, and a full page navigation — a provider's consent screen
   * will not render in an iframe, and the callback returns to the server.
   */
  async linkProvider(provider: LinkableProvider): Promise<void> {
    if (typeof window === "undefined") {
      throw new InterludeError(
        "linkProvider() requires a browser — it redirects to the provider's consent screen.",
        "browser_required",
        0
      )
    }
    const token = await this.getAccessToken()
    if (!token) {
      throw new InterludeError("not signed in", "unauthenticated", 401)
    }

    const { authorize_url } = await request<{ authorize_url: string }>(
      this.#baseUrl,
      `/auth/identities/${segment(provider)}/link`,
      { method: "POST", token }
    )
    window.location.href = authorize_url
  }

  /**
   * Disconnects a sign-in method.
   *
   * The API refuses to remove the last one — an account with no identities
   * has nothing left to authenticate against, and neither password reset nor
   * email verification could recover it.
   */
  async unlinkProvider(provider: Identity["provider"]): Promise<void> {
    const token = await this.getAccessToken()
    if (!token) {
      throw new InterludeError("not signed in", "unauthenticated", 401)
    }
    await request<void>(this.#baseUrl, `/auth/identities/${segment(provider)}`, { method: "DELETE", token })
  }

  /** Completes sign-in with an ID token your app already obtained from
   * Google's native mobile SDK — no browser redirect involved. */
  async signInWithGoogleNative(idToken: string): Promise<InterludeUser> {
    return this.#nativeSignIn("google", idToken)
  }

  /** Completes sign-in with an identityToken your app already obtained
   * from Apple's AuthenticationServices — no browser redirect involved.
   * givenName/familyName are only ever available on a user's very first
   * sign-in (Apple's own limitation, not this SDK's) — pass them when you
   * have them, omit them otherwise. */
  async signInWithAppleNative(
    identityToken: string,
    name?: { givenName?: string; familyName?: string }
  ): Promise<InterludeUser> {
    return this.#nativeSignIn("apple", identityToken, name)
  }

  async signOut(): Promise<void> {
    // Wait for any restore in flight before touching the session: signing out
    // during startup used to clear a session restore had not yet loaded, and
    // restore then wrote the stored tokens back.
    await this.#ready
    const refreshToken = this.#session.refreshToken
    if (refreshToken) {
      // Best-effort: the local session is cleared below regardless of
      // whether the server round-trip succeeds.
      await request(this.#baseUrl, "/auth/logout", {
        method: "POST",
        body: { refresh_token: refreshToken },
      }).catch(() => undefined)
    }
    await this.#session.clear()
  }

  /** @internal Used by TableClient/StorageClient to attach the current
   * user's access token to a request, refreshing it first if it's about
   * to expire. Returns null if no one is signed in. */
  async getAccessToken(): Promise<string | null> {
    await this.#ready
    return this.#session.validAccessToken()
  }

  /** @internal See TokenSource.renewAccessToken. A refresh token the API also
   * rejects ends the session, so this then returns null. */
  async renewAccessToken(rejected: string): Promise<string | null> {
    await this.#ready
    // Another request may already have renewed it; refreshing again would
    // rotate a perfectly good new pair for nothing.
    if (this.#session.accessToken === rejected) await this.#session.refresh()
    return this.#session.accessToken
  }

  #redirectTo(provider: Provider): void {
    if (typeof window === "undefined") {
      const name = capitalize(provider)
      throw new InterludeError(
        `signInWith${name}() requires a browser — use signInWith${name}Native() with a token from your platform's native SDK instead.`,
        "browser_required",
        0
      )
    }
    window.location.href = `${this.#baseUrl}/auth/${provider}`
  }

  async #nativeSignIn(
    provider: NativeProvider,
    credential: string,
    name?: { givenName?: string; familyName?: string }
  ): Promise<InterludeUser> {
    const body = await request<AuthResponseBody>(this.#baseUrl, `/auth/${provider}/native`, {
      method: "POST",
      body: { credential, given_name: name?.givenName, family_name: name?.familyName },
    })
    return this.#completeAuth(body)
  }

  async #completeAuth(body: AuthResponseBody): Promise<InterludeUser> {
    await this.#session.adopt({
      accessToken: body.access_token,
      refreshToken: body.refresh_token,
      expiresIn: body.expires_in,
    })
    // The sign-in/register/OAuth response never carries email/avatar_url —
    // GET /auth/me is the one place that does, so it's the single source
    // of truth for `user` no matter which method signed them in.
    await this.#loadMe()
    if (!this.#user) {
      throw new InterludeError("signed in, but could not load the account afterward", "post_auth_lookup_failed", 0)
    }
    return this.#user
  }

  async #loadMe(renewOnRejection = true): Promise<void> {
    const token = this.#session.accessToken
    if (!token) {
      this.#setUser(null)
      return
    }
    try {
      const me = await request<MeResponseBody>(this.#baseUrl, "/auth/me", {
        method: "GET",
        token,
      })
      this.#setUser({
        accountId: me.account_id,
        email: me.email,
        displayName: me.display_name,
        avatarUrl: me.avatar_url,
      })
    } catch (err) {
      // Only a token the server actually rejected ends the session. A
      // network blip or a 5xx says nothing about whether the session is
      // valid, and clearing on those would sign out a user whose
      // credentials are perfectly good.
      if (err instanceof InterludeError && err.status === 401 && renewOnRejection) {
        // A refused access token is not a dead session: the stored expiry is
        // judged on this machine's clock, and a session restored on load used
        // to be wiped from storage here, refresh token and all, whenever the
        // API disagreed with that clock. Only a refused refresh token ends it,
        // and Session.refresh() clears the session itself when that happens.
        await this.#session.refresh()
        const renewed = this.#session.accessToken
        if (renewed && renewed !== token) return this.#loadMe(false)
        // Cleared (signed out), or the refresh failed transiently and the
        // session stands for a later attempt.
        this.#setUser(null)
        return
      }
      if (err instanceof InterludeError && (err.status === 401 || err.status === 403)) {
        await this.#session.clear()
        return
      }
      this.#setUser(null)
    }
  }

  #setUser(user: InterludeUser | null): void {
    this.#user = user
    for (const listener of this.#listeners) listener(user)
  }

  async #restore(): Promise<void> {
    if (!(await this.#session.restore())) return

    // Access tokens live minutes; refresh tokens live days. Spending a stored
    // access token on /auth/me without checking its expiry meant every return
    // visit past that few-minute window got a 401 and threw away a refresh
    // token that was still good for days.
    const refreshed = !this.#session.isFresh
    if (refreshed) {
      await this.#session.refresh()
      // The refresh clears the session when the refresh token is itself
      // rejected; there is no identity left to load in that case.
      if (!this.#session.accessToken) return
    }

    // Renew on a rejection only if this restore has not just tried.
    await this.#loadMe(!refreshed)
  }
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const aborted = () => new InterludeError("stopped waiting for the sign-in to be approved", "aborted", 0)
    if (signal?.aborted) return reject(aborted())
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      reject(aborted())
    }
    signal?.addEventListener("abort", onAbort, { once: true })
  })
}

function capitalize(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1)
}
