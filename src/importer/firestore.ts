/**
 * The client runner's Firebase reader (ADR-0056): Firestore's documents,
 * Firebase Authentication's users and Cloud Storage's files, read with a
 * service account key over Google's REST APIs. The twin of the API's server
 * runner's Firestore reader: the calls and the shapes are the same on
 * purpose, so both runners describe a project alike. Change both together.
 *
 * Firestore has no schema and no snapshot. describe() reads every document
 * once to find the collections and their fields' kinds; rows() reads them
 * again, in path order, to copy them. Stop writes to the project while it
 * runs: a document written in between may carry a field the plan never saw,
 * and the import stops rather than drop it.
 */
import { createSign } from "node:crypto"
import { InterludeError } from "../errors"
import type { FirebaseHashConfig, ReportInput, SourceFile, SourceTable, SourceUser } from "../imports"
import { MAX_BATCH_BYTES, MAX_BATCH_ROWS, USER_BATCH, type FileBody, type ImportSourceReader, type SourceDescription } from "./source"

/** Google's API hosts. Fixed: never taken from the key file. */
export interface GoogleEndpoints {
  token: string
  firestore: string
  identityToolkit: string
  rules: string
  storage: string
}

export const GOOGLE_ENDPOINTS: GoogleEndpoints = {
  token: "https://oauth2.googleapis.com/token",
  firestore: "https://firestore.googleapis.com",
  identityToolkit: "https://identitytoolkit.googleapis.com",
  rules: "https://firebaserules.googleapis.com",
  storage: "https://storage.googleapis.com",
}

const SCOPE = "https://www.googleapis.com/auth/cloud-platform"

/** The reserved fields every document row carries, as the API names them. */
const NAME = "__name__"
const ID = "__id__"
const PARENT = "__parent__"
const CREATED = "__create_time__"
const UPDATED = "__update_time__"

/** How many documents one query returns, and how deep subcollections go. */
export const tuning = { page: 300, depth: 8, listConcurrency: 8 }

export interface FirestoreOptions {
  /** The service account key file's JSON, as text. */
  serviceAccount: string
  /** The bucket to copy files from; the project's default otherwise. */
  storageBucket?: string
  /** Tests only. */
  endpoints?: GoogleEndpoints
}

interface ServiceAccount {
  projectId: string
  clientEmail: string
  privateKey: string
}

/** Reads a service account key file: only the fields an import uses. */
export function parseServiceAccount(text: string): ServiceAccount {
  let f: Record<string, unknown>
  try {
    f = JSON.parse(text) as Record<string, unknown>
  } catch {
    throw new InterludeError("the service account is not a JSON key file", "import_invalid_credentials", 0)
  }
  const projectId = typeof f.project_id === "string" ? f.project_id : ""
  const clientEmail = typeof f.client_email === "string" ? f.client_email : ""
  const privateKey = typeof f.private_key === "string" ? f.private_key : ""
  if (f.type !== "service_account" || !projectId || !clientEmail.includes("@") || !privateKey.includes("PRIVATE KEY")) {
    throw new InterludeError("the service account must be the JSON key file from the Firebase console (Project settings → Service accounts)", "import_invalid_credentials", 0)
  }
  return { projectId, clientEmail, privateKey }
}

function b64url(s: string | Buffer): string {
  return Buffer.from(s).toString("base64url")
}

/** Rewrites URL-safe or unpadded base64 as standard base64. */
export function stdBase64(s: string): string {
  const std = s.replace(/-/g, "+").replace(/_/g, "/")
  return std + "=".repeat((4 - (std.length % 4)) % 4)
}

/** A document path's collection path, ids left out: users/a/posts/p → users/posts. */
export function collectionOf(path: string): string {
  return path.split("/").filter((_, i) => i % 2 === 0).join("/")
}

type Typed = Record<string, unknown>

interface FirestoreDoc {
  name: string
  fields?: Record<string, Typed>
  createTime?: string
  updateTime?: string
}

/** A typed value's kind (the API's kinds), and a string's text. */
export function valueKind(v: Typed): { kind: string; text?: string } {
  if ("nullValue" in v) return { kind: "null" }
  if ("stringValue" in v) return { kind: "string", text: String(v.stringValue) }
  if ("integerValue" in v) return { kind: "integer" }
  if ("doubleValue" in v) return { kind: "double" }
  if ("booleanValue" in v) return { kind: "boolean" }
  if ("timestampValue" in v) return { kind: "timestamp" }
  if ("mapValue" in v) return { kind: "map" }
  if ("arrayValue" in v) return { kind: "array" }
  if ("geoPointValue" in v) return { kind: "geopoint" }
  if ("bytesValue" in v) return { kind: "bytes" }
  if ("referenceValue" in v) return { kind: "reference" }
  return { kind: "mixed" }
}

/**
 * A typed value as JSON text, the way the server runner flattens it:
 * integers exact (they arrive as strings), references as document paths,
 * bytes as base64, geopoints as {latitude, longitude}.
 */
export function flattenJSON(v: Typed, documentsPrefix: string): string {
  if ("nullValue" in v) return "null"
  if ("stringValue" in v) return JSON.stringify(String(v.stringValue))
  if ("timestampValue" in v) return JSON.stringify(String(v.timestampValue))
  if ("bytesValue" in v) return JSON.stringify(String(v.bytesValue))
  if ("referenceValue" in v) return JSON.stringify(String(v.referenceValue).replace(documentsPrefix, ""))
  if ("integerValue" in v) {
    const n = String(v.integerValue)
    if (!/^-?\d+$/.test(n)) throw new InterludeError("a Firestore integer is not a number", "import_source_failed", 0)
    return n
  }
  if ("doubleValue" in v) {
    // A number, or "NaN", "Infinity", "-Infinity" as strings.
    return JSON.stringify(v.doubleValue)
  }
  if ("booleanValue" in v) return v.booleanValue ? "true" : "false"
  if ("geoPointValue" in v) {
    const g = (v.geoPointValue ?? {}) as { latitude?: number; longitude?: number }
    return `{"latitude":${JSON.stringify(g.latitude ?? 0)},"longitude":${JSON.stringify(g.longitude ?? 0)}}`
  }
  if ("arrayValue" in v) {
    const values = ((v.arrayValue ?? {}) as { values?: Typed[] }).values ?? []
    return `[${values.map((x) => flattenJSON(x, documentsPrefix)).join(",")}]`
  }
  if ("mapValue" in v) {
    const fields = ((v.mapValue ?? {}) as { fields?: Record<string, Typed> }).fields ?? {}
    return `{${Object.entries(fields).map(([k, x]) => `${JSON.stringify(k)}:${flattenJSON(x, documentsPrefix)}`).join(",")}}`
  }
  throw new InterludeError("a Firestore value of no known type", "import_source_failed", 0)
}

/** What describe() learns about one collection. */
class CollectionScan {
  fields = new Map<string, { kinds: Set<string>; allUID: boolean }>()
  docs = 0
  bytes = 0
  allUID: boolean

  constructor(private readonly uids: Set<string>) {
    this.allUID = uids.size > 0
  }

  add(doc: FirestoreDoc): void {
    this.docs++
    if (!this.uids.has(doc.name.slice(doc.name.lastIndexOf("/") + 1))) this.allUID = false
    for (const [name, value] of Object.entries(doc.fields ?? {})) {
      this.bytes += name.length + JSON.stringify(value).length
      let f = this.fields.get(name)
      if (!f) {
        f = { kinds: new Set(), allUID: this.uids.size > 0 }
        this.fields.set(name, f)
      }
      const { kind, text } = valueKind(value)
      if (kind === "null") continue
      f.kinds.add(kind)
      if (kind !== "string" || !this.uids.has(text ?? "")) f.allUID = false
    }
  }

  table(name: string): SourceTable {
    const col = (n: string, type: string) => ({ name: n, type, nullable: true, unique: false })
    const columns = [
      col(NAME, "string"),
      col(ID, this.allUID && this.docs > 0 ? "uid" : "string"),
      col(CREATED, "timestamp"),
      col(UPDATED, "timestamp"),
    ]
    if (name.includes("/")) columns.push(col(PARENT, "reference"))
    const notCopied: string[] = []
    for (const [field, f] of this.fields) {
      if (columns.length >= 250) {
        notCopied.push("fields past the first 250")
        break
      }
      columns.push(col(field, kindOf(f)))
    }
    return { name, columns, primaryKey: [NAME], foreignKeys: [], rows: this.docs, bytes: this.bytes, notCopied }
  }
}

function kindOf(f: { kinds: Set<string>; allUID: boolean }): string {
  if (f.kinds.size === 0) return "null"
  if (f.kinds.size === 1) {
    const [k] = f.kinds
    return k === "string" && f.allUID ? "uid" : k!
  }
  if (f.kinds.size === 2 && f.kinds.has("integer") && f.kinds.has("double")) return "number"
  return "mixed"
}

const PROVIDERS: Record<string, string> = { password: "email", "google.com": "google", "github.com": "github", "apple.com": "apple" }

function millis(s: unknown): string | null {
  const n = Number(s)
  return Number.isFinite(n) && n > 0 ? new Date(n).toISOString() : null
}

export class FirestoreReader implements ImportSourceReader {
  readonly #account: ServiceAccount
  readonly #ep: GoogleEndpoints
  readonly #project: string
  #bucket: string | null = null
  #token = ""
  #tokenExpires = 0
  #users: SourceUser[] | null = null
  #uids = new Set<string>()
  #copied = new Map<string, number>()
  #description: SourceDescription | null = null

  private constructor(options: FirestoreOptions) {
    this.#account = parseServiceAccount(options.serviceAccount)
    this.#ep = options.endpoints ?? GOOGLE_ENDPOINTS
    this.#project = this.#account.projectId
  }

  /** Signs in as the service account and finds the storage bucket. */
  static async connect(options: FirestoreOptions): Promise<FirestoreReader> {
    const r = new FirestoreReader(options)
    await r.#accessToken()
    const buckets = options.storageBucket ? [options.storageBucket] : [`${r.#project}.firebasestorage.app`, `${r.#project}.appspot.com`]
    for (const b of buckets) {
      try {
        await r.#call("GET", `${r.#ep.storage}/storage/v1/b/${encodeURIComponent(b)}`)
        r.#bucket = b
        break
      } catch (err) {
        const code = (err as InterludeError).code
        if (code !== "import_source_missing" && code !== "import_source_denied") throw err
      }
    }
    return r
  }

  get hasStorage(): boolean {
    return this.#bucket !== null
  }

  get #documentsURL(): string {
    return `${this.#ep.firestore}/v1/projects/${encodeURIComponent(this.#project)}/databases/(default)/documents`
  }

  get #documentsPrefix(): string {
    return `projects/${this.#project}/databases/(default)/documents/`
  }

  async #accessToken(): Promise<string> {
    const now = Math.floor(Date.now() / 1000)
    if (this.#token && this.#tokenExpires - now > 300) return this.#token
    const header = b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }))
    const claims = b64url(JSON.stringify({ iss: this.#account.clientEmail, scope: SCOPE, aud: this.#ep.token, iat: now, exp: now + 3600 }))
    let signature: string
    try {
      signature = createSign("RSA-SHA256").update(`${header}.${claims}`).sign(this.#account.privateKey, "base64url")
    } catch {
      throw new InterludeError("the service account's private key could not sign", "import_invalid_credentials", 0)
    }
    const res = await this.#fetch(this.#ep.token, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: `${header}.${claims}.${signature}` }).toString(),
    })
    const body = (await res.json()) as { access_token?: string; expires_in?: number }
    if (!body.access_token) throw new InterludeError("Google gave no access token", "import_source_denied", 0)
    this.#token = body.access_token
    this.#tokenExpires = now + (body.expires_in ?? 3600)
    return this.#token
  }

  /** fetch, with Google's answers labelled by Interlude's codes. */
  async #fetch(url: string, init: RequestInit): Promise<Response> {
    let res: Response
    try {
      res = await fetch(url, { ...init, redirect: "error" })
    } catch (err) {
      const e = new InterludeError("could not reach Google's APIs", "import_source_unreachable", 0)
      ;(e as { cause?: unknown }).cause = err
      throw e
    }
    if (res.ok) return res
    const text = await res.text().catch(() => "")
    const path = url.split("?")[0]!.replace(/^https?:\/\/[^/]+/, "")
    let error: InterludeError
    if (res.status === 401 || res.status === 403 || (res.status === 400 && text.includes("invalid_grant"))) {
      error = new InterludeError(`Google refused the service account for ${path}: give it the Firebase Admin role`, "import_source_denied", 0)
    } else if (res.status === 404) {
      error = new InterludeError(`the Firebase project has no ${path}`, "import_source_missing", 0)
    } else {
      error = new InterludeError(`Google failed ${path} (status ${res.status})`, "import_source_failed", 0)
    }
    ;(error as { cause?: unknown }).cause = new Error(text.slice(0, 2048))
    throw error
  }

  async #call<T = unknown>(method: string, url: string, body?: unknown): Promise<T> {
    const token = await this.#accessToken()
    const res = await this.#fetch(url, {
      method,
      headers: { Authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    return (await res.json()) as T
  }

  async #loadUsers(): Promise<SourceUser[]> {
    if (this.#users) return this.#users
    const users: SourceUser[] = []
    let token = ""
    for (;;) {
      const q = new URLSearchParams({ maxResults: "1000" })
      if (token) q.set("nextPageToken", token)
      const page = await this.#call<{ users?: Record<string, unknown>[]; nextPageToken?: string }>(
        "GET", `${this.#ep.identityToolkit}/v1/projects/${encodeURIComponent(this.#project)}/accounts:batchGet?${q}`)
      for (const u of page.users ?? []) {
        users.push(toSourceUser(u))
        this.#uids.add(String(u.localId))
      }
      if (!page.nextPageToken || (page.users ?? []).length === 0) break
      token = page.nextPageToken
    }
    this.#users = users
    return users
  }

  async *users(): AsyncIterable<SourceUser[]> {
    const all = await this.#loadUsers()
    for (let i = 0; i < all.length; i += USER_BATCH) yield all.slice(i, i + USER_BATCH)
  }

  async hashConfig(): Promise<FirebaseHashConfig | null> {
    const cfg = await this.#call<{ signIn?: { hashConfig?: Record<string, unknown> } }>(
      "GET", `${this.#ep.identityToolkit}/admin/v2/projects/${encodeURIComponent(this.#project)}/config`)
    const h = cfg.signIn?.hashConfig
    if (!h || h.algorithm !== "SCRYPT") return null
    return {
      signerKey: stdBase64(String(h.signerKey ?? "")),
      saltSeparator: stdBase64(String(h.saltSeparator ?? "")),
      rounds: Number(h.rounds),
      memoryCost: Number(h.memoryCost),
    }
  }

  async #listCollections(docPath: string): Promise<string[]> {
    const base = docPath ? `${this.#documentsURL}/${docPath.split("/").map(encodeURIComponent).join("/")}` : this.#documentsURL
    const ids: string[] = []
    let pageToken = ""
    for (;;) {
      const page = await this.#call<{ collectionIds?: string[]; nextPageToken?: string }>(
        "POST", `${base}:listCollectionIds`, { pageSize: 300, ...(pageToken ? { pageToken } : {}) })
      ids.push(...(page.collectionIds ?? []))
      if (!page.nextPageToken) return ids.sort()
      pageToken = page.nextPageToken
    }
  }

  /**
   * Every document of a collection path, in path order, after the first
   * `skip`. A subcollection is read through its collection group, keeping
   * only the documents at this path.
   */
  async *#documents(collection: string, skip: number): AsyncIterable<FirestoreDoc[]> {
    const segs = collection.split("/")
    const group = segs.length > 1
    let serverSkip = group ? 0 : skip
    let clientSkip = group ? skip : 0
    let last = ""
    for (;;) {
      const query: Record<string, unknown> = {
        from: [{ collectionId: segs[segs.length - 1], ...(group ? { allDescendants: true } : {}) }],
        orderBy: [{ field: { fieldPath: "__name__" }, direction: "ASCENDING" }],
        limit: tuning.page,
      }
      if (last) query.startAt = { values: [{ referenceValue: last }], before: false }
      else if (serverSkip > 0) query.offset = serverSkip
      serverSkip = 0
      const results = await this.#call<{ document?: FirestoreDoc }[]>("POST", `${this.#documentsURL}:runQuery`, { structuredQuery: query })
      const batch: FirestoreDoc[] = []
      let n = 0
      for (const { document } of results) {
        if (!document) continue
        n++
        last = document.name
        const rel = document.name.replace(this.#documentsPrefix, "")
        if (collectionOf(rel) !== collection) continue
        if (clientSkip > 0) {
          clientSkip--
          continue
        }
        batch.push({ ...document, name: rel })
      }
      if (batch.length > 0) yield batch
      if (n < tuning.page) return
    }
  }

  async describe(): Promise<SourceDescription> {
    if (this.#description) return this.#description
    await this.#loadUsers()
    const queue = await this.#listCollections("")
    const scans = new Map<string, CollectionScan>()
    while (queue.length > 0) {
      const collection = queue.shift()!
      if (scans.has(collection)) continue
      if (scans.size >= 200) throw new InterludeError("the project has more than 200 collections", "import_source_failed", 0)
      const scan = new CollectionScan(this.#uids)
      scans.set(collection, scan)
      const depth = collection.split("/").length
      const children = new Set<string>()
      for await (const docs of this.#documents(collection, 0)) {
        for (const d of docs) scan.add(d)
        if (depth >= tuning.depth) continue
        await eachConcurrently(docs, tuning.listConcurrency, async (d) => {
          for (const id of await this.#listCollections(d.name)) children.add(`${collection}/${id}`)
        })
      }
      queue.push(...[...children].sort())
    }
    this.#description = { tables: [...scans].map(([name, scan]) => scan.table(name)) }
    return this.#description
  }

  #rowText(d: FirestoreDoc): string {
    const parts = [`${JSON.stringify(NAME)}:${JSON.stringify(d.name)}`, `${JSON.stringify(ID)}:${JSON.stringify(d.name.slice(d.name.lastIndexOf("/") + 1))}`]
    const segs = d.name.split("/")
    if (segs.length > 2) parts.push(`${JSON.stringify(PARENT)}:${JSON.stringify(segs.slice(0, -2).join("/"))}`)
    if (d.createTime) parts.push(`${JSON.stringify(CREATED)}:${JSON.stringify(d.createTime)}`)
    if (d.updateTime) parts.push(`${JSON.stringify(UPDATED)}:${JSON.stringify(d.updateTime)}`)
    for (const [k, v] of Object.entries(d.fields ?? {})) parts.push(`${JSON.stringify(k)}:${flattenJSON(v, this.#documentsPrefix)}`)
    return `{${parts.join(",")}}`
  }

  async *rows(collection: string, _orderBy: string | null, skip: number): AsyncIterable<string[]> {
    this.#copied.set(collection, skip)
    let batch: string[] = []
    let bytes = 0
    for await (const docs of this.#documents(collection, skip)) {
      for (const d of docs) {
        const r = this.#rowText(d)
        const size = Buffer.byteLength(r) + 1
        if (size > MAX_BATCH_BYTES) {
          throw new InterludeError(`a document of ${collection} is larger than ${MAX_BATCH_BYTES} bytes, more than one request can carry`, "import_row_too_large", 0)
        }
        if (batch.length === MAX_BATCH_ROWS || bytes + size > MAX_BATCH_BYTES) {
          yield batch
          this.#copied.set(collection, (this.#copied.get(collection) ?? 0) + batch.length)
          batch = []
          bytes = 0
        }
        batch.push(r)
        bytes += size
      }
    }
    if (batch.length > 0) {
      yield batch
      this.#copied.set(collection, (this.#copied.get(collection) ?? 0) + batch.length)
    }
  }

  /** How many documents rows() read: Firestore has no snapshot to count in. */
  async count(collection: string): Promise<number> {
    return this.#copied.get(collection) ?? 0
  }

  async *files(): AsyncIterable<SourceFile> {
    if (!this.#bucket) return
    let pageToken = ""
    for (;;) {
      const q = new URLSearchParams({ maxResults: "1000", fields: "items(name,size,contentType),nextPageToken" })
      if (pageToken) q.set("pageToken", pageToken)
      const page = await this.#call<{ items?: { name: string; size?: string; contentType?: string }[]; nextPageToken?: string }>(
        "GET", `${this.#ep.storage}/storage/v1/b/${encodeURIComponent(this.#bucket)}/o?${q}`)
      for (const it of page.items ?? []) {
        const size = Number(it.size ?? 0)
        // A folder placeholder, or an empty file: nothing to copy.
        if (!(size > 0) || it.name.endsWith("/")) continue
        yield { path: it.name, contentType: it.contentType || "application/octet-stream", sizeBytes: size, public: false }
      }
      if (!page.nextPageToken) return
      pageToken = page.nextPageToken
    }
  }

  async download(file: SourceFile): Promise<FileBody> {
    if (!this.#bucket) throw new InterludeError("the Firebase project has no storage bucket", "import_source_missing", 0)
    const token = await this.#accessToken()
    let res: Response
    try {
      res = await this.#fetch(`${this.#ep.storage}/storage/v1/b/${encodeURIComponent(this.#bucket)}/o/${encodeURIComponent(file.path)}?alt=media`, {
        headers: { Authorization: `Bearer ${token}` },
      })
    } catch (err) {
      const e = err as InterludeError
      if (e.code === "import_source_unreachable") throw e
      throw new InterludeError(`Cloud Storage refused ${file.path}`, "import_source_file_unreadable", 0)
    }
    if (!res.body) throw new InterludeError(`Cloud Storage sent no bytes for ${file.path}`, "import_source_file_unreadable", 0)
    return { stream: res.body, sizeBytes: file.sizeBytes }
  }

  /** The database's released security rules, or none. */
  async report(): Promise<ReportInput> {
    let release: { rulesetName?: string }
    try {
      release = await this.#call("GET", `${this.#ep.rules}/v1/projects/${encodeURIComponent(this.#project)}/releases/cloud.firestore`)
    } catch (err) {
      if ((err as InterludeError).code === "import_source_missing") return {}
      throw err
    }
    const name = release.rulesetName ?? ""
    if (!name.startsWith(`projects/${this.#project}/rulesets/`)) return {}
    const ruleset = await this.#call<{ source?: { files?: { content?: string }[] } }>(
      "GET", `${this.#ep.rules}/v1/${name.split("/").map(encodeURIComponent).join("/")}`)
    const rules = (ruleset.source?.files ?? []).map((f) => `${f.content ?? ""}\n`).join("")
    return { firestoreRules: rules.slice(0, 256 * 1024) }
  }

  async close(): Promise<void> {}
}

function toSourceUser(u: Record<string, unknown>): SourceUser {
  const out: SourceUser = {
    id: String(u.localId),
    email: typeof u.email === "string" ? u.email : undefined,
    emailVerified: u.emailVerified === true,
    displayName: typeof u.displayName === "string" ? u.displayName : undefined,
    avatarUrl: typeof u.photoUrl === "string" ? u.photoUrl : undefined,
    createdAt: millis(u.createdAt),
    lastSignInAt: millis(u.lastLoginAt),
    disabled: u.disabled === true,
    identities: [],
  }
  if (typeof u.passwordHash === "string" && u.passwordHash && typeof u.salt === "string" && u.salt) {
    out.passwordHash = stdBase64(u.passwordHash)
    out.passwordSalt = stdBase64(u.salt)
  }
  for (const p of (u.providerUserInfo ?? []) as { providerId?: string; rawId?: string }[]) {
    // phone, anonymous, SAML and OIDC providers go too; the API counts them
    // as skipped.
    out.identities!.push({ provider: PROVIDERS[p.providerId ?? ""] ?? p.providerId ?? "", providerId: p.rawId ?? "" })
  }
  return out
}

async function eachConcurrently<T>(items: T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) await fn(items[next++]!)
  })
  await Promise.all(workers)
}
