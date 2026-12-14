import { afterEach, describe, expect, it, vi } from "vitest"
import { AuthClient } from "./auth"
import { memoryStorage } from "./storage-adapter"
import type { StorageAdapter } from "./storage-adapter"

const BASE_URL = "https://api.example.com"

const ACCESS_TOKEN_KEY = "interlude.access_token"
const REFRESH_TOKEN_KEY = "interlude.refresh_token"
const EXPIRES_AT_KEY = "interlude.access_token_expires_at"

function jsonResponse(status: number, body: unknown) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } })
}

function mockRoutes(handlers: Record<string, (init?: RequestInit) => Response | Promise<Response>>) {
  const fn = vi.fn(async (url: string, init?: RequestInit) => {
    const path = new URL(url).pathname
    const handler = handlers[path]
    if (!handler) throw new Error(`no mock handler registered for ${path}`)
    return handler(init)
  })
  vi.stubGlobal("fetch", fn)
  return fn
}

/** A stored session whose access token expires `msFromNow` from now. */
async function storedSession(msFromNow: number, opts: { accessToken?: string | null } = {}) {
  const storage = memoryStorage()
  if (opts.accessToken !== null) await storage.set(ACCESS_TOKEN_KEY, opts.accessToken ?? "stored-at")
  await storage.set(REFRESH_TOKEN_KEY, "stored-rt")
  await storage.set(EXPIRES_AT_KEY, String(Date.now() + msFromNow))
  return storage
}

function pathsCalled(fn: ReturnType<typeof mockRoutes>): string[] {
  return fn.mock.calls.map(([url]) => new URL(url as string).pathname)
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe("AuthClient session restoration", () => {
  it("uses a still-valid stored access token without refreshing", async () => {
    const storage = await storedSession(15 * 60_000)
    const fetchMock = mockRoutes({
      "/auth/me": () => jsonResponse(200, { data: { account_id: "acc-1", email: "ada@example.com" } }),
    })

    const auth = new AuthClient(BASE_URL, storage)
    await auth.ready

    expect(auth.user?.accountId).toBe("acc-1")
    expect(pathsCalled(fetchMock)).not.toContain("/auth/refresh")
  })

  // The regression this suite exists for: access tokens live ~15 minutes and
  // refresh tokens ~7 days, so any return visit past that window used to
  // 401 on /auth/me and destroy a refresh token that was still valid.
  it("refreshes an expired access token instead of discarding the session", async () => {
    const storage = await storedSession(-60_000)
    const fetchMock = mockRoutes({
      "/auth/refresh": () =>
        jsonResponse(200, { data: { access_token: "fresh-at", refresh_token: "fresh-rt", expires_in: 900 } }),
      "/auth/me": (init) => {
        // /auth/me must only ever be called with the refreshed token.
        const auth = (init?.headers as Record<string, string> | undefined)?.Authorization
        if (auth !== "Bearer fresh-at") return jsonResponse(401, { error: { code: "unauthenticated", message: "nope" } })
        return jsonResponse(200, { data: { account_id: "acc-1" } })
      },
    })

    const auth = new AuthClient(BASE_URL, storage)
    await auth.ready

    expect(auth.user?.accountId).toBe("acc-1")
    expect(pathsCalled(fetchMock)).toContain("/auth/refresh")
    expect(await auth.getAccessToken()).toBe("fresh-at")
    expect(await storage.get(REFRESH_TOKEN_KEY)).toBe("fresh-rt")
  })

  it("treats a token inside the expiry skew window as expired", async () => {
    // 10s of life left, well inside the 60s refresh skew.
    const storage = await storedSession(10_000)
    const fetchMock = mockRoutes({
      "/auth/refresh": () =>
        jsonResponse(200, { data: { access_token: "fresh-at", refresh_token: "fresh-rt", expires_in: 900 } }),
      "/auth/me": () => jsonResponse(200, { data: { account_id: "acc-1" } }),
    })

    const auth = new AuthClient(BASE_URL, storage)
    await auth.ready

    expect(pathsCalled(fetchMock)).toContain("/auth/refresh")
    expect(auth.user?.accountId).toBe("acc-1")
  })

  it("clears the session when the refresh token is itself rejected", async () => {
    const storage = await storedSession(-60_000)
    mockRoutes({
      "/auth/refresh": () =>
        jsonResponse(401, { error: { code: "invalid_refresh_token", message: "expired" } }),
    })

    const auth = new AuthClient(BASE_URL, storage)
    await auth.ready

    expect(auth.user).toBeNull()
    expect(await storage.get(ACCESS_TOKEN_KEY)).toBeNull()
    expect(await storage.get(REFRESH_TOKEN_KEY)).toBeNull()
    expect(await auth.getAccessToken()).toBeNull()
  })

  // A revoked session presents as a valid-looking, unexpired access token
  // that the server rejects, and a refresh token it rejects too.
  it("clears the session when a revoked access token is rejected by the server", async () => {
    const storage = await storedSession(15 * 60_000)
    mockRoutes({
      "/auth/me": () => jsonResponse(401, { error: { code: "unauthenticated", message: "authentication required" } }),
      "/auth/refresh": () => jsonResponse(401, { error: { code: "invalid_refresh_token", message: "revoked" } }),
    })

    const auth = new AuthClient(BASE_URL, storage)
    await auth.ready

    expect(auth.user).toBeNull()
    expect(await storage.get(REFRESH_TOKEN_KEY)).toBeNull()
  })

  it("keeps the session when /auth/me fails for a reason other than rejection", async () => {
    const storage = await storedSession(15 * 60_000)
    mockRoutes({
      "/auth/me": () => jsonResponse(503, { error: { code: "unavailable", message: "try later" } }),
    })

    const auth = new AuthClient(BASE_URL, storage)
    await auth.ready

    // No identity loaded, but a transient server problem says nothing about
    // whether the credentials are valid, so they survive.
    expect(auth.user).toBeNull()
    expect(await storage.get(REFRESH_TOKEN_KEY)).toBe("stored-rt")
  })

  it("does nothing when no session is stored", async () => {
    const fetchMock = mockRoutes({})
    const auth = new AuthClient(BASE_URL, memoryStorage())
    await auth.ready

    expect(auth.user).toBeNull()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  // A stored access token with no refresh token cannot be renewed once it
  // expires, so there is nothing to restore.
  it("does not restore when the refresh token is missing", async () => {
    const storage = memoryStorage()
    await storage.set(ACCESS_TOKEN_KEY, "orphan-at")
    const fetchMock = mockRoutes({})

    const auth = new AuthClient(BASE_URL, storage)
    await auth.ready

    expect(auth.user).toBeNull()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  // A corrupted expiry must fail closed (refresh), never be treated as valid.
  it("refreshes when the stored expiry is malformed", async () => {
    const storage = memoryStorage()
    await storage.set(ACCESS_TOKEN_KEY, "stored-at")
    await storage.set(REFRESH_TOKEN_KEY, "stored-rt")
    await storage.set(EXPIRES_AT_KEY, "not-a-number")

    const fetchMock = mockRoutes({
      "/auth/refresh": () =>
        jsonResponse(200, { data: { access_token: "fresh-at", refresh_token: "fresh-rt", expires_in: 900 } }),
      "/auth/me": () => jsonResponse(200, { data: { account_id: "acc-1" } }),
    })

    const auth = new AuthClient(BASE_URL, storage)
    await auth.ready

    expect(pathsCalled(fetchMock)).toContain("/auth/refresh")
    expect(auth.user?.accountId).toBe("acc-1")
  })

  it("restores a session with no stored access token but a valid refresh token", async () => {
    const storage = memoryStorage()
    await storage.set(REFRESH_TOKEN_KEY, "stored-rt")

    mockRoutes({
      "/auth/refresh": () =>
        jsonResponse(200, { data: { access_token: "fresh-at", refresh_token: "fresh-rt", expires_in: 900 } }),
      "/auth/me": () => jsonResponse(200, { data: { account_id: "acc-1" } }),
    })

    const auth = new AuthClient(BASE_URL, storage)
    await auth.ready

    expect(auth.user?.accountId).toBe("acc-1")
  })
})

describe("AuthClient single-flight refresh", () => {
  /** A storage adapter whose reads resolve only when released, so every
   * concurrent caller is guaranteed to be waiting at the same moment. */
  function gatedStorage(inner: StorageAdapter): { storage: StorageAdapter; release: () => void } {
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    return {
      release,
      storage: {
        async get(key) {
          await gate
          return inner.get(key)
        },
        set: inner.set.bind(inner),
        remove: inner.remove.bind(inner),
      },
    }
  }

  it("collapses N concurrent getAccessToken calls into one refresh request", async () => {
    const storage = await storedSession(-60_000)
    let refreshCalls = 0

    const fetchMock = mockRoutes({
      "/auth/refresh": () => {
        refreshCalls += 1
        // Rotation: the server revokes the presented refresh token, so a
        // second concurrent call with the old one would fail.
        return jsonResponse(200, {
          data: { access_token: `at-${refreshCalls}`, refresh_token: `rt-${refreshCalls}`, expires_in: 900 },
        })
      },
      "/auth/me": () => jsonResponse(200, { data: { account_id: "acc-1" } }),
    })

    const auth = new AuthClient(BASE_URL, storage)
    await auth.ready

    const beforeConcurrent = refreshCalls
    // Force the next getAccessToken to need a refresh again.
    const tokens = await Promise.all(Array.from({ length: 8 }, () => auth.getAccessToken()))

    expect(refreshCalls - beforeConcurrent).toBeLessThanOrEqual(1)
    // Every caller observes the same token.
    expect(new Set(tokens).size).toBe(1)
    expect(tokens[0]).toBe(`at-${refreshCalls}`)
    expect(pathsCalled(fetchMock).filter((p) => p === "/auth/refresh")).toHaveLength(refreshCalls)
  })

  it("issues one refresh when many callers arrive while restore is still pending", async () => {
    const inner = await storedSession(-60_000)
    const { storage, release } = gatedStorage(inner)
    let refreshCalls = 0

    mockRoutes({
      "/auth/refresh": () => {
        refreshCalls += 1
        return jsonResponse(200, {
          data: { access_token: "shared-at", refresh_token: "shared-rt", expires_in: 900 },
        })
      },
      "/auth/me": () => jsonResponse(200, { data: { account_id: "acc-1" } }),
    })

    const auth = new AuthClient(BASE_URL, storage)
    // 10 concurrent consumers (TableClient/StorageClient calls) before the
    // session has even finished loading.
    const pending = Promise.all(Array.from({ length: 10 }, () => auth.getAccessToken()))
    release()

    const tokens = await pending
    expect(refreshCalls).toBe(1)
    expect(tokens.every((t) => t === "shared-at")).toBe(true)
  })

  it("lets a later refresh proceed after an earlier one settles", async () => {
    const storage = await storedSession(-60_000)
    let refreshCalls = 0

    mockRoutes({
      "/auth/refresh": () => {
        refreshCalls += 1
        // Each refresh returns an already-stale token, so the next call
        // must refresh again rather than reusing a cached promise.
        return jsonResponse(200, {
          data: { access_token: `at-${refreshCalls}`, refresh_token: `rt-${refreshCalls}`, expires_in: 0 },
        })
      },
      "/auth/me": () => jsonResponse(200, { data: { account_id: "acc-1" } }),
    })

    const auth = new AuthClient(BASE_URL, storage)
    await auth.ready
    const first = refreshCalls

    await auth.getAccessToken()
    await auth.getAccessToken()

    expect(refreshCalls).toBeGreaterThan(first)
  })

  it("shares one failed refresh across concurrent callers and clears once", async () => {
    const storage = await storedSession(-60_000)
    let refreshCalls = 0

    mockRoutes({
      "/auth/refresh": () => {
        refreshCalls += 1
        return jsonResponse(401, { error: { code: "invalid_refresh_token", message: "expired" } })
      },
    })

    const auth = new AuthClient(BASE_URL, storage)
    await auth.ready

    const tokens = await Promise.all(Array.from({ length: 5 }, () => auth.getAccessToken()))

    expect(refreshCalls).toBe(1)
    expect(tokens.every((t) => t === null)).toBe(true)
    expect(await storage.get(REFRESH_TOKEN_KEY)).toBeNull()
  })
})

/**
 * The three defects the account plane carried until the session core was
 * shared.
 *
 * Each was found and fixed in the end-user client, and each survived here
 * because the token machinery was written twice. They are pinned on this side
 * now so a future divergence fails rather than drifts.
 */
describe("AuthClient session resilience", () => {
  it("keeps the session when refresh fails for a reason other than rejection", async () => {
    const storage = memoryStorage()
    await storage.set("interlude.refresh_token", "rt")
    await storage.set("interlude.access_token_expires_at", "0")

    // Previously a bare `catch { clear() }`: a 503 signed the user out.
    mockRoutes({ "/auth/refresh": () => jsonResponse(503, { error: { code: "unavailable", message: "later" } }) })

    const auth = new AuthClient(BASE_URL, storage)
    await auth.getAccessToken()

    expect(await storage.get("interlude.refresh_token")).toBe("rt")
  })

  it("still clears the session when the refresh token is genuinely rejected", async () => {
    const storage = memoryStorage()
    await storage.set("interlude.refresh_token", "rt")
    await storage.set("interlude.access_token_expires_at", "0")

    mockRoutes({ "/auth/refresh": () => jsonResponse(401, { error: { code: "invalid_refresh_token", message: "gone" } }) })

    const auth = new AuthClient(BASE_URL, storage)
    expect(await auth.getAccessToken()).toBeNull()
    expect(await storage.get("interlude.refresh_token")).toBeNull()
  })

  it("does not resurrect the session when sign-out lands mid-refresh", async () => {
    const storage = memoryStorage()
    await storage.set("interlude.access_token", "at")
    await storage.set("interlude.refresh_token", "rt")
    await storage.set("interlude.access_token_expires_at", "0")

    let release: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })

    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (new URL(url).pathname.endsWith("/refresh")) {
          await gate
          return jsonResponse(200, {
            data: { access_token: "resurrected", refresh_token: "rt-zombie", expires_in: 900 },
          })
        }
        return new Response(null, { status: 204 })
      })
    )

    const auth = new AuthClient(BASE_URL, storage)
    const refreshing = auth.getAccessToken()
    const signingOut = auth.signOut()
    release!()
    await Promise.all([refreshing, signingOut])

    expect(auth.user).toBeNull()
    expect(await storage.get("interlude.access_token")).toBeNull()
    expect(await storage.get("interlude.refresh_token")).toBeNull()
  })
})
