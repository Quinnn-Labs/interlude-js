import pg from "pg"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { SupabaseReader, libpqSsl, sourceError, toSourceFile, toSourceUser } from "./supabase"

describe("Supabase rows to import shapes", () => {
  it("maps an auth user and skips deleted and anonymous ones", () => {
    const user = toSourceUser({
      u: { id: "u1", email: "a@example.com", email_confirmed_at: "2024-01-01", encrypted_password: "$2a$10$x", raw_user_meta_data: { full_name: "Ada", avatar_url: "https://a" } },
      identities: [{ provider: "email", provider_id: "u1" }, { provider: "github", provider_id: null }],
    })
    expect(user).toMatchObject({ id: "u1", email: "a@example.com", emailVerified: true, displayName: "Ada", avatarUrl: "https://a", passwordHash: "$2a$10$x" })
    expect(user?.identities).toEqual([{ provider: "email", providerId: "u1" }, { provider: "github", providerId: "" }])
    expect(toSourceUser({ u: { id: "u2", deleted_at: "2024-01-01" }, identities: [] })).toBeNull()
    expect(toSourceUser({ u: { id: "u3", is_anonymous: true }, identities: [] })).toBeNull()
  })

  it("maps a storage object and skips folder placeholders", () => {
    expect(toSourceFile({ bucket: "avatars", name: "a/b.png", public: true, o: { owner_id: "u1", metadata: { size: 9, mimetype: "image/png" } } }))
      .toEqual({ path: "avatars/a/b.png", contentType: "image/png", sizeBytes: 9, public: true, owner: "u1" })
    expect(toSourceFile({ bucket: "b", name: "x", public: false, o: { metadata: { size: 3 } } })?.contentType).toBe("application/octet-stream")
    expect(toSourceFile({ bucket: "b", name: "d/.emptyFolderPlaceholder", public: false, o: { metadata: { size: 0 } } })).toBeNull()
  })

  it("turns database failures into Interlude errors without the source's text", () => {
    expect(sourceError({ code: "28P01", message: "password authentication failed for user postgres" })).toMatchObject({ code: "import_source_denied" })
    expect(sourceError({ code: "ECONNREFUSED" }).code).toBe("import_source_unreachable")
    const other = sourceError({ code: "XX000", message: "secret internals" })
    expect(other.code).toBe("import_source_failed")
    expect(other.message).not.toContain("secret internals")
  })
})

describe("libpqSsl", () => {
  it("gives sslmode its libpq meaning, as psql reads it", () => {
    expect(libpqSsl("postgres://u:p@db.example.com/db?sslmode=require")).toBe("postgres://u:p@db.example.com/db?sslmode=require&uselibpqcompat=true")
    expect(libpqSsl("postgres://u:p@host/db")).toBe("postgres://u:p@host/db")
    expect(libpqSsl("postgres://u:p@host/db?sslmode=verify-full&uselibpqcompat=false")).toBe("postgres://u:p@host/db?sslmode=verify-full&uselibpqcompat=false")
  })
})

/**
 * The reader against a real database laid out like Supabase. Skipped unless
 * SUPABASE_FIXTURE_URL names one loaded with testdata/supabase_fixture.sql.
 */
const FIXTURE = process.env.SUPABASE_FIXTURE_URL
const describeFixture = FIXTURE ? describe : describe.skip

describeFixture("SupabaseReader against the fixture", { timeout: 30_000 }, () => {
  let reader: SupabaseReader
  beforeAll(async () => {
    reader = await SupabaseReader.connect({ dbUrl: FIXTURE!, supabaseUrl: "https://ref.supabase.co", serviceRoleKey: "k" })
  })
  afterAll(async () => {
    await reader?.close()
  })

  it("describes tables, keys, references and what it cannot copy", async () => {
    const d = await reader.describe()
    const byName = Object.fromEntries(d.tables.map((t) => [t.name, t]))
    expect(Object.keys(byName).sort()).toEqual(["audit_log", "order_items", "orders", "profiles"])
    expect(byName.orders!.primaryKey).toEqual(["id"])
    expect(byName.order_items!.primaryKey).toEqual(["order_id", "sku"])
    expect(byName.orders!.columns.find((c) => c.name === "tags")!.type).toBe("text[]")
    expect(byName.orders!.columns.find((c) => c.name === "note")!.unique).toBe(true)
    expect(byName.orders!.columns.find((c) => c.name === "total")).toMatchObject({ type: "numeric(12,2)", nullable: false })
    expect(byName.orders!.foreignKeys).toEqual([{ columns: ["user_id"], refSchema: "auth", refTable: "users", refColumns: ["id"] }])
    expect(byName.orders!.notCopied).toEqual(expect.arrayContaining(["check constraint orders_total_check", "index orders_user"]))
    expect(d.openTables).toEqual(["audit_log"])
  })

  it("reads users with their identities", async () => {
    const batches: unknown[][] = []
    for await (const b of reader.users()) batches.push(b)
    const users = batches.flat() as { id: string; passwordHash?: string; identities: { provider: string }[] }[]
    expect(users.map((u) => u.id)).toEqual([
      "11111111-0000-4000-8000-000000000001", "11111111-0000-4000-8000-000000000002", "11111111-0000-4000-8000-000000000003",
    ])
    expect(users[0]!.passwordHash).toMatch(/^\$2[aby]\$10\$/)
    expect(users[1]!.identities).toEqual([{ provider: "github", providerId: "gh-777" }])
  })

  it("reads rows as exact JSON text, in key order, from an offset", async () => {
    const batches: string[][] = []
    for await (const b of reader.rows("orders", "id", 0)) batches.push(b)
    const rows = batches.flat()
    expect(rows).toHaveLength(2500)
    expect(batches.every((b) => b.length <= 1000)).toBe(true)
    expect(rows[0]).toContain('"big":9007199254740993')
    const tail: string[] = []
    for await (const b of reader.rows("orders", "id", 2498)) tail.push(...b)
    expect(tail.map((r) => JSON.parse(r).id)).toEqual([2499, 2500])
    expect(await reader.count("orders")).toBe(2500)
  })

  it("refuses an offset into an unordered table", async () => {
    const it = reader.rows("audit_log", null, 3)[Symbol.asyncIterator]()
    await expect(it.next()).rejects.toMatchObject({ code: "import_invalid_resume" })
  })

  it("reads policies and files", async () => {
    const policies = await reader.policies()
    expect(policies.find((p) => p.name === "own orders")).toMatchObject({ command: "ALL", roles: ["authenticated"], permissive: true })
    const files = []
    for await (const f of reader.files()) files.push(f)
    expect(files).toEqual([{ path: "avatars/ada/face.png", contentType: "image/png", sizeBytes: 5, public: true, owner: "11111111-0000-4000-8000-000000000001" }])
  })

  it("never writes to the source", async () => {
    const raw = new pg.Client({ connectionString: FIXTURE })
    await raw.connect()
    try {
      await raw.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY")
      await expect(raw.query("DELETE FROM public.audit_log")).rejects.toMatchObject({ code: "25006" })
    } finally {
      await raw.end()
    }
  })
})
