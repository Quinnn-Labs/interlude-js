import { describe, expect, it } from "vitest"
import { InterludeError } from "../errors"
import type { Import, ImportsClient, SourceFile, SourceTable, SourceUser } from "../imports"
import { runImport, summarize } from "./run"
import type { ImportSourceReader } from "./source"
import { parseArgs } from "./cli"

/** An import as the API would return it, with a plan for the given tables. */
function anImport(over: Partial<Import> = {}): Import {
  return {
    id: "imp-1", source: "supabase", runner: "client", status: "running", step: null, errorCode: null,
    leaseUntil: null, createdAt: "", updatedAt: "", finishedAt: null, plan: null, tables: [],
    files: { copied: 0, bytes: 0 },
    report: { users: { imported: 0, alreadyImported: 0, newId: 0, withoutPassword: 0, identitiesSkipped: 0, skipped: {} }, files: { skipped: {}, unowned: 0 }, policies: [], rules: [] },
    ...over,
  }
}

const planned = {
  estimatedBytes: 0,
  warnings: [],
  tables: [
    { sourceName: "Orders", name: "orders", idRule: "derived" as const, keyColumn: "id", sourceRows: 5, columns: [] },
    { sourceName: "log", name: "log", idRule: "random" as const, keyColumn: "", sourceRows: 2, columns: [] },
  ],
}

/** A fake API that records what it is sent. */
function fakeImports(start: Import) {
  const calls: { method: string; args: unknown[] }[] = []
  let current = start
  let stallOnce = false
  const record = (method: string, ...args: unknown[]) => calls.push({ method, args })
  const client = {
    create: async () => { record("create"); return current },
    get: async (id: string) => { record("get", id); return current },
    resume: async (id: string) => { record("resume", id); current = { ...current, status: "running" }; return current },
    plan: async (id: string, tables: SourceTable[]) => { record("plan", id, tables); current = { ...current, plan: planned }; return current },
    importUsers: async (_id: string, users: SourceUser[]) => { record("importUsers", users.length); return { imported: users.length, alreadyImported: 0, skipped: {} } },
    copyRows: async (_id: string, table: string, offset: number, rows: string[]) => {
      if (stallOnce) {
        stallOnce = false
        throw new InterludeError("stalled", "import_stalled", 409)
      }
      record("copyRows", table, offset, rows)
      return { table, sourceName: table, sourceRows: null, copiedRows: offset + rows.length, nulled: {}, done: false }
    },
    finishTable: async (_id: string, table: string, n: number) => { record("finishTable", table, n); return { table, sourceName: table, sourceRows: n, copiedRows: n, nulled: {}, done: true } },
    requestFile: async (_id: string, f: SourceFile) => {
      record("requestFile", f.path)
      return f.path.startsWith("done/") ? { skipped: "already_copied" } : { objectId: "obj-" + f.path, putUrl: "https://put/" + f.path }
    },
    confirmFile: async (_id: string, objectId: string) => { record("confirmFile", objectId) },
    report: async (_id: string, r: unknown) => { record("report", r); return current },
    setHashConfig: async (_id: string, c: unknown) => { record("setHashConfig", c); return current },
    finish: async () => { record("finish"); current = { ...current, status: "succeeded" }; return current },
  }
  return { client: client as unknown as ImportsClient, calls, stall: () => { stallOnce = true } }
}

function fakeSource(rowsOf: Record<string, string[]>): ImportSourceReader & { reads: { table: string; orderBy: string | null; skip: number }[] } {
  const reads: { table: string; orderBy: string | null; skip: number }[] = []
  return {
    reads,
    describe: async () => ({ tables: [] }),
    async *users() { yield [{ id: "u1" }, { id: "u2" }] },
    async *rows(table, orderBy, skip) {
      reads.push({ table, orderBy, skip })
      const all = (rowsOf[table] ?? []).slice(skip)
      for (let i = 0; i < all.length; i += 2) yield all.slice(i, i + 2)
    },
    count: async (table) => (rowsOf[table] ?? []).length,
    report: async () => ({ policies: [], openTables: ["log"] }),
    hashConfig: async () => null,
    async *files() {
      yield { path: "done/a.png", contentType: "image/png", sizeBytes: 1, public: false }
      yield { path: "new/b.png", contentType: "image/png", sizeBytes: 3, public: true }
    },
    download: async (f) => ({ stream: new Blob(["abc"]).stream(), sizeBytes: f.sizeBytes }),
    close: async () => undefined,
  }
}

describe("runImport", () => {
  it("sends a Firebase project's hash config before its users, and its rules in the report", async () => {
    const api = fakeImports(anImport({ source: "firestore" }))
    const source = fakeSource({ Orders: [], log: [] })
    const config = { signerKey: "a2V5", saltSeparator: "Bw==", rounds: 8, memoryCost: 14 }
    source.hashConfig = async () => config
    source.report = async () => ({ firestoreRules: "service cloud.firestore {}" })
    await runImport(api.client, source, { source: "firestore", put: async () => undefined })

    const order = api.calls.map((c) => c.method)
    expect(order.indexOf("setHashConfig")).toBeGreaterThan(order.indexOf("plan"))
    expect(order.indexOf("setHashConfig")).toBeLessThan(order.indexOf("importUsers"))
    expect(api.calls.find((c) => c.method === "setHashConfig")!.args[0]).toEqual(config)
    expect(api.calls.find((c) => c.method === "report")!.args[0]).toEqual({ firestoreRules: "service cloud.firestore {}" })
    expect(order).toContain("requestFile")
  })

  it("runs every step in order and sends rows by offset", async () => {
    const api = fakeImports(anImport())
    const source = fakeSource({ Orders: ['{"id":1}', '{"id":2}', '{"id":3}'], log: [] })
    const puts: string[] = []
    const result = await runImport(api.client, source, { put: async (url) => { puts.push(url) } })

    const order = api.calls.map((c) => c.method)
    expect(order[0]).toBe("create")
    expect(order.indexOf("plan")).toBeLessThan(order.indexOf("importUsers"))
    expect(order.indexOf("importUsers")).toBeLessThan(order.indexOf("copyRows"))
    expect(order.at(-2)).toBe("report")
    expect(order.at(-1)).toBe("finish")

    const copies = api.calls.filter((c) => c.method === "copyRows").map((c) => c.args.slice(0, 2))
    expect(copies).toEqual([["orders", 0], ["orders", 2], ["log", 0]])
    expect(source.reads).toEqual([{ table: "Orders", orderBy: "id", skip: 0 }, { table: "log", orderBy: null, skip: 0 }])
    // The empty table is started anyway, then marked done with its count.
    expect(api.calls.filter((c) => c.method === "finishTable").map((c) => c.args)).toEqual([["orders", 3], ["log", 0]])

    expect(puts).toEqual(["https://put/new/b.png"])
    expect(api.calls.filter((c) => c.method === "confirmFile").map((c) => c.args[0])).toEqual(["obj-new/b.png"])
    expect(result.files).toEqual({ copied: 1, skipped: { already_copied: 1 } })
    expect(result.users.imported).toBe(2)
    const report = api.calls.find((c) => c.method === "report")!.args[0] as { openTables: string[] }
    expect(report.openTables).toEqual(["log"])
  })

  it("continues a keyed table at its checkpoint and restarts an unordered one", async () => {
    const api = fakeImports(anImport({
      status: "failed",
      plan: planned,
      tables: [
        { table: "orders", sourceName: "Orders", sourceRows: 5, copiedRows: 2, nulled: {}, done: false },
        { table: "log", sourceName: "log", sourceRows: 2, copiedRows: 1, nulled: {}, done: false },
      ],
    }))
    const source = fakeSource({ Orders: ["1", "2", "3", "4", "5"], log: ["a", "b"] })
    await runImport(api.client, source, { resume: "imp-1", skipUsers: true, skipFiles: true })

    expect(api.calls.map((c) => c.method).slice(0, 2)).toEqual(["get", "resume"])
    expect(api.calls.some((c) => c.method === "plan")).toBe(false)
    expect(source.reads).toEqual([{ table: "Orders", orderBy: "id", skip: 2 }, { table: "log", orderBy: null, skip: 0 }])
    const copies = api.calls.filter((c) => c.method === "copyRows").map((c) => c.args.slice(0, 2))
    expect(copies).toEqual([["orders", 2], ["orders", 4], ["log", 0]])
  })

  it("skips tables already done", async () => {
    const api = fakeImports(anImport({
      plan: planned,
      tables: [
        { table: "orders", sourceName: "Orders", sourceRows: 3, copiedRows: 3, nulled: {}, done: true },
        { table: "log", sourceName: "log", sourceRows: 0, copiedRows: 0, nulled: {}, done: true },
      ],
    }))
    const source = fakeSource({})
    await runImport(api.client, source, { resume: "imp-1", skipUsers: true, skipFiles: true })
    expect(source.reads).toEqual([])
  })

  it("resumes once when a step finds the import stalled", async () => {
    const api = fakeImports(anImport())
    api.stall()
    await runImport(api.client, fakeSource({ Orders: ["1"], log: [] }), { skipUsers: true, skipFiles: true })
    const methods = api.calls.map((c) => c.method)
    expect(methods).toContain("resume")
    expect(api.calls.filter((c) => c.method === "copyRows")[0]!.args.slice(0, 2)).toEqual(["orders", 0])
  })

  it("copies only tables and rows from Neon, Aiven or other Postgres", async () => {
    const api = fakeImports(anImport({ source: "postgres" }))
    const source = fakeSource({ Orders: ["1"], log: [] })
    const puts: string[] = []
    const result = await runImport(api.client, source, { source: "postgres", put: async (url) => { puts.push(url) } })
    const methods = api.calls.map((c) => c.method)
    expect(methods).not.toContain("importUsers")
    expect(methods).not.toContain("requestFile")
    expect(methods).toContain("copyRows")
    expect(puts).toEqual([])
    expect(result.users.imported).toBe(0)
  })

  it("refuses to continue a finished import", async () => {
    const api = fakeImports(anImport({ status: "succeeded" }))
    await expect(runImport(api.client, fakeSource({}), { resume: "imp-1" })).rejects.toMatchObject({ code: "import_not_running" })
  })
})

describe("summarize", () => {
  it("names what needs a person", () => {
    const lines = summarize({
      importId: "imp-1",
      users: { imported: 0, alreadyImported: 0, skipped: {} },
      files: { copied: 0, skipped: {} },
      import: anImport({
        status: "succeeded",
        tables: [{ table: "orders", sourceName: "Orders", sourceRows: 5, copiedRows: 4, nulled: { total: 1 }, done: true }],
        report: {
          users: { imported: 3, alreadyImported: 0, newId: 0, withoutPassword: 1, identitiesSkipped: 0, skipped: { no_sign_in_method: 1 } },
          files: { skipped: {}, unowned: 0 },
          policies: [{ table: "orders", policy: "team", command: "SELECT", gap: "manual" }],
          rules: [{ table: "orders", select: "owner", insert: "owner", update: "none", delete: "none", ownerColumn: "user_id" }],
        },
      }),
    })
    const text = lines.join("\n")
    expect(text).toContain("orders: 4 rows (source has 5), 1 total values left empty")
    expect(text).toContain("1 need a password reset")
    expect(text).toContain("1 skipped: no_sign_in_method")
    expect(text).toContain("orders: select owner, insert owner")
    expect(text).toContain(`"team" (SELECT) — manual`)
  })
})

describe("parseArgs", () => {
  it("reads the command, source and flags", () => {
    expect(parseArgs(["import", "supabase", "--db-url", "postgres://x", "--skip-files", "--schema=app", "--resume", "id-1"])).toEqual({
      command: "import", source: "supabase",
      flags: { "db-url": "postgres://x", "skip-files": true, schema: "app", resume: "id-1" },
    })
  })
})
