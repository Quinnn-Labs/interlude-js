/**
 * The client runner (ADR-0056): reads a source on this machine and sends what
 * it reads to the project's import, step by step, through the SDK.
 *
 *   create (or resume) → plan → users → rows, table by table → files → report → finish
 *
 * Every step is safe to run again. Rows resume where the checkpoint stands
 * for a table read in key order, and restart from its first row otherwise;
 * users already imported are counted, not duplicated; files already copied
 * are skipped. So the answer to any interruption is to run the same command
 * again with --resume.
 */
import { InterludeError } from "../errors"
import type { Import, ImportsClient } from "../imports"
import type { ImportSourceReader } from "./source"
import { putStream } from "./upload"

export interface RunOptions {
  /**
   * What the source is. "supabase" (the default) and "firestore" (Firebase)
   * bring their auth users and storage files too; "postgres" (Neon, Aiven,
   * any other) is tables and rows only.
   */
  source?: "supabase" | "postgres" | "firestore"
  /** Continue this import rather than start one. */
  resume?: string
  skipUsers?: boolean
  skipFiles?: boolean
  /** Progress lines, for the terminal. */
  log?: (line: string) => void
  /** Uploads a file's bytes. Defaults to a streamed PUT; tests replace it. */
  put?: (url: string, body: ReadableStream<Uint8Array>, sizeBytes: number) => Promise<void>
}

export interface RunResult {
  importId: string
  import: Import
  users: { imported: number; alreadyImported: number; skipped: Record<string, number> }
  files: { copied: number; skipped: Record<string, number> }
}

export async function runImport(imports: ImportsClient, source: ImportSourceReader, options: RunOptions = {}): Promise<RunResult> {
  const log = options.log ?? (() => undefined)
  const put = options.put ?? putStream

  let im: Import
  if (options.resume) {
    im = await imports.get(options.resume)
    if (im.status === "failed") im = await imports.resume(im.id)
    if (im.status !== "running") {
      throw new InterludeError(`import ${im.id} is ${im.status}; only a running or failed import can be continued`, "import_not_running", 0)
    }
    log(`Continuing import ${im.id}`)
  } else {
    im = await imports.create({ source: options.source ?? "supabase" })
    log(`Started import ${im.id} (continue it with --resume ${im.id})`)
  }
  const id = im.id

  // A step that comes back stalled (a long file upload can outlast the
  // lease) is retried once after resuming.
  const step = async <T>(call: () => Promise<T>): Promise<T> => {
    try {
      return await call()
    } catch (err) {
      if (!(err instanceof InterludeError) || err.code !== "import_stalled") throw err
      await imports.resume(id)
      return await call()
    }
  }

  const description = await source.describe()
  if (!im.plan) {
    im = await step(() => imports.plan(id, description.tables))
    log(`Planned ${im.plan?.tables.length ?? 0} tables`)
  }
  for (const w of im.plan?.warnings ?? []) {
    log(`  note: ${[w.table, w.column].filter(Boolean).join(".")}${w.table ? ": " : ""}${w.code}${w.detail ? ` (${w.detail})` : ""}`)
  }

  // Users and files are Supabase's auth and storage, or Firebase's. Any other
  // Postgres has none Interlude recognises: an app's own users table is
  // copied as a table.
  const withAuth = hasAuthAndStorage(im.source)
  const users = { imported: 0, alreadyImported: 0, skipped: {} as Record<string, number> }
  if (withAuth && !options.skipUsers) {
    // Firebase's hashes need their project's parameters to be checked.
    // Sending them again is harmless: they are stored once, by their id.
    const hashConfig = await source.hashConfig()
    if (hashConfig) await step(() => imports.setHashConfig(id, hashConfig))
    for await (const batch of source.users()) {
      const r = await step(() => imports.importUsers(id, batch))
      users.imported += r.imported
      users.alreadyImported += r.alreadyImported
      for (const [k, v] of Object.entries(r.skipped)) users.skipped[k] = (users.skipped[k] ?? 0) + v
    }
    log(`Users: ${users.imported} imported, ${users.alreadyImported} already there`)
  }

  for (const table of im.plan?.tables ?? []) {
    const progress = im.tables.find((t) => t.table === table.name)
    if (progress?.done) {
      log(`Rows: ${table.name} already copied`)
      continue
    }
    // A key gives a stable order, so the copy can continue mid-table.
    const orderBy = table.idRule === "random" ? null : table.keyColumn
    let offset = orderBy ? progress?.copiedRows ?? 0 : 0
    for await (const batch of source.rows(table.sourceName, orderBy, offset)) {
      const sent = offset
      await step(() => imports.copyRows(id, table.name, sent, batch))
      offset += batch.length
    }
    if (offset === 0) {
      // An empty table: the copy still starts, so a rerun knows it is done.
      await step(() => imports.copyRows(id, table.name, 0, []))
    }
    const exact = await source.count(table.sourceName)
    await step(() => imports.finishTable(id, table.name, exact))
    log(`Rows: ${table.name} ${offset}${exact !== offset ? ` of ${exact}` : ""}`)
  }

  const files = { copied: 0, skipped: {} as Record<string, number> }
  if (withAuth && !options.skipFiles) {
    for await (const file of source.files()) {
      const ticket = await step(() => imports.requestFile(id, file))
      if (ticket.skipped) {
        files.skipped[ticket.skipped] = (files.skipped[ticket.skipped] ?? 0) + 1
        continue
      }
      const body = await source.download(file)
      await put(ticket.putUrl!, body.stream, body.sizeBytes)
      await step(() => imports.confirmFile(id, ticket.objectId!))
      files.copied++
      if (files.copied % 100 === 0) log(`Files: ${files.copied} copied`)
    }
    log(`Files: ${files.copied} copied${files.skipped.already_copied ? `, ${files.skipped.already_copied} already there` : ""}`)
  }

  const report = await source.report()
  await step(() => imports.report(id, report))
  im = await step(() => imports.finish(id))
  return { importId: id, import: im, users, files }
}

/** Whether a source has users and files an import brings across. */
function hasAuthAndStorage(source: string): boolean {
  return source === "supabase" || source === "firestore"
}

/** The end-of-run summary: what was copied and what needs a person. */
export function summarize(result: RunResult): string[] {
  const im = result.import
  const out: string[] = [`Import ${im.id}: ${im.status}`]
  for (const t of im.tables) {
    const missing = t.sourceRows !== null && t.sourceRows !== t.copiedRows ? ` (source has ${t.sourceRows})` : ""
    const nulled = Object.entries(t.nulled).map(([c, n]) => `${n} ${c} values left empty`).join(", ")
    out.push(`  ${t.table}: ${t.copiedRows} rows${missing}${nulled ? `, ${nulled}` : ""}`)
  }
  const u = im.report.users
  // Users and files come only from Supabase and Firebase; from other
  // Postgres the lines could only ever say zero.
  const withAuth = hasAuthAndStorage(im.source)
  if (withAuth) out.push(`  users: ${u.imported} imported${u.newId ? `, ${u.newId} with new ids` : ""}${u.withoutPassword ? `, ${u.withoutPassword} need a password reset` : ""}`)
  for (const [reason, n] of Object.entries(u.skipped)) out.push(`    ${n} skipped: ${reason}`)
  if (withAuth) out.push(`  files: ${im.files.copied} (${im.files.bytes} bytes)${im.report.files.unowned ? `, ${im.report.files.unowned} without their owner` : ""}`)
  for (const [reason, n] of Object.entries(im.report.files.skipped)) out.push(`    ${n} skipped: ${reason}`)

  if (im.report.rules.length > 0) {
    out.push("Suggested access rules (apply them in the dashboard; nothing was applied):")
    for (const r of im.report.rules) {
      out.push(`  ${r.table}: select ${r.select}, insert ${r.insert}, update ${r.update}, delete ${r.delete}${r.ownerColumn ? ` (owner column ${r.ownerColumn})` : ""}`)
    }
  }
  const gaps = im.report.policies.filter((p) => p.gap)
  if (gaps.length > 0) {
    out.push(`${im.source === "firestore" ? "Rules" : "Policies"} to set by hand (imported tables are closed to your users until you do):`)
    for (const p of gaps) out.push(`  ${p.table}: "${p.policy}" (${p.command}) — ${p.gap}`)
  }
  return out
}
