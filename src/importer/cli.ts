/**
 * `npx interlude-sdk import supabase|postgres|firebase`: the client runner's command line
 * (ADR-0056). The second CLI in this package, after interlude-mcp, and like
 * it, it reaches Interlude only through the SDK.
 */
import { readFile } from "node:fs/promises"
import { cliClient } from "../cli/client"
import { findLink } from "../cli/link"
import { createClient } from "../client"
import { InterludeError } from "../errors"
import { FirestoreReader } from "./firestore"
import { runImport, summarize } from "./run"
import type { ImportSourceReader } from "./source"
import { SupabaseReader } from "./supabase"

export const USAGE = `Copy a Supabase or Firebase project, or any Postgres database, into an Interlude project.

  npx interlude-sdk import supabase [options]
  npx interlude-sdk import firebase --service-account <key.json> [options]
  npx interlude-sdk import postgres --db-url <url> [options]    (also: neon, aiven)

Interlude:
  --project, INTERLUDE_PROJECT_ID   the project to import into; the linked one by default
                                    (npx interlude-sdk link)
  signed in with \`npx interlude-sdk login\` as the project's owner or an admin, or
  INTERLUDE_API_KEY                 a secret key with the OWNER or ADMIN role
  INTERLUDE_BASE_URL                only for local development

Supabase (Settings → Database, and Settings → API):
  --db-url, SUPABASE_DB_URL                     the connection string (session pooler or direct)
  --supabase-url, SUPABASE_URL                  https://<ref>.supabase.co, for files
  --service-role-key, SUPABASE_SERVICE_ROLE_KEY  for files; without it files are skipped

Firebase (Firestore, Authentication with passwords, Cloud Storage):
  --service-account, FIREBASE_SERVICE_ACCOUNT   the key file: Project settings → Service accounts
                                                → Generate new private key
  --storage-bucket, FIREBASE_STORAGE_BUCKET     only if files are not in the default bucket

Neon, Aiven or any other Postgres (tables and rows; no users or files):
  --db-url, SOURCE_DB_URL     the connection string, sslmode=require included
                              Neon: Dashboard → Connect.  Aiven: the service's Service URI.

Options:
  --schema <name>     the schema to copy (default: public)
  --resume <id>       continue an import that stopped
  --skip-users        do not copy auth users
  --skip-files        do not copy storage files
  --verbose           show the source's own error messages

Nothing is written to the source. Postgres is read in one read-only
transaction; Firestore is read twice, once to learn its fields and once to
copy them. Stop writes to the source before you start, so nothing is missed.`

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

/** The sources the command takes. Neon and Aiven are Postgres, named for
 * whoever looks for them by name. */
const SOURCES: Record<string, "supabase" | "postgres" | "firestore"> = {
  supabase: "supabase", postgres: "postgres", postgresql: "postgres", neon: "postgres", aiven: "postgres",
  firebase: "firestore", firestore: "firestore",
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
  const source = SOURCES[args.source ?? ""]
  if (!source) {
    out(USAGE)
    return 2
  }
  const supabase = source === "supabase"
  const firebase = source === "firestore"

  const projectId = value(args, "project", "INTERLUDE_PROJECT_ID") ?? (await findLink(process.cwd()))?.link.projectId
  const apiKey = process.env.INTERLUDE_API_KEY
  const dbEnv = supabase ? "SUPABASE_DB_URL" : "SOURCE_DB_URL"
  const dbUrl = firebase ? undefined : value(args, "db-url", dbEnv)
  const keyFile = firebase ? value(args, "service-account", "FIREBASE_SERVICE_ACCOUNT") : undefined
  const missing = [
    !projectId && "--project or INTERLUDE_PROJECT_ID (or run npx interlude-sdk link)",
    !firebase && !dbUrl && `--db-url or ${dbEnv}`,
    firebase && !keyFile && "--service-account or FIREBASE_SERVICE_ACCOUNT",
  ].filter(Boolean)
  if (missing.length > 0) {
    out(`[Interlude] missing_configuration: set ${missing.join(", ")}\n\n${USAGE}`)
    return 2
  }

  const supabaseUrl = supabase ? value(args, "supabase-url", "SUPABASE_URL") : undefined
  const serviceRoleKey = supabase ? value(args, "service-role-key", "SUPABASE_SERVICE_ROLE_KEY") : undefined
  let skipFiles = Boolean(args.flags["skip-files"])
  if (supabase && !skipFiles && (!supabaseUrl || !serviceRoleKey)) {
    out("Files will be skipped: set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY to copy them.")
    skipFiles = true
  }

  // A secret key when one is set; otherwise the account this terminal signed
  // in as (ADR-0058).
  const interlude = apiKey ? createClient({ projectId, apiKey, baseUrl: process.env.INTERLUDE_BASE_URL }) : cliClient(process.env, projectId)
  if (!apiKey) {
    await interlude.account.ready
    if (!interlude.account.user) {
      out("[Interlude] missing_configuration: run `npx interlude-sdk login`, or set INTERLUDE_API_KEY")
      return 2
    }
  }
  let reader: ImportSourceReader | undefined
  try {
    if (firebase) {
      let serviceAccount: string
      try {
        serviceAccount = await readFile(keyFile!, "utf8")
      } catch {
        out(`[Interlude] missing_configuration: cannot read the service account key file ${keyFile}`)
        return 2
      }
      const fr = await FirestoreReader.connect({ serviceAccount, storageBucket: value(args, "storage-bucket", "FIREBASE_STORAGE_BUCKET") })
      if (!skipFiles && !fr.hasStorage) {
        out("Files will be skipped: the project has no default storage bucket. Set --storage-bucket to copy them.")
        skipFiles = true
      }
      reader = fr
    } else {
      reader = await SupabaseReader.connect({
        dbUrl: dbUrl!,
        supabaseUrl,
        serviceRoleKey,
        schema: typeof args.flags.schema === "string" ? args.flags.schema : undefined,
      })
    }
    const result = await runImport(interlude.imports, reader, {
      source,
      resume: typeof args.flags.resume === "string" ? args.flags.resume : undefined,
      skipUsers: Boolean(args.flags["skip-users"]),
      skipFiles,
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
