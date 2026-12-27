# Changelog

## 0.21.0

### Changed

- **A single file can be at most 100 MB**, down from 5 GiB. The API applies
  this to every version of the SDK. An import skips larger files and reports
  them (`file_too_large`).
- **`STORAGE_ORIGIN` is now `"https://files.useinterlude.com"`.** Uploads use
  the same address as downloads, so one Content-Security-Policy source covers
  both. A policy built from an older version's value keeps working.

## 0.20.0

### Added

- **`npx interlude-sdk link`**: pick a project once per folder; it is saved in
  `.interlude/project.json` (no secrets; commit it), and every command in that
  folder uses it. `unlink` forgets it. `import` uses it too.
- **`npx interlude-sdk types`**: TypeScript interfaces for every table, typed
  as rows actually arrive. `--out src/interlude.ts`.
- **`npx interlude-sdk tables`** and **`rows export <table>`**: list tables
  and columns, and write every row as JSON, NDJSON or CSV.
- **`npx interlude-sdk keys`**: list, `create --name --role`, `rotate` and
  `revoke` a project's secret keys; a new secret is printed once on stdout.
- `interlude.apiKeys`: the same key management in code, as in the Python and
  Go SDKs.

## 0.19.0

### Added

- **`npx interlude-sdk login`**: signs your terminal in to your Interlude
  account. It shows a code and opens the dashboard, where you approve it; no
  password in the terminal and no key to copy. Also `logout`, `whoami`, and
  `projects` (names and ids). The session is an ordinary one, listed under
  Settings → Sessions, and kept in `~/.config/interlude/credentials.json`.
- `npx interlude-sdk import` runs as the signed-in account when
  `INTERLUDE_API_KEY` is not set, and takes `--project` as well as
  `INTERLUDE_PROJECT_ID`.
- `interlude.account.signInWithDevice({ clientName, onCode, signal })`, for
  any tool on a device without a browser, and `interlude.account.projects()`.
- `createClient({ userAgent })`: labels the account's sessions from Node.
- Installed globally, the command is also `interlude`.

## 0.18.0

### Added

- **`npx interlude-sdk import firebase`**: copies a Firebase project into an
  Interlude project with a service account key (`--service-account` or
  `FIREBASE_SERVICE_ACCOUNT`): every Firestore collection and subcollection
  as a table, document references kept as row ids that still join,
  Firebase Authentication users with their passwords (Firebase's scrypt,
  checked once at sign-in, then rehashed), Cloud Storage files, and
  suggested access rules for its security rules. Resumable with `--resume`.
- `interlude.imports.setHashConfig()`, and `report()` takes a
  `firestoreRules` source.

### Changed

- `ImportSourceReader` has `report()` and `hashConfig()` in place of
  `policies()`.

## 0.17.0

### Added

- **`npx interlude-sdk import neon`, `import aiven` and `import postgres`**:
  copy the tables and rows of any Postgres into an Interlude project, from
  `SOURCE_DB_URL` or `--db-url`, with `--schema` and `--resume` as for
  Supabase.

### Fixed

- The importer reads `sslmode` as psql does: `require` encrypts without
  checking the certificate against a public authority. It took `require`
  for `verify-full` before, and refused Aiven's certificates and Supabase's
  pooler's.

## 0.16.0

### Added

- **`npx interlude-sdk import supabase`**: copies a Supabase project into an
  Interlude project, from your own machine: tables and rows, auth users with
  their passwords, storage files with their owners, and suggested access rules
  for its RLS policies. Resumable with `--resume`. Postgres is read with `pg`,
  bundled into the command alone, so the package still has no runtime
  dependencies (ADR-0056).
- `interlude.imports`, the client the command drives.
- **`interlude.auth.deleteAccount()`**: the signed-in user deletes their own
  account, as Apple's and Google's store rules require of apps that offer
  sign-up. Their sessions end; files stay with the project and rows that
  name them are kept.

## 0.15.0

### Added

- **Sign-in inside a mobile app, with no client IDs.** `signInWithGoogle`,
  `signInWithApple` and `signInWithGithub` take
  `{ redirectTo, openAuthSession }`: the sign-in runs in the system's sign-in
  browser (Expo's `openAuthSessionAsync`) and returns to an app link such as
  `myapp://auth`, listed under Allowed sites. They resolve with the user, or
  `null` if the user closed the browser. It works on Interlude's shared
  Google and Apple apps, and PKCE protects the code (ADR-0052).

### Changed

- **Provider sign-in returns to the page it started from.**
  `signInWithGoogle()`, `signInWithGithub()` and `signInWithApple()` now send
  the current page as the return address when no `redirectTo` is given, so
  there is no callback URL to register. `localhost` works with no setup; a
  deployed site is added once under Allowed sites in the dashboard. A stale
  `?code=` on the current page is dropped from the return address.

## 0.14.0

### Removed

- 0.13.0's preview APIs, published before they were ready. Upgrade from
  0.13.0; nothing else changed.

## 0.12.0

### Added

- **Scheduled jobs**, `interlude.schedules`: `create`, `list`, `get`,
  `update`, `rotateSecret`, `delete`, `runNow`, `runs`. On each tick of a
  cron expression, in your timezone, Interlude POSTs a signed request to
  your URL. Needs the project owner's account session.
- **`verifyWebhook<T>()`** is generic: check a scheduled run with
  `verifyWebhook<SchedulePayload>(...)`.

## 0.11.0

### Added

- **An MCP server**, `npx -p interlude-sdk interlude-mcp`, so AI coding tools
  can list tables, describe columns and query rows. Read-only unless started
  with `--allow-writes`.
- **`interlude.listTables()`** and **`table(name).columns()`**.
- **Email verification and password reset**: `auth.requestEmailVerification()`,
  `auth.verifyEmail(code)`, `auth.requestPasswordReset(email)`,
  `auth.resetPassword({ email, code, password })`.
- **`interlude.emails.send(...)`**, with the API key: email your project's
  verified users, within the plan's monthly allowance.

## 0.10.0

### Added

- **Organizations.** `interlude.orgs`: `create`, `list`, `get`, `rename`,
  `delete`, `members`, `setRole`, `removeMember`, `leave`, `invite`,
  `invites`, `revokeInvite`, `myInvites`, `acceptInvite`, `declineInvite`.
  Signed in, it acts as the user; with the API key, as the project.
- **`setAccess({ orgColumn, ... })`** with the modes `"org"` (members of the
  row's organization) and `"org_admin"` (its owners and admins).

## 0.9.0

### Added

- **Realtime.** `table(name).on("insert" | "update" | "delete" | "*", callback,
  { onConnect, onError })` streams a table's row changes as they happen and
  returns `{ unsubscribe }`. Each subscriber hears only rows the table's
  access rules let them read. It reconnects by itself; changes made while
  disconnected are not replayed. `table(name).setRealtime(true)`, as the
  project owner, turns it on for a table.
- **Webhooks.** `interlude.webhooks.create / list / get / update /
  rotateSecret / delete / deliveries`, as the project owner: each change on a
  table POSTed to your URL, signed, and retried for about a day.
- **`verifyWebhook({ body, signature, secret })`** checks a webhook request
  and returns its payload. Runs wherever Web Crypto does.

## 0.8.0

### Changed

- **`STORAGE_ORIGIN` changed.** Downloads and public links are now served
  from `files.useinterlude.com`. It holds two sources, separated by
  a space, so it still drops into a CSP directive as it is. Rebuild any app
  whose Content-Security-Policy used 0.7.0's value, or its uploads and images
  are blocked. Nothing else changes.

## 0.7.0

### Added

- **Your app's users can upload files.** In a browser on the publishable key,
  `storage.upload`, `list`, `get` and `delete` act as the signed-in user, who
  reaches only their own files. Off until the project turns it on with
  `storage.setAccess({ endUserUploads: true, maxFileBytes, maxUserBytes,
  contentTypes })`, with the owner's account session. `storage.getAccess()`
  reads the rules back.
- **Public files.** `upload(file, { public: true })` gives the file a
  permanent link, `obj.url`, that anyone can open with no key or session:
  right for an `<img src>`. `storage.publicUrl(id)` builds it from a stored ID.
  Files are private by default, and public is fixed at upload.
- **`STORAGE_ORIGIN`**, where file bytes are served from, for a
  Content-Security-Policy's `img-src` and `connect-src`.
- `StorageObject` has `public`, `endUserId` and `url`.

## 0.6.0

### Added

- **A manager column in access rules.** ``managerColumn`` names a second `uuid`
  column, and the new `"owner_or_manager"` rule lets a row through for the
  user in either column. It is for `select` and `delete` only, so a manager
  can see and remove a row but never write one in someone else's name. Use it
  when a row belongs to one user and concerns another: a claim on a wishlist,
  which the list's owner may clear.

### Changed

- `create` works with the project owner's account session as well as the API
  key, so a setup script can do everything with one sign-in.

## 0.5.0

### Added

- **`table(name).create(columns)`** creates a table and any columns it lacks,
  and leaves what exists alone, so a setup script can run again. Needs the API
  key.
- **`DEFAULT_BASE_URL`**, Interlude's API address, for what must name it
  outside the SDK, such as a Content-Security-Policy:
  `connect-src 'self' ${process.env.NEXT_PUBLIC_INTERLUDE_API_URL || DEFAULT_BASE_URL}`.
- **`table(name).setAccess(rules)`** sets a table's access rules for your
  app's users. Needs the project owner's account session.

With these, nothing an app does with Interlude needs a hand-written request.
The guide (`SKILL.md`) no longer shows `curl` or `fetch` to the API.

## 0.4.0

### Added

- **`auth.getUser(token)` tells your server who sent a request.** Pass the
  user's access token, or the request's whole `Authorization` header. It
  returns the user, or `null` for a missing, expired or forged token and for a
  disabled user, and never touches the client's own session. This replaces the
  hand-written `fetch` to `/auth/me` the docs used to recommend. Python and Go
  have had the same method as `auth.get_user` and `Auth.GetUser`.

## 0.3.1

### Added

- **`SKILL.md` ships in the package**, at `node_modules/interlude-sdk/SKILL.md`.
  It tells coding agents (Claude Code, Cursor and others) how to use this
  version of the SDK correctly: which key goes where, setting up tables and
  access rules, end-user sign-in, error codes and common mistakes. The same
  text is published at https://useinterlude.com/llms-full.txt.

## 0.3.0

### Added

- **End users can use `table()`.** With `publishableKey` set and someone
  signed in through `.auth`, rows are read and written as that user, within
  the table's access rules. Nobody signed in reaches only public tables. A
  secret `apiKey`, when given, still wins, and the publishable key is never
  sent with it.
- **`table().page()`** returns `{ rows, hasMore }`. `list()` returns only the
  rows, so there was no way to tell the last page from a full one.

### Fixed

- **IDs and table names are encoded into the URL.** A row ID, object ID or
  table name containing `/`, `?`, `#` or `../` used to be pasted into the path
  as is, so the request (API key included) could reach a different endpoint
  than the method named. Each value now stays inside its own path segment.
- **`InterludeError.details`.** The API's extra error facts are kept. For
  `row_count_mismatch` from `updateMatching()` or `deleteMatching()` it is
  `{ expected, actual }`, which the docs already promised and the SDK used to
  drop.
- **A session survives a wrong device clock.** The SDK judges a token's
  expiry on the device's clock. When the API refused a token that clock still
  called fresh, restoring a session on load deleted it from storage, refresh
  token and all, so the user was signed out on every reload. It now refreshes
  and loads the user again, and ends the session only if the refresh token is
  refused too. Both `.account` and `.auth`.
- **`table()` and `storage` retry once after a refused account token**, with
  a renewed one, instead of failing every request until the stored expiry
  passes. `.auth.authenticatedRequest()` already did this, and no longer
  retries with the very token that was just refused.
- **A wrong API key says so.** A refused key now fails with
  `invalid_api_key` rather than a bare `unauthenticated` (API change).
- **A `baseUrl` with a trailing slash works.** `http://localhost:8080/` used to
  produce `//projects/...` URLs that the API does not route.

## 0.2.0

The first release under the name `interlude-sdk`, and the release where
`interlude.auth` becomes your application's users rather than your Interlude
account.

### Breaking

**Renamed to `interlude-sdk`.** `interlude` on npm belongs to an unrelated
package from 2012, and the `@interlude` scope is owned by someone else, so
neither was publishable.

```diff
- import { createClient } from "interlude"
+ import { createClient } from "interlude-sdk"
```

**`interlude.auth` is now end-user authentication.** It signs in the people who
use *your* app. Account authentication — signing into Interlude itself — moved
to `interlude.account` with its surface unchanged.

```diff
- interlude.auth.signIn({ email, password })     // your Interlude account
+ interlude.account.signIn({ email, password })  // unchanged, new name
+ interlude.auth.signIn({ email, password })     // your app's users
```

The two hold separate sessions under separate storage keys, and their tokens
carry different audiences and signing keys server-side. Neither can be
presented where the other is expected.

**`.auth` requires `projectId` and `publishableKey`.**

```ts
const interlude = createClient({
  projectId: "proj_...",
  publishableKey: "il_pk_v1_...",
})
```

Both are public and belong in your frontend. The publishable key names the
project and authorises nothing on its own; find it on your project's API keys
page. Your project API key (`il_sk_...`) is the secret one and stays on a
server.

### Added

- **End-user auth**: `signUp`, `signIn`, `signOut`, `getUser`, `signInWithGoogle`,
  `signInWithGithub`, and `completeSignIn()` — which reads the one-time code
  from the URL after a provider redirect, exchanges it, and cleans the address
  bar. Call it unconditionally on boot; with no `?code=` it resolves to `null`.
- **Automatic session refresh.** Tokens renew before expiry, and a token the
  server rejects anyway is refreshed and the request retried once. Concurrent
  callers share a single refresh rather than issuing one each. A failed refresh
  clears the session and surfaces the original error — there is no retry loop.
- `EndUser` type, and `authenticatedRequest` for Interlude endpoints the SDK
  does not yet wrap.

### Notes

`.table()` and `.storage` still authenticate as the project, not as the
signed-in end user — they need `apiKey` and belong on a server. Per-user row
access is enforced by the API, but the SDK does not yet carry an end user's
identity to it.
