import { afterEach, describe, expect, it, vi } from "vitest"
import type { TokenSource } from "./auth"
import { createClient } from "./client"
import { InterludeError } from "./errors"
import { StorageClient } from "./storage"
import { TableClient } from "./table"

const BASE_URL = "https://api.example.com"
const fakeAuth: TokenSource = { getAccessToken: async () => null }

function stubFetch(status: number, body: unknown) {
  const fn = vi.fn().mockResolvedValue(
    new Response(status === 204 ? null : JSON.stringify(body), {
      status,
      headers: { "Content-Type": "application/json" },
    })
  )
  vi.stubGlobal("fetch", fn)
  return fn
}

function calledUrl(fn: ReturnType<typeof vi.fn>): string {
  return (fn.mock.calls[0] as [string])[0]
}

afterEach(() => {
  vi.unstubAllGlobals()
})

// IDs and names come from the caller. Each must stay inside its own path
// segment: unencoded, "../" or "?" would send the request, and the API key
// with it, to a different endpoint than the method names.
describe("path segments are encoded", () => {
  it("a row ID cannot climb out of the table", async () => {
    const fetchMock = stubFetch(200, { data: {} })
    await new TableClient(BASE_URL, "proj-1", "key", fakeAuth, "todos").get("../../../auth/me")

    const url = new URL(calledUrl(fetchMock))
    expect(url.pathname).toBe("/projects/proj-1/tables/todos/rows/..%2F..%2F..%2Fauth%2Fme")
  })

  it("a table name with a query character stays a table name", async () => {
    const fetchMock = stubFetch(200, { data: [] })
    await new TableClient(BASE_URL, "proj-1", "key", fakeAuth, "a?b").list({ limit: 5 })

    const url = new URL(calledUrl(fetchMock))
    expect(url.pathname).toBe("/projects/proj-1/tables/a%3Fb/rows")
    expect(url.searchParams.get("limit")).toBe("5")
  })

  it("a storage object ID cannot climb out of storage", async () => {
    const fetchMock = stubFetch(204, null)
    await new StorageClient(BASE_URL, "proj-1", "key", fakeAuth).delete("../keys")

    expect(new URL(calledUrl(fetchMock)).pathname).toBe("/projects/proj-1/storage/objects/..%2Fkeys")
  })
})

describe("error details", () => {
  it("carries the API's details, such as the real count of a row_count_mismatch", async () => {
    stubFetch(409, {
      error: { code: "row_count_mismatch", message: "expected 3 rows, matched 5", details: { expected: 3, actual: 5 } },
    })
    const table = new TableClient(BASE_URL, "proj-1", "key", fakeAuth, "todos")

    const err = await table
      .deleteMatching({ filters: [{ column: "done", op: "eq", value: true }], expected: 3 })
      .catch((e: unknown) => e)
    expect(err).toBeInstanceOf(InterludeError)
    expect((err as InterludeError).code).toBe("row_count_mismatch")
    expect((err as InterludeError).details).toEqual({ expected: 3, actual: 5 })
  })

  it("is undefined when the API sends none", async () => {
    stubFetch(404, { error: { code: "not_found", message: "row not found" } })
    const err = await new TableClient(BASE_URL, "proj-1", "key", fakeAuth, "todos").get("r1").catch((e: unknown) => e)
    expect((err as InterludeError).details).toBeUndefined()
  })
})

describe("baseUrl", () => {
  it("a trailing slash does not double the slash in request URLs", async () => {
    const fetchMock = stubFetch(200, { data: [] })
    await createClient({ projectId: "proj-1", apiKey: "key", baseUrl: "http://localhost:8080//" })
      .table("todos")
      .list()

    expect(calledUrl(fetchMock)).toBe("http://localhost:8080/projects/proj-1/tables/todos/rows")
  })
})
