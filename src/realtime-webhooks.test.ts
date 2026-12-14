import { createHmac } from "node:crypto"
import { afterEach, describe, expect, it, vi } from "vitest"
import { InterludeError } from "./errors"
import { eventsFor, parseFrame, subscribe, type RowChange } from "./realtime"
import { jsonResponse, mockRoutes, noContent } from "./test-support"
import { verifyWebhook, WebhooksClient } from "./webhooks"

afterEach(() => {
  vi.unstubAllGlobals()
})

const account = { getAccessToken: async () => "acct-token" }
const nobody = { getAccessToken: async () => null }

function sseResponse(frames: string[]): Response {
  const enc = new TextEncoder()
  const stream = new ReadableStream({
    start(controller) {
      for (const f of frames) controller.enqueue(enc.encode(f))
      // Left open, like a real stream; the test unsubscribes.
    },
  })
  return new Response(stream, { status: 200, headers: { "Content-Type": "text/event-stream" } })
}

describe("realtime", () => {
  it("parses frames, ignoring pings", () => {
    expect(parseFrame('event: insert\ndata: {"a":1}')).toEqual({ event: "insert", data: '{"a":1}' })
    expect(parseFrame(": ping")).toEqual({ event: undefined, data: undefined })
  })

  it("accepts upper and lower case events and *", () => {
    expect(eventsFor("INSERT")).toEqual(["insert"])
    expect(eventsFor("*")).toEqual(["insert", "update", "delete"])
    expect(() => eventsFor("truncate")).toThrow(InterludeError)
  })

  it("delivers changes as the end user, with their token and the publishable key", async () => {
    const seen = mockRoutes({
      "/projects/p1/tables/messages/changes": () =>
        sseResponse([
          "retry: 3000\n\n",
          'event: ready\ndata: {"table":"messages"}\n\n',
          ": ping\n\n",
          'event: insert\ndata: {"type":"insert","table":"messages","record":{"id":"r1","body":"hi"},"old_record":null}\n\n',
          'event: delete\ndata: {"type":"delete","table":"messages","record":null,"old_record":{"id":"r0"}}\n\n',
        ]),
    })
    const got: RowChange[] = []
    let connected = 0
    const sub = subscribe(
      {
        baseUrl: "https://api.test", projectId: "p1", table: "messages", account: nobody,
        endUser: { publishableKey: "il_pk_v1_x", session: { getAccessToken: async () => "user-token" } },
      },
      ["insert", "delete"],
      (c) => got.push(c),
      { onConnect: () => connected++ }
    )
    await vi.waitFor(() => expect(got).toHaveLength(2))
    sub.unsubscribe()

    expect(connected).toBe(1)
    expect(got[0]).toEqual({ type: "insert", table: "messages", record: { id: "r1", body: "hi" }, oldRecord: null })
    expect(got[1]).toEqual({ type: "delete", table: "messages", record: null, oldRecord: { id: "r0" } })
    expect(seen[0]!.headers.Authorization).toBe("Bearer user-token")
    expect(seen[0]!.headers["X-Publishable-Key"]).toBe("il_pk_v1_x")
  })

  it("stops and reports when realtime is off for the table", async () => {
    mockRoutes({
      "/projects/p1/tables/messages/changes": () =>
        jsonResponse(409, { error: { code: "realtime_not_enabled", message: "realtime is off for this table" } }),
    })
    const err = await new Promise<InterludeError>((resolve) => {
      subscribe({ baseUrl: "https://api.test", projectId: "p1", table: "messages", apiKey: "il_sk_x", account: nobody },
        ["insert", "update", "delete"], () => {}, { onError: resolve })
    })
    expect(err.code).toBe("realtime_not_enabled")
  })
})

describe("webhooks", () => {
  const sign = (secret: string, t: number, body: string) =>
    `t=${t},v1=${createHmac("sha256", secret).update(`${t}.${body}`).digest("hex")}`

  it("verifies a genuine request and returns its payload", async () => {
    const body = JSON.stringify({ id: "7", type: "insert", table: "orders", record: { id: "r1" }, old_record: null })
    const now = Math.floor(Date.now() / 1000)
    const payload = await verifyWebhook({ body, signature: sign("whsec_s", now, body), secret: "whsec_s" })
    expect(payload.record).toEqual({ id: "r1" })
  })

  it("refuses a wrong secret, a tampered body and an old request", async () => {
    const body = '{"id":"7"}'
    const now = Math.floor(Date.now() / 1000)
    const cases = [
      { body, signature: sign("whsec_other", now, body) },
      { body: '{"id":"8"}', signature: sign("whsec_s", now, body) },
      { body, signature: sign("whsec_s", now - 3600, body) },
      { body, signature: "garbage" },
      { body, signature: undefined },
    ]
    for (const c of cases) {
      await expect(verifyWebhook({ ...c, secret: "whsec_s" })).rejects.toMatchObject({ code: "invalid_signature" })
    }
  })

  it("manages webhooks with the account session and maps the API's fields", async () => {
    const seen = mockRoutes({
      "/projects/p1/webhooks": () =>
        jsonResponse(201, {
          data: { id: "w1", table: "orders", events: ["insert"], url: "https://x.test/h", enabled: true, created_at: "c", updated_at: "u", secret: "whsec_1" },
        }),
      "/projects/p1/webhooks/w1": () => noContent(),
    })
    const hooks = new WebhooksClient("https://api.test", "p1", account)
    const created = await hooks.create({ table: "orders", events: ["insert"], url: "https://x.test/h" })
    expect(created).toMatchObject({ id: "w1", secret: "whsec_1", createdAt: "c" })
    await hooks.delete("w1")
    expect(seen[0]!.headers.Authorization).toBe("Bearer acct-token")
    expect(seen[0]!.body).toEqual({ table: "orders", events: ["insert"], url: "https://x.test/h" })
    expect(seen[1]!.method).toBe("DELETE")
  })

  it("explains when there is no account session", async () => {
    await expect(new WebhooksClient("https://api.test", "p1", nobody).list()).rejects.toMatchObject({ code: "account_session_required" })
  })
})
