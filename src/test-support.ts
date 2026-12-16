import { vi } from "vitest"

/**
 * Shared fetch mocking for SDK tests.
 *
 * HTTP is stubbed at the SDK's own boundary — the global fetch — rather than
 * against a running Go server, so these tests describe the contract the SDK
 * believes in and fail loudly if the SDK stops honouring it. The contract
 * itself is verified separately, by end-to-end tests against a running API.
 */
export function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  })
}

/** A 204, which the SDK must not try to parse as JSON. */
export function noContent(): Response {
  return new Response(null, { status: 204 })
}

export interface MockRequest {
  path: string
  method: string
  headers: Record<string, string>
  body: unknown
}

/**
 * Routes mocked fetch by pathname. Returns the list of requests seen, so a
 * test can assert on what went out as well as what came back.
 */
export function mockRoutes(handlers: Record<string, (req: MockRequest) => Response>): MockRequest[] {
  const seen: MockRequest[] = []
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const parsed = new URL(url)
      const req: MockRequest = {
        path: parsed.pathname,
        method: init?.method ?? "GET",
        headers: (init?.headers ?? {}) as Record<string, string>,
        body: init?.body ? JSON.parse(init.body as string) : undefined,
      }
      seen.push(req)
      const handler = handlers[parsed.pathname]
      if (!handler) throw new Error(`no mock handler registered for ${parsed.pathname}`)
      return handler(req)
    })
  )
  return seen
}

/** The end-user shape the API actually returns. */
export function endUserBody(overrides: Record<string, unknown> = {}) {
  return {
    id: "eu-1",
    project_id: "proj-1",
    email: "user@example.com",
    display_name: "Ada",
    avatar_url: null,
    email_verified: false,
    last_sign_in_at: null,
    created_at: "2026-08-29T00:00:00Z",
    ...overrides,
  }
}

/** A full auth response — register, login, exchange and refresh all return it. */
export function authBody(overrides: Record<string, unknown> = {}) {
  return {
    access_token: "at-1",
    refresh_token: "rt-1",
    expires_in: 900,
    user: endUserBody(),
    ...overrides,
  }
}
