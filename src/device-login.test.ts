import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { AuthClient, type DeviceCode } from "./auth"
import { InterludeError } from "./errors"
import { memoryStorage } from "./storage-adapter"
import { jsonResponse, mockRoutes } from "./test-support"

const BASE_URL = "https://api.useinterlude.com"

const START = {
  device_code: "dev-secret",
  user_code: "WDJB-MJHT",
  verification_uri: "https://useinterlude.com/device",
  verification_uri_complete: "https://useinterlude.com/device?code=WDJB-MJHT",
  expires_in: 600,
  interval: 5,
}

const fail = (status: number, code: string) => jsonResponse(status, { error: { code, message: code } })

beforeEach(() => {
  vi.useFakeTimers()
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe("AuthClient.signInWithDevice", () => {
  it("shows the code, waits for approval, and signs in", async () => {
    const answers = [fail(400, "device_login_pending"), fail(429, "device_login_slow_down"), fail(400, "device_login_pending")]
    const seen = mockRoutes({
      "/auth/device": () => jsonResponse(200, { data: START }),
      "/auth/device/token": () =>
        answers.shift() ?? jsonResponse(200, { data: { access_token: "at1", refresh_token: "rt1", expires_in: 900, account_id: "acc-1" } }),
      "/auth/me": () => jsonResponse(200, { data: { account_id: "acc-1", email: "maya@example.com" } }),
    })

    const auth = new AuthClient(BASE_URL, memoryStorage(), { userAgent: "interlude-cli/test" })
    let shown: DeviceCode | undefined
    const done = auth.signInWithDevice({ clientName: "Interlude CLI on test", onCode: (c) => void (shown = c) })

    const polls = () => seen.filter((r) => r.path === "/auth/device/token").length
    await vi.advanceTimersByTimeAsync(5000)
    expect(polls()).toBe(1) // pending
    await vi.advanceTimersByTimeAsync(5000)
    expect(polls()).toBe(2) // slow_down: from now on, ten seconds
    await vi.advanceTimersByTimeAsync(5000)
    expect(polls()).toBe(2)
    await vi.advanceTimersByTimeAsync(5000)
    expect(polls()).toBe(3) // pending
    await vi.advanceTimersByTimeAsync(10000)

    const user = await done
    expect(user.email).toBe("maya@example.com")
    expect(auth.user?.accountId).toBe("acc-1")
    expect(shown).toEqual({
      userCode: "WDJB-MJHT",
      verificationUri: START.verification_uri,
      verificationUriComplete: START.verification_uri_complete,
      expiresIn: 600,
    })
    expect(seen[0]).toMatchObject({ method: "POST", body: { client_name: "Interlude CLI on test" } })
    const poll = seen.find((r) => r.path === "/auth/device/token")!
    expect(poll.body).toEqual({ device_code: "dev-secret" })
    // The session is labelled as the terminal, not as "node".
    expect(poll.headers["User-Agent"]).toBe("interlude-cli/test")
  })

  it("rejects when the login is denied", async () => {
    mockRoutes({
      "/auth/device": () => jsonResponse(200, { data: START }),
      "/auth/device/token": () => fail(403, "device_login_denied"),
    })
    const auth = new AuthClient(BASE_URL, memoryStorage())
    const done = auth.signInWithDevice({ clientName: "x", onCode: () => {} })
    const caught = done.catch((e: unknown) => e)
    await vi.advanceTimersByTimeAsync(5000)
    const err = await caught
    expect(err).toBeInstanceOf(InterludeError)
    expect((err as InterludeError).code).toBe("device_login_denied")
    expect(auth.user).toBeNull()
  })

  it("stops waiting when aborted", async () => {
    const seen = mockRoutes({
      "/auth/device": () => jsonResponse(200, { data: START }),
      "/auth/device/token": () => fail(400, "device_login_pending"),
    })
    const auth = new AuthClient(BASE_URL, memoryStorage())
    const stop = new AbortController()
    const caught = auth.signInWithDevice({ clientName: "x", onCode: () => {}, signal: stop.signal }).catch((e: unknown) => e)
    await vi.advanceTimersByTimeAsync(5000)
    stop.abort()
    const err = await caught
    expect((err as InterludeError).code).toBe("aborted")
    await vi.advanceTimersByTimeAsync(20000)
    expect(seen.filter((r) => r.path === "/auth/device/token")).toHaveLength(1)
  })
})
