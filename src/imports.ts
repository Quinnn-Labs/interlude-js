import type { TokenSource } from "./auth"
import { InterludeError } from "./errors"
import { pickCredentials, requestAs, segment } from "./http"

/**
 * Imports (ADR-0056): copying a project from another backend into this one.
 * This client is what `npx interlude-sdk import` drives; an app has no use
 * for it. It needs a secret key with the OWNER or ADMIN role, or the owner's
 * account session, because an import creates end users.
 */

export type ImportSource = "supabase" | "postgres" | "firestore"
export type ImportStatus = "pending" | "running" | "succeeded" | "failed" | "cancelled"

/** A source table, as the reader saw it: the source's own type names. */
export interface SourceTable {
  name: string
  columns: { name: string; type: string; nullable: boolean; unique: boolean }[]
  primaryKey: string[]
  foreignKeys: { columns: string[]; refSchema: string; refTable: string; refColumns: string[] }[]
  /** Estimates, for the fit check. */
  rows: number
  bytes: number
  /** What the import will not copy: check constraints, triggers, indexes. */
  notCopied: string[]
}

export interface SourceUser {
  id: string
  email?: string
  emailVerified?: boolean
  displayName?: string
  avatarUrl?: string
  createdAt?: string | null
  lastSignInAt?: string | null
  /**
   * The source's own hash: bcrypt for Supabase; for Firebase the base64
   * scrypt hash, with `passwordSalt`, made with the import's hash config
   * (`setHashConfig`).
   */
  passwordHash?: string
  passwordSalt?: string
  /** The source does not let this user sign in. */
  disabled?: boolean
  identities?: { provider: string; providerId: string }[]
}

/** A Firebase project's password hash parameters, base64 as Firebase shows them. */
export interface FirebaseHashConfig {
  signerKey: string
  saltSeparator: string
  rounds: number
  memoryCost: number
}

/** What a reader found about the source's access control, for the report. */
export interface ReportInput {
  /** Postgres row level security policies. */
  policies?: SourcePolicy[]
  /** Tables with row level security off. */
  openTables?: string[]
  /** A Firestore database's security rules, as their source. */
  firestoreRules?: string
}

export interface SourcePolicy {
  table: string
  name: string
  command: string
  roles: string[]
  using: string
  withCheck: string
  permissive: boolean
}

export interface SourceFile {
  /** The file's path at the source, "bucket/dir/name.png". */
  path: string
  contentType: string
  sizeBytes: number
  public: boolean
  /** The source user who owned it. */
  owner?: string
}

export interface ImportPlanColumn {
  sourceName: string
  sourceType: string
  name: string
  type: string
  nullable: boolean
  unique: boolean
  system: boolean
  rule: string
  refTable: string
}

export interface ImportPlanTable {
  sourceName: string
  /** The Interlude table it becomes. */
  name: string
  /**
   * "source": uuid ids kept; "derived": UUIDv5 of the key; "random": no key;
   * "document": a Firestore document, UUIDv5 of its path.
   */
  idRule: "source" | "derived" | "random" | "document"
  keyColumn: string
  sourceRows: number
  columns: ImportPlanColumn[]
}

export interface ImportWarning {
  code: string
  table?: string
  column?: string
  detail?: string
}

export interface ImportTableProgress {
  table: string
  sourceName: string
  sourceRows: number | null
  copiedRows: number
  /** Values that did not convert and were stored as null, per column. */
  nulled: Record<string, number>
  done: boolean
}

export interface ImportPolicySuggestion {
  table: string
  policy: string
  command: string
  /** "owner" or "public" when the policy maps to a mode. */
  access?: string
  ownerColumn?: string
  /** Why it does not: public_write, signed_in, restrictive, owner_column_not_uuid, manual. */
  gap?: string
  using?: string
  withCheck?: string
}

/** A whole table's suggested rule, in the shape `table(name).setAccess` takes. */
export interface ImportTableRules {
  table: string
  select: string
  insert: string
  update: string
  delete: string
  ownerColumn?: string
}

export interface Import {
  id: string
  source: ImportSource
  runner: "server" | "client"
  status: ImportStatus
  step: string | null
  /** Why a failed import failed: "stalled" when its runner went quiet. */
  errorCode: string | null
  leaseUntil: string | null
  createdAt: string
  updatedAt: string
  finishedAt: string | null
  plan: { tables: ImportPlanTable[]; warnings: ImportWarning[]; estimatedBytes: number } | null
  tables: ImportTableProgress[]
  files: { copied: number; bytes: number }
  report: {
    users: {
      imported: number
      alreadyImported: number
      newId: number
      withoutPassword: number
      identitiesSkipped: number
      skipped: Record<string, number>
    }
    files: { skipped: Record<string, number>; unowned: number }
    policies: ImportPolicySuggestion[]
    rules: ImportTableRules[]
  }
}

export interface UsersResult {
  imported: number
  alreadyImported: number
  skipped: Record<string, number>
}

/** Where to PUT a file's bytes, or why there is nothing to send. */
export interface FileTicket {
  objectId?: string
  putUrl?: string
  /** "already_copied", "path_too_long" or "file_too_large" (over 100 MB). */
  skipped?: string
}

// Wire shapes, snake case as the API sends them.
/* eslint-disable @typescript-eslint/no-explicit-any */
type Wire = any

function toImport(b: Wire): Import {
  return {
    id: b.id, source: b.source, runner: b.runner, status: b.status, step: b.step ?? null, errorCode: b.error_code ?? null,
    leaseUntil: b.lease_until ?? null, createdAt: b.created_at, updatedAt: b.updated_at, finishedAt: b.finished_at ?? null,
    plan: b.plan ? {
      estimatedBytes: b.plan.estimated_bytes,
      warnings: b.plan.warnings ?? [],
      tables: (b.plan.tables ?? []).map((t: Wire) => ({
        sourceName: t.source_name, name: t.name, idRule: t.id_rule, keyColumn: t.key_column ?? "", sourceRows: t.source_rows,
        columns: (t.columns ?? []).map((c: Wire) => ({
          sourceName: c.source_name, sourceType: c.source_type, name: c.name, type: c.type, nullable: c.nullable,
          unique: c.unique, system: c.system, rule: c.rule ?? "", refTable: c.ref_table ?? "",
        })),
      })),
    } : null,
    tables: (b.tables ?? []).map(toProgress),
    files: { copied: b.files?.copied ?? 0, bytes: b.files?.bytes ?? 0 },
    report: {
      users: {
        imported: b.report?.users?.imported ?? 0, alreadyImported: b.report?.users?.already_imported ?? 0,
        newId: b.report?.users?.new_id ?? 0, withoutPassword: b.report?.users?.without_password ?? 0,
        identitiesSkipped: b.report?.users?.identities_skipped ?? 0, skipped: b.report?.users?.skipped ?? {},
      },
      files: { skipped: b.report?.files?.skipped ?? {}, unowned: b.report?.files?.unowned ?? 0 },
      policies: (b.report?.policies ?? []).map((p: Wire) => ({
        table: p.table, policy: p.policy, command: p.command, access: p.access, ownerColumn: p.owner_column,
        gap: p.gap, using: p.using, withCheck: p.with_check,
      })),
      rules: (b.report?.rules ?? []).map((r: Wire) => ({
        table: r.table, select: r.select, insert: r.insert, update: r.update, delete: r.delete, ownerColumn: r.owner_column,
      })),
    },
  }
}

function toProgress(t: Wire): ImportTableProgress {
  return {
    table: t.table, sourceName: t.source_name, sourceRows: t.source_rows ?? null, copiedRows: t.copied_rows,
    nulled: t.nulled ?? {}, done: t.done,
  }
}

export class ImportsClient {
  readonly #baseUrl: string
  readonly #projectId: string
  readonly #apiKey?: string
  readonly #account: TokenSource

  constructor(baseUrl: string, projectId: string, apiKey: string | undefined, account: TokenSource) {
    this.#baseUrl = baseUrl
    this.#projectId = projectId
    this.#apiKey = apiKey
    this.#account = account
  }

  /** Starts an import. One runs at a time per project. */
  async create(options: { source: ImportSource; runner?: "client" | "server" }): Promise<Import> {
    return toImport(await this.#request("", "POST", { source: options.source, runner: options.runner ?? "client" }))
  }

  async get(id: string): Promise<Import> {
    return toImport(await this.#request(`/${segment(id)}`, "GET"))
  }

  /** The project's last 50 imports, newest first. */
  async list(): Promise<Import[]> {
    return ((await this.#request("", "GET")) as Wire[]).map(toImport)
  }

  /** Describes the source; the import plans it and creates every table, empty. */
  async plan(id: string, tables: SourceTable[]): Promise<Import> {
    return toImport(await this.#request(`/${segment(id)}/plan`, "POST", {
      tables: tables.map((t) => ({
        name: t.name, columns: t.columns, primary_key: t.primaryKey, rows: t.rows, bytes: t.bytes, not_copied: t.notCopied,
        foreign_keys: t.foreignKeys.map((fk) => ({ columns: fk.columns, ref_schema: fk.refSchema, ref_table: fk.refTable, ref_columns: fk.refColumns })),
      })),
    }))
  }

  /** Imports up to 500 users. Sending a batch again duplicates nobody. */
  async importUsers(id: string, users: SourceUser[]): Promise<UsersResult> {
    const b = await this.#request(`/${segment(id)}/users`, "POST", {
      users: users.map((u) => ({
        id: u.id, email: u.email ?? "", email_verified: u.emailVerified ?? false, display_name: u.displayName ?? "",
        avatar_url: u.avatarUrl ?? "", created_at: u.createdAt ?? null, last_sign_in_at: u.lastSignInAt ?? null,
        password_hash: u.passwordHash ?? "", password_salt: u.passwordSalt ?? "", disabled: u.disabled ?? false,
        identities: (u.identities ?? []).map((i) => ({ provider: i.provider, provider_id: i.providerId })),
      })),
    })
    return { imported: b.imported, alreadyImported: b.already_imported, skipped: b.skipped ?? {} }
  }

  /**
   * Copies one batch of a table's rows, at most 1,000 and 1 MiB. Each row is
   * its JSON text as the source wrote it, so no number is rounded on the way.
   * `offset` is how many of the table's rows were sent before: 0 starts the
   * table over; anything else must continue the copy exactly, or the API
   * answers `import_offset_mismatch` with `details.expected`.
   */
  async copyRows(id: string, table: string, offset: number, rows: string[]): Promise<ImportTableProgress> {
    const body = `{"offset":${Math.trunc(offset)},"rows":[${rows.join(",")}]}`
    return toProgress(await this.#request(`/${segment(id)}/tables/${segment(table)}/rows`, "POST", undefined, body))
  }

  /** Marks a table copied, with the source's exact row count. */
  async finishTable(id: string, table: string, sourceRows: number): Promise<ImportTableProgress> {
    return toProgress(await this.#request(`/${segment(id)}/tables/${segment(table)}/done`, "POST", { source_rows: sourceRows }))
  }

  /** Asks where to upload one file, reserved against the storage quota. */
  async requestFile(id: string, file: SourceFile): Promise<FileTicket> {
    const b = await this.#request(`/${segment(id)}/files`, "POST", {
      path: file.path, content_type: file.contentType, size_bytes: file.sizeBytes, public: file.public, owner: file.owner ?? "",
    })
    return { objectId: b.object_id, putUrl: b.put_url, skipped: b.skipped }
  }

  /** Completes a file's copy once its bytes are uploaded. */
  async confirmFile(id: string, objectId: string): Promise<void> {
    await this.#request(`/${segment(id)}/files/${segment(objectId)}/confirm`, "POST")
  }

  /** Records the source's access policies beside suggested row access rules. */
  async report(id: string, options: ReportInput): Promise<Import> {
    return toImport(await this.#request(`/${segment(id)}/report`, "POST", {
      policies: (options.policies ?? []).map((p) => ({
        table: p.table, name: p.name, command: p.command, roles: p.roles, using: p.using, with_check: p.withCheck, permissive: p.permissive,
      })),
      open_tables: options.openTables ?? [],
      firestore_rules: options.firestoreRules ?? "",
    }))
  }

  /**
   * Stores a Firebase project's password hash parameters, sealed, so its
   * users' imported passwords can be checked at sign-in. Send it before the
   * users; without it they come across without passwords and can reset them.
   */
  async setHashConfig(id: string, config: FirebaseHashConfig): Promise<Import> {
    return toImport(await this.#request(`/${segment(id)}/hash-config`, "POST", {
      signer_key: config.signerKey, salt_separator: config.saltSeparator, rounds: config.rounds, memory_cost: config.memoryCost,
    }))
  }

  async finish(id: string): Promise<Import> {
    return toImport(await this.#request(`/${segment(id)}/finish`, "POST"))
  }

  async cancel(id: string): Promise<Import> {
    return toImport(await this.#request(`/${segment(id)}/cancel`, "POST"))
  }

  /** Runs a failed import again from its checkpoint. */
  async resume(id: string): Promise<Import> {
    return toImport(await this.#request(`/${segment(id)}/resume`, "POST"))
  }

  async #request(path: string, method: string, body?: unknown, rawBody?: string): Promise<Wire> {
    const credentials = await pickCredentials(this.#apiKey, this.#account, undefined)
    if (!credentials.apiKey && !credentials.token) {
      throw new InterludeError(
        "imports need a secret API key with the OWNER or ADMIN role — createClient({ apiKey })",
        "api_key_required",
        0
      )
    }
    const base = `/projects/${segment(this.#projectId)}/imports${path}`
    return (await requestAs<Wire>(credentials, this.#baseUrl, base, { method, body, rawBody })).data
  }
}
