import type { TokenSource } from "./auth"
import { InterludeError } from "./errors"
import { requestAs, segment, type Credentials } from "./http"

export interface Schedule {
  id: string
  name: string
  /** Five fields (minute hour day month weekday), or @hourly, @daily, @weekly, @monthly, @yearly. */
  cron: string
  /** IANA timezone the expression is read in, e.g. "Africa/Lagos". */
  timezone: string
  url: string
  /** JSON sent with every run, or null. */
  body: Record<string, unknown> | null
  enabled: boolean
  /** The next tick, or null if the expression never fires again. */
  nextRunAt: string | null
  createdAt: string
  updatedAt: string
}

/** A schedule with its signing secret. Returned only by `create` and
 * `rotateSecret`: store it then. */
export interface ScheduleWithSecret extends Schedule {
  secret: string
}

export interface ScheduleRun {
  id: string
  /** "schedule" for a tick, "manual" for `runNow`. */
  trigger: "schedule" | "manual"
  scheduledFor: string
  status: "pending" | "succeeded" | "failed"
  attempts: number
  lastStatus: number | null
  lastError: string | null
  nextAttemptAt: string | null
  createdAt: string
  finishedAt: string | null
}

export interface CreateScheduleOptions {
  name: string
  cron: string
  /** Defaults to "UTC". */
  timezone?: string
  /** Where to POST each run. Must be https:// and publicly reachable. */
  url: string
  body?: Record<string, unknown> | null
}

export interface UpdateScheduleOptions {
  name?: string
  cron?: string
  timezone?: string
  url?: string
  /** null clears it. */
  body?: Record<string, unknown> | null
  enabled?: boolean
}

/** The body Interlude POSTs to a schedule's URL. Check it with
 * `verifyWebhook<SchedulePayload>`: it is signed the same way. */
export interface SchedulePayload {
  /** The run's ID. A retry carries the same ID: use it to skip repeats. */
  id: string
  type: "schedule"
  schedule_id: string
  /** The schedule's name. */
  schedule: string
  trigger: "schedule" | "manual"
  /** The tick this run is for, in UTC. */
  scheduled_for: string
  body: Record<string, unknown> | null
  created_at: string
}

interface ScheduleBody {
  id: string
  name: string
  cron: string
  timezone: string
  url: string
  body: Record<string, unknown> | null
  enabled: boolean
  next_run_at: string | null
  created_at: string
  updated_at: string
  secret?: string
}

interface RunBody {
  id: string
  trigger: ScheduleRun["trigger"]
  scheduled_for: string
  status: ScheduleRun["status"]
  attempts: number
  last_status: number | null
  last_error: string | null
  next_attempt_at: string | null
  created_at: string
  finished_at: string | null
}

function toSchedule(b: ScheduleBody): Schedule {
  return {
    id: b.id, name: b.name, cron: b.cron, timezone: b.timezone, url: b.url, body: b.body, enabled: b.enabled,
    nextRunAt: b.next_run_at, createdAt: b.created_at, updatedAt: b.updated_at,
  }
}

function toRun(r: RunBody): ScheduleRun {
  return {
    id: r.id, trigger: r.trigger, scheduledFor: r.scheduled_for, status: r.status, attempts: r.attempts,
    lastStatus: r.last_status, lastError: r.last_error, nextAttemptAt: r.next_attempt_at, createdAt: r.created_at,
    finishedAt: r.finished_at,
  }
}

/**
 * A project's scheduled jobs: on each tick of a cron expression, in your
 * timezone, Interlude POSTs a signed request to your URL, and retries twice
 * over a few minutes until it answers 2xx. Managing them needs the project
 * owner's account session (`interlude.account.signIn`); an API key cannot.
 */
export class SchedulesClient {
  readonly #baseUrl: string
  readonly #projectId: string
  readonly #account: TokenSource

  constructor(baseUrl: string, projectId: string, account: TokenSource) {
    this.#baseUrl = baseUrl
    this.#projectId = projectId
    this.#account = account
  }

  /**
   * Adds a schedule and returns it with its signing secret, shown only now.
   *
   * ```ts
   * const job = await interlude.schedules.create({
   *   name: "nightly cleanup", cron: "0 2 * * *", timezone: "Africa/Lagos",
   *   url: "https://example.com/jobs/cleanup",
   * })
   * saveSecret(job.secret)
   * ```
   */
  async create(options: CreateScheduleOptions): Promise<ScheduleWithSecret> {
    const body = await this.#request<ScheduleBody>("", "POST", options)
    return { ...toSchedule(body), secret: body.secret ?? "" }
  }

  async list(): Promise<Schedule[]> {
    return (await this.#request<ScheduleBody[]>("", "GET")).map(toSchedule)
  }

  async get(id: string): Promise<Schedule> {
    return toSchedule(await this.#request<ScheduleBody>(`/${segment(id)}`, "GET"))
  }

  /** Changes a schedule, or turns it off and on. */
  async update(id: string, options: UpdateScheduleOptions): Promise<Schedule> {
    return toSchedule(await this.#request<ScheduleBody>(`/${segment(id)}`, "PATCH", options))
  }

  /** Replaces the signing secret. The old one stops working at once. */
  async rotateSecret(id: string): Promise<ScheduleWithSecret> {
    const body = await this.#request<ScheduleBody>(`/${segment(id)}/rotate-secret`, "POST")
    return { ...toSchedule(body), secret: body.secret ?? "" }
  }

  /** Deletes a schedule. Runs not yet sent are dropped. */
  async delete(id: string): Promise<void> {
    await this.#request<void>(`/${segment(id)}`, "DELETE")
  }

  /** Sends a run within seconds, whether or not the schedule is on. */
  async runNow(id: string): Promise<ScheduleRun> {
    return toRun(await this.#request<RunBody>(`/${segment(id)}/run`, "POST"))
  }

  /** The schedule's most recent runs, newest first (at most 100). */
  async runs(id: string, options: { limit?: number } = {}): Promise<ScheduleRun[]> {
    const qs = options.limit ? `?limit=${options.limit}` : ""
    return (await this.#request<RunBody[]>(`/${segment(id)}/runs${qs}`, "GET")).map(toRun)
  }

  async #request<T>(path: string, method: string, body?: unknown): Promise<T> {
    const token = await this.#account.getAccessToken()
    if (!token) {
      throw new InterludeError(
        "managing schedules needs the project owner's account session — call interlude.account.signIn first",
        "account_session_required",
        0
      )
    }
    const credentials: Credentials = { token, issuer: this.#account }
    return (await requestAs<T>(credentials, this.#baseUrl, `/projects/${segment(this.#projectId)}/schedules${path}`, { method, body })).data
  }
}
