import { mkdtemp, readFile, rm, stat } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { jsonResponse, mockRoutes, noContent } from "../test-support"
import { credentialStorage, credentialsPath } from "./credentials"
import { main } from "./main"

let dir: string

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "interlude-cli-"))
})

afterEach(async () => {
  vi.unstubAllGlobals()
  await rm(dir, { recursive: true, force: true })
})

describe("credentialStorage", () => {
  it("keeps each API's session apart, in a file only its owner can read", async () => {
    const path = join(dir, "nested", "credentials.json")
    const prod = credentialStorage("https://api.useinterlude.com", path)
    const local = credentialStorage("http://localhost:8080", path)

    await prod.set("interlude.refresh_token", "rt-prod")
    await local.set("interlude.refresh_token", "rt-local")
    expect(await prod.get("interlude.refresh_token")).toBe("rt-prod")
    expect(await local.get("interlude.refresh_token")).toBe("rt-local")
    expect(await prod.get("interlude.access_token")).toBeNull()

    if (process.platform !== "win32") {
      expect((await stat(path)).mode & 0o777).toBe(0o600)
      expect((await stat(join(dir, "nested"))).mode & 0o777).toBe(0o700)
    }

    await local.remove("interlude.refresh_token")
    expect(JSON.parse(await readFile(path, "utf8"))).toEqual({ "https://api.useinterlude.com": { "interlude.refresh_token": "rt-prod" } })
  })

  it("reads a missing or broken file as no session", async () => {
    expect(await credentialStorage("https://x", join(dir, "absent.json")).get("k")).toBeNull()
  })

  it("lives under INTERLUDE_CONFIG_DIR, else XDG_CONFIG_HOME", () => {
    expect(credentialsPath({ INTERLUDE_CONFIG_DIR: "/c" })).toBe(join("/c", "credentials.json"))
    if (process.platform !== "win32") expect(credentialsPath({ XDG_CONFIG_HOME: "/x" })).toBe(join("/x", "interlude", "credentials.json"))
  })
})

describe("interlude-sdk login / whoami / projects / logout", () => {
  const routes = () => ({
    "/auth/device": () =>
      jsonResponse(200, {
        data: {
          device_code: "dev-secret",
          user_code: "WDJB-MJHT",
          verification_uri: "https://useinterlude.com/device",
          verification_uri_complete: "https://useinterlude.com/device?code=WDJB-MJHT",
          expires_in: 600,
          interval: 1,
        },
      }),
    "/auth/device/token": () => jsonResponse(200, { data: { access_token: "at1", refresh_token: "rt1", expires_in: 900, account_id: "acc-1" } }),
    "/auth/me": () => jsonResponse(200, { data: { account_id: "acc-1", email: "maya@example.com", display_name: "Maya" } }),
    "/projects": () => jsonResponse(200, { data: [{ id: "p-1", name: "Acme", slug: "acme", region: "eu", created_at: "2026-12-01T00:00:00Z" }] }),
    "/auth/logout": () => noContent(),
  })

  it("signs in through the browser and keeps the session for the next command", async () => {
    const seen = mockRoutes(routes())
    const env = { INTERLUDE_CONFIG_DIR: dir }
    const lines: string[] = []
    const opened: string[] = []
    const run = (argv: string[]) => main(argv, (l) => lines.push(l), { env, openBrowser: async (u) => (opened.push(u), true) })

    expect(await run(["login"])).toBe(0)
    expect(opened).toEqual(["https://useinterlude.com/device?code=WDJB-MJHT"])
    expect(lines.join("\n")).toContain("Your code: WDJB-MJHT")
    expect(lines.join("\n")).toContain("Signed in as maya@example.com.")
    const saved = JSON.parse(await readFile(join(dir, "credentials.json"), "utf8"))
    expect(saved["https://api.useinterlude.com"]["interlude.refresh_token"]).toBe("rt1")
    // The terminal names itself: on the approval page and in Sessions.
    const start = seen.find((r) => r.path === "/auth/device")!
    expect((start.body as { client_name: string }).client_name).toMatch(/^Interlude CLI on /)
    expect(start.headers["User-Agent"]).toMatch(/^interlude-cli\/\d+\.\d+\.\d+ \(/)

    lines.length = 0
    expect(await run(["login"])).toBe(0)
    expect(lines[0]).toContain("Already signed in as maya@example.com")

    lines.length = 0
    expect(await run(["whoami"])).toBe(0)
    expect(lines).toEqual(["Maya <maya@example.com>"])

    lines.length = 0
    expect(await run(["projects"])).toBe(0)
    expect(lines).toEqual(["Acme  p-1"])

    lines.length = 0
    expect(await run(["logout"])).toBe(0)
    expect(lines).toEqual(["Signed out."])
    expect(seen.some((r) => r.path === "/auth/logout")).toBe(true)
    expect(await run(["whoami"])).toBe(1)
  })

  it("prints the link when it cannot open a browser", async () => {
    mockRoutes(routes())
    const lines: string[] = []
    const code = await main(["login", "--no-browser"], (l) => lines.push(l), { env: { INTERLUDE_CONFIG_DIR: dir }, openBrowser: async () => { throw new Error("must not open") } })
    expect(code).toBe(0)
    expect(lines.join("\n")).toContain("Open https://useinterlude.com/device?code=WDJB-MJHT and approve this code.")
  })

  it("says how to sign in when a command needs it", async () => {
    mockRoutes(routes())
    const lines: string[] = []
    expect(await main(["projects"], (l) => lines.push(l), { env: { INTERLUDE_CONFIG_DIR: dir } })).toBe(1)
    expect(lines).toEqual(["Not signed in. Run `npx interlude-sdk login`."])
  })

  it("prints usage for an unknown command", async () => {
    const lines: string[] = []
    expect(await main(["nope"], (l) => lines.push(l))).toBe(2)
    expect(lines[0]).toContain("npx interlude-sdk login")
  })
})
