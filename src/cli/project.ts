/**
 * The CLI's project commands (ADR-0059): link, unlink, tables, rows export,
 * types and keys. Each acts on one project (see link.ts for which), as the
 * signed-in account, or with INTERLUDE_API_KEY where a key may (not keys).
 */
import { createWriteStream } from "node:fs"
import { writeFile } from "node:fs/promises"
import { relative } from "node:path"
import { createInterface } from "node:readline/promises"
import type { ApiKeyRole } from "../apikeys"
import type { AccountProject } from "../auth"
import { createClient, type InterludeClient } from "../client"
import { InterludeError } from "../errors"
import { cliClient } from "./client"
import { csvHeader, csvRows, generateTypes, type TableShape } from "./codegen"
import { findLink, removeLink, resolveProject, writeLink, type ResolvedProject } from "./link"

export type Out = (line: string) => void

export interface ProjectDeps {
  env: NodeJS.ProcessEnv
  cwd: string
  /** Where data goes (rows, types, a new key), so it can be piped. Messages go to out. */
  stdout: (chunk: string) => void
  /** Asks the person to pick a project; absent when not interactive. */
  choose?: (projects: AccountProject[]) => Promise<AccountProject | undefined>
}

export interface Flags {
  [flag: string]: string | true | undefined
}

const PAGE = 1000

const fail = (code: string, message: string) => new InterludeError(message, code, 0)

async function signedIn(env: NodeJS.ProcessEnv, projectId?: string): Promise<InterludeClient> {
  const interlude = cliClient(env, projectId)
  await interlude.account.ready
  if (!interlude.account.user) throw fail("not_signed_in", "this needs your account: run `npx interlude-sdk login` first")
  return interlude
}

/** The project a command acts on, or a clear error naming the three ways to set one. */
async function project(flags: Flags, deps: ProjectDeps): Promise<ResolvedProject> {
  const p = await resolveProject(typeof flags.project === "string" ? flags.project : undefined, deps.env, deps.cwd)
  if (!p) throw fail("no_project", "no project chosen: run `npx interlude-sdk link` in this folder, or pass --project <id>")
  return p
}

/** A client for data commands: the secret key when one is set, else the signed-in account. */
async function dataClient(flags: Flags, deps: ProjectDeps): Promise<{ interlude: InterludeClient; project: ResolvedProject }> {
  const p = await project(flags, deps)
  const apiKey = deps.env.INTERLUDE_API_KEY
  const interlude = apiKey
    ? createClient({ projectId: p.projectId, apiKey, baseUrl: deps.env.INTERLUDE_BASE_URL })
    : await signedIn(deps.env, p.projectId)
  return { interlude, project: p }
}

// ---------- link / unlink ----------

export async function link(args: string[], out: Out, deps: ProjectDeps): Promise<number> {
  const interlude = await signedIn(deps.env)
  const projects = await interlude.account.projects()
  if (projects.length === 0) throw fail("no_projects", "your account has no projects yet: create one in the dashboard")

  const wanted = args[0]
  let chosen: AccountProject | undefined
  if (wanted) {
    const w = wanted.toLowerCase()
    chosen = projects.find((p) => p.id === wanted) ?? projects.find((p) => p.slug.toLowerCase() === w) ?? projects.find((p) => p.name.toLowerCase() === w)
    if (!chosen) throw fail("project_not_found", `none of your projects is called "${wanted}": run \`npx interlude-sdk projects\` to see them`)
  } else if (projects.length === 1) {
    chosen = projects[0]
  } else if (deps.choose) {
    chosen = await deps.choose(projects)
    if (!chosen) return 1
  } else {
    out("Pick a project: npx interlude-sdk link <name or id>")
    for (const p of projects) out(`  ${p.name}  ${p.id}`)
    return 2
  }

  const path = await writeLink(deps.cwd, { projectId: chosen!.id, name: chosen!.name })
  out(`Linked ${chosen!.name} (${chosen!.id}).`)
  out(`Commands in this folder now use it. ${relative(deps.cwd, path)} holds no secrets; commit it to share the link.`)
  return 0
}

export async function unlink(out: Out, deps: ProjectDeps): Promise<number> {
  const found = await findLink(deps.cwd)
  if (!found) {
    out("This folder is not linked to a project.")
    return 0
  }
  await removeLink(found.path)
  out(`Unlinked ${found.link.name ?? found.link.projectId} (removed ${relative(deps.cwd, found.path) || found.path}).`)
  return 0
}

// ---------- tables ----------

export async function tables(args: string[], flags: Flags, out: Out, deps: ProjectDeps): Promise<number> {
  const { interlude } = await dataClient(flags, deps)
  const name = args[0]
  if (!name) {
    const list = await interlude.listTables()
    if (list.length === 0) {
      out("No tables yet.")
      return 0
    }
    const w = Math.max(...list.map((t) => t.name.length))
    for (const t of list) deps.stdout(`${t.name.padEnd(w)}  ${t.rowEstimate == null ? "" : `~${t.rowEstimate} rows`}`.trimEnd() + "\n")
    return 0
  }
  const cols = await interlude.table(name).columns()
  const w = Math.max(...cols.map((c) => c.name.length))
  const tw = Math.max(...cols.map((c) => c.type.length))
  for (const c of cols) {
    const notes = [c.primaryKey && "primary key", !c.nullable && !c.primaryKey && "not null", c.unique && "unique", c.default && `default ${c.default}`].filter(Boolean).join(", ")
    deps.stdout(`${c.name.padEnd(w)}  ${c.type.padEnd(tw)}  ${notes}`.trimEnd() + "\n")
  }
  return 0
}

// ---------- rows export ----------

export async function rowsExport(args: string[], flags: Flags, out: Out, deps: ProjectDeps): Promise<number> {
  const name = args[0]
  if (!name) throw fail("missing_table", "name the table: npx interlude-sdk rows export <table>")
  const format = typeof flags.format === "string" ? flags.format : "json"
  if (!["json", "ndjson", "csv"].includes(format)) throw fail("bad_format", "--format must be json, ndjson or csv")
  const { interlude } = await dataClient(flags, deps)
  const table = interlude.table(name)
  const columns = (await table.columns()).map((c) => c.name)

  const file = typeof flags.out === "string" ? createWriteStream(flags.out) : null
  const write = (s: string) => (file ? file.write(s) : deps.stdout(s))

  let count = 0
  if (format === "csv") write(csvHeader(columns) + "\n")
  if (format === "json") write("[")
  // Ordered by id, so offset paging neither skips nor repeats a row while
  // nothing is written to the table.
  for (let offset = 0, more = true; more; offset += PAGE) {
    const { rows, hasMore } = await table.page({ limit: PAGE, offset, orderBy: "id", order: "ASC" })
    more = hasMore
    for (const row of rows) {
      if (format === "json") write((count > 0 ? ",\n" : "\n") + "  " + JSON.stringify(row))
      else if (format === "ndjson") write(JSON.stringify(row) + "\n")
      count++
    }
    if (format === "csv" && rows.length > 0) write(csvRows(columns, rows).join("\n") + "\n")
  }
  if (format === "json") write(count > 0 ? "\n]\n" : "]\n")
  if (file) await new Promise<void>((done, err) => file.end((e?: Error | null) => (e ? err(e) : done())))
  out(`Exported ${count} row${count === 1 ? "" : "s"} from ${name}${file ? ` to ${flags.out}` : ""}.`)
  return 0
}

// ---------- types ----------

export async function types(flags: Flags, out: Out, deps: ProjectDeps): Promise<number> {
  const { interlude, project: p } = await dataClient(flags, deps)
  const list = await interlude.listTables()
  const shapes: TableShape[] = []
  for (const t of list) shapes.push({ name: t.name, columns: await interlude.table(t.name).columns() })
  const text = generateTypes(shapes, `Interlude project ${p.name ? `${p.name} (${p.projectId})` : p.projectId}`)
  if (typeof flags.out === "string") {
    await writeFile(flags.out, text)
    out(`Wrote types for ${shapes.length} table${shapes.length === 1 ? "" : "s"} to ${flags.out}.`)
  } else {
    deps.stdout(text)
  }
  return 0
}

// ---------- keys ----------

const ROLES: ApiKeyRole[] = ["OWNER", "ADMIN", "DEVELOPER", "VIEWER"]

export async function keys(args: string[], flags: Flags, out: Out, deps: ProjectDeps): Promise<number> {
  const p = await project(flags, deps)
  const interlude = await signedIn(deps.env, p.projectId)
  const [sub = "list", id] = args

  switch (sub) {
    case "list": {
      const list = (await interlude.apiKeys.list()).filter((k) => flags.all || !k.revokedAt)
      if (list.length === 0) {
        out("No keys. Make one: npx interlude-sdk keys create --name ci --role ADMIN")
        return 0
      }
      const w = Math.max(...list.map((k) => k.name.length))
      for (const k of list) {
        const state = k.revokedAt ? "revoked" : k.lastUsedAt ? `last used ${k.lastUsedAt.slice(0, 10)}` : "never used"
        deps.stdout(`${k.id}  ${k.name.padEnd(w)}  ${k.role.padEnd(9)}  ${k.displayId}  ${state}\n`)
      }
      return 0
    }
    case "create": {
      const name = typeof flags.name === "string" ? flags.name : ""
      const role = (typeof flags.role === "string" ? flags.role.toUpperCase() : "") as ApiKeyRole
      if (!name || !ROLES.includes(role)) throw fail("missing_option", "give the key a name and a role: keys create --name ci --role ADMIN (OWNER, ADMIN, DEVELOPER or VIEWER)")
      const k = await interlude.apiKeys.create({ name, role })
      deps.stdout(k.key + "\n")
      out(`Created ${k.role} key "${k.name}" (${k.id}). The key above is shown only once: store it now, for example as INTERLUDE_API_KEY in your CI secrets.`)
      return 0
    }
    case "rotate": {
      if (!id) throw fail("missing_key", "name the key: keys rotate <key id> (ids are in `keys list`)")
      const k = await interlude.apiKeys.rotate(id)
      deps.stdout(k.key + "\n")
      out(`Rotated "${k.name}". The old secret stopped working; the new one above is shown only once.`)
      return 0
    }
    case "revoke": {
      if (!id) throw fail("missing_key", "name the key: keys revoke <key id> (ids are in `keys list`)")
      await interlude.apiKeys.revoke(id)
      out(`Revoked ${id}. Requests with it are refused from now on.`)
      return 0
    }
    default:
      throw fail("unknown_command", "keys takes list, create, rotate or revoke")
  }
}

/** Numbered choice on a terminal; undefined when nothing valid was picked. */
export async function chooseOnTerminal(projects: AccountProject[]): Promise<AccountProject | undefined> {
  projects.forEach((p, i) => process.stderr.write(`  ${i + 1}. ${p.name}  ${p.id}\n`))
  const rl = createInterface({ input: process.stdin, output: process.stderr })
  try {
    const answer = await rl.question("Which project? ")
    const n = Number.parseInt(answer, 10)
    return Number.isInteger(n) && n >= 1 && n <= projects.length ? projects[n - 1] : undefined
  } finally {
    rl.close()
  }
}
