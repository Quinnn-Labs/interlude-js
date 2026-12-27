import { AuthClient } from "./auth"
import { EndUserAuthClient } from "./end-user-auth"
import { InterludeError } from "./errors"
import { normalizeBaseUrl, pickCredentials, requestAs, segment } from "./http"
import { detectStorage, type StorageAdapter } from "./storage-adapter"
import { StorageClient } from "./storage"
import { TableClient } from "./table"
import { EmailsClient } from "./emails"
import { OrgsClient } from "./orgs"
import { ApiKeysClient } from "./apikeys"
import { SchedulesClient } from "./schedules"
import { ImportsClient } from "./imports"
import { WebhooksClient } from "./webhooks"

/**
 * Interlude's API address, which `createClient` uses unless `baseUrl` says
 * otherwise. Exported for what must name it outside the SDK, such as a
 * Content-Security-Policy `connect-src`.
 */
export const DEFAULT_BASE_URL = "https://api.useinterlude.com"

export interface CreateClientOptions {
  /**
   * The project this client acts on. Required for `.auth`, `.table()` and
   * `.storage` — all three are project-scoped in Interlude's REST API.
   *
   * Not a secret: it appears in every request path and is safe in client-side
   * code. The project API key is the secret, and it is not this.
   */
  projectId?: string
  /**
   * The project's publishable key (`il_pk_v1_…`). Required for `.auth`.
   *
   * Public by design — it belongs in your frontend bundle. It names the
   * project and authorises nothing on its own: signing in as an end user is
   * still what grants any access. Unlike the project ID it can be revoked and
   * rotated from the console, which is the reason it exists.
   *
   * Not to be confused with `apiKey`, which is secret and must stay on a
   * server. The `il_pk_` / `il_sk_` prefixes tell them apart at a glance.
   */
  publishableKey?: string
  /**
   * Project API key. Server-side only — it can do anything the project can,
   * so it must never ship in a browser or mobile bundle. Required for
   * `.table()`/`.storage`; never needed for `.auth`.
   */
  apiKey?: string
  /** Overrides the API's base URL — mainly for local development. */
  baseUrl?: string
  /**
   * Overrides session storage. Defaults to localStorage in a browser, or an
   * in-memory (non-persistent) fallback elsewhere — pass your own (e.g.
   * AsyncStorage/SecureStore on React Native) for persistence there.
   */
  storage?: StorageAdapter
  /**
   * Labels the account's sessions under Settings → Sessions, sent as
   * User-Agent on account requests. For Node tools such as the CLI; a browser
   * always sends its own.
   */
  userAgent?: string
}

/**
 * Interlude has two authentication planes and this client keeps them apart:
 *
 *   interlude.auth      — your application's users (project plane)
 *   interlude.account   — the Interlude account that owns the project
 *
 * They are separate objects with separate token storage, and the tokens
 * themselves carry different audiences and signing keys server-side. Neither
 * session can be presented where the other is expected, by accident or
 * otherwise.
 */
export class InterludeClient {
  readonly #baseUrl: string
  readonly #apiKey?: string
  readonly #projectId?: string
  readonly #publishableKey?: string
  readonly #storage: StorageAdapter
  #auth?: EndUserAuthClient

  /**
   * Authentication for the Interlude account that owns projects — signing into
   * Interlude itself, managing API keys, tooling and scripts. Not for your
   * application's users; that is `.auth`.
   */
  readonly account: AuthClient

  constructor(options: CreateClientOptions = {}) {
    this.#baseUrl = normalizeBaseUrl(options.baseUrl ?? DEFAULT_BASE_URL)
    this.#apiKey = options.apiKey
    this.#projectId = options.projectId
    this.#publishableKey = options.publishableKey
    this.#storage = options.storage ?? detectStorage()
    this.account = new AuthClient(this.#baseUrl, this.#storage, { userAgent: options.userAgent })
  }

  /**
   * Authentication for your application's users.
   *
   * Constructed lazily so a client made only for `.account` (a CLI, a
   * provisioning script) does not read storage or start a session restore for
   * a project plane it will never touch.
   */
  get auth(): EndUserAuthClient {
    if (!this.#auth) {
      if (!this.#publishableKey) {
        throw new InterludeError(
          "createClient({ publishableKey }) is required to use .auth — find it on your project's API keys page.",
          "publishable_key_required",
          0
        )
      }
      this.#auth = new EndUserAuthClient(
        this.#baseUrl,
        this.#requireProjectId("auth"),
        this.#publishableKey,
        this.#storage
      )
    }
    return this.#auth
  }

  /**
   * A table's rows. On a server, pass `apiKey`. In a browser, pass
   * `publishableKey`: a signed-in end user then reads and writes rows as
   * themselves, within the table's access rules, and nobody signed in sees
   * only what the table makes public.
   */
  table(name: string): TableClient {
    const projectId = this.#requireProjectId("table")
    const endUser = this.#publishableKey ? { publishableKey: this.#publishableKey, session: this.auth } : undefined
    return new TableClient(this.#baseUrl, projectId, this.#apiKey, this.account, name, endUser)
  }

  /**
   * The project's tables, with the planner's row estimate (null until the
   * table is first analysed). Needs the API key or the owner's account
   * session.
   */
  async listTables(): Promise<{ name: string; rowEstimate: number | null }[]> {
    const projectId = this.#requireProjectId("listTables")
    const credentials = await pickCredentials(this.#apiKey, this.account, undefined)
    const { data } = await requestAs<{ name: string; row_estimate?: number }[]>(
      credentials, this.#baseUrl, `/projects/${segment(projectId)}/tables`, { method: "GET" }
    )
    return (data ?? []).map((t) => ({ name: t.name, rowEstimate: t.row_estimate ?? null }))
  }

  /**
   * Files. On a server, pass `apiKey`. In a browser, pass `publishableKey`: a
   * signed-in end user then uploads and reaches their own files, if the
   * project lets its users upload (`storage.setAccess`).
   */
  get storage(): StorageClient {
    const projectId = this.#requireProjectId("storage")
    const endUser = this.#publishableKey ? { publishableKey: this.#publishableKey, session: this.auth } : undefined
    return new StorageClient(this.#baseUrl, projectId, this.#apiKey, this.account, endUser)
  }

  /**
   * Organizations for your app's users: workspaces with owners, admins and
   * members, and invites by email. In a browser, signed in, it acts as that
   * user; with `apiKey` on a server, as the project.
   */
  get orgs(): OrgsClient {
    const projectId = this.#requireProjectId("orgs")
    const endUser = this.#publishableKey ? { publishableKey: this.#publishableKey, session: this.auth } : undefined
    return new OrgsClient(this.#baseUrl, projectId, this.#apiKey, this.account, endUser, () => (this.#publishableKey ? this.auth.user?.id ?? null : null))
  }

  /** Email to your project's verified users, from your server with `apiKey`. */
  get emails(): EmailsClient {
    return new EmailsClient(this.#baseUrl, this.#requireProjectId("emails"), this.#apiKey)
  }

  /**
   * The project's webhooks: each insert, update or delete on a table POSTed
   * to your server, signed. Managing them needs the project owner's account
   * session (`interlude.account.signIn`). Check each request your server
   * receives with `verifyWebhook`.
   */
  get webhooks(): WebhooksClient {
    return new WebhooksClient(this.#baseUrl, this.#requireProjectId("webhooks"), this.account)
  }

  /**
   * The project's secret API keys: make one for a server or CI, list, revoke
   * or rotate them. Needs the account session of the project's owner or an
   * admin (`interlude.account.signIn`).
   */
  get apiKeys(): ApiKeysClient {
    return new ApiKeysClient(this.#baseUrl, this.#requireProjectId("apiKeys"), this.account)
  }

  /**
   * The project's scheduled jobs: a signed POST to your server on each tick
   * of a cron expression, in your timezone. Managing them needs the project
   * owner's account session (`interlude.account.signIn`). Check each request
   * with `verifyWebhook`: runs are signed the same way.
   */
  get schedules(): SchedulesClient {
    return new SchedulesClient(this.#baseUrl, this.#requireProjectId("schedules"), this.account)
  }

  /**
   * Imports from another backend (ADR-0056). What `npx interlude-sdk import`
   * drives; an app never needs it. Needs a secret key with the OWNER or
   * ADMIN role.
   */
  get imports(): ImportsClient {
    return new ImportsClient(this.#baseUrl, this.#requireProjectId("imports"), this.#apiKey, this.account)
  }

  #requireProjectId(what: string): string {
    if (!this.#projectId) {
      throw new InterludeError(
        `createClient({ projectId }) is required to use .${what}.`,
        "project_id_required",
        0
      )
    }
    return this.#projectId
  }
}

/**
 * Creates an Interlude client.
 *
 * ```ts
 * const interlude = createClient({ projectId: "proj_123", publishableKey: "il_pk_v1_..." })
 * await interlude.auth.signIn({ email, password })
 * ```
 *
 * `projectId` is required for everything except `.account`, and
 * `publishableKey` for `.auth`. `apiKey` belongs only on a server; a browser
 * app uses `.table()` and `.storage` as its signed-in end user.
 */
export function createClient(options: CreateClientOptions = {}): InterludeClient {
  return new InterludeClient(options)
}
