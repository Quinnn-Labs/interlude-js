import { afterEach, describe, expect, it } from "vitest"
import { vi } from "vitest"
import type { TokenSource } from "./auth"
import { TableClient } from "./table"
import { jsonResponse, mockRoutes } from "./test-support"

const BASE_URL = "https://api.example.com"
const ROWS = "/projects/proj-1/tables/todos/rows"
const PK = "il_pk_v1_public"

afterEach(() => {
  vi.unstubAllGlobals()
})

const signedIn = (token: string | null): TokenSource => ({ getAccessToken: async () => token })

async function sent(apiKey: string | undefined, account: string | null, endUser?: string | null) {
  const seen = mockRoutes({ [ROWS]: () => jsonResponse(200, { data: [] }) })
  const creds = endUser === undefined ? undefined : { publishableKey: PK, session: signedIn(endUser) }
  await new TableClient(BASE_URL, "proj-1", apiKey, signedIn(account), "todos", creds).list()
  const h = seen[0]!.headers
  return { auth: h.Authorization, apiKey: h["X-API-Key"], pk: h["X-Publishable-Key"] }
}

describe("which credentials table() sends", () => {
  it("a secret key, and never the publishable key with it", async () => {
    // The API reads a publishable key with no session as anonymous, ahead of
    // the secret key: sending both would quietly drop a server's access.
    expect(await sent("il_sk_v1_secret", null, null)).toEqual({ auth: undefined, apiKey: "il_sk_v1_secret", pk: undefined })
  })

  it("a signed-in end user's token with the publishable key", async () => {
    expect(await sent(undefined, null, "eu-token")).toEqual({ auth: "Bearer eu-token", apiKey: undefined, pk: PK })
  })

  it("prefers the end user to an account session in the same client", async () => {
    expect(await sent(undefined, "acct-token", "eu-token")).toMatchObject({ auth: "Bearer eu-token", pk: PK })
  })

  it("an account session alone, without the publishable key", async () => {
    expect(await sent(undefined, "acct-token", null)).toEqual({ auth: "Bearer acct-token", apiKey: undefined, pk: undefined })
  })

  it("only the publishable key when nobody is signed in: anonymous", async () => {
    expect(await sent(undefined, null, null)).toEqual({ auth: undefined, apiKey: undefined, pk: PK })
  })

  it("renews a refused end-user token through the end-user session", async () => {
    let current = "eu-old"
    const session: TokenSource = {
      getAccessToken: async () => current,
      renewAccessToken: async () => (current = "eu-new"),
    }
    const seen = mockRoutes({
      [ROWS]: (req) =>
        req.headers.Authorization === "Bearer eu-old"
          ? jsonResponse(401, { error: { code: "unauthenticated", message: "authentication required" } })
          : jsonResponse(200, { data: [] }),
    })
    await new TableClient(BASE_URL, "proj-1", undefined, signedIn(null), "todos", { publishableKey: PK, session }).list()
    expect(seen.map((r) => [r.headers.Authorization, r.headers["X-Publishable-Key"]])).toEqual([
      ["Bearer eu-old", PK],
      ["Bearer eu-new", PK],
    ])
  })
})
