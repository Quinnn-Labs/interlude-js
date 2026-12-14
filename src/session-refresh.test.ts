import { afterEach, describe, expect, it, vi } from "vitest"
import { EndUserAuthClient } from "./end-user-auth"
import { InterludeError } from "./errors"
import { memoryStorage, type StorageAdapter } from "./storage-adapter"
import { authBody, endUserBody, jsonResponse, mockRoutes } from "./test-support"

const BASE_URL = "https://api.example.com"
const PROJECT = "proj-1"
const PUBLISHABLE_KEY = "il_pk_v1_00000000000000000000000000000000"
const P = `/projects/${PROJECT}/auth`
const K = (suffix: string) => `interlude.enduser.${PROJECT}.${suffix}`

afterEach(() => {
  vi.unstubAllGlobals()
})

/**
 * A client with a stored session, already past its startup restore.
 *
 * Restoring is itself a request or two — a /me for a fresh token, a /refresh
 * for a stale one — so tests that count calls have to start after it has
 * settled. Callers pass the routes restore will need; `seen` is truncated so
 * assertions only see what the test itself provoked.
 */
async function signedInClient(
  expiresAt: number,
  routes: Record<string, (req: never) => Response> = {},
  storage: StorageAdapter = memoryStorage()
) {
  await storage.set(K("access_token"), "at-old")
  await storage.set(K("refresh_token"), "rt-old")
  await storage.set(K("access_token_expires_at"), String(expiresAt))

  const restoreRoutes = {
    [`${P}/me`]: () => jsonResponse(200, { data: endUserBody() }),
    [`${P}/refresh`]: () => jsonResponse(200, { data: authBody() }),
    ...routes,
  }
  const seen = mockRoutes(restoreRoutes as Parameters<typeof mockRoutes>[0])

  const auth = new EndUserAuthClient(BASE_URL, PROJECT, PUBLISHABLE_KEY, storage)
  await auth.ready
  seen.length = 0
  return { auth, storage, seen }
}

const FRESH = () => Date.now() + 10 * 60_000
const EXPIRED = () => Date.now() - 60_000

describe("normal authenticated request", () => {
  it("sends the current access token and does not refresh", async () => {
    const { auth, seen } = await signedInClient(FRESH())

    const me = await auth.authenticatedRequest<Record<string, unknown>>(`${P}/me`)

    expect(me.id).toBe("eu-1")
    expect(seen).toHaveLength(1)
    expect(seen[0]!.headers.Authorization).toBe("Bearer at-old")
  })
})

describe("expired access token", () => {
  // Proactive: the SDK knows the token is spent before it sends anything.
  it("refreshes before the request and sends the new token", async () => {
    const storage = memoryStorage()
    await storage.set(K("access_token"), "at-old")
    await storage.set(K("refresh_token"), "rt-old")
    await storage.set(K("access_token_expires_at"), String(FRESH()))

    const seen = mockRoutes({
      [`${P}/me`]: () => jsonResponse(200, { data: endUserBody() }),
      [`${P}/refresh`]: () => jsonResponse(200, { data: authBody({ access_token: "at-new", refresh_token: "rt-new" }) }),
    })
    const auth = new EndUserAuthClient(BASE_URL, PROJECT, PUBLISHABLE_KEY, storage)
    await auth.ready
    seen.length = 0

    // Age the token out from under the client, as real time would.
    await storage.set(K("access_token_expires_at"), "0")
    const aged = new EndUserAuthClient(BASE_URL, PROJECT, PUBLISHABLE_KEY, storage)
    await aged.ready
    seen.length = 0

    await aged.authenticatedRequest(`${P}/me`)

    expect(seen.map((r) => r.path)).toEqual([`${P}/me`])
    expect(seen[0]!.headers.Authorization).toBe("Bearer at-new")
    expect(await storage.get(K("refresh_token"))).toBe("rt-new")
  })
})

describe("retry after refresh", () => {
  // Reactive: the token looked fresh to us but the server disagreed — a clock
  // that drifted, or a session rotated in another tab.
  it("refreshes once and retries the request exactly once", async () => {
    let meCalls = 0
    const { auth, seen } = await signedInClient(FRESH(), {
      [`${P}/me`]: () => {
        meCalls++
        // The first call is restore's; the retry sequence starts after.
        return meCalls === 2
          ? jsonResponse(401, { error: { code: "invalid_token", message: "expired" } })
          : jsonResponse(200, { data: endUserBody() })
      },
      [`${P}/refresh`]: () => jsonResponse(200, { data: authBody({ access_token: "at-new" }) }),
    })

    const me = await auth.authenticatedRequest<Record<string, unknown>>(`${P}/me`)

    expect(me.id).toBe("eu-1")
    expect(seen.map((r) => r.path)).toEqual([`${P}/me`, `${P}/refresh`, `${P}/me`])
    expect(seen[2]!.headers.Authorization).toBe("Bearer at-new")
  })

  it("does not retry a second time when the retry is also rejected", async () => {
    let meCalls = 0
    const { auth, seen } = await signedInClient(FRESH(), {
      [`${P}/me`]: () => {
        meCalls++
        return meCalls === 1
          ? jsonResponse(200, { data: endUserBody() })
          : jsonResponse(401, { error: { code: "invalid_token", message: "expired" } })
      },
      [`${P}/refresh`]: () => jsonResponse(200, { data: authBody({ access_token: "at-new" }) }),
    })

    await expect(auth.authenticatedRequest(`${P}/me`)).rejects.toMatchObject({ code: "invalid_token" })

    // Exactly two attempts and one refresh — never a loop.
    expect(seen.filter((r) => r.path === `${P}/me`)).toHaveLength(2)
    expect(seen.filter((r) => r.path === `${P}/refresh`)).toHaveLength(1)
  })

  // A refresh cannot fix a disabled user, and retrying would double the
  // requests for a refusal that is already final.
  it("does not refresh or retry a failure that is not token expiry", async () => {
    let meCalls = 0
    const { auth, seen } = await signedInClient(FRESH(), {
      [`${P}/me`]: () => {
        meCalls++
        return meCalls === 1
          ? jsonResponse(200, { data: endUserBody() })
          : jsonResponse(403, { error: { code: "user_disabled", message: "disabled" } })
      },
    })

    await expect(auth.authenticatedRequest(`${P}/me`)).rejects.toMatchObject({
      code: "user_disabled",
      status: 403,
    })
    expect(seen).toHaveLength(1)
  })
})

describe("refresh failure", () => {
  it("clears the session and surfaces the original rejection", async () => {
    let meCalls = 0
    const { auth, storage } = await signedInClient(FRESH(), {
      [`${P}/me`]: () => {
        meCalls++
        return meCalls === 1
          ? jsonResponse(200, { data: endUserBody() })
          : jsonResponse(401, { error: { code: "invalid_token", message: "expired" } })
      },
      [`${P}/refresh`]: () => jsonResponse(401, { error: { code: "invalid_refresh_token", message: "gone" } }),
    })

    await expect(auth.authenticatedRequest(`${P}/me`)).rejects.toBeInstanceOf(InterludeError)

    expect(auth.user).toBeNull()
    expect(await storage.get(K("refresh_token"))).toBeNull()
    expect(await auth.getAccessToken()).toBeNull()
  })

  it("leaves the client in a consistent unauthenticated state", async () => {
    const storage = memoryStorage()
    await storage.set(K("refresh_token"), "rt-old")
    await storage.set(K("access_token_expires_at"), "0")
    mockRoutes({
      [`${P}/refresh`]: () => jsonResponse(401, { error: { code: "invalid_refresh_token", message: "gone" } }),
    })

    const auth = new EndUserAuthClient(BASE_URL, PROJECT, PUBLISHABLE_KEY, storage)
    await expect(auth.authenticatedRequest(`${P}/me`)).rejects.toMatchObject({ code: "unauthenticated" })
    expect(auth.user).toBeNull()
    expect(await storage.get(K("refresh_token"))).toBeNull()
  })

  // A 200 whose envelope carries no data. The SDK must not write `undefined`
  // into storage or loop trying to make sense of it.
  it("survives a malformed refresh response without corrupting storage", async () => {
    const storage = memoryStorage()
    await storage.set(K("access_token"), "at-old")
    await storage.set(K("refresh_token"), "rt-old")
    await storage.set(K("access_token_expires_at"), "0")

    const seen = mockRoutes({
      [`${P}/refresh`]: () => jsonResponse(200, {}),
      [`${P}/me`]: () => jsonResponse(401, { error: { code: "invalid_token", message: "expired" } }),
    })

    const auth = new EndUserAuthClient(BASE_URL, PROJECT, PUBLISHABLE_KEY, storage)
    await expect(auth.authenticatedRequest(`${P}/me`)).rejects.toBeInstanceOf(InterludeError)

    // Nothing malformed reaches storage — no "undefined" written over a real
    // token. The session ends up cleared, which is correct: the refresh gave
    // the SDK nothing usable and /me rejected the token it still had, so there
    // is no way back to an authenticated state this session.
    for (const key of ["access_token", "refresh_token"] as const) {
      const stored = await storage.get(K(key))
      expect(stored === null || stored.startsWith("at-") || stored.startsWith("rt-")).toBe(true)
      expect(stored).not.toBe("undefined")
    }
    expect(auth.user).toBeNull()
    // Bounded: no retry storm from a response the SDK cannot make sense of.
    expect(seen.filter((r) => r.path === `${P}/me`).length).toBeLessThanOrEqual(3)
    expect(seen.filter((r) => r.path === `${P}/refresh`).length).toBeLessThanOrEqual(3)
  })

  it("keeps the session when refresh fails for a transient reason", async () => {
    const storage = memoryStorage()
    await storage.set(K("refresh_token"), "rt-old")
    await storage.set(K("access_token_expires_at"), "0")
    mockRoutes({ [`${P}/refresh`]: () => jsonResponse(503, { error: { code: "unavailable", message: "later" } }) })

    const auth = new EndUserAuthClient(BASE_URL, PROJECT, PUBLISHABLE_KEY, storage)
    await auth.getAccessToken()
    expect(await storage.get(K("refresh_token"))).toBe("rt-old")
  })
})

describe("concurrent requests", () => {
  it("collapses five simultaneous expiries onto one refresh", async () => {
    const storage = memoryStorage()
    await storage.set(K("access_token"), "at-old")
    await storage.set(K("refresh_token"), "rt-old")
    await storage.set(K("access_token_expires_at"), "0")

    const seen = mockRoutes({
      [`${P}/refresh`]: () => jsonResponse(200, { data: authBody({ access_token: "at-new" }) }),
      [`${P}/me`]: () => jsonResponse(200, { data: endUserBody() }),
    })

    const auth = new EndUserAuthClient(BASE_URL, PROJECT, PUBLISHABLE_KEY, storage)
    await Promise.all(Array.from({ length: 5 }, () => auth.authenticatedRequest(`${P}/me`)))

    expect(seen.filter((r) => r.path === `${P}/refresh`)).toHaveLength(1)
    for (const req of seen.filter((r) => r.path === `${P}/me`)) {
      expect(req.headers.Authorization).toBe("Bearer at-new")
    }
  })

  it("collapses concurrent reactive retries onto one refresh too", async () => {
    let meCalls = 0
    const { auth, seen } = await signedInClient(FRESH(), {
      [`${P}/me`]: () => {
        meCalls++
        // Restore's call succeeds; the next four are rejected so all four
        // discover expiry at once; everything after that succeeds.
        return meCalls > 1 && meCalls <= 5
          ? jsonResponse(401, { error: { code: "invalid_token", message: "expired" } })
          : jsonResponse(200, { data: endUserBody() })
      },
      [`${P}/refresh`]: () => jsonResponse(200, { data: authBody({ access_token: "at-new" }) }),
    })

    await Promise.all(Array.from({ length: 4 }, () => auth.authenticatedRequest(`${P}/me`)))
    expect(seen.filter((r) => r.path === `${P}/refresh`)).toHaveLength(1)
  })

  it("shares one failed refresh across concurrent callers and clears once", async () => {
    const storage = memoryStorage()
    await storage.set(K("refresh_token"), "rt-old")
    await storage.set(K("access_token_expires_at"), "0")

    const seen = mockRoutes({
      [`${P}/refresh`]: () => jsonResponse(401, { error: { code: "invalid_refresh_token", message: "gone" } }),
    })

    const auth = new EndUserAuthClient(BASE_URL, PROJECT, PUBLISHABLE_KEY, storage)
    const results = await Promise.allSettled(
      Array.from({ length: 5 }, () => auth.authenticatedRequest(`${P}/me`))
    )

    expect(results.every((r) => r.status === "rejected")).toBe(true)
    expect(seen.filter((r) => r.path === `${P}/refresh`)).toHaveLength(1)
    expect(auth.user).toBeNull()
  })
})

describe("sign-out around a refresh", () => {
  // Signing out while a refresh is in flight must end with no session
  // anywhere. The refresh result is discarded rather than written back, and
  // signOut waits for a startup restore rather than racing it.
  it("does not resurrect the session when sign-out lands mid-refresh", async () => {
    const storage = memoryStorage()
    await storage.set(K("access_token"), "at-old")
    await storage.set(K("refresh_token"), "rt-old")
    await storage.set(K("access_token_expires_at"), "0")

    let release: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })

    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (new URL(url).pathname.endsWith("/refresh")) {
          await gate
          return jsonResponse(200, { data: authBody({ access_token: "resurrected", refresh_token: "rt-zombie" }) })
        }
        return new Response(null, { status: 204 })
      })
    )

    const auth = new EndUserAuthClient(BASE_URL, PROJECT, PUBLISHABLE_KEY, storage)
    const refreshing = auth.getAccessToken()
    const signingOut = auth.signOut()
    release!()
    await Promise.all([refreshing, signingOut])

    expect(auth.user).toBeNull()
    expect(await storage.get(K("access_token"))).toBeNull()
    expect(await storage.get(K("refresh_token"))).toBeNull()
    expect(await auth.getAccessToken()).toBeNull()
  })

  it("stays signed out after a refresh that fails post-sign-out", async () => {
    const storage = memoryStorage()
    await storage.set(K("refresh_token"), "rt-old")
    await storage.set(K("access_token_expires_at"), "0")
    mockRoutes({
      [`${P}/refresh`]: () => jsonResponse(401, { error: { code: "invalid_refresh_token", message: "gone" } }),
      [`${P}/logout`]: () => new Response(null, { status: 204 }),
    })

    const auth = new EndUserAuthClient(BASE_URL, PROJECT, PUBLISHABLE_KEY, storage)
    await Promise.all([auth.getAccessToken(), auth.signOut()])

    expect(auth.user).toBeNull()
    expect(await storage.get(K("refresh_token"))).toBeNull()
  })
})

describe("session lifecycle", () => {
  it("stores a session on sign-in, updates it on refresh, clears it on sign-out", async () => {
    const storage = memoryStorage()
    mockRoutes({
      [`${P}/login`]: () => jsonResponse(200, { data: authBody() }),
      [`${P}/refresh`]: () => jsonResponse(200, { data: authBody({ access_token: "at-2", refresh_token: "rt-2" }) }),
      [`${P}/logout`]: () => new Response(null, { status: 204 }),
      [`${P}/me`]: () => jsonResponse(200, { data: endUserBody() }),
    })
    const auth = new EndUserAuthClient(BASE_URL, PROJECT, PUBLISHABLE_KEY, storage)

    await auth.signIn({ email: "u@example.com", password: "pw12345678" })
    expect(await storage.get(K("access_token"))).toBe("at-1")

    await storage.set(K("access_token_expires_at"), "0")
    const renewed = new EndUserAuthClient(BASE_URL, PROJECT, PUBLISHABLE_KEY, storage)
    expect(await renewed.getAccessToken()).toBe("at-2")
    expect(await storage.get(K("refresh_token"))).toBe("rt-2")

    await renewed.signOut()
    expect(await storage.get(K("access_token"))).toBeNull()
  })

  it("stores a session on sign-up and on OAuth completion", async () => {
    const storage = memoryStorage()
    mockRoutes({
      [`${P}/register`]: () => jsonResponse(201, { data: authBody({ access_token: "at-signup" }) }),
      [`${P}/exchange`]: () => jsonResponse(200, { data: authBody({ access_token: "at-oauth" }) }),
    })

    const a = new EndUserAuthClient(BASE_URL, PROJECT, PUBLISHABLE_KEY, storage)
    await a.signUp({ email: "u@example.com", password: "pw12345678" })
    expect(await storage.get(K("access_token"))).toBe("at-signup")

    const b = new EndUserAuthClient(BASE_URL, PROJECT, PUBLISHABLE_KEY, memoryStorage())
    await b.completeSignIn({ code: "handoff" })
    expect(b.user?.id).toBe("eu-1")
  })
})
