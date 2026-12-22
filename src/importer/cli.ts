/**
 * `npx interlude-sdk import supabase`: the client runner's command line
 * (ADR-0056). The second CLI in this package, after interlude-mcp, and like
 * it, it reaches Interlude only through the SDK.
 */
import { createClient } from "../client"
import { InterludeError } from "../errors"
import { runImport, summarize } from "./run"
import { SupabaseReader } from "./supabase"

export const USAGE = `Copy a Supabase project into an Interlude project.

  npx interlude-sdk import supabase [options]

Interlude (your project's settings):
  INTERLUDE_PROJECT_ID      the project to import into
  INTERLUDE_API_KEY         a secret key with the OWNER or ADMIN role
  INTERLUDE_BASE_URL        only for local development

Supabase (Settings → Database, and Settings → API):
  --db-url, SUPABASE_DB_URL                     the connection string (session pooler or direct)
  --supabase-url, SUPABASE_URL                  https://<ref>.supabase.co, for files
  --service-role-key, SUPABASE_SERVICE_ROLE_KEY  for files; without it files are skipped

Options:
  --schema <name>     the schema to copy (default: public)
  --resume <id>       continue an import that stopped
  --skip-users        do not copy auth users
  --skip-files        do not copy storage files
  --verbose           show the source's own error messages

Nothing is written to Supabase: everything is read in one read-only
transaction. Stop writes to Supabase before you start, so nothing is missed.`

interface Args {
  command?: string
  source?: string
  flags: Record<string, string | true>
}

/** Splits argv into a command, a source and --flags. */
export function parseArgs(argv: string[]): Args {
  const out: Args = { flags: {} }
  const positional: string[] = []
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!
    if (a.startsWith("--")) {
      const [key = "", inline] = a.slice(2).split("=", 2)
      const next = argv[i + 1]
      if (inline !== undefined) out.flags[key] = inline
      else if (next !== undefined && !next.startsWith("--") && !BOOLEAN_FLAGS.has(key)) out.flags[key] = argv[++i]!
      else out.flags[key] = true
    } else {
      positional.push(a)
    }
  }
  ;[out.command, out.source] = positional
  return out
}

const BOOLEAN_FLAGS = new Set(["skip-users", "skip-files", "verbose", "help"])

function value(args: Args, flag: string, env: string): string | undefined {
  const v = args.flags[flag]
  if (typeof v === "string" && v !== "") return v
  return process.env[env] || undefined
}

/** Runs the command and returns the process exit code. */
export async function main(argv: string[], out: (line: string) => void = (l) => process.stderr.write(l + "\n")): Promise<number> {
  const args = parseArgs(argv)
  if (args.flags.help || args.command !== "import") {
    out(USAGE)
    return args.flags.help ? 0 : 2
  }
  if (args.source !== "supabase") {
    out(args.source === "firestore"
      ? "[Interlude] import_source_not_supported: Firestore imports are not available yet"
      : USAGE)
    return 2
  }

  const projectId = process.env.INTERLUDE_PROJECT_ID
  const apiKey = process.env.INTERLUDE_API_KEY
  const dbUrl = value(args, "db-url", "SUPABASE_DB_URL")
  const missing = [!projectId && "INTERLUDE_PROJECT_ID", !apiKey && "INTERLUDE_API_KEY", !dbUrl && "--db-url or SUPABASE_DB_URL"].filter(Boolean)
  if (missing.length > 0) {
    out(`[Interlude] missing_configuration: set ${missing.join(", ")}\n\n${USAGE}`)
    return 2
  }

  const supabaseUrl = value(args, "supabase-url", "SUPABASE_URL")
  const serviceRoleKey = value(args, "service-role-key", "SUPABASE_SERVICE_ROLE_KEY")
  const skipFiles = Boolean(args.flags["skip-files"])
  if (!skipFiles && (!supabaseUrl || !serviceRoleKey)) {
    out("Files will be skipped: set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY to copy them.")
  }

  const interlude = createClient({ projectId, apiKey, baseUrl: process.env.INTERLUDE_BASE_URL })
  let reader: SupabaseReader | undefined
  try {
    reader = await SupabaseReader.connect({
      dbUrl: dbUrl!,
      supabaseUrl,
      serviceRoleKey,
      schema: typeof args.flags.schema === "string" ? args.flags.schema : undefined,
    })
    const result = await runImport(interlude.imports, reader, {
      resume: typeof args.flags.resume === "string" ? args.flags.resume : undefined,
      skipUsers: Boolean(args.flags["skip-users"]),
      skipFiles: skipFiles || !supabaseUrl || !serviceRoleKey,
      log: out,
    })
    for (const line of summarize(result)) out(line)
    return 0
  } catch (err) {
    if (err instanceof InterludeError) {
      out(`[Interlude] ${err.code}: ${err.message}`)
      const detail = (err.details as { detail?: string } | undefined)?.detail
      if (detail) out(`  ${detail}`)
      const cause = (err as { cause?: { message?: string } }).cause
      if (args.flags.verbose && cause?.message) out(`  source said: ${cause.message}`)
    } else {
      out(`[Interlude] import_failed: ${err instanceof Error ? err.message : String(err)}`)
    }
    out("Run the same command with --resume <import id> to continue where it stopped.")
    return 1
  } finally {
    await reader?.close().catch(() => undefined)
  }
}
