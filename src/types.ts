/**
 * A user of *your* application, signed in through interlude.auth.
 *
 * Distinct from InterludeUser, which is an Interlude account — the person who
 * owns the project. An end user exists only inside one project's pool and has
 * no access to Interlude itself.
 */
export interface EndUser {
  id: string
  projectId: string
  /** Null for a provider sign-in where the provider released no address. */
  email: string | null
  displayName: string | null
  avatarUrl: string | null
  /** True immediately for a provider sign-in — the provider vouched for it. */
  emailVerified: boolean
  lastSignInAt: string | null
  createdAt: string
}

/** An Interlude *account*, as returned by interlude.account — the person who
 * owns projects and signs into the Interlude dashboard. */
export interface InterludeUser {
  accountId: string
  email?: string
  displayName?: string
  avatarUrl?: string
}

/** A row in an Interlude table — free-form, since tables are developer-defined. */
export type Row = Record<string, unknown>

/** A stored file's metadata. downloadUrl is only present on storage.get(). */
export interface StorageObject {
  id: string
  projectId: string
  provider: string
  fileName: string
  contentType: string
  sizeBytes: number
  createdAt: string
  /** Whether anyone with `url` can open it (`upload(file, { public: true })`). */
  public: boolean
  /** The end user who uploaded it, or null when a server or the console did. */
  endUserId: string | null
  /** The permanent public link, for public files only. */
  url?: string
  /** A short-lived link from `get()`, which works for private files too. */
  downloadUrl?: string
}
