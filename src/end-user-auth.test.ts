import { afterEach, describe, expect, it, vi } from "vitest"
import { EndUserAuthClient } from "./end-user-auth"
import { InterludeError } from "./errors"
import { memoryStorage, type StorageAdapter } from "./storage-adapter"
import { authBody, endUserBody, jsonResponse, mockRoutes, noContent } from "./test-support"

const BASE_URL = "https://api.example.com"
const PROJECT = "proj-1"
const PUBLISHABLE_KEY = "il_pk_v1_00000000000000000000000000000000"
const P = `/projects/${PROJECT}/auth`

function client(storage: StorageAdapter = memoryStorage()) {
  return new EndUserAuthClient(BASE_URL, PROJECT, PUBLISHABLE_KEY, storage)
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe("sign up", () => {
  it("posts to the project's register route and returns the user", async () => {
    const seen = mockRoutes({ [`${P}/register`]: () => jsonResponse(201, { data: authBody() }) })

    const user = await client().signUp({
      email: "user@example.com",
      password: "correct-horse-battery-staple-1!",
      displayName: "Ada",
    })

    expect(user.id).toBe("eu-1")
    expect(user.projectId).toBe(PROJECT)
    expect(user.displayName).toBe("Ada")
    expect(seen[0]!.body).toEqual({
      email: "user@example.com",
      password: "correct-horse-battery-staple-1!",
      display_name: "Ada",
    })
  })

  // The account plane needs a /me round trip after signing in because its auth
  // response carries no email. The end-user response carries the whole user,
  // so a second call here would be waste — and a window in which the client is
  // signed in but does not know who it is.
  it("does not call /me after signing up", async () => {
    const seen = mockRoutes({ [`${P}/register`]: () => jsonResponse(201, { data: authBody() }) })
    await client().signUp({ email: "user@example.com", password: "pw12345678" })
    expect(seen.map((r) => r.path)).toEqual([`${P}/register`])
  })
})

describe("sign in", () => {
  it("posts to the project's login route", async () => {
    const seen = mockRoutes({ [`${P}/login`]: () => jsonResponse(200, { data: authBody() }) })

    const user = await client().signIn({ email: "user@example.com", password: "pw12345678" })

    expect(user.email).toBe("user@example.com")
    expect(seen[0]!.path).toBe(`${P}/login`)
    expect(seen[0]!.method).toBe("POST")
  })

  it("never touches an account-plane route", async () => {
    const seen = mockRoutes({ [`${P}/login`]: () => jsonResponse(200, { data: authBody() }) })
    await client().signIn({ email: "user@example.com", password: "pw12345678" })
    for (const req of seen) {
      expect(req.path.startsWith(`/projects/${PROJECT}/`)).toBe(true)
    }
  })

  it("fires onChange listeners", async () => {
    mockRoutes({ [`${P}/login`]: () => jsonResponse(200, { data: authBody() }) })
    const auth = client()
    const seen: Array<string | null> = []
    auth.onChange((u) => seen.push(u?.id ?? null))

    await auth.signIn({ email: "user@example.com", password: "pw12345678" })
    expect(seen).toEqual(["eu-1"])
  })
})

describe("failed authentication", () => {
  it("throws an InterludeError carrying the API's code and status", async () => {
    mockRoutes({
      [`${P}/login`]: () =>
        jsonResponse(401, { error: { code: "invalid_credentials", message: "invalid email or password" } }),
    })

    const auth = client()
    await expect(auth.signIn({ email: "user@example.com", password: "wrong" })).rejects.toThrowError(InterludeError)
    await expect(auth.signIn({ email: "user@example.com", password: "wrong" })).rejects.toMatchObject({
      code: "invalid_credentials",
      status: 401,
    })
    expect(auth.user).toBeNull()
  })

  it("surfaces a disabled user's 403", async () => {
    mockRoutes({
      [`${P}/login`]: () => jsonResponse(403, { error: { code: "user_disabled", message: "this user has been disabled" } }),
    })
    await expect(client().signIn({ email: "u@example.com", password: "pw" })).rejects.toMatchObject({
      code: "user_disabled",
      status: 403,
    })
  })

  it("leaves no session behind after a failed sign-in", async () => {
    const storage = memoryStorage()
    mockRoutes({ [`${P}/login`]: () => jsonResponse(401, { error: { code: "invalid_credentials", message: "no" } }) })

    const auth = client(storage)
    await auth.signIn({ email: "u@example.com", password: "wrong" }).catch(() => undefined)

    expect(await storage.get(`interlude.enduser.${PROJECT}.refresh_token`)).toBeNull()
    expect(await auth.getAccessToken()).toBeNull()
  })
})

describe("malformed responses", () => {
  it("reports a non-JSON body as an error rather than throwing a parse error", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("<html>502 Bad Gateway</html>", { status: 502 }))
    )
    await expect(client().signIn({ email: "u@example.com", password: "pw" })).rejects.toMatchObject({
      code: "unknown_error",
      status: 502,
    })
  })

  it("surfaces a network failure as a network_error", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new TypeError("failed to fetch")
      })
    )
    await expect(client().signIn({ email: "u@example.com", password: "pw" })).rejects.toMatchObject({
      code: "network_error",
      status: 0,
    })
  })

  // A 200 whose envelope has no `data` — the SDK should not pretend it signed
  // someone in off an empty body.
  it("does not report a signed-in user when the body carries no user", async () => {
    mockRoutes({ [`${P}/login`]: () => jsonResponse(200, {}) })
    await expect(client().signIn({ email: "u@example.com", password: "pw" })).rejects.toThrow()
  })
})

describe("current user", () => {
  it("reads the project's /me with a bearer token", async () => {
    const seen = mockRoutes({
      [`${P}/login`]: () => jsonResponse(200, { data: authBody() }),
      [`${P}/me`]: () => jsonResponse(200, { data: endUserBody({ display_name: "Ada Lovelace" }) }),
    })

    const auth = client()
    await auth.signIn({ email: "user@example.com", password: "pw12345678" })
    const user = await auth.getUser()

    expect(user?.displayName).toBe("Ada Lovelace")
    const meRequest = seen.find((r) => r.path === `${P}/me`)!
    expect(meRequest.headers.Authorization).toBe("Bearer at-1")
  })

  it("returns null when nobody is signed in", async () => {
    mockRoutes({})
    expect(await client().getUser()).toBeNull()
  })
})

describe("who sent a request (server side)", () => {
  function meReturning(status: number, body: unknown) {
    return mockRoutes({ [`${P}/me`]: () => jsonResponse(status, body) })
  }

  it("asks the project who a token belongs to", async () => {
    const seen = meReturning(200, { data: endUserBody() })
    const user = await client().getUser("token-from-the-app")
    expect(user?.id).toBe("eu-1")
    expect(seen[0]!.headers.Authorization).toBe("Bearer token-from-the-app")
    expect(seen[0]!.headers["X-Publishable-Key"]).toBe(PUBLISHABLE_KEY)
  })

  it("takes the Authorization header as it arrives", async () => {
    const seen = meReturning(200, { data: endUserBody() })
    expect(await client().getUser("bearer   token-from-the-app ")).not.toBeNull()
    expect(seen[0]!.headers.Authorization).toBe("Bearer token-from-the-app")
  })

  it("is null with no token, without asking", async () => {
    const seen = meReturning(200, { data: endUserBody() })
    for (const missing of [null, undefined, "", "Bearer ", "  "]) {
      expect(await client().getUser(missing)).toBeNull()
    }
    expect(seen).toHaveLength(0)
  })

  it("is null for a token the project refuses", async () => {
    meReturning(401, { error: { code: "invalid_token", message: "invalid token" } })
    expect(await client().getUser("expired")).toBeNull()
    meReturning(403, { error: { code: "user_disabled", message: "disabled" } })
    expect(await client().getUser("disabled-user")).toBeNull()
  })

  it("surfaces anything that says nothing about the token", async () => {
    meReturning(503, { error: { code: "unavailable", message: "down" } })
    await expect(client().getUser("t")).rejects.toBeInstanceOf(InterludeError)
  })

  it("leaves the client's own session alone", async () => {
    mockRoutes({
      [`${P}/login`]: () => jsonResponse(200, { data: authBody() }),
      [`${P}/me`]: () => jsonResponse(401, { error: { code: "invalid_token", message: "no" } }),
    })
    const auth = client()
    await auth.signIn({ email: "user@example.com", password: "pw12345678" })
    expect(await auth.getUser("someone-elses-bad-token")).toBeNull()
    expect(auth.user?.id).toBe("eu-1")
    expect(await auth.getAccessToken()).toBe("at-1")
  })
})

describe("sign out", () => {
  it("revokes the refresh token server-side and clears local state", async () => {
    const storage = memoryStorage()
    const seen = mockRoutes({
      [`${P}/login`]: () => jsonResponse(200, { data: authBody() }),
      [`${P}/logout`]: () => noContent(),
    })

    const auth = client(storage)
    await auth.signIn({ email: "user@example.com", password: "pw12345678" })
    await auth.signOut()

    const logout = seen.find((r) => r.path === `${P}/logout`)!
    expect(logout.body).toEqual({ refresh_token: "rt-1" })
    expect(auth.user).toBeNull()
    expect(await storage.get(`interlude.enduser.${PROJECT}.refresh_token`)).toBeNull()
  })

  // Signing out must not depend on the network: a user on a shared machine
  // pressing "sign out" needs the local tokens gone regardless.
  it("clears the local session even when the server call fails", async () => {
    const storage = memoryStorage()
    mockRoutes({
      [`${P}/login`]: () => jsonResponse(200, { data: authBody() }),
      [`${P}/logout`]: () => jsonResponse(500, { error: { code: "internal", message: "boom" } }),
    })

    const auth = client(storage)
    await auth.signIn({ email: "user@example.com", password: "pw12345678" })
    await auth.signOut()

    expect(auth.user).toBeNull()
    expect(await storage.get(`interlude.enduser.${PROJECT}.access_token`)).toBeNull()
  })
})

describe("delete account", () => {
  it("deletes the signed-in user's account and clears the session", async () => {
    const storage = memoryStorage()
    const seen = mockRoutes({
      [`${P}/login`]: () => jsonResponse(200, { data: authBody() }),
      [`${P}/me`]: () => noContent(),
    })

    const auth = client(storage)
    await auth.signIn({ email: "user@example.com", password: "pw12345678" })
    await auth.deleteAccount()

    const del = seen.find((r) => r.path === `${P}/me`)!
    expect(del.method).toBe("DELETE")
    expect(del.headers.Authorization).toBe("Bearer at-1")
    expect(del.headers["X-Publishable-Key"]).toBe(PUBLISHABLE_KEY)
    expect(auth.user).toBeNull()
    expect(await storage.get(`interlude.enduser.${PROJECT}.refresh_token`)).toBeNull()
  })

  // Unlike signing out, a failed delete must not look like it worked: the
  // account still exists, so the user stays signed in to try again.
  it("keeps the session when the server refuses", async () => {
    mockRoutes({
      [`${P}/login`]: () => jsonResponse(200, { data: authBody() }),
      [`${P}/me`]: () => jsonResponse(500, { error: { code: "internal", message: "boom" } }),
    })

    const auth = client()
    await auth.signIn({ email: "user@example.com", password: "pw12345678" })
    await expect(auth.deleteAccount()).rejects.toBeInstanceOf(InterludeError)
    expect(auth.user).not.toBeNull()
  })

  it("refuses when nobody is signed in", async () => {
    mockRoutes({})
    await expect(client().deleteAccount()).rejects.toMatchObject({ code: "unauthenticated" })
  })
})

describe("OAuth", () => {
  it("navigates to the project's provider route, returning to the current page", () => {
    const location = { href: "https://app.example.com/settings?tab=1#profile" }
    vi.stubGlobal("window", { location })

    client().signInWithGoogle()
    const url = new URL(location.href)
    expect(`${url.origin}${url.pathname}`).toBe(`${BASE_URL}${P}/google`)
    // The key rides in the query string: a browser navigation cannot set a
    // header, and the value is public anyway.
    expect(url.searchParams.get("publishable_key")).toBe(PUBLISHABLE_KEY)
    // With no redirectTo the user comes back to the page they started on,
    // which is what lets a project skip configuring callback URLs.
    expect(url.searchParams.get("redirect_uri")).toBe("https://app.example.com/settings?tab=1#profile")
  })

  it("drops a stale ?code= from the page it returns to", () => {
    const location = { href: "https://app.example.com/?code=spent&x=1" }
    vi.stubGlobal("window", { location })

    client().signInWithGithub()
    expect(new URL(location.href).searchParams.get("redirect_uri")).toBe("https://app.example.com/?x=1")
  })

  it("passes redirectTo through as an encoded redirect_uri", () => {
    const location = { href: "" }
    vi.stubGlobal("window", { location })

    client().signInWithGithub({ redirectTo: "https://app.example.com/cb?x=1" })
    const url = new URL(location.href)
    expect(url.pathname).toBe(`${P}/github`)
    expect(url.searchParams.get("publishable_key")).toBe(PUBLISHABLE_KEY)
    expect(url.searchParams.get("redirect_uri")).toBe("https://app.example.com/cb?x=1")
  })

  it("throws outside a browser rather than failing silently", () => {
    expect(() => client().signInWithGoogle()).toThrowError(InterludeError)
    expect(() => client().signInWithGoogle()).toThrowError(/requires a browser/)
  })

  // Native sign-in is the mobile counterpart: the app already holds a token
  // from Apple's or Google's own SDK, so there is no navigation and no
  // completeSignIn() — this resolves to the user directly.
  it("posts a google identity token to the project's native route", async () => {
    const seen = mockRoutes({ [`${P}/google/native`]: () => jsonResponse(200, { data: authBody() }) })

    const user = await client().signInWithGoogleNative("id-token-from-google-sdk")

    expect(user.email).toBe("user@example.com")
    expect(seen[0]!.path).toBe(`${P}/google/native`)
    expect(seen[0]!.method).toBe("POST")
    expect(seen[0]!.body).toEqual({ credential: "id-token-from-google-sdk" })
  })

  // Apple puts no name in the token and surfaces one only on first sign-in,
  // so the app has to pass it alongside or it is lost for good.
  it("passes apple's first-sign-in name fields through", async () => {
    const seen = mockRoutes({ [`${P}/apple/native`]: () => jsonResponse(200, { data: authBody() }) })

    await client().signInWithAppleNative("identity-token", { givenName: "Ada", familyName: "Lovelace" })

    expect(seen[0]!.path).toBe(`${P}/apple/native`)
    expect(seen[0]!.body).toEqual({
      credential: "identity-token",
      given_name: "Ada",
      family_name: "Lovelace",
    })
  })

  it("omits the name fields when the app has none to give", async () => {
    const seen = mockRoutes({ [`${P}/apple/native`]: () => jsonResponse(200, { data: authBody() }) })

    await client().signInWithAppleNative("identity-token")

    // JSON.stringify drops undefined, so the keys are absent rather than null.
    expect(seen[0]!.body).toEqual({ credential: "identity-token" })
  })

  it("navigates to the apple route", () => {
    const location = { href: "" }
    vi.stubGlobal("window", { location })

    client().signInWithApple()
    expect(location.href).toBe(`${BASE_URL}${P}/apple?publishable_key=${PUBLISHABLE_KEY}`)
  })

  // Apple's callback is a POST rather than a redirect carrying a query string,
  // but that is entirely server-side: the app-facing half is identical, and a
  // developer still finishes with completeSignIn().
  it("passes redirectTo through for apple like every other provider", () => {
    const location = { href: "" }
    vi.stubGlobal("window", { location })

    client().signInWithApple({ redirectTo: "https://app.example.com/cb" })
    const url = new URL(location.href)
    expect(url.pathname).toBe(`${P}/apple`)
    expect(url.searchParams.get("redirect_uri")).toBe("https://app.example.com/cb")
  })

  // The message used to be built from a google/github conditional, so an Apple
  // caller was told that signInWithGithub needs a browser.
  it("names the method the caller actually called", () => {
    expect(() => client().signInWithApple()).toThrowError(/signInWithApple\(\)/)
    expect(() => client().signInWithGithub()).toThrowError(/signInWithGithub\(\)/)
  })

  it("exchanges the code from the URL and signs the user in", async () => {
    const replaceState = vi.fn()
    vi.stubGlobal("window", {
      location: { href: "https://app.example.com/cb?code=handoff-1", search: "?code=handoff-1" },
      history: { replaceState },
    })
    const seen = mockRoutes({ [`${P}/exchange`]: () => jsonResponse(200, { data: authBody() }) })

    const auth = client()
    const user = await auth.completeSignIn()

    expect(user?.id).toBe("eu-1")
    expect(seen[0]!.body).toEqual({ code: "handoff-1" })
    // The code is single-use; leaving it in the address bar means a refresh
    // spends a dead code and shows a confusing error.
    expect(replaceState).toHaveBeenCalled()
    expect(String(replaceState.mock.calls[0]![2])).not.toContain("code=")
  })

  it("accepts an explicit code, for apps that route their own callback", async () => {
    const seen = mockRoutes({ [`${P}/exchange`]: () => jsonResponse(200, { data: authBody() }) })
    const user = await client().completeSignIn({ code: "explicit-code" })
    expect(user?.id).toBe("eu-1")
    expect(seen[0]!.body).toEqual({ code: "explicit-code" })
  })

  // So an app can call it unconditionally on mount without a guard.
  it("resolves to null with no code present and makes no request", async () => {
    const seen = mockRoutes({})
    expect(await client().completeSignIn()).toBeNull()
    expect(seen).toHaveLength(0)
  })

  it("surfaces a spent or expired handoff code", async () => {
    mockRoutes({
      [`${P}/exchange`]: () =>
        jsonResponse(401, { error: { code: "invalid_handoff_code", message: "already used or expired" } }),
    })
    await expect(client().completeSignIn({ code: "stale" })).rejects.toMatchObject({
      code: "invalid_handoff_code",
    })
  })
})

describe("session persistence", () => {
  it("persists tokens under project-scoped keys", async () => {
    const storage = memoryStorage()
    mockRoutes({ [`${P}/login`]: () => jsonResponse(200, { data: authBody() }) })

    await client(storage).signIn({ email: "user@example.com", password: "pw12345678" })

    expect(await storage.get(`interlude.enduser.${PROJECT}.access_token`)).toBe("at-1")
    expect(await storage.get(`interlude.enduser.${PROJECT}.refresh_token`)).toBe("rt-1")
  })

  it("restores a session from storage on construction", async () => {
    const storage = memoryStorage()
    await storage.set(`interlude.enduser.${PROJECT}.access_token`, "stored-at")
    await storage.set(`interlude.enduser.${PROJECT}.refresh_token`, "stored-rt")
    await storage.set(`interlude.enduser.${PROJECT}.access_token_expires_at`, String(Date.now() + 600_000))

    mockRoutes({ [`${P}/me`]: () => jsonResponse(200, { data: endUserBody() }) })

    const auth = client(storage)
    await auth.ready
    expect(auth.user?.id).toBe("eu-1")
  })

  it("does not restore without a refresh token", async () => {
    const storage = memoryStorage()
    await storage.set(`interlude.enduser.${PROJECT}.access_token`, "orphan")

    const seen = mockRoutes({})
    const auth = client(storage)
    await auth.ready

    expect(auth.user).toBeNull()
    expect(seen).toHaveLength(0)
  })

  it("clears a session whose stored token and refresh token the server rejects", async () => {
    const storage = memoryStorage()
    await storage.set(`interlude.enduser.${PROJECT}.access_token`, "revoked")
    await storage.set(`interlude.enduser.${PROJECT}.refresh_token`, "rt")
    await storage.set(`interlude.enduser.${PROJECT}.access_token_expires_at`, String(Date.now() + 600_000))

    mockRoutes({
      [`${P}/me`]: () => jsonResponse(401, { error: { code: "invalid_token", message: "nope" } }),
      [`${P}/refresh`]: () => jsonResponse(401, { error: { code: "invalid_refresh_token", message: "revoked" } }),
    })

    const auth = client(storage)
    await auth.ready
    expect(auth.user).toBeNull()
    expect(await storage.get(`interlude.enduser.${PROJECT}.refresh_token`)).toBeNull()
  })

  // Our clock called the token fresh; the server disagreed. The refresh token
  // is still good, so the user must stay signed in — this used to wipe it.
  it("refreshes and keeps a session whose access token alone is refused", async () => {
    const storage = memoryStorage()
    await storage.set(`interlude.enduser.${PROJECT}.access_token`, "refused")
    await storage.set(`interlude.enduser.${PROJECT}.refresh_token`, "rt")
    await storage.set(`interlude.enduser.${PROJECT}.access_token_expires_at`, String(Date.now() + 600_000))

    mockRoutes({
      [`${P}/me`]: () => jsonResponse(401, { error: { code: "invalid_token", message: "nope" } }),
      [`${P}/refresh`]: () => jsonResponse(200, { data: authBody({ access_token: "new-at", refresh_token: "new-rt" }) }),
    })

    const auth = client(storage)
    await auth.ready
    expect(auth.user?.id).toBe("eu-1")
    expect(await storage.get(`interlude.enduser.${PROJECT}.refresh_token`)).toBe("new-rt")
  })

  // A 5xx says nothing about whether the session is valid; signing the user
  // out on one would be a bug an outage triggers.
  it("keeps the stored session when /me fails for a reason other than rejection", async () => {
    const storage = memoryStorage()
    await storage.set(`interlude.enduser.${PROJECT}.access_token`, "at")
    await storage.set(`interlude.enduser.${PROJECT}.refresh_token`, "rt")
    await storage.set(`interlude.enduser.${PROJECT}.access_token_expires_at`, String(Date.now() + 600_000))

    mockRoutes({ [`${P}/me`]: () => jsonResponse(503, { error: { code: "unavailable", message: "later" } }) })

    const auth = client(storage)
    await auth.ready
    expect(await storage.get(`interlude.enduser.${PROJECT}.refresh_token`)).toBe("rt")
  })
})

describe("token handling", () => {
  it("refreshes a token inside the expiry skew window", async () => {
    const storage = memoryStorage()
    await storage.set(`interlude.enduser.${PROJECT}.access_token`, "old-at")
    await storage.set(`interlude.enduser.${PROJECT}.refresh_token`, "old-rt")
    // Inside the 60s skew, so treated as expired.
    await storage.set(`interlude.enduser.${PROJECT}.access_token_expires_at`, String(Date.now() + 30_000))

    const seen = mockRoutes({
      [`${P}/refresh`]: () =>
        jsonResponse(200, { data: authBody({ access_token: "new-at", refresh_token: "new-rt" }) }),
    })

    const auth = client(storage)
    expect(await auth.getAccessToken()).toBe("new-at")
    expect(seen[0]!.body).toEqual({ refresh_token: "old-rt" })
    // Rotation: the new refresh token must replace the spent one in storage.
    expect(await storage.get(`interlude.enduser.${PROJECT}.refresh_token`)).toBe("new-rt")
  })

  it("uses a still-fresh token without refreshing", async () => {
    const storage = memoryStorage()
    await storage.set(`interlude.enduser.${PROJECT}.access_token`, "fresh-at")
    await storage.set(`interlude.enduser.${PROJECT}.refresh_token`, "rt")
    await storage.set(`interlude.enduser.${PROJECT}.access_token_expires_at`, String(Date.now() + 600_000))

    const seen = mockRoutes({ [`${P}/me`]: () => jsonResponse(200, { data: endUserBody() }) })

    const auth = client(storage)
    expect(await auth.getAccessToken()).toBe("fresh-at")
    expect(seen.some((r) => r.path === `${P}/refresh`)).toBe(false)
  })

  // The server rotates and revokes on use, so two overlapping refreshes race:
  // the second presents a token the first just revoked, fails, and clears a
  // healthy session.
  it("collapses concurrent callers onto one refresh request", async () => {
    const storage = memoryStorage()
    await storage.set(`interlude.enduser.${PROJECT}.access_token`, "old-at")
    await storage.set(`interlude.enduser.${PROJECT}.refresh_token`, "old-rt")
    await storage.set(`interlude.enduser.${PROJECT}.access_token_expires_at`, "0")

    const seen = mockRoutes({
      [`${P}/refresh`]: () => jsonResponse(200, { data: authBody({ access_token: "new-at" }) }),
    })

    const auth = client(storage)
    const tokens = await Promise.all([auth.getAccessToken(), auth.getAccessToken(), auth.getAccessToken()])

    expect(tokens).toEqual(["new-at", "new-at", "new-at"])
    expect(seen.filter((r) => r.path === `${P}/refresh`)).toHaveLength(1)
  })

  it("clears the session when the refresh token is itself rejected", async () => {
    const storage = memoryStorage()
    await storage.set(`interlude.enduser.${PROJECT}.access_token`, "old-at")
    await storage.set(`interlude.enduser.${PROJECT}.refresh_token`, "revoked-rt")
    await storage.set(`interlude.enduser.${PROJECT}.access_token_expires_at`, "0")

    mockRoutes({
      [`${P}/refresh`]: () =>
        jsonResponse(401, { error: { code: "invalid_refresh_token", message: "expired" } }),
    })

    const auth = client(storage)
    expect(await auth.getAccessToken()).toBeNull()
    expect(auth.user).toBeNull()
    expect(await storage.get(`interlude.enduser.${PROJECT}.refresh_token`)).toBeNull()
  })

  // Found end to end, against a live API: the refresh route 404'd on a stale
  // server build, and clearing on that would have signed out every user of a
  // misconfigured deployment. Only a rejection ends a session.
  it.each([
    ["a 404 from a wrong baseUrl", 404, "not_found"],
    ["a 503", 503, "unavailable"],
  ])("keeps the session through %s", async (_label, status, code) => {
    const storage = memoryStorage()
    await storage.set(`interlude.enduser.${PROJECT}.access_token`, "old-at")
    await storage.set(`interlude.enduser.${PROJECT}.refresh_token`, "still-good-rt")
    await storage.set(`interlude.enduser.${PROJECT}.access_token_expires_at`, "0")

    mockRoutes({ [`${P}/refresh`]: () => jsonResponse(status, { error: { code, message: "x" } }) })

    const auth = client(storage)
    await auth.getAccessToken()

    expect(await storage.get(`interlude.enduser.${PROJECT}.refresh_token`)).toBe("still-good-rt")
  })

  it("surfaces a network failure without discarding the session", async () => {
    const storage = memoryStorage()
    await storage.set(`interlude.enduser.${PROJECT}.refresh_token`, "still-good-rt")
    await storage.set(`interlude.enduser.${PROJECT}.access_token_expires_at`, "0")

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new TypeError("offline")
      })
    )

    const auth = client(storage)
    await auth.getAccessToken()
    expect(await storage.get(`interlude.enduser.${PROJECT}.refresh_token`)).toBe("still-good-rt")
  })

  it("returns null when nobody is signed in", async () => {
    mockRoutes({})
    expect(await client().getAccessToken()).toBeNull()
  })
})
