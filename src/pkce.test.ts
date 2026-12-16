import { createHash } from "node:crypto"
import { afterEach, describe, expect, it, vi } from "vitest"

import { EndUserAuthClient } from "./end-user-auth"
import { InterludeError } from "./errors"
import { base64url, challengeFor, makeVerifier, sha256 } from "./pkce"
import { memoryStorage } from "./storage-adapter"
import { authBody, jsonResponse, mockRoutes } from "./test-support"

const BASE_URL = "https://api.test"
const PROJECT = "proj-1"
const KEY = "il_pk_v1_test"
const P = `/projects/${PROJECT}/auth`

afterEach(() => {
  vi.unstubAllGlobals()
})

describe("PKCE helpers", () => {
  it("SHA-256 matches Node's for many lengths, across block boundaries", () => {
    for (const len of [0, 1, 3, 55, 56, 63, 64, 65, 119, 120, 1000]) {
      const data = new Uint8Array(len).map((_, i) => (i * 31 + 7) & 255)
      expect(Buffer.from(sha256(data)).toString("hex")).toBe(createHash("sha256").update(data).digest("hex"))
    }
  })

  it("derives RFC 7636's example challenge", () => {
    expect(challengeFor("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk")).toBe("E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM")
  })

  it("base64url matches Node's, unpadded", () => {
    for (const len of [0, 1, 2, 3, 4, 5, 32, 48]) {
      const data = new Uint8Array(len).map((_, i) => 250 - i)
      expect(base64url(data)).toBe(Buffer.from(data).toString("base64url"))
    }
  })

  it("makes 64-character verifiers in the allowed alphabet", () => {
    const v = makeVerifier()
    expect(v).toMatch(/^[A-Za-z0-9_-]{64}$/)
    expect(makeVerifier()).not.toBe(v)
  })

  it("says what to install when there is no getRandomValues", () => {
    vi.stubGlobal("crypto", undefined)
    expect(() => makeVerifier()).toThrowError(/react-native-get-random-values/)
  })
})

describe("in-app sign-in (ADR-0052)", () => {
  const client = () => new EndUserAuthClient(BASE_URL, PROJECT, KEY, memoryStorage())

  it("opens the sign-in browser with a PKCE challenge and spends the code with its verifier", async () => {
    const seen = mockRoutes({ [`${P}/exchange`]: () => jsonResponse(200, { data: authBody() }) })
    let opened = ""
    const user = await client().signInWithGoogle({
      redirectTo: "qono://auth",
      openAuthSession: async (url, redirectTo) => {
        opened = url
        expect(redirectTo).toBe("qono://auth")
        return "qono://auth?code=handoff-9#ignored"
      },
    })

    expect(user?.id).toBe("eu-1")
    const start = new URL(opened)
    expect(start.origin + start.pathname).toBe(`${BASE_URL}${P}/google`)
    expect(start.searchParams.get("publishable_key")).toBe(KEY)
    expect(start.searchParams.get("redirect_uri")).toBe("qono://auth")
    expect(start.searchParams.get("code_challenge_method")).toBe("S256")
    const body = seen[0]!.body as { code: string; code_verifier: string }
    expect(body.code).toBe("handoff-9")
    // The verifier sent at the end is the one the challenge was made from.
    expect(challengeFor(body.code_verifier)).toBe(start.searchParams.get("code_challenge"))
  })

  it("resolves to null when the user closes the sign-in browser", async () => {
    const seen = mockRoutes({})
    const user = await client().signInWithApple({ redirectTo: "qono://auth", openAuthSession: async () => null })
    expect(user).toBeNull()
    expect(seen).toHaveLength(0)
  })

  it("refuses a return URL with no code", async () => {
    mockRoutes({})
    await expect(
      client().signInWithGoogle({ redirectTo: "qono://auth", openAuthSession: async () => "qono://auth?error=x" })
    ).rejects.toBeInstanceOf(InterludeError)
  })

  it("needs an app link to return to", async () => {
    await expect(
      client().signInWithGoogle({ redirectTo: "", openAuthSession: async () => null })
    ).rejects.toMatchObject({ code: "redirect_required" })
  })
})
