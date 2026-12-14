import { afterEach, describe, expect, it, vi } from "vitest"
import { AuthClient } from "./auth"
import { memoryStorage } from "./storage-adapter"

const BASE_URL = "https://api.useinterlude.com"

function jsonResponse(status: number, body: unknown) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } })
}

function mockRoutes(handlers: Record<string, (init?: RequestInit) => Response>) {
  const fn = vi.fn(async (url: string, init?: RequestInit) => {
    const path = new URL(url).pathname
    const handler = handlers[path]
    if (!handler) throw new Error(`no mock handler registered for ${path}`)
    return handler(init)
  })
  vi.stubGlobal("fetch", fn)
  return fn
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe("AuthClient.signUp / signIn", () => {
  it("populates user from /auth/me after a successful sign-up", async () => {
    mockRoutes({
      "/auth/register": () =>
        jsonResponse(201, {
          data: { access_token: "at1", refresh_token: "rt1", expires_in: 900, account_id: "acc-1", display_name: "Ada" },
        }),
      "/auth/me": () =>
        jsonResponse(200, {
          data: { account_id: "acc-1", email: "ada@example.com", display_name: "Ada", avatar_url: "https://x/a.png" },
        }),
    })

    const auth = new AuthClient(BASE_URL, memoryStorage())
    const user = await auth.signUp({ email: "ada@example.com", password: "correct-horse-battery-staple-1!" })

    expect(user.accountId).toBe("acc-1")
    expect(user.email).toBe("ada@example.com")
    expect(user.avatarUrl).toBe("https://x/a.png")
    expect(auth.user).toEqual(user)
  })

  it("fires onChange listeners on sign-in", async () => {
    mockRoutes({
      "/auth/login": () =>
        jsonResponse(200, { data: { access_token: "at1", refresh_token: "rt1", expires_in: 900, account_id: "acc-1" } }),
      "/auth/me": () => jsonResponse(200, { data: { account_id: "acc-1" } }),
    })

    const auth = new AuthClient(BASE_URL, memoryStorage())
    const seen: Array<string | null> = []
    auth.onChange((u) => seen.push(u?.accountId ?? null))

    await auth.signIn({ email: "x@example.com", password: "pw" })
    expect(seen).toEqual(["acc-1"])
  })
})

describe("AuthClient session persistence", () => {
  it("persists tokens to storage on sign-in and clears them on sign-out", async () => {
    mockRoutes({
      "/auth/login": () =>
        jsonResponse(200, { data: { access_token: "at1", refresh_token: "rt1", expires_in: 900, account_id: "acc-1" } }),
      "/auth/me": () => jsonResponse(200, { data: { account_id: "acc-1" } }),
      "/auth/logout": () => new Response(null, { status: 204 }),
    })

    const storage = memoryStorage()
    const auth = new AuthClient(BASE_URL, storage)
    await auth.signIn({ email: "x@example.com", password: "pw" })

    expect(await storage.get("interlude.access_token")).toBe("at1")

    await auth.signOut()
    expect(await storage.get("interlude.access_token")).toBeNull()
    expect(auth.user).toBeNull()
  })

  it("restores a session from storage on construction", async () => {
    const storage = memoryStorage()
    await storage.set("interlude.access_token", "stored-at")
    await storage.set("interlude.refresh_token", "stored-rt")
    await storage.set("interlude.access_token_expires_at", String(Date.now() + 900_000))

    mockRoutes({
      "/auth/me": () => jsonResponse(200, { data: { account_id: "restored-acc" } }),
    })

    const auth = new AuthClient(BASE_URL, storage)
    await auth.ready

    expect(auth.user?.accountId).toBe("restored-acc")
  })

  // A token that has NOT expired by the clock but is rejected by the server,
  // in a session that was revoked: the refresh token is refused too.
  it("clears the session if an unexpired stored token is rejected and so is the refresh", async () => {
    const storage = memoryStorage()
    await storage.set("interlude.access_token", "stale-at")
    await storage.set("interlude.refresh_token", "stale-rt")
    await storage.set("interlude.access_token_expires_at", String(Date.now() + 900_000))

    mockRoutes({
      "/auth/me": () => jsonResponse(401, { error: { code: "unauthenticated", message: "authentication required" } }),
      "/auth/refresh": () => jsonResponse(401, { error: { code: "invalid_refresh_token", message: "revoked" } }),
    })

    const auth = new AuthClient(BASE_URL, storage)
    await auth.ready

    expect(auth.user).toBeNull()
    expect(await storage.get("interlude.access_token")).toBeNull()
  })
})

// The same rejection with a refresh token the server still accepts. The
// expiry is judged on this machine's clock, and restoring used to wipe a good
// week-long session from storage whenever the API disagreed with that clock.
describe("AuthClient restore when the clock is wrong", () => {
  it("refreshes and keeps the session when only the access token is refused", async () => {
    const storage = memoryStorage()
    await storage.set("interlude.access_token", "refused-at")
    await storage.set("interlude.refresh_token", "good-rt")
    await storage.set("interlude.access_token_expires_at", String(Date.now() + 900_000))

    mockRoutes({
      "/auth/me": (init) =>
        (init?.headers as Record<string, string>).Authorization === "Bearer new-at"
          ? jsonResponse(200, { data: { account_id: "acc-1", email: "a@b.c" } })
          : jsonResponse(401, { error: { code: "unauthenticated", message: "authentication required" } }),
      "/auth/refresh": () => jsonResponse(200, { data: { access_token: "new-at", refresh_token: "new-rt", expires_in: 900 } }),
    })

    const auth = new AuthClient(BASE_URL, storage)
    await auth.ready

    expect(auth.user?.accountId).toBe("acc-1")
    expect(await storage.get("interlude.refresh_token")).toBe("new-rt")
  })
})

describe("AuthClient browser-only methods", () => {
  it("signInWithGoogle throws outside a browser", () => {
    const auth = new AuthClient(BASE_URL, memoryStorage())
    expect(() => auth.signInWithGoogle()).toThrowError(/requires a browser/)
  })

  it("the thrown error names the native alternative", () => {
    const auth = new AuthClient(BASE_URL, memoryStorage())
    expect(() => auth.signInWithApple()).toThrowError(/signInWithAppleNative/)
  })
})

describe("AuthClient native sign-in", () => {
  it("posts the credential and optional name to /auth/apple/native", async () => {
    const fetchMock = mockRoutes({
      "/auth/apple/native": () =>
        jsonResponse(200, { data: { access_token: "at1", refresh_token: "rt1", expires_in: 900, account_id: "acc-1" } }),
      "/auth/me": () => jsonResponse(200, { data: { account_id: "acc-1" } }),
    })

    const auth = new AuthClient(BASE_URL, memoryStorage())
    await auth.signInWithAppleNative("the-identity-token", { givenName: "Ada", familyName: "Lovelace" })

    const call = fetchMock.mock.calls.find(([url]) => new URL(url as string).pathname === "/auth/apple/native")
    const body = JSON.parse((call?.[1] as RequestInit).body as string)
    expect(body).toEqual({ credential: "the-identity-token", given_name: "Ada", family_name: "Lovelace" })
  })

  it("Google native sign-in doesn't require a name", async () => {
    mockRoutes({
      "/auth/google/native": () =>
        jsonResponse(200, { data: { access_token: "at1", refresh_token: "rt1", expires_in: 900, account_id: "acc-1" } }),
      "/auth/me": () => jsonResponse(200, { data: { account_id: "acc-1", display_name: "From Claims" } }),
    })

    const auth = new AuthClient(BASE_URL, memoryStorage())
    const user = await auth.signInWithGoogleNative("google-id-token")
    expect(user.displayName).toBe("From Claims")
  })
})

describe("AuthClient.getAccessToken", () => {
  it("refreshes a token that is within the expiry skew window", async () => {
    const storage = memoryStorage()
    await storage.set("interlude.access_token", "old-at")
    await storage.set("interlude.refresh_token", "old-rt")
    // Expires in 10s; the refresh skew is 60s, so this must trigger a refresh.
    await storage.set("interlude.access_token_expires_at", String(Date.now() + 10_000))

    mockRoutes({
      "/auth/me": () => jsonResponse(200, { data: { account_id: "acc-1" } }),
      "/auth/refresh": () =>
        jsonResponse(200, { data: { access_token: "new-at", refresh_token: "new-rt", expires_in: 900 } }),
    })

    const auth = new AuthClient(BASE_URL, storage)
    await auth.ready

    expect(await auth.getAccessToken()).toBe("new-at")
  })

  it("returns null when no one is signed in", async () => {
    const auth = new AuthClient(BASE_URL, memoryStorage())
    await auth.ready
    expect(await auth.getAccessToken()).toBeNull()
  })
})

describe("AuthClient identities", () => {
  async function signedIn() {
    mockRoutes({
      "/auth/login": () =>
        jsonResponse(200, {
          data: { access_token: "at1", refresh_token: "rt1", expires_in: 900, account_id: "acc-1" },
        }),
      "/auth/me": () => jsonResponse(200, { data: { account_id: "acc-1", email: "ada@example.com" } }),
    })
    const auth = new AuthClient(BASE_URL, memoryStorage())
    await auth.signIn({ email: "ada@example.com", password: "correct-horse-battery-staple-1!" })
    return auth
  }

  it("lists the account's sign-in methods", async () => {
    const auth = await signedIn()

    const fetchMock = mockRoutes({
      "/auth/identities": () =>
        jsonResponse(200, {
          data: {
            identities: [{ provider: "email", email: "ada@example.com", has_password: true, created_at: "2026-01-01T00:00:00Z" }],
            can_unlink_any: false,
          },
        }),
    })

    const result = await auth.identities()

    expect(result.identities).toHaveLength(1)
    expect(result.identities[0]?.provider).toBe("email")
    expect(result.can_unlink_any).toBe(false)
    // The access token has to travel, or the endpoint answers 401.
    const [, init] = fetchMock.mock.calls[0]!
    expect((init?.headers as Record<string, string>).Authorization).toBe("Bearer at1")
  })

  it("navigates to the authorize URL the API hands back", async () => {
    const auth = await signedIn()
    mockRoutes({
      "/auth/identities/google/link": () =>
        jsonResponse(200, { data: { authorize_url: "https://accounts.google.com/o/oauth2/v2/auth?x=1" } }),
    })

    // linkProvider is browser-only; give it the one thing it needs.
    const location = { href: "" }
    vi.stubGlobal("window", { location })

    await auth.linkProvider("google")

    expect(location.href).toBe("https://accounts.google.com/o/oauth2/v2/auth?x=1")
  })

  it("refuses to link outside a browser", async () => {
    const auth = await signedIn()
    // No window stub: this is the React Native / server case.
    await expect(auth.linkProvider("google")).rejects.toMatchObject({ code: "browser_required" })
  })

  it("unlinks a provider", async () => {
    const auth = await signedIn()
    const fetchMock = mockRoutes({
      "/auth/identities/github": () => new Response(null, { status: 204 }),
    })

    await auth.unlinkProvider("github")

    const [url, init] = fetchMock.mock.calls[0]!
    expect(String(url)).toContain("/auth/identities/github")
    expect(init?.method).toBe("DELETE")
  })

  // The API's own guard, surfaced as a normal InterludeError the caller can
  // branch on rather than a generic failure.
  it("surfaces the last-identity refusal", async () => {
    const auth = await signedIn()
    mockRoutes({
      "/auth/identities/email": () =>
        jsonResponse(409, {
          error: { code: "cannot_unlink_last_identity", message: "you cannot remove your only sign-in method" },
        }),
    })

    await expect(auth.unlinkProvider("email")).rejects.toMatchObject({
      code: "cannot_unlink_last_identity",
      status: 409,
    })
  })

  it("will not call the endpoints when nobody is signed in", async () => {
    mockRoutes({})
    const auth = new AuthClient(BASE_URL, memoryStorage())

    await expect(auth.identities()).rejects.toMatchObject({ code: "unauthenticated" })
    await expect(auth.unlinkProvider("google")).rejects.toMatchObject({ code: "unauthenticated" })
  })
})
