import { afterEach, describe, expect, it, vi } from "vitest"
import type { TokenSource } from "./auth"
import { AuthClient } from "./auth"
import { StorageClient } from "./storage"
import { memoryStorage } from "./storage-adapter"
import { TableClient } from "./table"
import { jsonResponse, mockRoutes } from "./test-support"

const BASE_URL = "https://api.example.com"
const ROWS = "/projects/proj-1/tables/todos/rows"

afterEach(() => {
  vi.unstubAllGlobals()
})

const unauthenticated = () =>
  jsonResponse(401, { error: { code: "unauthenticated", message: "authentication required" } })

/** A token source whose renewal hands out `next`, counting how often. */
function source(initial: string, next: string | null) {
  let current: string | null = initial
  const renew = vi.fn(async (rejected: string) => {
    if (current === rejected) current = next
    return current
  })
  const auth: TokenSource = { getAccessToken: async () => current, renewAccessToken: renew }
  return { auth, renew }
}

// The expiry is judged on this machine's clock. A token the API refuses even
// so used to fail every request until that stored expiry passed.
describe("a refused token is renewed and the request sent once more", () => {
  it("retries a table request with the renewed token", async () => {
    const { auth, renew } = source("old", "new")
    const seen = mockRoutes({
      [ROWS]: (req) => (req.headers.Authorization === "Bearer old" ? unauthenticated() : jsonResponse(200, { data: [{ id: "r1" }] })),
    })

    await expect(new TableClient(BASE_URL, "proj-1", undefined, auth, "todos").list()).resolves.toEqual([{ id: "r1" }])
    expect(renew).toHaveBeenCalledOnce()
    expect(seen.map((r) => r.headers.Authorization)).toEqual(["Bearer old", "Bearer new"])
  })

  it("retries a storage request the same way", async () => {
    const { auth } = source("old", "new")
    mockRoutes({
      "/projects/proj-1/storage/objects": (req) =>
        req.headers.Authorization === "Bearer old" ? unauthenticated() : jsonResponse(200, { data: { objects: [] } }),
    })

    await expect(new StorageClient(BASE_URL, "proj-1", undefined, auth).list()).resolves.toEqual([])
  })

  it("surfaces the refusal when the session is over", async () => {
    const { auth } = source("old", null)
    const seen = mockRoutes({ [ROWS]: unauthenticated })

    await expect(new TableClient(BASE_URL, "proj-1", undefined, auth, "todos").list()).rejects.toMatchObject({
      code: "unauthenticated",
      status: 401,
    })
    expect(seen).toHaveLength(1)
  })

  it("retries at most once, however the server answers", async () => {
    let n = 0
    const auth: TokenSource = { getAccessToken: async () => "t0", renewAccessToken: async () => `t${++n}` }
    const seen = mockRoutes({ [ROWS]: unauthenticated })

    await expect(new TableClient(BASE_URL, "proj-1", undefined, auth, "todos").list()).rejects.toMatchObject({ status: 401 })
    expect(seen).toHaveLength(2)
  })

  it("does not retry when no token was sent (an API key or nothing)", async () => {
    const auth: TokenSource = { getAccessToken: async () => null, renewAccessToken: vi.fn() }
    const seen = mockRoutes({ [ROWS]: unauthenticated })

    await expect(new TableClient(BASE_URL, "proj-1", "il_sk_x", auth, "todos").list()).rejects.toMatchObject({ status: 401 })
    expect(seen).toHaveLength(1)
    expect(auth.renewAccessToken).not.toHaveBeenCalled()
  })

  it("does not retry other refusals", async () => {
    const { auth, renew } = source("old", "new")
    mockRoutes({ [ROWS]: () => jsonResponse(403, { error: { code: "insufficient_permissions", message: "no" } }) })

    await expect(new TableClient(BASE_URL, "proj-1", undefined, auth, "todos").list()).rejects.toMatchObject({ status: 403 })
    expect(renew).not.toHaveBeenCalled()
  })
})

describe("AuthClient.renewAccessToken", () => {
  async function signedIn() {
    const storage = memoryStorage()
    const refreshes: string[] = []
    let issued = 0
    mockRoutes({
      "/auth/login": () => jsonResponse(200, { data: { access_token: "at-0", refresh_token: "rt-0", expires_in: 900, account_id: "a1" } }),
      "/auth/me": () => jsonResponse(200, { data: { account_id: "a1", email: "a@b.c" } }),
      "/auth/refresh": (req) => {
        refreshes.push((req.body as { refresh_token: string }).refresh_token)
        issued++
        return jsonResponse(200, { data: { access_token: `at-${issued}`, refresh_token: `rt-${issued}`, expires_in: 900 } })
      },
    })
    const auth = new AuthClient(BASE_URL, storage)
    await auth.signIn({ email: "a@b.c", password: "pw" })
    return { auth, refreshes }
  }

  it("refreshes when the rejected token is the current one", async () => {
    const { auth, refreshes } = await signedIn()
    await expect(auth.renewAccessToken("at-0")).resolves.toBe("at-1")
    expect(refreshes).toEqual(["rt-0"])
  })

  // A page's worth of requests refused together must rotate the pair once.
  it("does not refresh again for a token already replaced", async () => {
    const { auth, refreshes } = await signedIn()
    await auth.renewAccessToken("at-0")
    await expect(auth.renewAccessToken("at-0")).resolves.toBe("at-1")
    expect(refreshes).toHaveLength(1)
  })
})

describe("TableClient.page", () => {
  it("returns the rows and the API's has_more", async () => {
    const auth: TokenSource = { getAccessToken: async () => null }
    const seen = mockRoutes({ [ROWS]: () => jsonResponse(200, { data: [{ id: "r1" }], meta: { has_more: true } }) })

    const page = await new TableClient(BASE_URL, "proj-1", "k", auth, "todos").page({ limit: 1, offset: 5 })

    expect(page).toEqual({ rows: [{ id: "r1" }], hasMore: true })
    expect(seen[0]!.path).toBe(ROWS)
  })

  it("reads a missing meta as no more pages", async () => {
    const auth: TokenSource = { getAccessToken: async () => null }
    mockRoutes({ [ROWS]: () => jsonResponse(200, { data: [] }) })

    await expect(new TableClient(BASE_URL, "proj-1", "k", auth, "todos").page()).resolves.toEqual({ rows: [], hasMore: false })
  })
})
