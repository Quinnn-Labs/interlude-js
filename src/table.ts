import { InterludeError } from "./errors"
import type { TokenSource } from "./auth"
import { pickCredentials, requestAs, segment, type Credentials, type EndUserCredentials } from "./http"
import { eventsFor, subscribe, type RowChange, type SubscribeOptions, type Subscription } from "./realtime"
import type { Row } from "./types"

export type FilterOp = "eq" | "neq" | "gt" | "gte" | "lt" | "lte" | "contains" | "is"

/**
 * One condition on a column. Every filter in a list must hold (AND).
 *
 * - `eq`, `neq`, `gt`, `gte`, `lt`, `lte`: compare with `value`, converted to
 *   the column's type by the server (`gt`–`lte` are not available on boolean,
 *   uuid or jsonb columns).
 * - `contains`: case-insensitive substring match, text columns only.
 * - `is`: `value` is `"null"` or `"not_null"`.
 *
 * Filters only narrow what the table's access rules already let the caller
 * read.
 */
export interface Filter {
  column: string
  op: FilterOp
  value: string | number | boolean
}

export type Measure = "count" | "sum" | "avg" | "min" | "max"

export interface SummarizeOptions {
  /** Defaults to "count". sum and avg need a number column; min and max a number, text or date column. */
  measure?: Measure
  /** The column to measure. Not needed for count. */
  column?: string
  /** One result per value of this column, largest first (at most 50). */
  groupBy?: string
  filters?: Filter[]
}

export interface Summary {
  /** One entry when ungrouped (key null); one per group otherwise. */
  groups: { key: unknown, value: number | string | null }[]
  /** True when a grouped summary had more than 50 groups. */
  truncated: boolean
}

/**
 * Which rows a bulk change or delete applies to, and how many you expect it
 * to touch. If the filters match a different number when the request runs,
 * nothing is changed and the call rejects with code "row_count_mismatch";
 * the error's `details` is `{ expected, actual }`. At least one filter; at most
 * 10,000 rows.
 */
export interface MatchingOptions {
  filters: Filter[]
  expected: number
}

export interface ListOptions {
  limit?: number
  offset?: number
  orderBy?: string
  order?: "ASC" | "DESC"
  filters?: Filter[]
}

/** A column's type. `id`, `created_at` and `updated_at` exist on every table
 * already and are never declared. */
export type ColumnType = "text" | "integer" | "bigint" | "boolean" | "uuid" | "jsonb" | "timestamptz" | "numeric" | "date"

/** A column for create(): its type alone, or the type with options. */
export type ColumnSpec =
  | ColumnType
  | {
      type: ColumnType
      /** Default true. */
      nullable?: boolean
      unique?: boolean
      /** A value for rows that do not set one, e.g. `0`, `true` or `"draft"`. */
      default?: string | number | boolean
    }

/** Who an access rule lets through: rows the user owns; rows they own or
 * manage (select and delete only); anyone (select only); or no end user. */
export type Access = "owner" | "owner_or_manager" | "org" | "org_admin" | "public" | "none"

/** A table's access rules for end users. All four operations, every time. */
export interface AccessRules {
  /** A uuid column holding the owning user's id. Required when any rule is "owner" or "owner_or_manager". */
  ownerColumn?: string
  /** A uuid column naming a second user who may read and delete the row,
   * such as the owner of the list a claim was made on. Required when any rule
   * is "owner_or_manager". */
  managerColumn?: string
  /** A uuid column holding the row's organization (`interlude.orgs`).
   * Required when any rule is "org" (any member of that organization) or
   * "org_admin" (its owners and admins). */
  orgColumn?: string
  select: Access
  insert: Access
  update: Access
  delete: Access
}

/** A column as the API describes it. */
export interface ColumnInfo {
  name: string
  type: string
  nullable: boolean
  default: string | null
  unique: boolean
  primaryKey: boolean
}

/** The project plane: your app's users, through the publishable key. */
export class TableClient {
  readonly #baseUrl: string
  readonly #projectId: string
  readonly #apiKey?: string
  readonly #auth: TokenSource
  readonly #tableName: string
  readonly #endUser?: EndUserCredentials

  constructor(
    baseUrl: string,
    projectId: string,
    apiKey: string | undefined,
    auth: TokenSource,
    tableName: string,
    endUser?: EndUserCredentials
  ) {
    this.#baseUrl = baseUrl
    this.#projectId = projectId
    this.#apiKey = apiKey
    this.#auth = auth
    this.#tableName = tableName
    this.#endUser = endUser
  }

  /**
   * Creates this table and any of `columns` it lacks. What already exists is
   * left as it is, so a setup script can run any number of times. Needs the
   * API key, on a server.
   *
   * ```ts
   * await interlude.table("events").create({
   *   title: { type: "text", nullable: false },
   *   slug: { type: "text", nullable: false, unique: true },
   *   venue: "text",
   * })
   * ```
   *
   * Returns which columns were added this time.
   */
  async create(columns: Record<string, ColumnSpec> = {}): Promise<{ added: string[] }> {
    const tables = `/projects/${segment(this.#projectId)}/tables`
    await this.#ignoring("table_already_exists", () => this.#schema(tables, { name: this.#tableName }))
    const added: string[] = []
    for (const [name, spec] of Object.entries(columns)) {
      const column = typeof spec === "string" ? { type: spec } : spec
      const body = {
        name,
        type: column.type,
        nullable: column.nullable,
        unique: column.unique,
        default: column.default === undefined ? undefined : String(column.default),
      }
      if (await this.#ignoring("column_already_exists", () => this.#schema(`${tables}/${segment(this.#tableName)}/columns`, body))) {
        added.push(name)
      }
    }
    return { added }
  }

  /**
   * Sets which rows your app's users may read and write. A new table lets
   * them do nothing until this is set. Needs the project owner's account
   * session (`interlude.account.signIn`), not the API key.
   *
   * ```ts
   * await interlude.table("todos").setAccess({
   *   ownerColumn: "owner_id", select: "owner", insert: "owner", update: "owner", delete: "owner",
   * })
   *
   * // Claims belong to whoever claimed, but the list's owner may clear them:
   * await interlude.table("claims").setAccess({
   *   ownerColumn: "claimer_id", managerColumn: "list_owner",
   *   select: "owner_or_manager", insert: "owner", update: "none", delete: "owner_or_manager",
   * })
   * ```
   */
  async setAccess(rules: AccessRules): Promise<void> {
    const { ownerColumn, managerColumn, orgColumn, ...operations } = rules
    await requestAs<unknown>(
      await this.#credentials(),
      this.#baseUrl,
      `/projects/${segment(this.#projectId)}/tables/${segment(this.#tableName)}/access`,
      { method: "PUT", body: { owner_column: ownerColumn ?? "", manager_column: managerColumn ?? "", org_column: orgColumn ?? "", ...operations } }
    )
  }

  /**
   * Turns realtime on or off for this table. Until it is on, `on()` fails
   * with `realtime_not_enabled`. Needs the project owner's account session
   * (`interlude.account.signIn`), like `setAccess`.
   */
  async setRealtime(enabled: boolean): Promise<void> {
    await requestAs<unknown>(
      await this.#credentials(),
      this.#baseUrl,
      `/projects/${segment(this.#projectId)}/tables/${segment(this.#tableName)}/realtime`,
      { method: "PUT", body: { enabled } }
    )
  }

  /**
   * Calls `callback` for each change to this table's rows that the caller may
   * read: a signed-in end user hears only rows the table's access rules let
   * them read, and a server with the API key hears every change. Realtime
   * must be on for the table (`setRealtime(true)`).
   *
   * ```ts
   * const sub = interlude.table("messages").on("insert", ({ record }) => {
   *   showMessage(record)
   * })
   * // later
   * sub.unsubscribe()
   * ```
   *
   * `event` is "insert", "update", "delete" or "*". The stream reconnects by
   * itself; changes made while it was disconnected are not replayed, so
   * re-read in `onConnect` what you show. An update is sent as the row is
   * when it is sent, so an update whose row was deleted straight after may
   * arrive only as the delete.
   */
  on(event: "insert" | "update" | "delete" | "*" | "INSERT" | "UPDATE" | "DELETE", callback: (change: RowChange) => void, options?: SubscribeOptions): Subscription {
    return subscribe(
      { baseUrl: this.#baseUrl, projectId: this.#projectId, table: this.#tableName, apiKey: this.#apiKey, account: this.#auth, endUser: this.#endUser },
      eventsFor(event),
      callback,
      options
    )
  }

  /**
   * This table's columns, system columns included. Needs the API key or the
   * owner's account session: schema is the developer's, not their users'.
   */
  async columns(): Promise<ColumnInfo[]> {
    const rows = await requestAs<Array<Omit<ColumnInfo, "primaryKey"> & { primary_key: boolean }>>(
      await this.#credentials(),
      this.#baseUrl,
      `/projects/${segment(this.#projectId)}/tables/${segment(this.#tableName)}/columns`,
      { method: "GET" }
    )
    return (rows.data ?? []).map(({ primary_key, ...c }) => ({ ...c, primaryKey: primary_key }))
  }

  /** The matching rows. For paging, use page(), which also says whether
   * there are more. */
  async list(options?: ListOptions): Promise<Row[]> {
    return (await this.page(options)).rows
  }

  /**
   * One page of rows, and whether another page follows. There is no total
   * count by design; ask for the next page with `offset` until `hasMore` is
   * false.
   *
   * ```ts
   * for (let offset = 0, more = true; more; offset += 100) {
   *   const { rows, hasMore } = await table.page({ limit: 100, offset })
   *   more = hasMore
   * }
   * ```
   */
  async page(options?: ListOptions): Promise<{ rows: Row[]; hasMore: boolean }> {
    const params = new URLSearchParams()
    if (options?.limit != null) params.set("limit", String(options.limit))
    if (options?.offset != null) params.set("offset", String(options.offset))
    if (options?.orderBy) params.set("order_by", options.orderBy)
    if (options?.order) params.set("order", options.order)
    appendFilters(params, options?.filters)
    const qs = params.toString()
    const { data, meta } = await this.#send<Row[]>(`/rows${qs ? `?${qs}` : ""}`, "GET")
    return { rows: data ?? [], hasMore: meta.has_more ?? false }
  }

  /** Count, total, average, lowest or highest of the matching rows. */
  async summarize(options?: SummarizeOptions): Promise<Summary> {
    const params = new URLSearchParams()
    if (options?.measure) params.set("measure", options.measure)
    if (options?.column) params.set("column", options.column)
    if (options?.groupBy) params.set("group_by", options.groupBy)
    appendFilters(params, options?.filters)
    const qs = params.toString()
    return this.#request<Summary>(`/rows/summary${qs ? `?${qs}` : ""}`, "GET")
  }

  /** Sets `data` on every matching row. See MatchingOptions. Needs an API key
   * or an account session; an end user cannot. */
  async updateMatching(data: Row, options: MatchingOptions): Promise<{ affected: number }> {
    return this.#request<{ affected: number }>(`/rows?${matchingQuery(options)}`, "PATCH", data)
  }

  /** Deletes every matching row. See MatchingOptions. Needs an API key or an
   * account session; an end user cannot. */
  async deleteMatching(options: MatchingOptions): Promise<{ affected: number }> {
    return this.#request<{ affected: number }>(`/rows?${matchingQuery(options)}`, "DELETE")
  }

  async get(id: string): Promise<Row> {
    return this.#request<Row>(`/rows/${segment(id)}`, "GET")
  }

  async insert(data: Row): Promise<Row> {
    return this.#request<Row>("/rows", "POST", data)
  }

  async update(id: string, data: Row): Promise<Row> {
    return this.#request<Row>(`/rows/${segment(id)}`, "PATCH", data)
  }

  async delete(id: string): Promise<void> {
    await this.#request<void>(`/rows/${segment(id)}`, "DELETE")
  }

  async #schema(path: string, body: unknown): Promise<void> {
    await requestAs<unknown>(await this.#credentials(), this.#baseUrl, path, { method: "POST", body })
  }

  /** Runs `fn`; true if it ran, false if it failed only with `code`. */
  async #ignoring(code: string, fn: () => Promise<void>): Promise<boolean> {
    try {
      await fn()
      return true
    } catch (err) {
      if (err instanceof InterludeError && err.code === code) return false
      throw err
    }
  }

  async #request<T>(path: string, method: string, body?: unknown): Promise<T> {
    return (await this.#send<T>(path, method, body)).data
  }

  async #send<T>(path: string, method: string, body?: unknown) {
    return requestAs<T>(
      await this.#credentials(),
      this.#baseUrl,
      `/projects/${segment(this.#projectId)}/tables/${segment(this.#tableName)}${path}`,
      { method, body }
    )
  }

  /**
   * Who this request is, in order:
   *
   *   1. A secret API key — your server, acting as the project.
   *   2. A signed-in end user — their token and the publishable key; the
   *      table's access rules decide which rows they see.
   *   3. A signed-in Interlude account — a project member's tooling.
   *   4. The publishable key alone — anonymous: only tables marked public.
   *
   * The publishable key is never sent alongside the API key. The API reads a
   * publishable key with no session token as an anonymous caller, ahead of
   * the API key, so sending both would quietly drop a server to anonymous.
   */
  #credentials(): Promise<Credentials> {
    return pickCredentials(this.#apiKey, this.#auth, this.#endUser)
  }
}

function appendFilters(params: URLSearchParams, filters?: Filter[]): void {
  for (const f of filters ?? []) {
    params.append("filter", `${f.column}.${f.op}.${String(f.value)}`)
  }
}

function matchingQuery(options: MatchingOptions): string {
  const params = new URLSearchParams()
  appendFilters(params, options.filters)
  params.set("expected", String(options.expected))
  return params.toString()
}
