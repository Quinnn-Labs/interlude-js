---
name: interlude
description: Build apps on Interlude, a Backend-as-a-Service (Postgres tables with per-user row access, end-user auth, file storage), with the interlude-sdk JavaScript/TypeScript package. Use when code imports interlude-sdk, mentions useinterlude.com, an il_pk_ or il_sk_ key, or a project ID from Interlude, or when the user asks to add sign-in, a database table or file uploads with Interlude.
---

# Interlude

Interlude gives an app a backend without one to run: Postgres tables with
row-level access rules, sign-in for the app's own users, and file storage. It
is reached over a REST API at `https://api.useinterlude.com`, and from
JavaScript or TypeScript through `interlude-sdk`. This file describes
`interlude-sdk` 0.3.

```bash
npm install interlude-sdk
```

It has no dependencies and runs unchanged in browsers, Node, Bun, Deno and
React Native.

## The three credentials, and where each one goes

Get all three from the project's page in the Interlude dashboard
(https://useinterlude.com/projects).

| Credential | Looks like | Secret? | Where it goes |
|---|---|---|---|
| Project ID | a UUID | no | anywhere |
| Publishable key | `il_pk_v1_…` | **no** | browser and mobile code |
| API key | `il_sk_v1_…` | **yes** | servers only, from an environment variable |

Rules that are never broken:

- **Never put an `il_sk_` key in code that reaches a browser or a mobile app**,
  not even behind a build flag. It can do anything the project can. If you
  see one in frontend code, move it to a server and tell the user to rotate it.
- **Never pass `apiKey` and `publishableKey` to the same client in frontend
  code.** A browser client gets `projectId` and `publishableKey` only.
- The publishable key is safe to commit and to ship. It names the project and
  authorises nothing: users still sign in, and every row is still checked
  against the table's access rules.

## Pick the client for where the code runs

```ts
import { createClient } from "interlude-sdk"

// Browser or mobile app: acts as whoever signed in through interlude.auth.
const interlude = createClient({
  projectId: "YOUR_PROJECT_ID",
  publishableKey: "il_pk_v1_...",
})

// Server, script or API route: acts as the whole project.
const interlude = createClient({
  projectId: process.env.INTERLUDE_PROJECT_ID,
  apiKey: process.env.INTERLUDE_API_KEY,
})
```

`table()` sends, in this order of preference: the API key if the client has
one; otherwise the signed-in end user's session; otherwise nothing but the
publishable key, which only sees tables whose `select` rule is `public`.

## Signing in the app's users (`interlude.auth`)

Needs `projectId` and `publishableKey`.

```ts
await interlude.auth.signUp({ email, password, displayName })
await interlude.auth.signIn({ email, password })
await interlude.auth.signOut()

// Deletes the signed-in user's account and signs them out. App stores
// require it of apps with sign-up; put it behind a confirmation. Files stay
// with the project, rows that name the user are kept. Cannot be undone.
await interlude.auth.deleteAccount()

interlude.auth.user              // EndUser | null
const stop = interlude.auth.onChange((user) => { /* re-render */ })

// A stored session is restored asynchronously after createClient().
await interlude.auth.ready
```

An `EndUser` is `{ id, projectId, email, displayName, avatarUrl,
emailVerified, lastSignInAt, createdAt }`. `id` is a UUID: it is the value to
store in an owner column.

Google, GitHub and Apple are two calls, because the browser leaves and comes
back. Each provider must first be turned on for the project in the dashboard.
Users return to the page they started from. `localhost` always works; a
deployed site must be added once under Allowed sites on the dashboard's
Authentication screen, and then every page on it works.

```ts
// On the sign-in button:
interlude.auth.signInWithGoogle()        // or signInWithGithub(), signInWithApple()
interlude.auth.signInWithGoogle({ redirectTo: "https://app.example.com/welcome" })  // another page

// Wherever the app starts (safe to call on every load; null when there is no ?code=):
const user = await interlude.auth.completeSignIn()
```

In React Native, sign in through the system's sign-in browser. It works on
Interlude's shared Google and Apple apps, so the app needs no client IDs:
list the app's link scheme (such as `myapp://`) under Allowed sites, then

```ts
import * as WebBrowser from "expo-web-browser"

const user = await interlude.auth.signInWithGoogle({   // or signInWithApple
  redirectTo: "myapp://auth",
  openAuthSession: async (url, redirectTo) => {
    const r = await WebBrowser.openAuthSessionAsync(url, redirectTo)
    return r.type === "success" ? r.url : null        // null: the user closed it
  },
})
```

The SDK protects the code with PKCE. It needs `crypto.getRandomValues`
(import `react-native-get-random-values` first on older React Native).
An app with its own Google or Apple client IDs can instead pass a token from
the platform SDK: `signInWithGoogleNative(idToken)`,
`signInWithAppleNative(identityToken, { givenName, familyName })`.

Sessions refresh themselves. Do not read expiry or call a refresh endpoint.

### Calling your own backend as the signed-in user

```ts
// Frontend
const token = await interlude.auth.getAccessToken()
await fetch("/api/orders", { headers: { Authorization: `Bearer ${token}` } })
```

```ts
// Your server: ask Interlude whose token it is. Never decode it yourself.
// The server client needs projectId and publishableKey (plus apiKey for tables).
const endUser = await interlude.auth.getUser(request.headers.get("authorization"))
if (!endUser) return unauthorized()   // missing, expired or forged token, or a disabled user
// endUser.id is the user's ID
```

## Tables

### Creating a table and its columns

Once, from a server or a setup script, with the API key. Safe to run again:
it creates the table and any missing columns and leaves the rest alone.

```ts
const interlude = createClient({ projectId, apiKey: process.env.INTERLUDE_API_KEY })

await interlude.table("todos").create({
  owner_id: { type: "uuid", nullable: false },
  title: { type: "text", nullable: false },
  done: { type: "boolean", nullable: false, default: false },
  note: "text",
})
```

- Every table already has `id` (UUID, generated), `created_at` and
  `updated_at`. Never create, write or rename these.
- Table and column names are lowercase `snake_case`, at most 63 characters,
  and not SQL keywords (`order`, `user`, `select` …).
- Column types: `text`, `integer`, `bigint`, `numeric`, `boolean`, `uuid`,
  `jsonb`, `date`, `timestamptz`.
- A column is its type, or `{ type, nullable?, unique?, default? }`.
  `nullable` defaults to true; `default` is checked against the type.

### Who can read and write rows: access rules

A new table gives end users **no access at all**. Only the API key (and the
project's own members) can touch it until rules are set. Rules are set per
table, with all four operations named each time:

```ts
{ ownerColumn: "owner_id", select: "owner", insert: "owner", update: "owner", delete: "owner" }
```

- `owner`: only rows whose `ownerColumn` equals the signed-in user's `id`.
- `none`: end users may not do this.
- `public`: allowed for `select` only. Anyone with the publishable key can
  read every row, signed in or not.
- `owner_or_manager`: for `select` and `delete` only. Rows whose
  `ownerColumn` **or** `managerColumn` equals the signed-in user's `id`.
- `ownerColumn` must be a `uuid` column you created. It is required when any
  operation is `owner` or `owner_or_manager`.
- `managerColumn` is a second `uuid` column naming another user the row
  concerns. It is required when any operation is `owner_or_manager`, and
  refused when none is.

Use a manager column when a row belongs to one user but another should be
able to see or remove it. A claim on a wishlist belongs to whoever claimed
(they alone may create it), but the list's owner may clear it:

```ts
// claims: claimer_id uuid, item_id uuid, list_owner uuid
{
  ownerColumn: "claimer_id", managerColumn: "list_owner",
  select: "owner_or_manager", insert: "owner", update: "none", delete: "owner_or_manager",
}
```

`insert` and `update` can never be `owner_or_manager`: the manager could then
write a row in someone else's name.

Setting rules needs the project owner's **account session**, not the API key.
Run it once from a script:

```ts
import { createClient } from "interlude-sdk"

const interlude = createClient({ projectId: PROJECT_ID })
await interlude.account.signIn({ email: OWNER_EMAIL, password: OWNER_PASSWORD })

await interlude.table("todos").setAccess({
  ownerColumn: "owner_id", select: "owner", insert: "owner", update: "owner", delete: "owner",
})
```

### Reading and writing rows

```ts
const todos = interlude.table("todos")

// As an end user, set the owner column yourself on insert. An owner rule
// rejects a row that names someone else.
await todos.insert({ title: "Buy milk", owner_id: interlude.auth.user!.id })

await todos.get(id)                       // id is the row's UUID
await todos.update(id, { done: true })
await todos.delete(id)

const rows = await todos.list({
  filters: [
    { column: "done", op: "eq", value: false },
    { column: "title", op: "contains", value: "milk" },
  ],
  orderBy: "created_at",
  order: "DESC",
  limit: 20,                              // 1 to 1000
  offset: 0,
})

// Paging: there is no total count. Loop until hasMore is false.
for (let offset = 0, more = true; more; offset += 100) {
  const { rows, hasMore } = await todos.page({ limit: 100, offset })
  more = hasMore
}

await todos.summarize({ measure: "count", groupBy: "done" })
// { groups: [{ key: false, value: 12 }, { key: true, value: 30 }], truncated: false }
await todos.summarize({ measure: "sum", column: "amount", filters: [...] })
```

Filters are ANDed. Operators: `eq`, `neq`, `gt`, `gte`, `lt`, `lte` (not on
`boolean`, `uuid` or `jsonb`), `contains` (case-insensitive, `text` only),
and `is` with value `"null"` or `"not_null"`. Filters only narrow what the
access rules already allow.

Changing or deleting many rows at once needs the API key and says how many
rows it expects to touch. If the filters match a different number, nothing
changes:

```ts
await todos.updateMatching({ done: true }, {
  filters: [{ column: "title", op: "contains", value: "milk" }],
  expected: 3,
})
await todos.deleteMatching({ filters: [{ column: "done", op: "eq", value: true }], expected: 30 })
// On a mismatch: InterludeError code "row_count_mismatch", details { expected, actual }.
```

Count first with `summarize({ measure: "count", filters })` and pass that
number. Do not guess `expected`.

## Storage

Files are uploaded straight to storage, not through the API. With the API key
(server) every call reaches every file in the project.

```ts
const obj = await interlude.storage.upload(file)                  // a File
await interlude.storage.upload(blob, { fileName: "report.pdf" })  // a Blob needs a name
await interlude.storage.list()
const { downloadUrl } = await interlude.storage.get(obj.id)       // time-limited URL
await interlude.storage.delete(obj.id)
```

In a browser, a signed-in user uploads as themselves on the publishable key,
and `list`, `get` and `delete` reach only their own files. Uploads from users
are off until the project turns them on, once, from a setup script with the
owner's account session:

```ts
await owner.storage.setAccess({
  endUserUploads: true,
  maxFileBytes: 5 * 1024 * 1024,   // per file (default)
  maxUserBytes: 50 * 1024 * 1024,  // per user, all files (default)
  contentTypes: ["image/jpeg", "image/png", "image/webp"], // [] accepts any
})
```

For something a page shows to visitors, like a photo, upload it public and
keep its ID in a row:

```ts
const photo = await interlude.storage.upload(file, { public: true })
await interlude.table("items").insert({ ..., photo: photo.id })
img.src = interlude.storage.publicUrl(row.photo) // permanent; no key or session needed
```

Public is fixed at upload; private is the default. Deleting the file is the
only way to take a public link down. A Content-Security-Policy needs
`STORAGE_ORIGIN` (exported) in `img-src` and `connect-src`, beside
`DEFAULT_BASE_URL`.

## Email: verification, password reset, and messages to your users

Interlude emails your users six-digit codes; they type them into your app.

```ts
// Verify the signed-in user's address
await interlude.auth.requestEmailVerification()
await interlude.auth.verifyEmail(codeTheyTyped)        // throws invalid_code if wrong

// Forgot password (no session needed)
await interlude.auth.requestPasswordReset(email)        // same answer whether or not the account exists
await interlude.auth.resetPassword({ email, code, password: newPassword }) // signs out every session
```

From your server, with the API key, email your own users who have verified
their address (welcome, receipts, notifications):

```ts
await interlude.emails.send({ toUserId: order.user_id, subject: "Your order shipped", html: "<p>On its way.</p>" })
```

Only verified users of the project can be emailed. Sends count against the
plan's monthly allowance (Free 50, Pro 3,000, Scale 10,000;
`email_limit_reached` when spent); codes are free and unlimited. The sender
reads as your project's name; pass `replyTo` to receive replies.

## Organizations: workspaces for your users

For B2B apps: your users create organizations, invite colleagues, and share
rows that belong to the organization. Roles are `owner`, `admin`, `member`.

```ts
const acme = await interlude.orgs.create("Acme")          // the signed-in user owns it
await interlude.orgs.invite(acme.id, "ada@acme.com", "admin")
// Interlude sends no email: tell Ada in your own app. Once she signs in
// with that address, verified:
const [invite] = await interlude.orgs.myInvites()
await interlude.orgs.acceptInvite(invite.id)

await interlude.orgs.list()                  // my organizations, with my role
await interlude.orgs.members(acme.id)        // { userId, role, email, displayName }
await interlude.orgs.setRole(acme.id, userId, "member")
await interlude.orgs.leave(acme.id)          // the last owner must hand over first
```

Rows that belong to an organization: give the table a uuid column and an
`org` rule (as the owner, like any `setAccess`):

```ts
await interlude.table("documents").create({ org_id: { type: "uuid", nullable: false }, title: "text" })
await interlude.table("documents").setAccess({
  orgColumn: "org_id", select: "org", insert: "org", update: "org", delete: "org_admin",
})
await interlude.table("documents").insert({ org_id: acme.id, title: "Plan" }) // members only
```

`org` admits every member of the row's organization, `org_admin` only its
owners and admins. A user cannot create or move a row into an organization
they are not in. On a server with the API key, `interlude.orgs` sees every
organization, and `create(name, { ownerId })` makes one for a user.

## Realtime: live row changes

Turn realtime on for a table once (the owner's account session, like
`setAccess`, or the switch on the table's page in the dashboard), then
subscribe from the app:

```ts
await interlude.table("messages").setRealtime(true) // setup script, as the owner

// in the app, as the signed-in user
const sub = interlude.table("messages").on("insert", ({ record }) => {
  addToChat(record)
}, {
  onConnect: () => reloadMessages(), // changes while disconnected are not replayed
  onError: (err) => console.error(err.code), // e.g. realtime_not_enabled
})
sub.unsubscribe() // when the screen closes
```

`on()` takes `"insert"`, `"update"`, `"delete"` or `"*"`. Each subscriber
hears only rows the table's access rules let them read: with
`select: "owner"`, a user hears only their own rows' changes. A delete
arrives as `{ type: "delete", record: null, oldRecord: { id } }`. The SDK
reconnects by itself. It is a live view, not a log: re-read in `onConnect`,
and use webhooks for work that must happen. Needs a `fetch` that can stream
responses (browsers, Node 18+, Bun, Deno).

## Webhooks: row changes to your server

Interlude POSTs each insert, update or delete on a table to your URL,
signed, and retries for about a day until it answers 2xx. Use it for payment
records, notifications and follow-up work, without polling. Create one as
the owner (or on the dashboard's Webhooks page):

```ts
const hook = await interlude.webhooks.create({
  table: "orders", events: ["insert"], url: "https://example.com/hooks/interlude",
})
// hook.secret is shown only now: store it as INTERLUDE_WEBHOOK_SECRET on the receiver
```

On the receiver, verify before trusting the body. Pass the raw body, not
parsed JSON:

```ts
import { verifyWebhook } from "interlude-sdk"

export default {
  async fetch(request: Request, env: Env) {
    const event = await verifyWebhook({
      body: await request.text(),
      signature: request.headers.get("Interlude-Signature"),
      secret: env.INTERLUDE_WEBHOOK_SECRET,
    })
    if (event.type === "insert") await fulfil(event.record)
    return new Response(null, { status: 204 })
  },
}
```

The payload is `{ id, webhook_id, type, table, record, old_record, created_at }`.
A retry has the same `id`: skip one you have handled. The URL must be
`https://` and public. Interlude does not run your code: point the webhook
at a server or serverless function of your own.

## Scheduled jobs: your server, on a clock

Interlude POSTs to your URL on each tick of a cron expression, read in the
timezone you choose. Use it for nightly cleanups, digests and syncs instead
of running a cron server. Create one as the owner (or on the dashboard's
Schedules page):

```ts
const job = await interlude.schedules.create({
  name: "nightly cleanup",
  cron: "0 2 * * *",          // minute hour day month weekday, or @hourly, @daily, @weekly, @monthly
  timezone: "Africa/Lagos",   // IANA name; default UTC
  url: "https://example.com/jobs/cleanup",
  body: { job: "cleanup" },   // optional, sent with every run
})
// job.secret is shown only now: store it as INTERLUDE_SCHEDULE_SECRET
```

Runs are signed exactly like webhooks, so verify them the same way:

```ts
import { verifyWebhook, type SchedulePayload } from "interlude-sdk"

const run = await verifyWebhook<SchedulePayload>({
  body: await request.text(),
  signature: request.headers.get("Interlude-Signature"),
  secret: env.INTERLUDE_SCHEDULE_SECRET,
})
// run.id, run.schedule, run.scheduled_for, run.body
```

The receiver has 30 seconds to answer; for longer work, answer 202 and carry
on. A failed run is retried after 1 and 5 minutes with the same `id`. Missed
ticks (if Interlude was down) collapse into one run. `schedules.runNow(id)`
sends a run immediately, to test the endpoint. At most 20 per project.

## MCP: let your AI coding tool see the project

`interlude-sdk` includes an MCP server, so Claude Code, Cursor or Windsurf can
list your tables, read their columns and query rows while you build. Use a
VIEWER key on a development project:

```bash
claude mcp add interlude -e INTERLUDE_PROJECT_ID=your-project-id -e INTERLUDE_API_KEY=il_sk_... -- npx -y -p interlude-sdk interlude-mcp
```

In Cursor or Windsurf, the same command and environment go in the MCP
settings (`"command": "npx", "args": ["-y", "-p", "interlude-sdk", "interlude-mcp"]`).

Tools: `list_tables`, `describe_table`, `query_rows`, `get_row`, `summarize`.
It never changes data unless started with `--allow-writes`, which adds
`insert_row`, `update_row` and `delete_row`, and even then only what the key's
role allows.

## Your account from the terminal: `npx interlude-sdk login`

```bash
npx interlude-sdk login      # shows a code and opens the dashboard; approve it there
npx interlude-sdk whoami
npx interlude-sdk projects   # project names and ids, for --project
npx interlude-sdk logout
```

The terminal gets an ordinary session for your account, shown under
Settings → Sessions as "Terminal on <machine>" and signed out there or with
`logout`. It is kept in `~/.config/interlude/credentials.json` (owner-only;
`INTERLUDE_CONFIG_DIR` moves it). Commands that need a project, like
`import`, take `--project <id>` and run as you, with your role in that project.
On a server or in CI, use a secret key (`INTERLUDE_API_KEY`) instead.
`--no-browser` prints the link rather than opening it, for a machine reached
over ssh. Installed globally (`npm i -g interlude-sdk`), the command is also
`interlude`.

In your own Node tool, `interlude.account.signInWithDevice({ clientName, onCode })`
does the same.

### Working on one project

```bash
npx interlude-sdk link acme-store        # once per repository; writes .interlude/project.json
npx interlude-sdk tables                 # tables, or `tables orders` for its columns
npx interlude-sdk types --out src/interlude.ts
npx interlude-sdk rows export orders --format csv --out orders.csv
KEY=$(npx interlude-sdk keys create --name ci --role ADMIN)   # printed once; store it in CI secrets
npx interlude-sdk keys                   # list; `keys rotate <id>`, `keys revoke <id>`
```

- The project comes from `--project`, then `INTERLUDE_PROJECT_ID`, then the
  nearest `.interlude/project.json`. The link file holds no secrets; commit it.
- `types` writes one interface per table and a `Tables` map. `table()` is not
  generic, so apply them with `as`: `(await interlude.table("orders").list()) as Orders[]`.
- Data goes to stdout and messages to stderr, so output pipes cleanly.
- `tables`, `rows export` and `types` take `INTERLUDE_API_KEY` in CI; `keys`
  always needs `login`.
- In code, `interlude.apiKeys` (`create`, `list`, `get`, `rotate`, `revoke`)
  manages keys with the owner's or an admin's account session.

## Moving from Supabase or Firebase: `npx interlude-sdk import`

Copies a Supabase project into an Interlude project: tables and rows, auth
users with their passwords (they sign in with the same password), storage
files with their owners, and a report of the RLS policies beside suggested
access rules. Run it on your own machine; your Supabase credentials never
leave it. Sign in with `npx interlude-sdk login` as the project's owner or an
admin (or use a secret key with the ADMIN or OWNER role), on an empty project
or one without tables of the same names:

```bash
npx interlude-sdk login   # once per machine
SUPABASE_DB_URL='postgresql://postgres.<ref>:<password>@aws-0-<region>.pooler.supabase.com:5432/postgres' \
SUPABASE_URL=https://<ref>.supabase.co SUPABASE_SERVICE_ROLE_KEY=... \
npx interlude-sdk import supabase --project your-project-id
```

- Stop writes to Supabase first: rows written after a table is copied are
  missed. Nothing is written to Supabase; it is read in one read-only snapshot.
- If it stops, run the same command with `--resume <import id>` (printed at
  the start): it continues where it left off and duplicates nothing.
- Without `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` files are skipped.
  `--skip-users`, `--skip-files` and `--schema <name>` narrow it.
- Ids: uuid keys are kept; other keys become uuids derived from them, and the
  old value stays in its column (an `id` key becomes `source_id`). References
  between tables and to users are rewritten to match.
- Imported tables start closed to your app's users. The summary lists
  suggested access rules and the policies to set by hand; nothing is applied
  for you.

From **Neon, Aiven or any other Postgres**, the same command takes the
connection string (with its `sslmode=require`) and copies tables and rows;
there are no users or files to bring:

```bash
SOURCE_DB_URL='postgresql://<user>:<password>@<endpoint>.neon.tech/<db>?sslmode=require' \
npx interlude-sdk import neon --project your-project-id   # or: aiven, postgres
```

From **Firebase**, with a service account key (Firebase console → Project
settings → Service accounts → Generate new private key):

```bash
npx interlude-sdk import firebase --project your-project-id --service-account ./service-account.json
```

- Every Firestore collection becomes a table, subcollections too
  (`users/{uid}/posts` → `users_posts`, with `parent_id`). Each row keeps the
  document id as `source_id`; document references become the referenced
  row's id, so they still join.
- Authentication users keep their passwords (Firebase's scrypt, checked once
  at their next sign-in). A collection keyed by user uids gets a `user_id`
  column holding the Interlude user's id, ready for an owner access rule.
- Cloud Storage files come across by path; `--storage-bucket` if they are not
  in the default bucket. Security rules are read into suggested access rules.
- Stop writes to Firebase first: Firestore has no snapshot, and a field added
  mid-import stops it.

`interlude.imports` is the client the command drives. An app has no use for it.

## Errors
## Errors

Everything the SDK throws is an `InterludeError` with `code` (stable, for
your logic), `status` (HTTP status, 0 when the SDK refused before sending),
`message` (for people) and sometimes `details`.

```ts
import { InterludeError } from "interlude-sdk"

try {
  await interlude.auth.signIn({ email, password })
} catch (err) {
  if (err instanceof InterludeError && err.code === "invalid_credentials") {
    showError("Wrong email or password.")
  } else throw err
}
```

Codes worth handling:

| Code | Means |
|---|---|
| `invalid_credentials` | wrong email or password |
| `email_already_exists` | sign-up with an address already registered |
| `user_disabled` | the project owner disabled this user |
| `unauthenticated` | the call needs a signed-in user or a key, and had neither |
| `invalid_api_key` | the API key is wrong or revoked |
| `publishable_key_required` | `.auth` used without `publishableKey` in `createClient` |
| `project_id_required` | `.auth`, `.table()` or `.storage` used without `projectId` |
| `redirect_not_allowed` | the page to return to is not on the project's allowed sites (add the site under Authentication in the dashboard) |
| `redirect_required` | the sign-in named no page to return to (an older SDK, or a sign-in started outside a browser) |
| `provider_not_configured_for_project` | that sign-in provider is not enabled for the project |
| `row_forbidden` | the table's access rules do not allow this end user to do this (no rules set yet, or the row names another owner) |
| `insufficient_permissions` | the caller may not use this at all, such as an end user calling `updateMatching` |
| `row_not_found`, `row_table_not_found` | no such row or table (or not one this caller may see) |
| `row_column_not_found` | a field in the row data or a filter names no column |
| `row_count_mismatch` | `updateMatching`/`deleteMatching` matched a different number; see `details` |
| `storage_quota_exceeded` | the account's plan has no room left |
| `storage_size_mismatch` | the uploaded file is not the size declared when the upload was requested |
| `storage_file_too_large` | a single file can be at most 100 MB |
| `storage_end_user_uploads_off` | the project has not turned on uploads from its users (`storage.setAccess`) |
| `storage_end_user_required` | storage used on the publishable key with nobody signed in |
| `storage_file_too_large_for_project` | larger than the project's `maxFileBytes` |
| `storage_content_type_not_allowed` | not one of the project's `contentTypes` |
| `storage_user_full` | this user has used their `maxUserBytes` |
| `row_unique_violation` | a row with this value already exists in a unique column (409) |
| `row_missing_required_value` | a required column was left without a value |
| `writes_paused` | adding and changing rows is paused for a short time; reads and deletes still work (503) |
| `database_size_limit_reached` | the account is at the Free plan's database limit; reads and deletes still work (507) |
| `insufficient_permissions` | the key or member is VIEWER, which is read-only, or lacks the role for this |
| `rate_limited` | too many requests; wait and retry |
| `network_error` | the API could not be reached (status 0) |

## Common mistakes

- Using the API key in a browser bundle. Use the publishable key and sign the
  user in.
- Creating a table, signing a user in, and expecting `insert` to work. A new
  table has no end-user access until its access rules are set.
- Inserting without the owner column, or with another user's ID, into an
  owner-scoped table.
- Reading `interlude.auth.user` right after `createClient()` without awaiting
  `interlude.auth.ready`.
- Forgetting `completeSignIn()` after an OAuth redirect.
- Calling `updateMatching`/`deleteMatching` from a browser.
- Uploading from a browser before `storage.setAccess({ endUserUploads: true })`.
- Storing a public file's `url` in a row instead of its ID. Store the ID and
  build the link with `publicUrl(id)`.
- Leaving `STORAGE_ORIGIN` out of a Content-Security-Policy, so uploads and
  images are blocked.
- Decoding Interlude tokens on your own server instead of calling
  `interlude.auth.getUser(token)`.
- Calling Interlude's REST API with `fetch`. Every call has an SDK method.
- Confusing the two sign-ins. `interlude.auth` is the app's users;
  `interlude.account` is the developer's own Interlude account, for scripts
  and dashboards.

## Raw REST, for anything the SDK does not cover

- Base URL: `https://api.useinterlude.com`.
- Success: `{ "data": … }`, plus `"meta": { "has_more": … }` on row lists.
  Failure: `{ "error": { "code", "message", "details"? } }`.
- Credentials: `X-API-Key: il_sk_…`, or `Authorization: Bearer <end-user
  token>` with `X-Publishable-Key: il_pk_…`.
- Rows: `GET|POST /projects/{id}/tables/{table}/rows`,
  `GET|PATCH|DELETE …/rows/{rowId}`, `GET …/rows/summary`,
  `PATCH|DELETE …/rows?filter=col.op.value&expected=N`. Filters go in the
  query as `filter=column.op.value`, repeated.
- Full reference for people: https://useinterlude.com/docs. For models:
  https://useinterlude.com/llms-full.txt.
