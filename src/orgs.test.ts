import { afterEach, describe, expect, it, vi } from "vitest"
import { OrgsClient } from "./orgs"
import { jsonResponse, mockRoutes, noContent } from "./test-support"

afterEach(() => {
  vi.unstubAllGlobals()
})

const nobody = { getAccessToken: async () => null }
const endUser = { publishableKey: "il_pk_v1_x", session: { getAccessToken: async () => "user-token" } }
const org = { id: "o1", name: "Acme", role: "owner", created_at: "c", updated_at: "u" }

describe("orgs", () => {
  it("acts as the signed-in end user and maps the API's fields", async () => {
    const seen = mockRoutes({
      "/projects/p1/orgs": () => jsonResponse(201, { data: org }),
      "/projects/p1/orgs/o1/members": () =>
        jsonResponse(200, { data: [{ user_id: "u1", role: "owner", email: "a@x.test", display_name: null, joined_at: "j" }] }),
    })
    const orgs = new OrgsClient("https://api.test", "p1", undefined, nobody, endUser, () => "u1")

    expect(await orgs.create("Acme")).toEqual({ id: "o1", name: "Acme", role: "owner", createdAt: "c", updatedAt: "u" })
    expect(await orgs.members("o1")).toEqual([{ userId: "u1", role: "owner", email: "a@x.test", displayName: null, joinedAt: "j" }])
    expect(seen[0]!.headers.Authorization).toBe("Bearer user-token")
    expect(seen[0]!.headers["X-Publishable-Key"]).toBe("il_pk_v1_x")
    expect(seen[0]!.body).toEqual({ name: "Acme" })
  })

  it("names the owner when the project creates one with the API key", async () => {
    const seen = mockRoutes({ "/projects/p1/orgs": () => jsonResponse(201, { data: { ...org, role: null } }) })
    const orgs = new OrgsClient("https://api.test", "p1", "il_sk_x", nobody, undefined, () => null)
    const made = await orgs.create("Acme", { ownerId: "u9" })
    expect(made.role).toBeNull()
    expect(seen[0]!.headers["X-API-Key"]).toBe("il_sk_x")
    expect(seen[0]!.body).toEqual({ name: "Acme", owner_id: "u9" })
  })

  it("leaves as the signed-in user, and invites and accepts by the right paths", async () => {
    const seen = mockRoutes({
      "/projects/p1/orgs/o1/members/u1": () => noContent(),
      "/projects/p1/orgs/o1/invites": () =>
        jsonResponse(201, { data: { id: "i1", org_id: "o1", email: "b@x.test", role: "admin", created_at: "c", expires_at: "e" } }),
      "/projects/p1/org-invites/i1/accept": () => jsonResponse(200, { data: { ...org, role: "admin" } }),
    })
    const orgs = new OrgsClient("https://api.test", "p1", undefined, nobody, endUser, () => "u1")
    await orgs.leave("o1")
    const inv = await orgs.invite("o1", "b@x.test", "admin")
    const joined = await orgs.acceptInvite("i1")
    expect(seen.map((r) => `${r.method} ${r.path}`)).toEqual([
      "DELETE /projects/p1/orgs/o1/members/u1", "POST /projects/p1/orgs/o1/invites", "POST /projects/p1/org-invites/i1/accept",
    ])
    expect(inv.email).toBe("b@x.test")
    expect(joined.role).toBe("admin")
  })

  it("refuses to leave with nobody signed in", async () => {
    const orgs = new OrgsClient("https://api.test", "p1", undefined, nobody, endUser, () => null)
    await expect(orgs.leave("o1")).rejects.toMatchObject({ code: "sign_in_required" })
  })
})
