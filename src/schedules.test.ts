import { createHmac } from "node:crypto"
import { afterEach, describe, expect, it, vi } from "vitest"
import { SchedulesClient, type SchedulePayload } from "./schedules"
import { jsonResponse, mockRoutes } from "./test-support"
import { verifyWebhook } from "./webhooks"

afterEach(() => {
  vi.unstubAllGlobals()
})

const account = { getAccessToken: async () => "acct-token" }
const nobody = { getAccessToken: async () => null }

const scheduleBody = {
  id: "s1", name: "nightly", cron: "0 2 * * *", timezone: "Africa/Lagos", url: "https://x.test/job",
  body: { job: "cleanup" }, enabled: true, next_run_at: "2026-12-13T01:00:00Z", created_at: "c", updated_at: "u",
}

describe("schedules", () => {
  it("manages schedules with the account session and maps the API's fields", async () => {
    const seen = mockRoutes({
      "/projects/p1/schedules": () => jsonResponse(201, { data: { ...scheduleBody, secret: "whsec_1" } }),
      "/projects/p1/schedules/s1/run": () =>
        jsonResponse(201, {
          data: {
            id: "9", trigger: "manual", scheduled_for: "t", status: "pending", attempts: 0, last_status: null,
            last_error: null, next_attempt_at: "n", created_at: "c", finished_at: null,
          },
        }),
    })
    const schedules = new SchedulesClient("https://api.test", "p1", account)
    const created = await schedules.create({ name: "nightly", cron: "0 2 * * *", timezone: "Africa/Lagos", url: "https://x.test/job" })
    expect(created).toMatchObject({ id: "s1", secret: "whsec_1", nextRunAt: "2026-12-13T01:00:00Z", body: { job: "cleanup" } })
    const run = await schedules.runNow("s1")
    expect(run).toMatchObject({ id: "9", trigger: "manual", scheduledFor: "t", nextAttemptAt: "n" })
    expect(seen[0]!.headers.Authorization).toBe("Bearer acct-token")
    expect(seen[0]!.body).toEqual({ name: "nightly", cron: "0 2 * * *", timezone: "Africa/Lagos", url: "https://x.test/job" })
    expect(seen[1]!.method).toBe("POST")
  })

  it("explains when there is no account session", async () => {
    await expect(new SchedulesClient("https://api.test", "p1", nobody).list()).rejects.toMatchObject({ code: "account_session_required" })
  })

  it("checks a run's signature with verifyWebhook", async () => {
    const body = JSON.stringify({ id: "9", type: "schedule", schedule_id: "s1", schedule: "nightly", trigger: "schedule", scheduled_for: "t", body: null, created_at: "c" })
    const t = Math.floor(Date.now() / 1000)
    const signature = `t=${t},v1=${createHmac("sha256", "whsec_s").update(`${t}.${body}`).digest("hex")}`
    const run = await verifyWebhook<SchedulePayload>({ body, signature, secret: "whsec_s" })
    expect(run.schedule).toBe("nightly")
  })
})
