import type { TokenSource } from "./auth"
import { InterludeError } from "./errors"
import { requestAs, segment, type Credentials } from "./http"

/** What a key may do in its project, as a member with that role could. */
export type ApiKeyRole = "OWNER" | "ADMIN" | "DEVELOPER" | "VIEWER"

/** A project's secret API key, without the key itself. */
export interface ApiKey {
  id: string
  /** The key's visible prefix, to tell keys apart (`il_sk_v1_ab12…`). */
  displayId: string
  name: string
  role: ApiKeyRole
  createdAt: string
  updatedAt: string
  lastUsedAt: string | null
  revokedAt: string | null
}

/** A key as created or rotated: the only time the secret is readable. */
export interface ApiKeyWithSecret {
  id: string
  name: string
  role: ApiKeyRole
  /** The secret key. Store it now; it is never shown again. */
  key: string
  createdAt: string
}

interface KeyBody {
  id: string
  display_id: string
  name: string
  role: ApiKeyRole
  created_at: string
  updated_at: string
  last_used_at: string | null
  revoked_at?: string | null
}

interface SecretBody {
  id: string
  name: string
  role: ApiKeyRole
  key: string
  created_at: string
}

const toKey = (b: KeyBody): ApiKey => ({
  id: b.id, displayId: b.display_id, name: b.name, role: b.role, createdAt: b.created_at,
  updatedAt: b.updated_at, lastUsedAt: b.last_used_at, revokedAt: b.revoked_at ?? null,
})

const toSecret = (b: SecretBody): ApiKeyWithSecret => ({ id: b.id, name: b.name, role: b.role, key: b.key, createdAt: b.created_at })

/**
 * A project's secret API keys, for servers and CI. Managing them needs the
 * account session of the project's owner or an admin
 * (`interlude.account.signIn`, or `npx interlude-sdk login`); an API key
 * cannot make or revoke keys. The same operations as `client.api_keys` in
 * Python and `client.APIKeys` in Go.
 */
export class ApiKeysClient {
  readonly #baseUrl: string
  readonly #projectId: string
  readonly #account: TokenSource

  constructor(baseUrl: string, projectId: string, account: TokenSource) {
    this.#baseUrl = baseUrl
    this.#projectId = projectId
    this.#account = account
  }

  /**
   * Makes a key and returns it with its secret, shown only now. An admin
   * cannot make an OWNER key.
   *
   * ```ts
   * const { key } = await interlude.apiKeys.create({ name: "ci", role: "ADMIN" })
   * ```
   */
  async create(options: { name: string; role: ApiKeyRole }): Promise<ApiKeyWithSecret> {
    return toSecret(await this.#request<SecretBody>("", "POST", { name: options.name, role: options.role }))
  }

  /** Every key of the project, revoked ones included. */
  async list(): Promise<ApiKey[]> {
    return (await this.#request<KeyBody[]>("", "GET")).map(toKey)
  }

  async get(id: string): Promise<ApiKey> {
    return toKey(await this.#request<KeyBody>(`/${segment(id)}`, "GET"))
  }

  /** Revokes a key. Requests with it are refused at once. */
  async revoke(id: string): Promise<void> {
    await this.#request<void>(`/${segment(id)}`, "DELETE")
  }

  /** Replaces a key's secret, keeping its name and role. The old secret stops working at once. */
  async rotate(id: string): Promise<ApiKeyWithSecret> {
    return toSecret(await this.#request<SecretBody>(`/${segment(id)}/rotate`, "POST"))
  }

  async #request<T>(path: string, method: string, body?: unknown): Promise<T> {
    const token = await this.#account.getAccessToken()
    if (!token) {
      throw new InterludeError(
        "managing API keys needs the account session of the project's owner or an admin — call interlude.account.signIn first",
        "account_session_required",
        0
      )
    }
    const credentials: Credentials = { token, issuer: this.#account }
    return (await requestAs<T>(credentials, this.#baseUrl, `/projects/${segment(this.#projectId)}/api-keys${path}`, { method, body })).data
  }
}
