import type { TokenSource } from "./auth"
import { InterludeError } from "./errors"
import { requestAs, segment, type Credentials } from "./http"
import type { ChangeEvent } from "./realtime"
import type { Row } from "./types"

export interface Webhook {
  id: string
  table: string
  events: ChangeEvent[]
  url: string
  enabled: boolean
  createdAt: string
  updatedAt: string
}

/** A webhook with its signing secret. The secret is returned only by
 * `create` and `rotateSecret`: store it then. */
export interface WebhookWithSecret extends Webhook {
  secret: string
}

export interface WebhookDelivery {
  id: string
  event: ChangeEvent
  status: "pending" | "delivered" | "failed"
  attempts: number
  lastStatus: number | null
  lastError: string | null
  nextAttemptAt: string | null
  createdAt: string
  deliveredAt: string | null
}

export interface CreateWebhookOptions {
  table: string
  events: ChangeEvent[]
  /** Where to POST each change. Must be https:// and publicly reachable. */
  url: string
}

export interface UpdateWebhookOptions {
  events?: ChangeEvent[]
  url?: string
  enabled?: boolean
}

/** The body Interlude POSTs to a webhook's URL. */
export interface WebhookPayload {
  /** The delivery's ID. A retry carries the same ID: use it to skip repeats. */
  id: string
  webhook_id: string
  type: ChangeEvent
  table: string
  /** The row after an insert or update. Null for a delete. */
  record: Row | null
  /** The row before an update or delete. Null for an insert. */
  old_record: Row | null
  /** True when the row was too large to send: only `id` is included. */
  truncated?: boolean
  created_at: string
}

interface WebhookBody {
  id: string
  table: string
  events: ChangeEvent[]
  url: string
  enabled: boolean
  created_at: string
  updated_at: string
  secret?: string
}

interface DeliveryBody {
  id: string
  event: ChangeEvent
  status: WebhookDelivery["status"]
  attempts: number
  last_status: number | null
  last_error: string | null
  next_attempt_at: string | null
  created_at: string
  delivered_at: string | null
}

function toWebhook(b: WebhookBody): Webhook {
  return { id: b.id, table: b.table, events: b.events, url: b.url, enabled: b.enabled, createdAt: b.created_at, updatedAt: b.updated_at }
}

/**
 * A project's webhooks: Interlude POSTs each insert, update or delete on a
 * table to your URL, signed, and retries for about a day until your server
 * answers 2xx. Managing them needs the project owner's account session
 * (`interlude.account.signIn`); an API key cannot.
 */
export class WebhooksClient {
  readonly #baseUrl: string
  readonly #projectId: string
  readonly #account: TokenSource

  constructor(baseUrl: string, projectId: string, account: TokenSource) {
    this.#baseUrl = baseUrl
    this.#projectId = projectId
    this.#account = account
  }

  /**
   * Adds a webhook and returns it with its signing secret, which is shown
   * only now. Keep it on your server and check each request with
   * `verifyWebhook`.
   *
   * ```ts
   * const hook = await interlude.webhooks.create({
   *   table: "orders", events: ["insert"], url: "https://example.com/hooks/interlude",
   * })
   * saveSecret(hook.secret)
   * ```
   */
  async create(options: CreateWebhookOptions): Promise<WebhookWithSecret> {
    const body = await this.#request<WebhookBody>("", "POST", options)
    return { ...toWebhook(body), secret: body.secret ?? "" }
  }

  async list(): Promise<Webhook[]> {
    return (await this.#request<WebhookBody[]>("", "GET")).map(toWebhook)
  }

  async get(id: string): Promise<Webhook> {
    return toWebhook(await this.#request<WebhookBody>(`/${segment(id)}`, "GET"))
  }

  /** Changes a webhook's events or URL, or turns it off and on. */
  async update(id: string, options: UpdateWebhookOptions): Promise<Webhook> {
    return toWebhook(await this.#request<WebhookBody>(`/${segment(id)}`, "PATCH", options))
  }

  /** Replaces the signing secret. The old one stops working at once. */
  async rotateSecret(id: string): Promise<WebhookWithSecret> {
    const body = await this.#request<WebhookBody>(`/${segment(id)}/rotate-secret`, "POST")
    return { ...toWebhook(body), secret: body.secret ?? "" }
  }

  /** Deletes a webhook. Deliveries still waiting to be sent are dropped. */
  async delete(id: string): Promise<void> {
    await this.#request<void>(`/${segment(id)}`, "DELETE")
  }

  /** The webhook's most recent deliveries, newest first (at most 100). */
  async deliveries(id: string, options: { limit?: number } = {}): Promise<WebhookDelivery[]> {
    const qs = options.limit ? `?limit=${options.limit}` : ""
    const rows = await this.#request<DeliveryBody[]>(`/${segment(id)}/deliveries${qs}`, "GET")
    return rows.map((d) => ({
      id: d.id, event: d.event, status: d.status, attempts: d.attempts, lastStatus: d.last_status,
      lastError: d.last_error, nextAttemptAt: d.next_attempt_at, createdAt: d.created_at, deliveredAt: d.delivered_at,
    }))
  }

  async #request<T>(path: string, method: string, body?: unknown): Promise<T> {
    const token = await this.#account.getAccessToken()
    if (!token) {
      throw new InterludeError(
        "managing webhooks needs the project owner's account session — call interlude.account.signIn first",
        "account_session_required",
        0
      )
    }
    const credentials: Credentials = { token, issuer: this.#account }
    return (await requestAs<T>(credentials, this.#baseUrl, `/projects/${segment(this.#projectId)}/webhooks${path}`, { method, body })).data
  }
}

export interface VerifyWebhookOptions {
  /** The request body exactly as received, before any JSON parsing. */
  body: string
  /** The Interlude-Signature header. */
  signature: string | null | undefined
  /** The webhook's signing secret (`whsec_…`). */
  secret: string
  /** How old a request may be, in seconds. Default 300. */
  toleranceSeconds?: number
}

/**
 * Checks that a webhook request came from Interlude and is recent, and returns
 * its payload. Scheduled job runs are signed the same way: check them with
 * `verifyWebhook<SchedulePayload>`. Throws `InterludeError` with code `invalid_signature` otherwise.
 * Runs wherever Web Crypto does: Node 18+, Workers, Deno, Bun.
 *
 * ```ts
 * app.post("/hooks/interlude", express.text({ type: "*\/*" }), async (req, res) => {
 *   const event = await verifyWebhook({
 *     body: req.body, signature: req.get("Interlude-Signature"), secret: process.env.INTERLUDE_WEBHOOK_SECRET!,
 *   })
 *   if (event.type === "insert") await handleNewOrder(event.record)
 *   res.sendStatus(204)
 * })
 * ```
 */
export async function verifyWebhook<T = WebhookPayload>(options: VerifyWebhookOptions): Promise<T> {
  const invalid = (why: string) => new InterludeError(`webhook signature is not valid: ${why}`, "invalid_signature", 0)
  const parts = Object.fromEntries(
    (options.signature ?? "").split(",").map((p) => {
      const i = p.indexOf("=")
      return [p.slice(0, i).trim(), p.slice(i + 1).trim()]
    })
  ) as { t?: string; v1?: string }
  if (!parts.t || !parts.v1) throw invalid("the Interlude-Signature header is missing or malformed")

  const sent = Number(parts.t)
  const tolerance = options.toleranceSeconds ?? 300
  if (!Number.isFinite(sent) || Math.abs(Date.now() / 1000 - sent) > tolerance) {
    throw invalid("the request is too old, or this machine's clock is wrong")
  }

  const enc = new TextEncoder()
  const key = await crypto.subtle.importKey("raw", enc.encode(options.secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"])
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(`${parts.t}.${options.body}`)))
  const expected = Array.from(mac, (b) => b.toString(16).padStart(2, "0")).join("")
  if (!constantTimeEqual(expected, parts.v1)) throw invalid("it does not match this secret")

  return JSON.parse(options.body) as T
}

function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i)
  return diff === 0
}
