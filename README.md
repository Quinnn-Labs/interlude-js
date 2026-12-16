# interlude

Official JavaScript/TypeScript SDK for [Interlude](https://useinterlude.com) — a Backend-as-a-Service platform.

Works the same way everywhere: React, Vue, Svelte, vanilla JS/TS, Node, and React Native. No framework dependencies, no build-tool-specific setup.

## Install

```bash
bun add interlude-sdk
# or: npm install interlude-sdk
```

### Using a coding agent?

The package includes `SKILL.md`, a guide for AI coding agents that matches the
installed version. Point yours at `node_modules/interlude-sdk/SKILL.md`, or
copy it into your project's skills folder (`.claude/skills/interlude/SKILL.md`
for Claude Code). The same guide is at https://useinterlude.com/llms-full.txt.

## Two authentication planes

Interlude authenticates two different populations, and the SDK keeps them apart:

| | who it signs in | where it runs |
|---|---|---|
| `interlude.auth` | **your application's users** | your app |
| `interlude.account` | **your Interlude account** — the person who owns the project | dashboards, CLIs, scripts |

They hold separate sessions under separate storage keys, and the tokens carry
different audiences and signing keys server-side. An end user's session can
never be presented where an account session is expected, or the reverse.

Nearly every app wants `interlude.auth`.

## Signing in your users

```ts
import { createClient } from "interlude-sdk"

const interlude = createClient({
  projectId: "YOUR_PROJECT_ID",
  publishableKey: "il_pk_v1_...",
})

await interlude.auth.signUp({ email, password, displayName })
await interlude.auth.signIn({ email, password })

const user = interlude.auth.user        // EndUser | null
interlude.auth.onChange((user) => {
  /* re-render */
})

await interlude.auth.signOut()
```

Both of these belong in your frontend. The **publishable key** (`il_pk_v1_…`)
names the project and authorises nothing on its own — your users still have to
sign in, and every request is still checked against their identity and the
database's own row-level rules. Find it on your project's API keys page.

Your project **API key** (`il_sk_v1_…`) is the secret one. It can do anything
the project can, so it never leaves a server. The `pk` / `sk` in the prefix is
how you tell them apart at a glance.

Unlike the project ID, a publishable key can be rotated — so if one ends up
somewhere you would rather it had not, you have a lever.

A session restores itself from storage on the next page load. It happens
asynchronously, so await `ready` if you need to read `user` synchronously right
after `createClient()`:

```ts
await interlude.auth.ready
if (interlude.auth.user) { /* still signed in */ }
```

### Sign in with Google or GitHub

Two steps, because the browser leaves your app and comes back:

```ts
// 1. Wherever your sign-in button is:
interlude.auth.signInWithGoogle()
interlude.auth.signInWithGithub()

// 2. Wherever your app boots. With no ?code= in the URL it resolves to null
//    and does nothing, so it needs no guard of its own.
const user = await interlude.auth.completeSignIn()
```

`completeSignIn()` reads the one-time code from the URL, exchanges it for a
session, and strips `?code=` from the address bar — the code is single-use, so
leaving it there means a page refresh spends a dead code. Pass
`{ code }` explicitly if your router hands you the callback itself, or
`{ cleanUrl: false }` to leave the URL alone.

Users come back to the page they started from. On `localhost` that works with
no setup. Before you go live, add your site (`https://yourapp.com`) under
**Allowed sites** on the project's Authentication screen; any page on it can
then sign users in. To send users somewhere else, pass `{ redirectTo }`:

```ts
interlude.auth.signInWithGoogle({ redirectTo: "https://yourapp.com/welcome" })
```

Both are full page navigations and need a DOM — they throw a clear error
outside a browser.

### Talking to your own backend

Send the end user's access token to your server as a bearer token, and have
the server pass the `Authorization` header to `auth.getUser()` to learn who it
belongs to:

```ts
// in the app
const token = await interlude.auth.getAccessToken()
await fetch("/api/todos", { headers: { Authorization: `Bearer ${token}` } })

// on your server (a client with projectId and publishableKey)
const user = await interlude.auth.getUser(request.headers.get("authorization"))
if (!user) return new Response("Sign in first", { status: 401 })
```

`getUser(token)` returns `null` for a missing, expired or forged token and for
a disabled user. It never touches the client's own session.

Tokens refresh themselves. You never check expiry or call refresh yourself:

- `getAccessToken()` renews a token at or near expiry before handing it back.
- If the server rejects a token anyway — a clock that drifted, a session
  rotated in another tab — the SDK refreshes and retries the request once.
- Concurrent callers share a single refresh. Five requests discovering expiry
  at the same moment produce one refresh, not five.
- If the refresh itself fails, the session is cleared and the original error
  is thrown. There is no retry loop.

For calls to **your own** backend, use `getAccessToken()` as above — it
renews before handing the token over. `authenticatedRequest` is for Interlude
API paths the SDK does not wrap yet, and applies the refresh-and-retry
handling to those.

### Session storage

`localStorage` in a browser, in-memory elsewhere. Keys are namespaced per
project, so two Interlude apps in one browser never collide. Pass your own
adapter for persistence in React Native:

```ts
const interlude = createClient({ projectId, storage: myAsyncStorageAdapter })
```

## Signing into Interlude itself

`interlude.account` is the control plane — the account that owns projects. Use
it in a dashboard or a CLI, not in the app you are building for other people.

```ts
const interlude = createClient()

await interlude.account.signUp({ email, password })
await interlude.account.signIn({ email, password })
interlude.account.signInWithGoogle()
interlude.account.signInWithApple()
interlude.account.signInWithGithub()

await interlude.account.signOut()
```

From React Native or any non-browser client, get a token from the platform's
own native SDK first:

```ts
await interlude.account.signInWithGoogleNative(idToken)
await interlude.account.signInWithAppleNative(identityToken, { givenName, familyName })
```

### Connected sign-in methods

An account can carry more than one way in — a password plus any of Google,
Apple or GitHub.

```ts
const { identities, can_unlink_any } = await interlude.account.identities()

// Connect another provider to the account that is already signed in.
// Browser-only: it redirects to that provider's consent screen.
await interlude.account.linkProvider("google")

await interlude.account.unlinkProvider("github")
```

Linking has to happen from a signed-in session, and this is why: signing in
with Google using an address that already belongs to an Interlude account is
refused (`email_already_exists`) rather than silently adopted. A provider's
word that it owns an email address is that provider's assertion, and treating
it as proof would let anyone who can get a provider to vouch for an address
take over the account that owns it. `linkProvider` is the supported way
through — you prove you hold the account first, then attach the provider.

The API refuses to remove your last identity (`cannot_unlink_last_identity`):
an account with none has nothing left to authenticate against, and neither
password reset nor email verification could bring it back. `can_unlink_any`
tells a settings screen to disable the control rather than offer it and fail.

## Database and Storage

On a server, use a project API key. The key can do anything the project can, so it must never ship to a browser or app.

In a browser or app, use the publishable key instead. `interlude.table()` then acts as whoever is signed in through `interlude.auth`, and the table's access rules decide which rows they can read and write: their own rows for an owner-scoped table, anything for a public read, nothing by default. With nobody signed in it sees only what the table makes public. A table starts with no access for end users at all; set its rules with `setAccess` (below). The owner column must be a `uuid` column. Each operation is `owner`, `none`, or (for `select` only) `public`. For `select` and `delete` there is also `owner_or_manager`: rows the user owns, or names them in a second `managerColumn`, such as the owner of the list a claim was made on.

Create tables and set their rules once, from a setup script. `create` is safe to run again: it adds what is missing and leaves the rest alone.

```ts
// With the API key or the project owner's account session
await interlude.table("todos").create({
  owner_id: { type: "uuid", nullable: false },
  title: { type: "text", nullable: false },
  done: { type: "boolean", nullable: false, default: false },
  note: "text",
})

// With the project owner's account session
await owner.account.signIn({ email, password })
await owner.table("todos").setAccess({
  ownerColumn: "owner_id", select: "owner", insert: "owner", update: "owner", delete: "owner",
})

// A claim belongs to whoever made it; the list's owner may also see and clear it
await owner.table("claims").setAccess({
  ownerColumn: "claimer_id", managerColumn: "list_owner",
  select: "owner_or_manager", insert: "owner", update: "none", delete: "owner_or_manager",
})
```

```ts
// Browser: rows as the signed-in user
const interlude = createClient({ projectId: "YOUR_PROJECT_ID", publishableKey: "il_pk_v1_..." })
await interlude.auth.signIn({ email, password })
await interlude.table("todos").insert({ title: "Buy milk", owner_id: interlude.auth.user!.id })
await interlude.table("todos").list() // only this user's rows, if the table is owner-scoped
```

Changing or deleting many rows at once (`updateMatching`, `deleteMatching`) still needs the API key. Files are below, under [Files](#files).

On a server:

```ts
const interlude = createClient({
  projectId: "YOUR_PROJECT_ID",
  apiKey: process.env.INTERLUDE_API_KEY,
})

await interlude.table("todos").list()
await interlude.table("todos").list({
  filters: [
    { column: "done", op: "eq", value: false },
    { column: "title", op: "contains", value: "milk" },
  ],
  orderBy: "created_at",
  order: "DESC",
  limit: 20,
})
// One page at a time. There is no total count; keep asking until hasMore is false.
const { rows, hasMore } = await interlude.table("todos").page({ limit: 100, offset: 0 })
await interlude.table("todos").summarize({ measure: "count", groupBy: "done" })
// → { groups: [{ key: false, value: 12 }, { key: true, value: 30 }], truncated: false }

// Change or delete every matching row. `expected` is how many rows you mean
// to touch: if the filters match a different number, nothing changes and the
// call rejects with code "row_count_mismatch". Needs an API key.
await interlude.table("todos").updateMatching({ done: true }, {
  filters: [{ column: "title", op: "contains", value: "milk" }],
  expected: 3,
})
await interlude.table("todos").deleteMatching({
  filters: [{ column: "done", op: "eq", value: true }],
  expected: 30,
})
await interlude.table("todos").insert({ title: "Buy milk" })
await interlude.table("todos").update(id, { done: true })
await interlude.table("todos").delete(id)

await interlude.storage.upload(file) // handles the presign/PUT/confirm dance internally
await interlude.storage.list()
await interlude.storage.delete(id)
```

## Files

`interlude.storage` uploads, lists and deletes files. With an API key or a
member's session it reaches every file in the project. In a browser on the
publishable key, a signed-in user uploads as themselves and sees only their
own files, once the project lets them (off by default):

```ts
// Once, from a setup script, with the project owner's account session
await owner.storage.setAccess({
  endUserUploads: true,
  maxFileBytes: 5 * 1024 * 1024,   // per file; the default
  maxUserBytes: 50 * 1024 * 1024,  // per user, all files together; the default
  contentTypes: ["image/jpeg", "image/png", "image/webp"], // empty accepts any
})
```

```ts
// Browser, as the signed-in user
const photo = await interlude.storage.upload(file, { public: true })
img.src = photo.url! // permanent, works for anyone, no key or session
// Later, from just the ID you stored in a row:
img.src = interlude.storage.publicUrl(photoId)
```

A public file is readable by anyone with its link; a private one (the
default) only through `storage.get(id)`, whose `downloadUrl` lasts an hour.
Whether a file is public is fixed at upload; deleting it is the only way to
take the link down. Uploads count against the project owner's storage.

Uploads go straight to Backblaze B2 and downloads come from Interlude's files
address, not from its API address. A page with a
Content-Security-Policy needs `STORAGE_ORIGIN` in `img-src` (or `media-src`)
and `connect-src`:

```js
import { DEFAULT_BASE_URL, STORAGE_ORIGIN } from "interlude-sdk"

const csp = `connect-src 'self' ${DEFAULT_BASE_URL} ${STORAGE_ORIGIN}; img-src 'self' ${DEFAULT_BASE_URL} ${STORAGE_ORIGIN}`
```

Errors an end user's upload can hit: `storage_end_user_uploads_off`,
`storage_file_too_large_for_project`, `storage_content_type_not_allowed`,
`storage_user_full`, and `storage_quota_exceeded` when the owner's account is
full.

## Realtime and webhooks

```ts
await interlude.table("messages").setRealtime(true) // once, as the project owner

const sub = interlude.table("messages").on("insert", ({ record }) => addToChat(record))
sub.unsubscribe()

const hook = await interlude.webhooks.create({ table: "orders", events: ["insert"], url: "https://example.com/hooks/interlude" })
// hook.secret is shown only now. On the receiver:
const event = await verifyWebhook({ body: await req.text(), signature: req.headers.get("Interlude-Signature"), secret })
```

A subscriber hears only rows the table's access rules let them read. See
`SKILL.md` for the full guide.

## Scheduled jobs

```ts
const job = await interlude.schedules.create({
  name: "nightly cleanup", cron: "0 2 * * *", timezone: "Africa/Lagos",
  url: "https://example.com/jobs/cleanup",
})
// job.secret is shown only now. Runs are signed like webhooks:
const run = await verifyWebhook<SchedulePayload>({ body, signature, secret })
await interlude.schedules.runNow(job.id) // test your endpoint without waiting
```

Each run is retried twice over a few minutes if your server does not answer
2xx; `run.id` stays the same across retries.

## Interlude's address

You never need it to call Interlude. When something outside the SDK must name
it, such as a Content-Security-Policy, import it rather than writing it out:

```js
import { DEFAULT_BASE_URL } from "interlude-sdk"

const connectSrc = `connect-src 'self' ${DEFAULT_BASE_URL}`
```

## Errors

Every failure — from the API or from the SDK itself — is an `InterludeError`:

```ts
import { InterludeError } from "interlude-sdk"

try {
  await interlude.auth.signIn({ email, password })
} catch (err) {
  if (err instanceof InterludeError) {
    console.log(err.code, err.status, err.message)
  }
}
```

## Development

```bash
bun install
bun run build      # tsup -> dist/ (ESM + CJS + .d.ts)
bun run test       # vitest
bun run typecheck  # tsc --noEmit
```
