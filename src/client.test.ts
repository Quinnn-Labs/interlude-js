import { afterEach, describe, expect, it, vi } from "vitest"
import { createClient } from "./client"
import { InterludeError } from "./errors"
import { memoryStorage } from "./storage-adapter"

const PUBLISHABLE_KEY = "il_pk_v1_00000000000000000000000000000000"
import { endUserBody, jsonResponse, mockRoutes } from "./test-support"

afterEach(() => {
  vi.unstubAllGlobals()
})

describe("createClient", () => {
  it("exposes .account without apiKey or projectId", () => {
    const interlude = createClient()
    expect(interlude.account).toBeDefined()
    expect(interlude.account.user).toBeNull()
  })

  it("throws a clear error when .auth is used without projectId", () => {
    const interlude = createClient({ publishableKey: PUBLISHABLE_KEY })
    expect(() => interlude.auth).toThrowError(InterludeError)
    expect(() => interlude.auth).toThrowError(/projectId/)
  })

  it("throws a clear error when .auth is used without a publishable key", () => {
    const interlude = createClient({ projectId: "proj-1" })
    expect(() => interlude.auth).toThrowError(InterludeError)
    expect(() => interlude.auth).toThrowError(/publishableKey/)
  })

  it.each(["table", "storage"] as const)("throws when .%s is used without projectId", (surface) => {
    const interlude = createClient({ apiKey: "key-without-project" })
    expect(() => (surface === "table" ? interlude.table("todos") : interlude.storage)).toThrowError(/projectId/)
  })

  it("returns usable clients once projectId is provided", () => {
    const interlude = createClient({ apiKey: "k", projectId: "proj-1", publishableKey: PUBLISHABLE_KEY, storage: memoryStorage() })
    expect(() => interlude.table("todos")).not.toThrow()
    expect(() => interlude.auth).not.toThrow()
  })

  it("returns the same auth client on repeated access", () => {
    const interlude = createClient({ projectId: "proj-1", publishableKey: PUBLISHABLE_KEY, storage: memoryStorage() })
    expect(interlude.auth).toBe(interlude.auth)
  })
})

describe("the two authentication planes stay separate", () => {
  it("gives .auth and .account distinct clients", () => {
    const interlude = createClient({ projectId: "proj-1", publishableKey: PUBLISHABLE_KEY, storage: memoryStorage() })
    expect(interlude.auth).not.toBe(interlude.account as unknown)
  })

  // The acceptance criterion: an account session must never be mistaken for an
  // end-user session. Both planes share one storage adapter, so the keys are
  // what keep them apart — a collision would have one plane restoring the
  // other's tokens on the next page load.
  it("writes the two planes' sessions under disjoint storage keys", async () => {
    const written: string[] = []
    const store = new Map<string, string>()
    const storage = {
      async get(k: string) {
        return store.get(k) ?? null
      },
      async set(k: string, v: string) {
        written.push(k)
        store.set(k, v)
      },
      async remove(k: string) {
        store.delete(k)
      },
    }

    mockRoutes({
      "/projects/proj-1/auth/login": () =>
        jsonResponse(200, {
          data: {
            access_token: "eu-at",
            refresh_token: "eu-rt",
            expires_in: 900,
            user: endUserBody(),
          },
        }),
      "/auth/login": () =>
        jsonResponse(200, {
          data: { access_token: "acc-at", refresh_token: "acc-rt", expires_in: 900, account_id: "acc-1" },
        }),
      "/auth/me": () => jsonResponse(200, { data: { account_id: "acc-1" } }),
    })

    const interlude = createClient({ projectId: "proj-1", publishableKey: PUBLISHABLE_KEY, storage })
    await interlude.auth.signIn({ email: "user@example.com", password: "pw" })
    const afterEndUser = [...written]
    await interlude.account.signIn({ email: "owner@example.com", password: "pw" })
    const afterAccount = written.slice(afterEndUser.length)

    expect(afterEndUser.length).toBeGreaterThan(0)
    expect(afterAccount.length).toBeGreaterThan(0)
    for (const key of afterEndUser) {
      expect(afterAccount).not.toContain(key)
    }
    // And the end user's tokens are not readable under the account's keys.
    expect(store.get("interlude.access_token")).toBe("acc-at")
    expect(store.get("interlude.enduser.proj-1.access_token")).toBe("eu-at")
  })

  it("scopes end-user storage keys by project", async () => {
    const store = new Map<string, string>()
    const storage = {
      async get(k: string) {
        return store.get(k) ?? null
      },
      async set(k: string, v: string) {
        store.set(k, v)
      },
      async remove(k: string) {
        store.delete(k)
      },
    }

    // A stored session for one project must not be visible to another.
    store.set("interlude.enduser.proj-a.refresh_token", "rt-a")

    const a = createClient({ projectId: "proj-a", publishableKey: PUBLISHABLE_KEY, storage })
    const b = createClient({ projectId: "proj-b", publishableKey: PUBLISHABLE_KEY, storage })
    // Touch both so each runs its restore.
    void a.auth
    void b.auth
    await b.auth.ready

    expect(await b.auth.getAccessToken()).toBeNull()
  })
})

describe("DEFAULT_BASE_URL", () => {
  it("is exported from the package entry", async () => {
    const sdk = await import("./index")
    expect(sdk.DEFAULT_BASE_URL).toBe("https://api.useinterlude.com")
  })
})
