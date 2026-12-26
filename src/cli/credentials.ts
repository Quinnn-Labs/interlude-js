/**
 * Where `interlude-sdk login` keeps the account session (ADR-0058): one JSON
 * file, readable by its owner only, holding the SDK's session keys under
 * the API they belong to, so a login to a local API never stands in for
 * production.
 *
 *   $INTERLUDE_CONFIG_DIR/credentials.json, else
 *   %APPDATA%\interlude\credentials.json on Windows, else
 *   $XDG_CONFIG_HOME/interlude/credentials.json, else
 *   ~/.config/interlude/credentials.json
 *
 * Node only: the CLI imports it, the SDK does not.
 */
import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import type { StorageAdapter } from "../storage-adapter"

type CredentialsFile = Record<string, Record<string, string>>

export function credentialsPath(env: NodeJS.ProcessEnv = process.env): string {
  if (env.INTERLUDE_CONFIG_DIR) return join(env.INTERLUDE_CONFIG_DIR, "credentials.json")
  if (process.platform === "win32" && env.APPDATA) return join(env.APPDATA, "interlude", "credentials.json")
  const base = env.XDG_CONFIG_HOME || join(homedir(), ".config")
  return join(base, "interlude", "credentials.json")
}

async function load(path: string): Promise<CredentialsFile> {
  try {
    const parsed: unknown = JSON.parse(await readFile(path, "utf8"))
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as CredentialsFile) : {}
  } catch {
    // Missing, or not JSON: no session. Never fatal.
    return {}
  }
}

/**
 * Writes the whole file to a sibling first and renames it over the old one,
 * so a crash mid-write cannot leave half a refresh token behind. The file is
 * created 0600 and its folder 0700: a session here is as good as a password.
 */
async function save(path: string, data: CredentialsFile): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 })
  const tmp = `${path}.${process.pid}.tmp`
  await writeFile(tmp, JSON.stringify(data, null, 2) + "\n", { mode: 0o600 })
  await chmod(tmp, 0o600)
  await rename(tmp, path)
}

/**
 * A StorageAdapter over the credentials file, for one API base URL.
 *
 * Every call is a read-modify-write of the whole file, and the SDK writes a
 * session's three keys at once, so calls are queued: run side by side, each
 * would read the file before the others wrote and the last rename would win.
 */
export function credentialStorage(baseUrl: string, path: string = credentialsPath()): StorageAdapter {
  let queue: Promise<unknown> = Promise.resolve()
  const serial = <T>(op: () => Promise<T>): Promise<T> => {
    const next = queue.then(op, op)
    queue = next.catch(() => undefined)
    return next
  }
  return {
    get: (key) => serial(async () => (await load(path))[baseUrl]?.[key] ?? null),
    set: (key, value) =>
      serial(async () => {
        const data = await load(path)
        data[baseUrl] = { ...data[baseUrl], [key]: value }
        await save(path, data)
      }),
    remove: (key) =>
      serial(async () => {
        const data = await load(path)
        const entry = data[baseUrl]
        if (!entry || !(key in entry)) return
        delete entry[key]
        if (Object.keys(entry).length === 0) delete data[baseUrl]
        await save(path, data)
      }),
  }
}
