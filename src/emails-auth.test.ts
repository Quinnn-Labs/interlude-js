import { afterEach, describe, expect, it, vi } from "vitest"
import { createClient } from "./client"
import { EmailsClient } from "./emails"
import { memoryStorage } from "./storage-adapter"
import { authBody, endUserBody, jsonResponse, mockRoutes, noContent } from "./test-support"

afterEach(() => {
  vi.unstubAllGlobals()
})

const BASE_URL = "https://api.example.com"
const P = "/projects/proj-1/auth"
const browser = () => createClient({ projectId: "proj-1", publishableKey: "il_pk_v1_00000000000000000000000000000000", baseUrl: BASE_URL, storage: memoryStorage() })

describe("email verification and password reset", () => {
  it("verifies the signed-in user's address with their token", async () => {
    const seen = mockRoutes({
      [`${P}/register`]: () => jsonResponse(201, { data: authBody() }),
      [`${P}/verify-email/request`]: () => noContent(),
      [`${P}/verify-email/confirm`]: () => jsonResponse(200, { data: endUserBody({ email_verified: true }) }),
    })
    const interlude = browser()
    await interlude.auth.signUp({ email: "ada@example.test", password: "correct-horse-1" })
    await interlude.auth.requestEmailVerification()
    const user = await interlude.auth.verifyEmail("123456")
    expect(user.emailVerified).toBe(true)
    expect(interlude.auth.user?.emailVerified).toBe(true)
    const confirm = seen.find((r) => r.path.endsWith("/verify-email/confirm"))!
    expect(confirm.body).toEqual({ code: "123456" })
    expect(confirm.headers.Authorization).toMatch(/^Bearer /)
  })

  it("resets a password with the publishable key and no session", async () => {
    const seen = mockRoutes({
      [`${P}/password-reset/request`]: () => jsonResponse(202, { data: { message: "ok" } }),
      [`${P}/password-reset/confirm`]: () => noContent(),
    })
    const interlude = browser()
    await interlude.auth.requestPasswordReset("ada@example.test")
    await interlude.auth.resetPassword({ email: "ada@example.test", code: "654321", password: "a-new-password-9" })
    expect(seen[0]!.body).toEqual({ email: "ada@example.test" })
    expect(seen[1]!.body).toEqual({ email: "ada@example.test", code: "654321", password: "a-new-password-9" })
    expect(seen[1]!.headers.Authorization).toBeUndefined()
  })
})

describe("emails", () => {
  it("sends with the API key and maps the reply", async () => {
    const seen = mockRoutes({
      "/projects/proj-1/emails": () => jsonResponse(202, { data: { to_user_id: "u1", to: "a@x.test", sent_at: "t" } }),
    })
    const sent = await new EmailsClient(BASE_URL, "proj-1", "il_sk_x").send({ toUserId: "u1", subject: "Hi", text: "Hello" })
    expect(sent).toEqual({ toUserId: "u1", to: "a@x.test", sentAt: "t" })
    expect(seen[0]!.headers["X-API-Key"]).toBe("il_sk_x")
    expect(seen[0]!.body).toEqual({ to_user_id: "u1", subject: "Hi", text: "Hello" })
  })

  it("refuses without the API key, before any request", async () => {
    await expect(new EmailsClient(BASE_URL, "proj-1", undefined).send({ toUserId: "u1", subject: "Hi", text: "x" }))
      .rejects.toMatchObject({ code: "email_service_only" })
  })
})
