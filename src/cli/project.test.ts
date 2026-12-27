import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { jsonResponse, mockRoutes, noContent, type MockRequest } from "../test-support"
import { csvHeader, csvRows, generateTypes, tsType, typeName } from "./codegen"
import { findLink, resolveProject, writeLink } from "./link"
import { main } from "./main"

const API = "https://api.useinterlude.com"
const P1 = "09bbf098-631d-4a4e-a9fa-aa2575f27bea"

let dir: string
let config: string

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "interlude-proj-"))
  config = join(dir, "config")
})

afterEach(async () => {
  vi.unstubAllGlobals()
  await rm(dir, { recursive: true, force: true })
})

/** A terminal that already ran `login`: a fresh session in the credentials file. */
async function signIn() {
  await mkdir(config, { recursive: true })
  await writeFile(join(config, "credentials.json"), JSON.stringify({
    [API]: { "interlude.access_token": "at1", "interlude.refresh_token": "rt1", "interlude.access_token_expires_at": String(Date.now() + 600_000) },
  }))
}

const projectsBody = [
  { id: P1, name: "Acme Store", slug: "acme-store", region: "eu", created_at: "2026-12-01T00:00:00Z" },
  { id: "p-2", name: "Acme Analytics", slug: "acme-analytics", region: "eu", created_at: "2026-12-02T00:00:00Z" },
]

const columnsBody = [
  { name: "id", type: "uuid", nullable: false, default: "gen_random_uuid()", unique: false, primary_key: true },
  { name: "total", type: "numeric", nullable: true, default: null, unique: false, primary_key: false },
  { name: "note", type: "text", nullable: true, default: null, unique: false, primary_key: false },
]

function run(argv: string[], env: Record<string, string> = {}) {
  const lines: string[] = []
  let stdout = ""
  return main(argv, (l) => lines.push(l), { env: { INTERLUDE_CONFIG_DIR: config, ...env }, cwd: dir, stdout: (c) => void (stdout += c), choose: undefined })
    .then((code) => ({ code, lines, stdout }))
}

describe("codegen", () => {
  it("maps each column type to what a row actually holds", () => {
    expect(tsType("bigint")).toBe("number")
    expect(tsType("numeric")).toBe("number")
    expect(tsType("timestamp with time zone")).toBe("string")
    expect(tsType("date")).toBe("string")
    expect(tsType("character varying")).toBe("string")
    expect(tsType("jsonb")).toBe("Json")
    expect(tsType("ARRAY")).toBe("Json[]")
    expect(tsType("tsvector")).toBe("unknown")
  })

  it("names types after tables", () => {
    expect(typeName("orders")).toBe("Orders")
    expect(typeName("order_items")).toBe("OrderItems")
    expect(typeName("2024_sales")).toBe("T2024Sales")
  })

  it("writes one interface per table and a Tables map", () => {
    const text = generateTypes([
      { name: "order_items", columns: [{ name: "id", type: "uuid", nullable: false, default: null, unique: false, primaryKey: true }] },
      { name: "orders", columns: [
        { name: "total", type: "numeric", nullable: true, default: null, unique: false, primaryKey: false },
        { name: "ship-to", type: "jsonb", nullable: false, default: null, unique: false, primaryKey: false },
      ] },
    ], "Interlude project Acme")
    expect(text).toContain("export interface OrderItems {\n  id: string\n}")
    expect(text).toContain("export interface Orders {\n  total: number | null\n  \"ship-to\": Json\n}")
    expect(text).toContain("export interface Tables {\n  order_items: OrderItems\n  orders: Orders\n}")
    expect(text.indexOf("OrderItems {")).toBeLessThan(text.indexOf("Orders {"))
  })

  it("quotes CSV cells that need it and writes JSON as JSON", () => {
    expect(csvHeader(["id", "a,b"])).toBe('id,"a,b"')
    expect(csvRows(["a", "b", "c"], [{ a: 'say "hi"', b: { x: 1 }, c: null }])).toEqual(['"say ""hi""","{""x"":1}",'])
  })
})

describe("link", () => {
  it("finds the link from a folder below it, and flag and env win over it", async () => {
    await writeLink(dir, { projectId: P1, name: "Acme Store" })
    const deep = join(dir, "src", "lib")
    await mkdir(deep, { recursive: true })
    expect((await findLink(deep))?.link).toEqual({ projectId: P1, name: "Acme Store" })
    expect(await resolveProject(undefined, {}, deep)).toMatchObject({ projectId: P1, source: "link" })
    expect(await resolveProject(undefined, { INTERLUDE_PROJECT_ID: "env-p" }, deep)).toMatchObject({ projectId: "env-p", source: "env" })
    expect(await resolveProject("flag-p", { INTERLUDE_PROJECT_ID: "env-p" }, deep)).toMatchObject({ projectId: "flag-p", source: "flag" })
  })

  it("links a project by name, slug or id, and unlinks it", async () => {
    await signIn()
    mockRoutes({ "/auth/me": () => jsonResponse(200, { data: { account_id: "acc-1", email: "maya@example.com" } }), "/projects": () => jsonResponse(200, { data: projectsBody }) })

    let r = await run(["link", "acme-store"])
    expect(r.code).toBe(0)
    expect(JSON.parse(await readFile(join(dir, ".interlude", "project.json"), "utf8"))).toEqual({ projectId: P1, name: "Acme Store" })
    expect(r.lines[0]).toBe(`Linked Acme Store (${P1}).`)

    r = await run(["link", "Acme Analytics"])
    expect(JSON.parse(await readFile(join(dir, ".interlude", "project.json"), "utf8")).projectId).toBe("p-2")

    r = await run(["link", "nope"])
    expect(r.code).toBe(1)
    expect(r.lines[0]).toContain("project_not_found")

    r = await run(["link"])
    expect(r.code).toBe(2) // two projects, nothing to ask with: it lists them
    expect(r.lines.join("\n")).toContain("Acme Analytics  p-2")

    r = await run(["unlink"])
    expect(r.lines[0]).toContain("Unlinked Acme Analytics")
    expect(await findLink(dir)).toBeNull()
  })

  it("says how to choose a project when there is none", async () => {
    await signIn()
    mockRoutes({ "/auth/me": () => jsonResponse(200, { data: { account_id: "acc-1" } }) })
    const r = await run(["tables"])
    expect(r.code).toBe(1)
    expect(r.lines[0]).toContain("no_project")
    expect(r.lines[0]).toContain("npx interlude-sdk link")
  })
})

describe("tables, rows export and types", () => {
  const rowsPages: Record<string, unknown>[][] = [
    Array.from({ length: 1000 }, (_, i) => ({ id: `r${String(i).padStart(4, "0")}`, total: i, note: i === 0 ? 'a "quoted", note' : null })),
    [{ id: "r1000", total: 1000, note: null }],
  ]

  function routes(seen?: { rows: MockRequest[] }) {
    return {
      "/auth/me": () => jsonResponse(200, { data: { account_id: "acc-1" } }),
      [`/projects/${P1}/tables`]: () => jsonResponse(200, { data: [{ name: "orders", row_estimate: 1001 }, { name: "order_items" }] }),
      [`/projects/${P1}/tables/orders/columns`]: () => jsonResponse(200, { data: columnsBody }),
      [`/projects/${P1}/tables/order_items/columns`]: () => jsonResponse(200, { data: columnsBody.slice(0, 1) }),
      [`/projects/${P1}/tables/orders/rows`]: (req: MockRequest) => {
        seen?.rows.push(req)
        const page = seen ? seen.rows.length - 1 : 0
        return jsonResponse(200, { data: rowsPages[page] ?? [], meta: { has_more: page === 0 } })
      },
    }
  }

  it("lists tables and one table's columns, with the linked project", async () => {
    await signIn()
    await writeLink(dir, { projectId: P1 })
    mockRoutes(routes())
    let r = await run(["tables"])
    expect(r.stdout).toBe("orders       ~1001 rows\norder_items\n")
    r = await run(["tables", "orders"])
    expect(r.stdout.split("\n")[0]).toBe("id     uuid     primary key, default gen_random_uuid()")
  })

  it("exports every page of rows, ordered by id, as JSON and CSV", async () => {
    await signIn()
    let seen = { rows: [] as MockRequest[] }
    mockRoutes(routes(seen))
    let r = await run(["rows", "export", "orders", "--project", P1])
    expect(r.code).toBe(0)
    const rows = JSON.parse(r.stdout)
    expect(rows).toHaveLength(1001)
    expect(rows[1000]).toEqual({ id: "r1000", total: 1000, note: null })
    expect(r.lines[0]).toBe("Exported 1001 rows from orders.")
    expect(seen.rows.map((q) => q.path)).toHaveLength(2)

    seen = { rows: [] }
    mockRoutes(routes(seen))
    const out = join(dir, "orders.csv")
    r = await run(["rows", "export", "orders", "--project", P1, "--format", "csv", "--out", out])
    const csv = (await readFile(out, "utf8")).split("\n")
    expect(csv[0]).toBe("id,total,note")
    expect(csv[1]).toBe('r0000,0,"a ""quoted"", note"')
    expect(csv).toHaveLength(1003) // header, 1001 rows, trailing newline
    expect(r.lines[0]).toBe(`Exported 1001 rows from orders to ${out}.`)
  })

  it("asks for rows in id order, a page at a time", async () => {
    await signIn()
    const urls: string[] = []
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      urls.push(url)
      const path = new URL(url).pathname
      if (path.endsWith("/columns")) return jsonResponse(200, { data: columnsBody })
      return jsonResponse(200, { data: [], meta: { has_more: false } })
    }))
    await run(["rows", "export", "orders", "--project", P1, "--format", "ndjson"])
    const rowsUrl = new URL(urls.find((u) => u.includes("/rows"))!)
    expect(Object.fromEntries(rowsUrl.searchParams)).toEqual({ limit: "1000", offset: "0", order_by: "id", order: "ASC" })
  })

  it("writes TypeScript types for every table", async () => {
    await signIn()
    await writeLink(dir, { projectId: P1, name: "Acme Store" })
    mockRoutes(routes())
    const r = await run(["types"])
    expect(r.stdout).toContain(`// Interlude project Acme Store (${P1})`)
    expect(r.stdout).toContain("export interface Orders {\n  id: string\n  total: number | null\n  note: string | null\n}")
    expect(r.stdout).toContain("export interface OrderItems {")
  })

  it("uses a secret key instead of a login when one is set", async () => {
    const seen = mockRoutes(routes())
    const r = await run(["tables", "--project", P1], { INTERLUDE_API_KEY: "il_sk_v1_test" })
    expect(r.code).toBe(0)
    expect(seen.find((q) => q.path.endsWith("/tables"))!.headers["X-API-Key"]).toBe("il_sk_v1_test")
  })
})

describe("keys", () => {
  const keyBody = { id: "k-1", display_id: "il_sk_v1_ab12", name: "ci", role: "ADMIN", created_at: "2026-12-27T00:00:00Z", updated_at: "2026-12-27T00:00:00Z", last_used_at: null }

  it("creates a key and prints only the secret on stdout", async () => {
    await signIn()
    const seen = mockRoutes({
      "/auth/me": () => jsonResponse(200, { data: { account_id: "acc-1" } }),
      [`/projects/${P1}/api-keys`]: (req) => req.method === "POST"
        ? jsonResponse(201, { data: { id: "k-1", name: "ci", role: "ADMIN", key: "il_sk_v1_secret", created_at: "2026-12-27T00:00:00Z" } })
        : jsonResponse(200, { data: [keyBody, { ...keyBody, id: "k-2", name: "old", revoked_at: "2026-12-20T00:00:00Z" }] }),
      [`/projects/${P1}/api-keys/k-1`]: () => noContent(),
      [`/projects/${P1}/api-keys/k-1/rotate`]: () => jsonResponse(200, { data: { id: "k-1", name: "ci", role: "ADMIN", key: "il_sk_v1_new", created_at: "2026-12-27T00:00:00Z" } }),
    })

    let r = await run(["keys", "create", "--name", "ci", "--role", "admin", "--project", P1])
    expect(r.code).toBe(0)
    expect(r.stdout).toBe("il_sk_v1_secret\n")
    expect(r.lines[0]).toContain("shown only once")
    expect(seen.find((q) => q.method === "POST")!.body).toEqual({ name: "ci", role: "ADMIN" })
    expect(seen.find((q) => q.method === "POST")!.headers.Authorization).toBe("Bearer at1")

    r = await run(["keys", "--project", P1])
    expect(r.stdout).toBe("k-1  ci  ADMIN      il_sk_v1_ab12  never used\n") // revoked hidden
    r = await run(["keys", "list", "--all", "--project", P1])
    expect(r.stdout.split("\n")).toHaveLength(3)

    r = await run(["keys", "rotate", "k-1", "--project", P1])
    expect(r.stdout).toBe("il_sk_v1_new\n")
    r = await run(["keys", "revoke", "k-1", "--project", P1])
    expect(r.code).toBe(0)
    expect(seen.some((q) => q.method === "DELETE" && q.path.endsWith("/api-keys/k-1"))).toBe(true)
  })

  it("refuses to make a key without a name and role", async () => {
    await signIn()
    mockRoutes({ "/auth/me": () => jsonResponse(200, { data: { account_id: "acc-1" } }) })
    const r = await run(["keys", "create", "--name", "ci", "--project", P1])
    expect(r.code).toBe(1)
    expect(r.lines[0]).toContain("missing_option")
  })

  it("needs a login, not a secret key", async () => {
    mockRoutes({})
    const r = await run(["keys", "--project", P1], { INTERLUDE_API_KEY: "il_sk_v1_test" })
    expect(r.code).toBe(1)
    expect(r.lines[0]).toContain("npx interlude-sdk login")
  })
})
