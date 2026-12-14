import type { TokenSource } from "./auth"
import { InterludeError } from "./errors"
import { pickCredentials, segment, type EndUserCredentials } from "./http"
import type { Row } from "./types"

/** A row change, as `table(name).on()` delivers it. */
export type ChangeEvent = "insert" | "update" | "delete"

export interface RowChange {
  type: ChangeEvent
  table: string
  /** The row as the subscriber may read it now. Null for a delete. */
  record: Row | null
  /** For a delete, the deleted row's ID: `{ id }`. Null otherwise. */
  oldRecord: { id: string } | null
}

export interface SubscribeOptions {
  /** Called when the stream cannot continue: realtime is off for the table,
   * the table does not exist, or the caller may not use it. Network drops and
   * server restarts are not errors: the SDK reconnects by itself. */
  onError?: (error: InterludeError) => void
  /** Called each time the stream is (re)connected. Changes made while it was
   * disconnected are not replayed, so re-read what you show here. */
  onConnect?: () => void
}

export interface Subscription {
  /** Closes the stream. No callback runs after this returns. */
  unsubscribe(): void
}

interface Target {
  baseUrl: string
  projectId: string
  table: string
  apiKey?: string
  account: TokenSource
  endUser?: EndUserCredentials
}

/** Codes that mean "stop": reconnecting cannot fix them. */
const fatal = new Set([400, 403, 404, 409])
const maxBackoffMs = 30_000

/**
 * Opens a Server-Sent Events stream on a table's changes and keeps it open:
 * it reconnects after a network drop, a server restart or the server's
 * periodic close, each time with the caller's current credentials, so a
 * refreshed session carries on and a signed-out one stops hearing.
 *
 * Uses fetch with a streaming body rather than EventSource, which cannot
 * send the Authorization header.
 */
export function subscribe(
  target: Target,
  events: ChangeEvent[],
  callback: (change: RowChange) => void,
  options: SubscribeOptions = {}
): Subscription {
  const controller = new AbortController()
  let stopped = false
  const stop = () => {
    stopped = true
    controller.abort()
  }

  const fail = (err: InterludeError) => {
    if (stopped) return
    stop()
    options.onError?.(err)
  }

  void (async () => {
    let backoff = 1000
    while (!stopped) {
      const outcome = await connect(target, events, controller.signal, callback, () => {
        backoff = 1000
        options.onConnect?.()
      }).catch((err: unknown) => err)
      if (stopped) return
      if (outcome instanceof InterludeError && (fatal.has(outcome.status) || outcome.code === "realtime_unsupported")) {
        fail(outcome)
        return
      }
      // "close" from the server means reconnect now; anything else waits.
      if (outcome !== "closed") {
        await sleep(backoff, controller.signal)
        backoff = Math.min(backoff * 2, maxBackoffMs)
      }
    }
  })()

  return { unsubscribe: stop }
}

async function connect(
  target: Target,
  events: ChangeEvent[],
  signal: AbortSignal,
  callback: (change: RowChange) => void,
  connected: () => void
): Promise<"closed" | "ended"> {
  const credentials = await pickCredentials(target.apiKey, target.account, target.endUser)
  const headers: Record<string, string> = { Accept: "text/event-stream" }
  if (credentials.token) headers.Authorization = `Bearer ${credentials.token}`
  if (credentials.apiKey) headers["X-API-Key"] = credentials.apiKey
  if (credentials.publishableKey) headers["X-Publishable-Key"] = credentials.publishableKey

  const query = events.length === 3 ? "" : `?events=${events.join(",")}`
  const url = `${target.baseUrl}/projects/${segment(target.projectId)}/tables/${segment(target.table)}/changes${query}`

  let response: Response
  try {
    response = await fetch(url, { headers, signal })
  } catch {
    return "ended"
  }

  if (!response.ok) {
    const body = (await response.json().catch(() => null)) as { error?: { code: string; message: string } } | null
    const err = new InterludeError(
      body?.error?.message ?? `realtime request failed with status ${response.status}`,
      body?.error?.code ?? "unknown_error",
      response.status
    )
    // An expired token: renew it, and the next attempt carries the new one.
    if (response.status === 401 && credentials.token && credentials.issuer?.renewAccessToken) {
      const renewed = await credentials.issuer.renewAccessToken(credentials.token)
      if (renewed) return "ended"
    }
    throw err
  }
  if (!response.body) {
    throw new InterludeError(
      "this environment's fetch cannot stream responses, which realtime needs",
      "realtime_unsupported",
      0
    )
  }

  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ""
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) return "ended"
      buffer += decoder.decode(value, { stream: true })
      let boundary: number
      while ((boundary = buffer.indexOf("\n\n")) !== -1) {
        const frame = buffer.slice(0, boundary)
        buffer = buffer.slice(boundary + 2)
        const { event, data } = parseFrame(frame)
        if (event === "ready") connected()
        else if (event === "close") return "closed"
        else if ((event === "insert" || event === "update" || event === "delete") && data) {
          const parsed = JSON.parse(data) as { type: ChangeEvent; table: string; record: Row | null; old_record: { id: string } | null }
          if (!signal.aborted) {
            callback({ type: parsed.type, table: parsed.table, record: parsed.record ?? null, oldRecord: parsed.old_record ?? null })
          }
        }
      }
    }
  } catch {
    return "ended"
  } finally {
    reader.cancel().catch(() => {})
  }
}

/** One SSE frame's event name and data. Comment lines (pings) carry neither. */
export function parseFrame(frame: string): { event?: string; data?: string } {
  let event: string | undefined
  const data: string[] = []
  for (const line of frame.split("\n")) {
    if (line.startsWith("event:")) event = line.slice(6).trim()
    else if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""))
  }
  return { event, data: data.length ? data.join("\n") : undefined }
}

/** Normalises what `on()` accepts ("INSERT", "*", ...) to the events to ask for. */
export function eventsFor(event: string): ChangeEvent[] {
  const e = event.toLowerCase()
  if (e === "*") return ["insert", "update", "delete"]
  if (e === "insert" || e === "update" || e === "delete") return [e]
  throw new InterludeError(`unknown event "${event}" — use insert, update, delete or *`, "invalid_events", 0)
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    signal.addEventListener("abort", () => {
      clearTimeout(timer)
      resolve()
    }, { once: true })
  })
}
