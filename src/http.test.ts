import { afterEach, describe, expect, it, vi } from "vitest"
import { InterludeError } from "./errors"
import { request } from "./http"

function mockFetchOnce(status: number, body: unknown) {
  const fn = vi.fn().mockResolvedValue(
    new Response(body === null ? null : JSON.stringify(body), {
      status,
      headers: { "Content-Type": "application/json" },
    })
  )
  vi.stubGlobal("fetch", fn)
  return fn
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe("request", () => {
  it("unwraps the {data: ...} envelope on success", async () => {
    mockFetchOnce(200, { data: { hello: "world" } })
    const result = await request<{ hello: string }>("https://api.example.com", "/thing")
    expect(result).toEqual({ hello: "world" })
  })

  it("sends Authorization and X-API-Key headers when provided", async () => {
    const fetchMock = mockFetchOnce(200, { data: {} })
    await request("https://api.example.com", "/thing", { token: "the-jwt", apiKey: "the-key" })

    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    const headers = init.headers as Record<string, string>
    expect(headers.Authorization).toBe("Bearer the-jwt")
    expect(headers["X-API-Key"]).toBe("the-key")
  })

  it("JSON-encodes the request body", async () => {
    const fetchMock = mockFetchOnce(201, { data: {} })
    await request("https://api.example.com", "/thing", { method: "POST", body: { a: 1 } })

    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(init.body).toBe(JSON.stringify({ a: 1 }))
  })

  it("throws InterludeError with the API's code/message on failure", async () => {
    mockFetchOnce(409, { error: { code: "email_already_exists", message: "an account with this email already exists" } })

    await expect(request("https://api.example.com", "/thing")).rejects.toMatchObject({
      name: "InterludeError",
      code: "email_already_exists",
      status: 409,
      message: "an account with this email already exists",
    })
  })

  it("returns undefined for a 204 No Content response", async () => {
    mockFetchOnce(204, null)
    const result = await request("https://api.example.com", "/thing", { method: "DELETE" })
    expect(result).toBeUndefined()
  })

  it("throws a network_error InterludeError when fetch itself rejects", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockRejectedValue(new Error("connection refused"))
    )

    await expect(request("https://api.example.com", "/thing")).rejects.toBeInstanceOf(InterludeError)
    await expect(request("https://api.example.com", "/thing")).rejects.toMatchObject({ code: "network_error" })
  })
})
