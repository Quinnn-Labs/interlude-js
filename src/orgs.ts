import type { TokenSource } from "./auth"
import { InterludeError } from "./errors"
import { pickCredentials, requestAs, segment, type EndUserCredentials } from "./http"

export type OrgRole = "owner" | "admin" | "member"

/** An organization. `role` is the signed-in user's own; null on a server. */
export interface Org {
  id: string
  name: string
  role: OrgRole | null
  createdAt: string
  updatedAt: string
}

export interface OrgMember {
  userId: string
  role: OrgRole
  email: string | null
  displayName: string | null
  joinedAt: string
}

/** A pending invite. `orgName` is set on the invitee's own list (`myInvites`);
 * `email` on the organization's (`invites`). */
export interface OrgInvite {
  id: string
  orgId: string
  orgName?: string
  email?: string
  role: OrgRole
  createdAt: string
  expiresAt: string
}

interface OrgBody { id: string; name: string; role: OrgRole | null; created_at: string; updated_at: string }
interface MemberBody { user_id: string; role: OrgRole; email: string | null; display_name: string | null; joined_at: string }
interface InviteBody { id: string; org_id: string; org_name?: string; email?: string; role: OrgRole; created_at: string; expires_at: string }

const toOrg = (b: OrgBody): Org => ({ id: b.id, name: b.name, role: b.role ?? null, createdAt: b.created_at, updatedAt: b.updated_at })
const toInvite = (b: InviteBody): OrgInvite => ({
  id: b.id, orgId: b.org_id, orgName: b.org_name, email: b.email, role: b.role, createdAt: b.created_at, expiresAt: b.expires_at,
})

/**
 * Organizations for your app's users: workspaces with owners, admins and
 * members, invites by email, and rows that belong to an organization (access
 * rules "org" and "org_admin" with an `orgColumn`).
 *
 * In a browser, signed in as an end user, everything acts as that user: they
 * see their own organizations and change only what their role allows. With
 * the API key on a server, the project sees and manages every organization.
 */
export class OrgsClient {
  readonly #baseUrl: string
  readonly #projectId: string
  readonly #apiKey?: string
  readonly #account: TokenSource
  readonly #endUser?: EndUserCredentials
  readonly #currentUserId: () => string | null

  constructor(
    baseUrl: string,
    projectId: string,
    apiKey: string | undefined,
    account: TokenSource,
    endUser: EndUserCredentials | undefined,
    currentUserId: () => string | null
  ) {
    this.#baseUrl = baseUrl
    this.#projectId = projectId
    this.#apiKey = apiKey
    this.#account = account
    this.#endUser = endUser
    this.#currentUserId = currentUserId
  }

  /**
   * Creates an organization. Signed in, you become its owner. On a server
   * with the API key, name the end user who will own it with `ownerId`.
   *
   * ```ts
   * const acme = await interlude.orgs.create("Acme")
   * await interlude.orgs.invite(acme.id, "ada@acme.com", "admin")
   * ```
   */
  async create(name: string, options: { ownerId?: string } = {}): Promise<Org> {
    return toOrg(await this.#request<OrgBody>("/orgs", "POST", { name, owner_id: options.ownerId }))
  }

  /** The signed-in user's organizations (every one, on a server). */
  async list(): Promise<Org[]> {
    return (await this.#request<OrgBody[]>("/orgs", "GET")).map(toOrg)
  }

  async get(id: string): Promise<Org> {
    return toOrg(await this.#request<OrgBody>(`/orgs/${segment(id)}`, "GET"))
  }

  /** Renames an organization. Owners and admins. */
  async rename(id: string, name: string): Promise<Org> {
    return toOrg(await this.#request<OrgBody>(`/orgs/${segment(id)}`, "PATCH", { name }))
  }

  /** Deletes an organization, its members and invites. Owners only. Rows in
   * your tables that name it stay; they are yours to clean up. */
  async delete(id: string): Promise<void> {
    await this.#request<void>(`/orgs/${segment(id)}`, "DELETE")
  }

  /** Everyone in an organization, with their email and name. Any member. */
  async members(id: string): Promise<OrgMember[]> {
    const rows = await this.#request<MemberBody[]>(`/orgs/${segment(id)}/members`, "GET")
    return rows.map((m) => ({ userId: m.user_id, role: m.role, email: m.email, displayName: m.display_name, joinedAt: m.joined_at }))
  }

  /** Changes a member's role. Owners and admins manage members and admins;
   * only an owner makes someone an owner or changes an owner. */
  async setRole(id: string, userId: string, role: OrgRole): Promise<void> {
    await this.#request<void>(`/orgs/${segment(id)}/members/${segment(userId)}`, "PATCH", { role })
  }

  /** Removes a member. Owners and admins; removing an owner takes an owner. */
  async removeMember(id: string, userId: string): Promise<void> {
    await this.#request<void>(`/orgs/${segment(id)}/members/${segment(userId)}`, "DELETE")
  }

  /** Leaves an organization. The last owner must make someone else owner
   * first (`org_needs_owner`). */
  async leave(id: string): Promise<void> {
    const me = this.#currentUserId()
    if (!me) throw new InterludeError("sign in first: leave() needs the signed-in user", "sign_in_required", 0)
    await this.removeMember(id, me)
  }

  /**
   * Invites an email address. Owners and admins; inviting an owner takes an
   * owner. Interlude sends no email: tell the person yourself. Once they sign
   * in with that address, verified, `myInvites()` lists it.
   */
  async invite(id: string, email: string, role: OrgRole = "member"): Promise<OrgInvite> {
    return toInvite(await this.#request<InviteBody>(`/orgs/${segment(id)}/invites`, "POST", { email, role }))
  }

  /** An organization's pending invites. Owners and admins. */
  async invites(id: string): Promise<OrgInvite[]> {
    return (await this.#request<InviteBody[]>(`/orgs/${segment(id)}/invites`, "GET")).map(toInvite)
  }

  /** Withdraws an invite. Owners and admins. */
  async revokeInvite(id: string, inviteId: string): Promise<void> {
    await this.#request<void>(`/orgs/${segment(id)}/invites/${segment(inviteId)}`, "DELETE")
  }

  /** The signed-in user's pending invites, addressed to their verified email. */
  async myInvites(): Promise<OrgInvite[]> {
    return (await this.#request<InviteBody[]>("/org-invites", "GET")).map(toInvite)
  }

  /** Accepts an invite and returns the organization joined. */
  async acceptInvite(inviteId: string): Promise<Org> {
    return toOrg(await this.#request<OrgBody>(`/org-invites/${segment(inviteId)}/accept`, "POST"))
  }

  /** Declines an invite. */
  async declineInvite(inviteId: string): Promise<void> {
    await this.#request<void>(`/org-invites/${segment(inviteId)}`, "DELETE")
  }

  async #request<T>(path: string, method: string, body?: unknown): Promise<T> {
    const credentials = await pickCredentials(this.#apiKey, this.#account, this.#endUser)
    return (await requestAs<T>(credentials, this.#baseUrl, `/projects/${segment(this.#projectId)}${path}`, { method, body })).data
  }
}
