import { InterludeError } from "./errors"
import { request, segment } from "./http"
import { challengeFor, makeVerifier } from "./pkce"
import { Session } from "./session"
import type { StorageAdapter } from "./storage-adapter"
import type { EndUser } from "./types"

/** The providers an end user can sign in with through a browser redirect.
 * Each must also be configured for the project in the console. */
export type EndUserOAuthProvider = "google" | "github" | "apple"

/** Providers with a native mobile SDK to obtain an identity token from.
 *  GitHub has none — it offers only the browser flow. */
export type EndUserNativeProvider = "google" | "apple"

/** How the SDK finds the one-time code after an OAuth redirect. */
export interface CompleteSignInOptions {
  /** The handoff code. Read from the current URL's `?code=` when omitted. */
  code?: string
  /** Whether to strip `?code=` from the address bar after a successful
   * exchange. Default true — the code is single-use, so leaving it there
   * means a page refresh spends a dead code and shows a confusing error. */
  cleanUrl?: boolean
}

export interface SignInWithProviderOptions {
  /** The page to return to after sign-in. Defaults to the page the sign-in
   * started from. Any page works as long as its site is on the project's
   * allowed sites (Authentication in the console); localhost always is. */
  redirectTo?: string
}

/**
 * Sign-in inside a mobile app, through the system's sign-in browser
 * (ADR-0052). Works on Interlude's shared Google and Apple apps, so the app
 * needs no client IDs of its own.
 */
export interface InAppSignInOptions {
  /** The app link the sign-in returns to, such as "myapp://auth". Its scheme
   * ("myapp://") must be on the project's allowed sites. */
  redirectTo: string
  /**
   * Opens the sign-in page in the system's sign-in browser and resolves with
   * the URL it returned to, or null if the user closed it. With Expo:
   *
   *     openAuthSession: async (url, redirectTo) => {
   *       const r = await WebBrowser.openAuthSessionAsync(url, redirectTo)
   *       return r.type === "success" ? r.url : null
   *     }
   */
  openAuthSession: (url: string, redirectTo: string) => Promise<string | null>
}

/** The wire shape of POST register/login/exchange/refresh. */
interface AuthResponseBody {
  access_token: string
  refresh_token: string
  expires_in: number
  user: EndUserBody
}

interface EndUserBody {
  id: string
  project_id: string
  email: string | null
  display_name: string | null
  avatar_url: string | null
  email_verified: boolean
  last_sign_in_at: string | null
  created_at: string
}

type EndUserChangeListener = (user: EndUser | null) => void

/**
 * Whether a failure means "this access token is no longer good" — the only
 * kind worth refreshing and retrying.
 *
 * Deliberately a narrow allowlist of the codes the API actually returns for a
 * rejected token. Retrying on 401 in
 * general would be wrong: `user_disabled` is a 403 that no refresh can fix,
 * and retrying it would turn one refusal into two requests and a pointless
 * refresh. Anything not listed here is surfaced to the caller untouched.
 */
function isExpiredTokenError(err: unknown): boolean {
  return (
    err instanceof InterludeError &&
    err.status === 401 &&
    (err.code === "invalid_token" || err.code === "missing_token")
  )
}

/**
 * Authentication for the people who use a developer's application — the
 * project plane, distinct from the Interlude account that owns the project.
 *
 * Every route here lives under /projects/{projectId}/auth. The tokens it
 * issues carry their own audience and signing key, so an end-user session can
 * never be presented where an account session is expected, or the reverse.
 * Keeping the two in separate classes with separate
 * storage keys is the SDK-side half of that same guarantee.
 */
export class EndUserAuthClient {
  readonly #baseUrl: string
  readonly #projectId: string
  readonly #publishableKey: string
  readonly #listeners = new Set<EndUserChangeListener>()
  readonly #ready: Promise<void>
  readonly #session: Session

  #user: EndUser | null = null
  /** The user a refresh returned, applied only if the session is still ours
   * when it completes — see Session's generation guard. */
  #refreshedUser: EndUser | null = null

  constructor(baseUrl: string, projectId: string, publishableKey: string, storage: StorageAdapter) {
    this.#baseUrl = baseUrl
    this.#projectId = projectId
    this.#publishableKey = publishableKey
    this.#session = new Session({
      storage,
      // Namespaced by project. Two Interlude apps open in one browser would
      // otherwise overwrite each other's session, and the account plane's keys
      // (interlude.access_token) must never be mistaken for these.
      keyPrefix: `interlude.enduser.${projectId}.`,
      refresh: async (refreshToken) => {
        const body = await request<AuthResponseBody>(this.#baseUrl, this.#path("/refresh"), {
          method: "POST",
          ...this.#base(),
          body: { refresh_token: refreshToken },
        })
        this.#refreshedUser = toEndUser(body.user)
        return {
          accessToken: body.access_token,
          refreshToken: body.refresh_token,
          expiresIn: body.expires_in,
        }
      },
      onRefreshed: () => {
        if (this.#refreshedUser) this.#setUser(this.#refreshedUser)
      },
      onCleared: () => this.#setUser(null),
    })
    this.#ready = this.#restore()
  }

  /** The signed-in end user, or null. Populated asynchronously on load when a
   * session was already stored — await `ready` before reading it synchronously
   * straight after createClient(). */
  get user(): EndUser | null {
    return this.#user
  }

  /** Resolves once the SDK has finished checking storage for an existing
   * session on startup. */
  get ready(): Promise<void> {
    return this.#ready
  }

  /** Subscribes to sign-in/sign-out changes. Returns an unsubscribe function. */
  onChange(listener: EndUserChangeListener): () => void {
    this.#listeners.add(listener)
    return () => this.#listeners.delete(listener)
  }

  async signUp(input: { email: string; password: string; displayName?: string }): Promise<EndUser> {
    const body = await request<AuthResponseBody>(this.#baseUrl, this.#path("/register"), {
      method: "POST",
      ...this.#base(),
      body: { email: input.email, password: input.password, display_name: input.displayName ?? null },
    })
    return this.#completeAuth(body)
  }

  async signIn(input: { email: string; password: string }): Promise<EndUser> {
    const body = await request<AuthResponseBody>(this.#baseUrl, this.#path("/login"), {
      method: "POST",
      ...this.#base(),
      body: { email: input.email, password: input.password },
    })
    return this.#completeAuth(body)
  }

  /**
   * Emails the signed-in user a six-digit code that proves they hold their
   * address. Then call `verifyEmail(code)` with what they type.
   */
  async requestEmailVerification(): Promise<void> {
    await this.authenticatedRequest<void>(this.#path("/verify-email/request"), { method: "POST" })
  }

  /** Confirms the signed-in user's address with the emailed code, and returns
   * the user with `emailVerified: true`. A wrong or expired code throws
   * `invalid_code`; five wrong tries use a code up. */
  async verifyEmail(code: string): Promise<EndUser> {
    const body = await this.authenticatedRequest<EndUserBody>(this.#path("/verify-email/confirm"), { method: "POST", body: { code } })
    const user = toEndUser(body)
    this.#setUser(user)
    return user
  }

  /**
   * Emails a password-reset code to the address, if it has a password
   * account. It answers the same either way, so it cannot reveal who has an
   * account: tell the user "if that address has an account, a code is on
   * its way".
   */
  async requestPasswordReset(email: string): Promise<void> {
    await request<unknown>(this.#baseUrl, this.#path("/password-reset/request"), { method: "POST", ...this.#base(), body: { email } })
  }

  /** Sets a new password with the emailed code. Every session the user had is
   * signed out; sign in again with the new password. */
  async resetPassword(input: { email: string; code: string; password: string }): Promise<void> {
    await request<void>(this.#baseUrl, this.#path("/password-reset/confirm"), { method: "POST", ...this.#base(), body: input })
  }

  /** Sends the browser to Google's consent screen. A full page navigation:
   * a consent screen will not render in an iframe and the callback returns to
   * the server, so this never resolves — the page is gone.
   *
   * In a mobile app, pass `openAuthSession` (InAppSignInOptions): the sign-in
   * runs in the system's sign-in browser and this resolves with the signed-in
   * user, or null if they closed it. */
  signInWithGoogle(options: InAppSignInOptions): Promise<EndUser | null>
  signInWithGoogle(options?: SignInWithProviderOptions): void
  signInWithGoogle(options?: SignInWithProviderOptions | InAppSignInOptions): void | Promise<EndUser | null> {
    return this.#signIn("google", options)
  }

  /** Sends the browser to GitHub's consent screen. See signInWithGoogle. */
  signInWithGithub(options: InAppSignInOptions): Promise<EndUser | null>
  signInWithGithub(options?: SignInWithProviderOptions): void
  signInWithGithub(options?: SignInWithProviderOptions | InAppSignInOptions): void | Promise<EndUser | null> {
    return this.#signIn("github", options)
  }

  /**
   * Sends the browser to Apple's consent screen. See signInWithGoogle.
   *
   * Identical from here: Apple returns to the server rather than to your app,
   * so the difference — Apple POSTs its callback instead of redirecting with a
   * query string — is handled server-side and never reaches this code. Your
   * app still finishes with completeSignIn() exactly as for the other two.
   */
  signInWithApple(options: InAppSignInOptions): Promise<EndUser | null>
  signInWithApple(options?: SignInWithProviderOptions): void
  signInWithApple(options?: SignInWithProviderOptions | InAppSignInOptions): void | Promise<EndUser | null> {
    return this.#signIn("apple", options)
  }

  /**
   * Signs a user in with an ID token your app already obtained from Google's
   * native mobile SDK — no browser, no redirect, and nothing to finish with
   * completeSignIn(): this resolves to the signed-in user directly.
   *
   * The token must be audienced to one of the iOS/Android client IDs
   * registered for this project, not the web client ID.
   */
  async signInWithGoogleNative(idToken: string): Promise<EndUser> {
    return this.#nativeSignIn("google", idToken)
  }

  /**
   * Signs a user in with an identityToken your app already obtained from
   * Apple's AuthenticationServices. See signInWithGoogleNative.
   *
   * givenName/familyName are available only on a user's very first sign-in —
   * Apple's limitation, not this SDK's — because Apple puts no name in the
   * token at all. Pass them when you have them; on later sign-ins omit them
   * and the name already stored is kept.
   */
  async signInWithAppleNative(
    identityToken: string,
    name?: { givenName?: string; familyName?: string }
  ): Promise<EndUser> {
    return this.#nativeSignIn("apple", identityToken, name)
  }

  /**
   * Finishes an OAuth sign-in after the provider has redirected back.
   *
   * Call it unconditionally wherever your app boots: with no `?code=` in the
   * URL it resolves to null and does nothing, so it needs no guard of its own.
   */
  async completeSignIn(options: CompleteSignInOptions = {}): Promise<EndUser | null> {
    const code = options.code ?? readCodeFromLocation()
    if (!code) return null

    const body = await request<AuthResponseBody>(this.#baseUrl, this.#path("/exchange"), {
      method: "POST",
      ...this.#base(),
      body: { code },
    })
    const user = await this.#completeAuth(body)

    if (options.cleanUrl !== false) stripCodeFromLocation()
    return user
  }

  /** Ends the session. The server revokes the refresh token; the local
   * session is cleared either way, so a network failure still signs the user
   * out of this device rather than leaving them in a half state. */
  async signOut(): Promise<void> {
    // Wait for any restore in flight before touching the session. Without
    // this, signing out during startup raced it: signOut cleared a session
    // restore had not yet loaded, then restore carried on and wrote the
    // stored tokens back into memory, leaving the client signed in moments
    // after the user asked to be signed out.
    await this.#ready
    const refreshToken = this.#session.refreshToken
    if (refreshToken) {
      await request(this.#baseUrl, this.#path("/logout"), {
        method: "POST",
        ...this.#base(),
        body: { refresh_token: refreshToken },
      }).catch(() => undefined)
    }
    await this.#session.clear()
  }

  /**
   * Deletes the signed-in user's account, then signs them out on this
   * device. Their sessions everywhere end, and they can no longer sign in.
   * Files they uploaded stay with the project, and rows that name them are
   * kept, for the developer to deal with. Cannot be undone.
   *
   * App stores require apps that offer sign-up to let users delete their
   * account in the app: put this behind a confirmation.
   *
   * ```ts
   * if (confirm("Delete your account? This cannot be undone.")) {
   *   await interlude.auth.deleteAccount()
   * }
   * ```
   */
  async deleteAccount(): Promise<void> {
    await this.authenticatedRequest<void>(this.#path("/me"), { method: "DELETE" })
    await this.#session.clear()
  }

  /**
   * The current access token, refreshed first if it is at or near expiry.
   * Returns null when nobody is signed in.
   *
   * Exposed because a developer's own backend needs it: send it as a bearer
   * token to your server, and have that server pass it to `auth.getUser(token)`
   * to learn which end user it belongs to.
   */
  async getAccessToken(): Promise<string | null> {
    await this.#ready
    return this.#session.validAccessToken()
  }

  /** @internal Renews the session after the API refused `rejected`, unless
   * that already happened since. Returns the token to retry with, or null
   * when the session is over. Used by table(). */
  async renewAccessToken(rejected: string): Promise<string | null> {
    await this.#ready
    if (this.#session.accessToken === rejected) await this.#session.refresh()
    return this.#session.accessToken
  }

  /**
   * With no argument: re-reads the signed-in user from the API.
   *
   * With an access token: who that token belongs to, or null if it is not a
   * valid, enabled user's. This is how your server learns who sent a request.
   * Pass the token your app sent, or the request's whole `Authorization`
   * header; `Bearer ` is stripped, and a missing header is simply null. It
   * never touches this client's own session.
   *
   * ```ts
   * const user = await interlude.auth.getUser(request.headers.get("authorization"))
   * if (!user) return new Response("Sign in first", { status: 401 })
   * ```
   */
  getUser(): Promise<EndUser | null>
  getUser(accessToken: string | null | undefined): Promise<EndUser | null>
  async getUser(...args: [(string | null | undefined)?]): Promise<EndUser | null> {
    if (args.length > 0) return this.#userFor(args[0])
    if (!(await this.getAccessToken())) {
      this.#setUser(null)
      return null
    }
    try {
      const me = await this.authenticatedRequest<EndUserBody>(this.#path("/me"))
      this.#setUser(toEndUser(me))
    } catch (err) {
      // A token the server rejected even after a refresh means the session is
      // genuinely over. Anything else — a 5xx, a dropped connection — says
      // nothing about it, so the session stands and the error surfaces.
      if (err instanceof InterludeError && (err.status === 401 || err.status === 403)) {
        await this.#session.clear()
        return null
      }
      throw err
    }
    return this.#user
  }

  /**
   * Performs a request as the signed-in end user, keeping the session alive
   * around it.
   *
   * Two layers, because a token can go bad in two different ways:
   *
   *   Proactively — getAccessToken() renews anything at or inside the expiry
   *   skew before the request is ever sent, which handles ordinary expiry.
   *
   *   Reactively — if the server rejects the token anyway (a clock that
   *   disagrees with ours, a session rotated in another tab), refresh once and
   *   send the request again with the new token.
   *
   * The retry is structural, not counted: there is exactly one extra call in
   * this function and no recursion, so a request cannot loop no matter how the
   * server answers.
   *
   * `path` is resolved against the Interlude API's base URL, so this is for
   * Interlude endpoints — including any the SDK does not wrap yet. Calls to
   * your own backend want getAccessToken() instead, which renews the token
   * before handing it over.
   */
  async authenticatedRequest<T>(path: string, opts: { method?: string; body?: unknown } = {}): Promise<T> {
    const token = await this.getAccessToken()
    if (!token) {
      throw new InterludeError("not signed in", "unauthenticated", 401)
    }

    try {
      return await request<T>(this.#baseUrl, path, { ...opts, ...this.#base(), token })
    } catch (err) {
      if (!isExpiredTokenError(err)) throw err

      await this.#session.refresh()
      const renewed = this.#session.accessToken
      // The refresh failed: it cleared the session, or left the same token
      // the server just refused. Either way there is nothing to retry with.
      // Surface the original rejection rather than the refresh's: the caller
      // asked for this request, not for the refresh.
      if (!renewed || renewed === token) throw err

      return await request<T>(this.#baseUrl, path, { ...opts, ...this.#base(), token: renewed })
    }
  }

  async #userFor(credential: string | null | undefined): Promise<EndUser | null> {
    const token = (credential ?? "").replace(/^\s*bearer(\s+|$)/i, "").trim()
    if (!token) return null
    try {
      return toEndUser(await request<EndUserBody>(this.#baseUrl, this.#path("/me"), { method: "GET", token, ...this.#base() }))
    } catch (err) {
      // Refused: expired, forged, another project's, or a disabled user. Any
      // other failure says nothing about the token, so it surfaces.
      if (err instanceof InterludeError && (err.status === 401 || err.status === 403)) return null
      throw err
    }
  }

  #path(suffix: string): string {
    return `/projects/${segment(this.#projectId)}/auth${suffix}`
  }

  /** The credential every end-user call carries. It names the project — that
   * is all it does — and unlike the project ID it can be revoked. */
  #base(): { publishableKey: string } {
    return { publishableKey: this.#publishableKey }
  }

  #signIn(
    provider: EndUserOAuthProvider,
    options?: SignInWithProviderOptions | InAppSignInOptions
  ): void | Promise<EndUser | null> {
    if (options && "openAuthSession" in options) {
      return this.#signInInApp(provider, options)
    }
    this.#redirectToProvider(provider, options)
  }

  /**
   * Runs a provider sign-in in the system's sign-in browser and returns to
   * the app link, protected by PKCE (ADR-0052): the verifier never leaves
   * this process, so a code another app catches is worthless.
   */
  async #signInInApp(provider: EndUserOAuthProvider, options: InAppSignInOptions): Promise<EndUser | null> {
    if (!options.redirectTo) {
      throw new InterludeError("in-app sign-in needs redirectTo, an app link such as myapp://auth", "redirect_required", 0)
    }
    const verifier = makeVerifier()
    // Built by hand: React Native's URLSearchParams has been incomplete.
    const pairs: [string, string][] = [
      ["publishable_key", this.#publishableKey],
      ["redirect_uri", options.redirectTo],
      ["code_challenge", challengeFor(verifier)],
      ["code_challenge_method", "S256"],
    ]
    const query = pairs.map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join("&")
    const url = `${this.#baseUrl}${this.#path(`/${provider}`)}?${query}`

    const returned = await options.openAuthSession(url, options.redirectTo)
    if (!returned) return null

    const code = codeFromUrl(returned)
    if (!code) {
      throw new InterludeError("the sign-in returned without a code", "invalid_handoff_code", 0)
    }
    const body = await request<AuthResponseBody>(this.#baseUrl, this.#path("/exchange"), {
      method: "POST",
      ...this.#base(),
      body: { code, code_verifier: verifier },
    })
    return this.#completeAuth(body)
  }

  #redirectToProvider(provider: EndUserOAuthProvider, options?: SignInWithProviderOptions): void {
    if (typeof window === "undefined") {
      // Derived from the provider rather than a two-way conditional, which
      // would have told an Apple caller that signInWithGithub needs a browser.
      const method = `signInWith${provider.charAt(0).toUpperCase()}${provider.slice(1)}`
      throw new InterludeError(
        `${method}() requires a browser — it navigates to the provider's consent screen.`,
        "browser_required",
        0
      )
    }
    // A browser navigation cannot carry a header, so the key travels as a
    // query parameter here. Safe for the same reason it is safe in a bundle:
    // it is public, it authorises nothing, and the URL it lands in is the
    // user's own address bar.
    const params = new URLSearchParams({ publishable_key: this.#publishableKey })
    const returnTo = options?.redirectTo ?? currentPage()
    if (returnTo) params.set("redirect_uri", returnTo)
    window.location.href = `${this.#baseUrl}${this.#path(`/${provider}`)}?${params.toString()}`
  }

  async #nativeSignIn(
    provider: EndUserNativeProvider,
    credential: string,
    name?: { givenName?: string; familyName?: string }
  ): Promise<EndUser> {
    const body = await request<AuthResponseBody>(this.#baseUrl, this.#path(`/${provider}/native`), {
      method: "POST",
      ...this.#base(),
      body: { credential, given_name: name?.givenName, family_name: name?.familyName },
    })
    return this.#completeAuth(body)
  }

  async #completeAuth(body: AuthResponseBody): Promise<EndUser> {
    await this.#session.adopt({
      accessToken: body.access_token,
      refreshToken: body.refresh_token,
      expiresIn: body.expires_in,
    })
    // Unlike the account plane, the end-user auth response carries the whole
    // user — so there is no /me round trip here, and no window in which a
    // client is signed in but does not yet know who it is.
    this.#setUser(toEndUser(body.user))
    return this.#user as EndUser
  }

  async #loadMe(token: string, renewOnRejection = true): Promise<void> {
    try {
      const me = await request<EndUserBody>(this.#baseUrl, this.#path("/me"), { method: "GET", token, ...this.#base() })
      this.#setUser(toEndUser(me))
    } catch (err) {
      // An expired-looking rejection of a token our clock called fresh is not
      // a dead session. Clearing here used to wipe a valid refresh token from
      // storage on load; refresh once instead, and let Session.refresh() end
      // the session only if the refresh token is refused too.
      if (renewOnRejection && isExpiredTokenError(err)) {
        await this.#session.refresh()
        // A successful refresh returned the user with it.
        if (this.#user) return
        const renewed = this.#session.accessToken
        if (renewed && renewed !== token) return this.#loadMe(renewed, false)
        this.#setUser(null)
        return
      }
      // Only a token the server actually rejected ends the session. A network
      // blip or a 5xx says nothing about whether the session is valid, and
      // clearing on those would sign out a user whose credentials are fine.
      if (err instanceof InterludeError && (err.status === 401 || err.status === 403)) {
        await this.#session.clear()
        return
      }
      this.#setUser(null)
    }
  }

  #setUser(user: EndUser | null): void {
    this.#user = user
    for (const listener of this.#listeners) listener(user)
  }

  async #restore(): Promise<void> {
    if (!(await this.#session.restore())) return

    // Access tokens live minutes, refresh tokens days. Spending a stale access
    // token on /me would 401 and throw away a refresh token still good for a
    // week.
    const refreshed = !this.#session.isFresh
    if (refreshed) {
      await this.#session.refresh()
      // The refresh clears the session when the refresh token is itself
      // rejected; there is no identity left to load in that case.
      if (!this.#session.accessToken) return
      // A successful refresh already returned the user.
      if (this.#user) return
    }

    // Renew on a rejection only if this restore has not just tried: a second
    // refresh straight after one that failed would fail the same way.
    const token = this.#session.accessToken
    if (token) await this.#loadMe(token, !refreshed)
  }
}

function toEndUser(body: EndUserBody): EndUser {
  return {
    id: body.id,
    projectId: body.project_id,
    email: body.email,
    displayName: body.display_name,
    avatarUrl: body.avatar_url,
    emailVerified: body.email_verified,
    lastSignInAt: body.last_sign_in_at,
    createdAt: body.created_at,
  }
}

/** The page the browser is on, minus any ?code= left by an earlier sign-in:
 *  the server adds a fresh one, and two would leave the app reading the dead
 *  one first. */
function currentPage(): string | undefined {
  const href = typeof window === "undefined" ? undefined : window.location?.href
  if (!href) return undefined
  try {
    const url = new URL(href)
    url.searchParams.delete("code")
    return url.toString()
  } catch {
    return undefined
  }
}

/** Reads ?code= from the current URL, if there is a URL to read. */
function readCodeFromLocation(): string | null {
  if (typeof window === "undefined" || !window.location?.search) return null
  return new URLSearchParams(window.location.search).get("code")
}

/** Removes ?code= from the address bar without a navigation. Best-effort:
 * environments without history.replaceState simply keep the parameter. */
function stripCodeFromLocation(): void {
  if (typeof window === "undefined" || typeof window.history?.replaceState !== "function") return
  const url = new URL(window.location.href)
  url.searchParams.delete("code")
  window.history.replaceState({}, "", url.toString())
}

/** The handoff code in a URL an in-app sign-in returned to, if any. Parsed
 * by hand: React Native's URLSearchParams has been incomplete. */
function codeFromUrl(raw: string): string | null {
  const start = raw.indexOf("?")
  if (start < 0) return null
  const end = raw.indexOf("#", start)
  for (const pair of raw.slice(start + 1, end < 0 ? undefined : end).split("&")) {
    const [key, value = ""] = pair.split("=")
    if (key === "code") return decodeURIComponent(value.replace(/\+/g, " ")) || null
  }
  return null
}
