import { afterEach, describe, expect, it, vi } from "vitest"
import type { TokenSource } from "./auth"
import { TableClient } from "./table"

const BASE_URL = "https://api.example.com"
const fakeAuth: TokenSource = { getAccessToken: async () => "the-token" }

function jsonResponse(status: number, body: unknown) {
  // A 204 response can't have a body at all (Fetch spec) — the Response
  // constructor throws if you try, so this mirrors what a real 204
  // actually looks like rather than JSON.stringify(null)-ing a body onto it.
  const responseBody = status === 204 ? null : JSON.stringify(body)
  return new Response(responseBody, { status, headers: { "Content-Type": "application/json" } })
}

function mockFetch(body: unknown, status = 200) {
  const fn = vi.fn().mockResolvedValue(jsonResponse(status, body))
  vi.stubGlobal("fetch", fn)
  return fn
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe("TableClient", () => {
  it("list() hits GET /projects/{id}/tables/{name}/rows with the token and api key attached", async () => {
    const fetchMock = mockFetch({ data: [{ id: "r1" }] })
    const table = new TableClient(BASE_URL, "proj-1", "the-api-key", fakeAuth, "todos")

    const rows = await table.list()

    expect(rows).toEqual([{ id: "r1" }])
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(url).toBe(`${BASE_URL}/projects/proj-1/tables/todos/rows`)
    expect((init.headers as Record<string, string>).Authorization).toBe("Bearer the-token")
    expect((init.headers as Record<string, string>)["X-API-Key"]).toBe("the-api-key")
  })

  it("list() encodes pagination/order options as query params", async () => {
    const fetchMock = mockFetch({ data: [] })
    const table = new TableClient(BASE_URL, "proj-1", undefined, fakeAuth, "todos")

    await table.list({ limit: 10, offset: 20, orderBy: "created_at", order: "DESC" })

    const [url] = fetchMock.mock.calls[0] as [string]
    const parsed = new URL(url)
    expect(parsed.searchParams.get("limit")).toBe("10")
    expect(parsed.searchParams.get("offset")).toBe("20")
    expect(parsed.searchParams.get("order_by")).toBe("created_at")
    expect(parsed.searchParams.get("order")).toBe("DESC")
  })

  it("list() sends each filter as a repeated filter=column.op.value param", async () => {
    const fetchMock = mockFetch({ data: [], meta: { has_more: false } })
    const table = new TableClient(BASE_URL, "proj-1", undefined, fakeAuth, "todos")

    const rows = await table.list({
      filters: [
        { column: "done", op: "eq", value: false },
        { column: "title", op: "contains", value: "milk.2%" },
        { column: "due", op: "is", value: "not_null" },
      ],
    })

    expect(rows).toEqual([])
    const [url] = fetchMock.mock.calls[0] as [string]
    expect(new URL(url).searchParams.getAll("filter")).toEqual([
      "done.eq.false",
      "title.contains.milk.2%",
      "due.is.not_null",
    ])
  })

  it("summarize() sends measure, column, group_by and filters", async () => {
    const fetchMock = mockFetch({ data: { groups: [{ key: "paid", value: 12 }], truncated: false } })
    const table = new TableClient(BASE_URL, "proj-1", undefined, fakeAuth, "orders")

    const summary = await table.summarize({
      measure: "sum", column: "total", groupBy: "status",
      filters: [{ column: "total", op: "gte", value: 100 }],
    })

    expect(summary.groups).toEqual([{ key: "paid", value: 12 }])
    const url = new URL((fetchMock.mock.calls[0] as [string])[0])
    expect(url.pathname).toBe("/projects/proj-1/tables/orders/rows/summary")
    expect(url.searchParams.get("measure")).toBe("sum")
    expect(url.searchParams.get("column")).toBe("total")
    expect(url.searchParams.get("group_by")).toBe("status")
    expect(url.searchParams.getAll("filter")).toEqual(["total.gte.100"])
  })

  it("updateMatching() and deleteMatching() send the filters and the expected count", async () => {
    const fetchMock = mockFetch({ data: { affected: 3 } })
    const table = new TableClient(BASE_URL, "proj-1", undefined, fakeAuth, "orders")

    await table.updateMatching({ status: "shipped" }, { filters: [{ column: "status", op: "eq", value: "paid" }], expected: 3 })
    await table.deleteMatching({ filters: [{ column: "status", op: "eq", value: "void" }], expected: 3 })

    const [updateUrl, updateInit] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(updateInit.method).toBe("PATCH")
    expect(new URL(updateUrl).searchParams.get("expected")).toBe("3")
    expect(new URL(updateUrl).searchParams.getAll("filter")).toEqual(["status.eq.paid"])
    expect(JSON.parse(String(updateInit.body))).toEqual({ status: "shipped" })
    const [deleteUrl, deleteInit] = fetchMock.mock.calls[1] as [string, RequestInit]
    expect(deleteInit.method).toBe("DELETE")
    expect(new URL(deleteUrl).searchParams.getAll("filter")).toEqual(["status.eq.void"])
  })

  it("insert() POSTs the row data as the JSON body", async () => {
    const fetchMock = mockFetch({ data: { id: "r1", title: "Buy milk" } }, 201)
    const table = new TableClient(BASE_URL, "proj-1", undefined, fakeAuth, "todos")

    const row = await table.insert({ title: "Buy milk" })

    expect(row).toEqual({ id: "r1", title: "Buy milk" })
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(init.method).toBe("POST")
    expect(init.body).toBe(JSON.stringify({ title: "Buy milk" }))
  })

  it("update() sends a PATCH to /rows/{id}", async () => {
    const fetchMock = mockFetch({ data: { id: "r1", done: true } })
    const table = new TableClient(BASE_URL, "proj-1", undefined, fakeAuth, "todos")

    await table.update("r1", { done: true })

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(url).toBe(`${BASE_URL}/projects/proj-1/tables/todos/rows/r1`)
    expect(init.method).toBe("PATCH")
  })

  it("delete() sends a DELETE to /rows/{id}", async () => {
    const fetchMock = mockFetch(null, 204)
    const table = new TableClient(BASE_URL, "proj-1", undefined, fakeAuth, "todos")

    await table.delete("r1")

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(url).toBe(`${BASE_URL}/projects/proj-1/tables/todos/rows/r1`)
    expect(init.method).toBe("DELETE")
  })
})

describe("create()", () => {
  function routes(answers: Record<string, () => Response>) {
    const seen: { path: string; body: Record<string, unknown> }[] = []
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init: RequestInit) => {
        const path = new URL(url).pathname
        const body = JSON.parse(init.body as string) as Record<string, unknown>
        seen.push({ path, body })
        const key = path.endsWith("/columns") ? `${path}:${String(body.name)}` : path
        return (answers[key] ?? (() => jsonResponse(201, { data: {} })))()
      })
    )
    return seen
  }
  const conflict = (code: string) => () => jsonResponse(409, { error: { code, message: "exists" } })
  const COLUMNS = "/projects/proj-1/tables/events/columns"

  it("creates the table, then each column, with the API key", async () => {
    const seen = routes({})
    const table = new TableClient(BASE_URL, "proj-1", "the-api-key", fakeAuth, "events")

    const result = await table.create({
      title: { type: "text", nullable: false },
      capacity: { type: "integer", default: 0 },
      venue: "text",
    })

    expect(result).toEqual({ added: ["title", "capacity", "venue"] })
    expect(seen.map((r) => r.path)).toEqual(["/projects/proj-1/tables", COLUMNS, COLUMNS, COLUMNS])
    expect(seen[0]!.body).toEqual({ name: "events" })
    expect(seen[1]!.body).toEqual({ name: "title", type: "text", nullable: false })
    expect(seen[2]!.body).toEqual({ name: "capacity", type: "integer", default: "0" })
    expect(seen[3]!.body).toEqual({ name: "venue", type: "text" })
  })

  it("leaves what exists alone, so it can run again", async () => {
    routes({
      "/projects/proj-1/tables": conflict("table_already_exists"),
      [`${COLUMNS}:title`]: conflict("column_already_exists"),
    })
    const table = new TableClient(BASE_URL, "proj-1", "the-api-key", fakeAuth, "events")

    expect(await table.create({ title: "text", venue: "text" })).toEqual({ added: ["venue"] })
  })

  it("surfaces any other failure", async () => {
    routes({ [`${COLUMNS}:bad`]: () => jsonResponse(400, { error: { code: "column_type_unsupported", message: "no" } }) })
    const table = new TableClient(BASE_URL, "proj-1", "the-api-key", fakeAuth, "events")

    await expect(table.create({ bad: "text" })).rejects.toMatchObject({ code: "column_type_unsupported" })
  })
})

describe("setAccess()", () => {
  it("puts all four rules and the owner column", async () => {
    const fetchMock = mockFetch({ data: {} })
    const table = new TableClient(BASE_URL, "proj-1", undefined, fakeAuth, "todos")

    await table.setAccess({ ownerColumn: "owner_id", select: "owner", insert: "owner", update: "owner", delete: "none" })

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(url).toBe(`${BASE_URL}/projects/proj-1/tables/todos/access`)
    expect(init.method).toBe("PUT")
    expect((init.headers as Record<string, string>).Authorization).toBe("Bearer the-token")
    expect(JSON.parse(init.body as string)).toEqual({
      owner_column: "owner_id", manager_column: "", org_column: "", select: "owner", insert: "owner", update: "owner", delete: "none",
    })
  })

  it("sends the manager column for owner_or_manager rules", async () => {
    const fetchMock = mockFetch({ data: {} })
    const table = new TableClient(BASE_URL, "proj-1", undefined, fakeAuth, "claims")

    await table.setAccess({
      ownerColumn: "claimer_id", managerColumn: "list_owner",
      select: "owner_or_manager", insert: "owner", update: "none", delete: "owner_or_manager",
    })

    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(JSON.parse(init.body as string)).toEqual({
      owner_column: "claimer_id", manager_column: "list_owner", org_column: "",
      select: "owner_or_manager", insert: "owner", update: "none", delete: "owner_or_manager",
    })
  })

  it("sends the org column for org rules", async () => {
    const fetchMock = mockFetch({ data: {} })
    const table = new TableClient(BASE_URL, "proj-1", undefined, fakeAuth, "docs")

    await table.setAccess({ orgColumn: "org_id", select: "org", insert: "org", update: "org_admin", delete: "org_admin" })

    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(JSON.parse(init.body as string)).toEqual({
      owner_column: "", manager_column: "", org_column: "org_id",
      select: "org", insert: "org", update: "org_admin", delete: "org_admin",
    })
  })
})
