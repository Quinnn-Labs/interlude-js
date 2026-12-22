import { generateKeyPairSync } from "node:crypto"
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { collectionOf, FirestoreReader, flattenJSON, parseServiceAccount, stdBase64, tuning } from "./firestore"

const PROJECT = "demo-proj"
const PREFIX = `projects/${PROJECT}/databases/(default)/documents/`

// A fake of the Google calls the reader makes, as the API's own fake serves
// them.
const docs: Record<string, Record<string, unknown>> = {
  "users/alice-uid": {
    name: { stringValue: "Alice" }, age: { integerValue: "30" }, big: { integerValue: "9007199254740993" },
    friend: { referenceValue: `${PREFIX}users/bob-uid` }, home: { geoPointValue: { latitude: 6.5, longitude: 3.4 } },
    tags: { arrayValue: { values: [{ stringValue: "a" }, { integerValue: "2" }] } },
    address: { mapValue: { fields: { city: { stringValue: "Lagos" } } } },
  },
  "users/bob-uid": { name: { stringValue: "Bob" }, age: { doubleValue: 2.5 } },
  "users/alice-uid/posts/p1": { ownerId: { stringValue: "alice-uid" } },
  "users/alice-uid/posts/p2": { ownerId: { stringValue: "alice-uid" } },
  "users/bob-uid/posts/p3": { ownerId: { stringValue: "bob-uid" } },
}

async function readJSON(req: IncomingMessage): Promise<any> {
  let body = ""
  for await (const chunk of req) body += chunk
  return body ? JSON.parse(body) : {}
}

function send(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "Content-Type": "application/json" })
  res.end(JSON.stringify(body))
}

async function serve(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const url = new URL(req.url!, "http://x")
  const p = decodeURIComponent(url.pathname)
  if (p === "/token") return send(res, 200, { access_token: "tok", expires_in: 3600 })
  if (req.headers.authorization !== "Bearer tok") return send(res, 401, {})
  const base = `/v1/projects/${PROJECT}/databases/(default)/documents`
  if (p === `${base}:runQuery`) {
    const q = (await readJSON(req)).structuredQuery
    const from = q.from[0]
    let names = Object.keys(docs)
      .filter((d) => { const s = d.split("/"); return s[s.length - 2] === from.collectionId && (from.allDescendants || s.length === 2) })
      .map((d) => PREFIX + d).sort()
    if (q.startAt) names = names.filter((n) => n > q.startAt.values[0].referenceValue)
    names = names.slice(q.offset ?? 0, (q.offset ?? 0) + q.limit)
    return send(res, 200, names.length ? names.map((n) => ({ document: { name: n, fields: docs[n.slice(PREFIX.length)], createTime: "2024-01-02T03:04:05Z" } })) : [{ readTime: "x" }])
  }
  if (p.endsWith(":listCollectionIds")) {
    const parent = p === `${base}:listCollectionIds` ? "" : p.slice(base.length + 1, -":listCollectionIds".length)
    const ids = new Set<string>()
    for (const d of Object.keys(docs)) {
      if (!parent) ids.add(d.split("/")[0]!)
      else if (d.startsWith(parent + "/")) ids.add(d.slice(parent.length + 1).split("/")[0]!)
    }
    return send(res, 200, { collectionIds: [...ids] })
  }
  if (p === `/v1/projects/${PROJECT}/accounts:batchGet`) {
    return send(res, 200, { users: [
      { localId: "alice-uid", email: "alice@example.com", passwordHash: "ab-_", salt: "c2Fs", createdAt: "1700000000000", providerUserInfo: [{ providerId: "password", rawId: "alice@example.com" }] },
      { localId: "bob-uid", disabled: true, providerUserInfo: [{ providerId: "google.com", rawId: "g-1" }] },
    ] })
  }
  if (p === `/admin/v2/projects/${PROJECT}/config`) {
    return send(res, 200, { signIn: { hashConfig: { algorithm: "SCRYPT", signerKey: "a2V5", saltSeparator: "Bw==", rounds: 8, memoryCost: 14 } } })
  }
  if (p === `/v1/projects/${PROJECT}/releases/cloud.firestore`) return send(res, 200, { rulesetName: `projects/${PROJECT}/rulesets/r1` })
  if (p === `/v1/projects/${PROJECT}/rulesets/r1`) return send(res, 200, { source: { files: [{ content: "service cloud.firestore {}" }] } })
  if (p === `/storage/v1/b/${PROJECT}.appspot.com`) return send(res, 200, {})
  if (p === `/storage/v1/b/${PROJECT}.appspot.com/o`) return send(res, 200, { items: [{ name: "a/b.png", size: "3", contentType: "image/png" }, { name: "a/", size: "0" }] })
  if (p === `/storage/v1/b/${PROJECT}.appspot.com/o/a/b.png`) { res.writeHead(200); res.end("abc"); return }
  send(res, 404, {})
}

let server: Server
let base = ""
let serviceAccount = ""

beforeAll(async () => {
  server = createServer((req, res) => { void serve(req, res) })
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 })
  serviceAccount = JSON.stringify({
    type: "service_account", project_id: PROJECT, client_email: `x@${PROJECT}.iam.gserviceaccount.com`,
    private_key: privateKey.export({ type: "pkcs8", format: "pem" }),
  })
})
afterAll(() => new Promise<void>((r) => server.close(() => r())))

const connect = () => FirestoreReader.connect({
  serviceAccount,
  endpoints: { token: `${base}/token`, firestore: base, identityToolkit: base, rules: base, storage: base },
})

describe("Firestore helpers", () => {
  it("flattens typed values to the API's shapes, integers exact", () => {
    expect(flattenJSON(docs["users/alice-uid"]!.big as never, PREFIX)).toBe("9007199254740993")
    expect(flattenJSON(docs["users/alice-uid"]!.friend as never, PREFIX)).toBe('"users/bob-uid"')
    expect(flattenJSON(docs["users/alice-uid"]!.tags as never, PREFIX)).toBe('["a",2]')
    expect(flattenJSON({ doubleValue: "NaN" }, PREFIX)).toBe('"NaN"')
    expect(collectionOf("users/a/posts/p")).toBe("users/posts")
    expect(stdBase64("ab-_")).toBe("ab+/")
    expect(() => parseServiceAccount('{"type":"user"}')).toThrow(/key file/)
  })
})

describe("FirestoreReader against a fake Google", () => {
  it("describes, copies, and reads users, files and rules", async () => {
    const page = tuning.page
    tuning.page = 1
    try {
      const r = await connect()
      expect(r.hasStorage).toBe(true)
      const d = await r.describe()
      const users = d.tables.find((t) => t.name === "users")!
      const posts = d.tables.find((t) => t.name === "users/posts")!
      const kind = (t: typeof users, n: string) => t.columns.find((c) => c.name === n)?.type
      expect(d.tables.map((t) => [t.name, t.rows])).toEqual([["users", 2], ["users/posts", 3]])
      expect([kind(users, "__id__"), kind(users, "age"), kind(users, "friend"), kind(posts, "ownerId"), kind(posts, "__parent__")])
        .toEqual(["uid", "number", "reference", "uid", "reference"])

      const rows: string[] = []
      for await (const b of r.rows("users/posts", "__name__", 1)) rows.push(...b)
      expect(rows.map((x) => JSON.parse(x).__name__)).toEqual(["users/alice-uid/posts/p2", "users/bob-uid/posts/p3"])
      expect(JSON.parse(rows[0]!).__parent__).toBe("users/alice-uid")
      expect(await r.count("users/posts")).toBe(3)

      const userRows: string[] = []
      for await (const b of r.rows("users", "__name__", 0)) userRows.push(...b)
      expect(userRows[0]).toContain('"big":9007199254740993')

      const all = []
      for await (const b of r.users()) all.push(...b)
      expect(all[0]).toMatchObject({ id: "alice-uid", passwordHash: "ab+/", passwordSalt: "c2Fs", identities: [{ provider: "email", providerId: "alice@example.com" }] })
      expect(all[1]).toMatchObject({ disabled: true, identities: [{ provider: "google", providerId: "g-1" }] })
      expect(await r.hashConfig()).toEqual({ signerKey: "a2V5", saltSeparator: "Bw==", rounds: 8, memoryCost: 14 })

      const files = []
      for await (const f of r.files()) files.push(f)
      expect(files).toEqual([{ path: "a/b.png", contentType: "image/png", sizeBytes: 3, public: false }])
      const body = await r.download(files[0]!)
      expect(await new Response(body.stream).text()).toBe("abc")
      expect((await r.report()).firestoreRules).toContain("cloud.firestore")
    } finally {
      tuning.page = page
    }
  })

  it("labels Google's refusals with Interlude's codes", async () => {
    const bad = FirestoreReader.connect({ serviceAccount, endpoints: { token: `${base}/nope`, firestore: base, identityToolkit: base, rules: base, storage: base } })
    await expect(bad).rejects.toMatchObject({ code: "import_source_denied" })
  })
})
