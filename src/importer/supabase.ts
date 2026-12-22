/**
 * Reads a Supabase project: its Postgres schema, rows, auth users and RLS
 * policies over a direct connection, and its storage objects over the
 * Storage API with the service role key.
 *
 * Everything is read in one REPEATABLE READ, READ ONLY transaction, so the
 * whole import sees one snapshot and cannot write to the source. Rows come
 * from a cursor of row_to_json text, passed on untouched so no number is
 * rounded. Where Supabase's own tables differ between versions (auth.users,
 * auth.identities, storage.objects), rows are read through to_jsonb and the
 * fields picked here, rather than naming columns that may not exist.
 *
 * The same queries are what Interlude's server-side importer runs, so both
 * runners describe a source alike: change both together.
 */
import pg from "pg"
import { InterludeError } from "../errors"
import type { ReportInput, SourceFile, SourcePolicy, SourceTable, SourceUser } from "../imports"
import { MAX_BATCH_BYTES, MAX_BATCH_ROWS, USER_BATCH, type FileBody, type ImportSourceReader, type SourceDescription } from "./source"

/** The subset of pg.Client this reader uses, so tests can hand it any. */
export interface Queryable {
  query<R = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<{ rows: R[] }>
}

export interface SupabaseOptions {
  /** postgres://… — the project's connection string (Settings → Database). */
  dbUrl: string
  /** https://<ref>.supabase.co, for files. Files are skipped without it. */
  supabaseUrl?: string
  /** The service role key, for files. */
  serviceRoleKey?: string
  /** The schema whose tables are copied. Defaults to public. */
  schema?: string
}

/** Quotes an identifier for SQL. */
export function ident(name: string): string {
  return `"${name.replace(/"/g, '""')}"`
}

/** Reads a Supabase source over an open connection. */
export class SupabaseReader implements ImportSourceReader {
  readonly #db: Queryable
  readonly #schema: string
  readonly #storage?: { url: string; key: string }
  readonly #onClose?: () => Promise<void>
  #cursor = 0

  constructor(db: Queryable, options: { schema?: string; supabaseUrl?: string; serviceRoleKey?: string; onClose?: () => Promise<void> } = {}) {
    this.#db = db
    this.#schema = options.schema ?? "public"
    if (options.supabaseUrl && options.serviceRoleKey) {
      this.#storage = { url: options.supabaseUrl.replace(/\/+$/, ""), key: options.serviceRoleKey }
    }
    this.#onClose = options.onClose
  }

  /** Connects and opens the read-only snapshot. */
  static async connect(options: SupabaseOptions): Promise<SupabaseReader> {
    const client = new pg.Client({ connectionString: libpqSsl(options.dbUrl), application_name: "interlude-import" })
    try {
      await client.connect()
      await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY")
    } catch (err) {
      await client.end().catch(() => undefined)
      throw sourceError(err)
    }
    return new SupabaseReader(client, {
      schema: options.schema,
      supabaseUrl: options.supabaseUrl,
      serviceRoleKey: options.serviceRoleKey,
      onClose: async () => {
        await client.query("ROLLBACK").catch(() => undefined)
        await client.end()
      },
    })
  }

  /** Tables with row-level security off, as describe() found them. */
  #openTables: string[] = []

  async describe(): Promise<SourceDescription & { openTables: string[] }> {
    const tables = await this.#query<{ table: string; rls: boolean; rows: string; bytes: string }>(`
      SELECT c.relname AS table, c.relrowsecurity AS rls,
             GREATEST(c.reltuples, 0)::bigint AS rows, pg_table_size(c.oid) AS bytes
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = $1 AND c.relkind IN ('r', 'p') AND NOT c.relispartition
      ORDER BY c.relname`, [this.#schema])
    const columns = await this.#query<{ table: string; name: string; type: string; nullable: boolean }>(`
      SELECT c.relname AS table, a.attname AS name, format_type(a.atttypid, a.atttypmod) AS type,
             NOT a.attnotnull AS nullable
      FROM pg_attribute a
      JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = $1 AND c.relkind IN ('r', 'p') AND NOT c.relispartition
        AND a.attnum > 0 AND NOT a.attisdropped
      ORDER BY c.relname, a.attnum`, [this.#schema])
    const constraints = await this.#query<{
      table: string; name: string; type: string; columns: string[]; ref_schema: string | null; ref_table: string | null; ref_columns: string[]
    }>(`
      SELECT c.relname AS table, con.conname AS name, con.contype::text AS type,
             ARRAY(SELECT a.attname FROM unnest(con.conkey) WITH ORDINALITY k(n, i)
                   JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = k.n ORDER BY k.i)::text[] AS columns,
             rn.nspname AS ref_schema, rc.relname AS ref_table,
             ARRAY(SELECT a.attname FROM unnest(con.confkey) WITH ORDINALITY k(n, i)
                   JOIN pg_attribute a ON a.attrelid = con.confrelid AND a.attnum = k.n ORDER BY k.i)::text[] AS ref_columns
      FROM pg_constraint con
      JOIN pg_class c ON c.oid = con.conrelid JOIN pg_namespace n ON n.oid = c.relnamespace
      LEFT JOIN pg_class rc ON rc.oid = con.confrelid LEFT JOIN pg_namespace rn ON rn.oid = rc.relnamespace
      WHERE n.nspname = $1 AND con.contype IN ('p', 'u', 'f', 'c')
      ORDER BY c.relname, con.conname`, [this.#schema])
    const extras = await this.#query<{ table: string; what: string }>(`
      SELECT t.relname AS table, 'index ' || i.relname AS what
      FROM pg_index x
      JOIN pg_class i ON i.oid = x.indexrelid JOIN pg_class t ON t.oid = x.indrelid
      JOIN pg_namespace n ON n.oid = t.relnamespace
      WHERE n.nspname = $1 AND NOT EXISTS (SELECT 1 FROM pg_constraint con WHERE con.conindid = x.indexrelid)
      UNION ALL
      SELECT c.relname, 'trigger ' || tg.tgname
      FROM pg_trigger tg JOIN pg_class c ON c.oid = tg.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = $1 AND NOT tg.tgisinternal
      ORDER BY 1, 2`, [this.#schema])

    const byName = new Map<string, SourceTable>()
    for (const t of tables) {
      byName.set(t.table, {
        name: t.table, columns: [], primaryKey: [], foreignKeys: [], notCopied: [],
        rows: Number(t.rows), bytes: Number(t.bytes),
      })
    }
    for (const c of columns) {
      byName.get(c.table)?.columns.push({ name: c.name, type: c.type, nullable: c.nullable, unique: false })
    }
    for (const con of constraints) {
      const t = byName.get(con.table)
      if (!t) continue
      switch (con.type) {
        case "p":
          t.primaryKey = con.columns
          break
        case "u":
          if (con.columns.length === 1) {
            const col = t.columns.find((c) => c.name === con.columns[0])
            if (col) col.unique = true
          } else {
            t.notCopied.push(`unique constraint ${con.name} (${con.columns.join(", ")})`)
          }
          break
        case "f":
          t.foreignKeys.push({ columns: con.columns, refSchema: con.ref_schema ?? "", refTable: con.ref_table ?? "", refColumns: con.ref_columns })
          break
        case "c":
          t.notCopied.push(`check constraint ${con.name}`)
          break
      }
    }
    for (const e of extras) byName.get(e.table)?.notCopied.push(e.what)

    this.#openTables = tables.filter((t) => !t.rls).map((t) => t.table)
    return { tables: [...byName.values()], openTables: this.#openTables }
  }

  /** Supabase's bcrypt hashes carry their own parameters. */
  async hashConfig(): Promise<null> {
    return null
  }

  async report(): Promise<ReportInput> {
    return { policies: await this.policies(), openTables: this.#openTables }
  }

  async *users(): AsyncIterable<SourceUser[]> {
    let after = "00000000-0000-0000-0000-000000000000"
    for (;;) {
      const page = await this.#query<{ id: string; u: Record<string, unknown>; identities: { provider: string; provider_id: string | null }[] }>(`
        SELECT u.id::text AS id, to_jsonb(u) AS u,
               COALESCE((
                 SELECT jsonb_agg(jsonb_build_object(
                   'provider', i.provider,
                   'provider_id', COALESCE(to_jsonb(i) ->> 'provider_id', to_jsonb(i) ->> 'id')))
                 FROM auth.identities i WHERE i.user_id = u.id
               ), '[]'::jsonb) AS identities
        FROM auth.users u
        WHERE u.id > $1::uuid
        ORDER BY u.id
        LIMIT ${USER_BATCH}`, [after])
      if (page.length === 0) return
      after = page[page.length - 1]!.id
      const batch = page.map(toSourceUser).filter((u): u is SourceUser => u !== null)
      if (batch.length > 0) yield batch
      if (page.length < USER_BATCH) return
    }
  }

  async *rows(table: string, orderBy: string | null, skip: number): AsyncIterable<string[]> {
    if (orderBy === null && skip !== 0) {
      throw new InterludeError("an unordered table can only be copied from its first row", "import_invalid_resume", 0)
    }
    const name = `interlude_rows_${++this.#cursor}`
    const order = orderBy ? ` ORDER BY ${ident(orderBy)}` : ""
    await this.#query(`DECLARE ${name} NO SCROLL CURSOR FOR
      SELECT row_to_json(t)::text AS r FROM ${ident(this.#schema)}.${ident(table)} t${order}`)
    try {
      if (skip > 0) await this.#query(`MOVE FORWARD ${Math.trunc(skip)} IN ${name}`)
      let batch: string[] = []
      let bytes = 0
      for (;;) {
        const page = await this.#query<{ r: string }>(`FETCH 500 FROM ${name}`)
        for (const { r } of page) {
          const size = Buffer.byteLength(r) + 1
          if (size > MAX_BATCH_BYTES) {
            throw new InterludeError(`a row of ${table} is larger than ${MAX_BATCH_BYTES} bytes, more than one request can carry`, "import_row_too_large", 0)
          }
          if (batch.length === MAX_BATCH_ROWS || bytes + size > MAX_BATCH_BYTES) {
            yield batch
            batch = []
            bytes = 0
          }
          batch.push(r)
          bytes += size
        }
        if (page.length < 500) break
      }
      if (batch.length > 0) yield batch
    } finally {
      await this.#query(`CLOSE ${name}`).catch(() => undefined)
    }
  }

  async count(table: string): Promise<number> {
    const [row] = await this.#query<{ n: string }>(`SELECT count(*) AS n FROM ${ident(this.#schema)}.${ident(table)}`)
    return Number(row?.n ?? 0)
  }

  async policies(): Promise<SourcePolicy[]> {
    const rows = await this.#query<{ table: string; name: string; permissive: string; roles: string[]; command: string; using: string; with_check: string }>(`
      SELECT tablename AS table, policyname AS name, permissive, roles::text[] AS roles, cmd AS command,
             COALESCE(qual, '') AS using, COALESCE(with_check, '') AS with_check
      FROM pg_policies WHERE schemaname = $1
      ORDER BY tablename, policyname`, [this.#schema])
    return rows.map((p) => ({
      table: p.table, name: p.name, command: p.command, roles: p.roles, using: p.using, withCheck: p.with_check,
      permissive: p.permissive.toUpperCase() === "PERMISSIVE",
    }))
  }

  async *files(): AsyncIterable<SourceFile> {
    if (!this.#storage) return
    let after: [string, string] = ["", ""]
    for (;;) {
      const page = await this.#query<{ bucket: string; name: string; public: boolean; o: Record<string, unknown> }>(`
        SELECT o.bucket_id AS bucket, o.name, b.public, to_jsonb(o) AS o
        FROM storage.objects o JOIN storage.buckets b ON b.id = o.bucket_id
        WHERE (o.bucket_id, o.name) > ($1, $2)
        ORDER BY o.bucket_id, o.name
        LIMIT 500`, after)
      for (const f of page) {
        const file = toSourceFile(f)
        if (file) yield file
      }
      if (page.length < 500) return
      const last = page[page.length - 1]!
      after = [last.bucket, last.name]
    }
  }

  async download(file: SourceFile): Promise<FileBody> {
    if (!this.#storage) throw new InterludeError("files need --supabase-url and --service-role-key", "import_source_denied", 0)
    const slash = file.path.indexOf("/")
    const bucket = file.path.slice(0, slash)
    const key = file.path.slice(slash + 1).split("/").map(encodeURIComponent).join("/")
    let res: Response
    try {
      res = await fetch(`${this.#storage.url}/storage/v1/object/authenticated/${encodeURIComponent(bucket)}/${key}`, {
        headers: { Authorization: `Bearer ${this.#storage.key}`, apikey: this.#storage.key },
      })
    } catch {
      throw new InterludeError("could not reach the source's storage", "import_source_unreachable", 0)
    }
    if (!res.ok || !res.body) {
      throw new InterludeError(
        `the source's storage refused ${file.path} (status ${res.status})`,
        res.status === 401 || res.status === 403 ? "import_source_denied" : "import_source_file_unreadable",
        0
      )
    }
    return { stream: res.body, sizeBytes: file.sizeBytes }
  }

  async close(): Promise<void> {
    await this.#onClose?.()
  }

  async #query<R>(sql: string, params?: unknown[]): Promise<R[]> {
    try {
      return (await this.#db.query<R>(sql, params)).rows
    } catch (err) {
      throw sourceError(err)
    }
  }
}

/**
 * The connection string with libpq's meaning of sslmode, as psql and the
 * server runner read it: `require` encrypts without checking the
 * certificate against a public authority. node-postgres otherwise takes
 * `require` for `verify-full`, which refuses Aiven's and Supabase's pooler
 * certificates, signed by their own authorities, while psql connects.
 */
export function libpqSsl(dbUrl: string): string {
  let url: URL
  try {
    url = new URL(dbUrl)
  } catch {
    return dbUrl
  }
  if (!url.searchParams.has("sslmode") || url.searchParams.has("uselibpqcompat")) return dbUrl
  url.searchParams.set("uselibpqcompat", "true")
  return url.toString()
}

/** A Supabase auth user, or null for one an import does not copy. */
export function toSourceUser(row: { u: Record<string, unknown>; identities: { provider: string; provider_id: string | null }[] }): SourceUser | null {
  const u = row.u
  if (u.deleted_at || u.is_anonymous === true) return null
  const meta = (u.raw_user_meta_data ?? {}) as Record<string, unknown>
  const text = (v: unknown) => (typeof v === "string" ? v : undefined)
  return {
    id: String(u.id),
    email: text(u.email),
    emailVerified: Boolean(u.email_confirmed_at),
    displayName: text(meta.full_name) ?? text(meta.name) ?? text(meta.display_name),
    avatarUrl: text(meta.avatar_url) ?? text(meta.picture),
    createdAt: text(u.created_at) ?? null,
    lastSignInAt: text(u.last_sign_in_at) ?? null,
    passwordHash: text(u.encrypted_password),
    identities: (row.identities ?? []).map((i) => ({ provider: i.provider, providerId: i.provider_id ?? "" })),
  }
}

/** A storage object, or null for a folder placeholder or empty file. */
export function toSourceFile(row: { bucket: string; name: string; public: boolean; o: Record<string, unknown> }): SourceFile | null {
  const meta = (row.o.metadata ?? {}) as Record<string, unknown>
  const size = Number(meta.size ?? meta.contentLength ?? 0)
  if (!(size > 0) || row.name.endsWith(".emptyFolderPlaceholder")) return null
  const owner = row.o.owner_id ?? row.o.owner
  return {
    path: `${row.bucket}/${row.name}`,
    contentType: typeof meta.mimetype === "string" && meta.mimetype ? meta.mimetype : "application/octet-stream",
    sizeBytes: size,
    public: Boolean(row.public),
    owner: typeof owner === "string" ? owner : undefined,
  }
}

/**
 * The source's failure as an Interlude error: its SQLSTATE class decides the
 * code, and the provider's own text is not repeated (shown with --verbose).
 */
export function sourceError(err: unknown): InterludeError {
  if (err instanceof InterludeError) return err
  const e = err as { code?: string; message?: string }
  const state = typeof e.code === "string" ? e.code : ""
  let error: InterludeError
  if (state === "28P01" || state === "28000" || state === "42501") {
    error = new InterludeError("the source refused the credentials, or the role cannot read this", "import_source_denied", 0)
  } else if (state.startsWith("08") || ["ECONNREFUSED", "ENOTFOUND", "ETIMEDOUT", "ECONNRESET", "EAI_AGAIN"].includes(state)) {
    error = new InterludeError("could not reach the source database: check the connection string", "import_source_unreachable", 0)
  } else if (state === "3F000" || state === "42P01") {
    error = new InterludeError("the source has no such schema or table", "import_source_missing", 0)
  } else {
    error = new InterludeError(`the source database failed a read${state ? ` (SQLSTATE ${state})` : ""}`, "import_source_failed", 0)
  }
  ;(error as { cause?: unknown }).cause = err
  return error
}
