import { afterEach, describe, expect, it, vi } from "vitest"
import { createClient } from "./client"
import { InterludeError } from "./errors"
import { memoryStorage } from "./storage-adapter"
import { jsonResponse, mockRoutes, noContent } from "./test-support"

afterEach(() => vi.unstubAllGlobals())

async function signedIn() {
  mockRoutes({
    "/auth/login": () => jsonResponse(200, { data: { access_token: "at1", refresh_token: "rt1", expires_in: 900, account_id: "acc-1" } }),
    "/auth/me": () => jsonResponse(200, { data: { account_id: "acc-1" } }),
  })
  const interlude = createClient({ projectId: "p-1", storage: memoryStorage() })
  await interlude.account.signIn({ email: "maya@example.com", password: "pw" })
  return interlude
}

describe("interlude.apiKeys", () => {
  it("creates, lists, rotates and revokes keys as the signed-in account", async () => {
    const interlude = await signedIn()
    const key = { id: "k-1", display_id: "il_sk_v1_ab12", name: "ci", role: "ADMIN", created_at: "c", updated_at: "u", last_used_at: null }
    const seen = mockRoutes({
      "/projects/p-1/api-keys": (req) => req.method === "POST"
        ? jsonResponse(201, { data: { id: "k-1", name: "ci", role: "ADMIN", key: "il_sk_v1_secret", created_at: "c" } })
        : jsonResponse(200, { data: [key] }),
      "/projects/p-1/api-keys/k-1": (req) => (req.method === "DELETE" ? noContent() : jsonResponse(200, { data: key })),
      "/projects/p-1/api-keys/k-1/rotate": () => jsonResponse(200, { data: { id: "k-1", name: "ci", role: "ADMIN", key: "il_sk_v1_new", created_at: "c" } }),
    })

    expect(await interlude.apiKeys.create({ name: "ci", role: "ADMIN" })).toEqual({ id: "k-1", name: "ci", role: "ADMIN", key: "il_sk_v1_secret", createdAt: "c" })
    expect(await interlude.apiKeys.list()).toEqual([{ id: "k-1", displayId: "il_sk_v1_ab12", name: "ci", role: "ADMIN", createdAt: "c", updatedAt: "u", lastUsedAt: null, revokedAt: null }])
    expect((await interlude.apiKeys.get("k-1")).name).toBe("ci")
    expect((await interlude.apiKeys.rotate("k-1")).key).toBe("il_sk_v1_new")
    await interlude.apiKeys.revoke("k-1")
    expect(seen.map((r) => `${r.method} ${r.path}`)).toEqual([
      "POST /projects/p-1/api-keys", "GET /projects/p-1/api-keys", "GET /projects/p-1/api-keys/k-1",
      "POST /projects/p-1/api-keys/k-1/rotate", "DELETE /projects/p-1/api-keys/k-1",
    ])
    expect(seen.every((r) => r.headers.Authorization === "Bearer at1")).toBe(true)
  })

  it("needs an account session", async () => {
    mockRoutes({})
    const interlude = createClient({ projectId: "p-1", apiKey: "il_sk_v1_x", storage: memoryStorage() })
    const err = await interlude.apiKeys.list().catch((e: unknown) => e)
    expect(err).toBeInstanceOf(InterludeError)
    expect((err as InterludeError).code).toBe("account_session_required")
  })
})
