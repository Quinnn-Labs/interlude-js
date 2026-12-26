/**
 * `interlude-sdk <command>`: the package's command line.
 *
 *   login / logout / whoami / projects   the Interlude account (ADR-0058)
 *   import <source>                      copy a project in (ADR-0056)
 *
 * Like interlude-mcp, it reaches Interlude only through the SDK.
 */
import { spawn } from "node:child_process"
import { InterludeError } from "../errors"
import { main as importMain } from "../importer/cli"
import { cliClient, machineName } from "./client"
import { credentialsPath } from "./credentials"

export const USAGE = `Interlude from your terminal.

  npx interlude-sdk login        sign in to your Interlude account in the browser
  npx interlude-sdk logout       sign this terminal out
  npx interlude-sdk whoami       show who this terminal is signed in as
  npx interlude-sdk projects     list your projects and their ids
  npx interlude-sdk import ...   copy a Supabase, Firebase or Postgres project in
                                 (npx interlude-sdk import --help)

Installed globally (npm i -g interlude-sdk), the command is also \`interlude\`.

login options:
  --no-browser        print the link instead of opening it

Environment:
  INTERLUDE_BASE_URL     only for local development
  INTERLUDE_CONFIG_DIR   where the session is kept (default ~/.config/interlude)`

type Out = (line: string) => void

export interface CliDeps {
  /** Opens a link in the browser; false when it could not. */
  openBrowser?: (url: string) => Promise<boolean>
  env?: NodeJS.ProcessEnv
}

/** Runs a command and returns the process exit code. */
export async function main(argv: string[], out: Out = (l) => process.stderr.write(l + "\n"), deps: CliDeps = {}): Promise<number> {
  const env = deps.env ?? process.env
  const [command] = argv.filter((a) => !a.startsWith("--"))
  try {
    switch (command) {
      case "import":
        return await importMain(argv, out)
      case "login":
        return await login(argv, out, env, deps.openBrowser ?? openBrowser)
      case "logout":
        return await logout(out, env)
      case "whoami":
        return await whoami(out, env)
      case "projects":
        return await projects(out, env)
      default:
        out(USAGE)
        return command === undefined && argv.includes("--help") ? 0 : 2
    }
  } catch (err) {
    if (err instanceof InterludeError) out(`[Interlude] ${err.code}: ${err.message}`)
    else out(`[Interlude] unexpected_error: ${err instanceof Error ? err.message : String(err)}`)
    return 1
  }
}

async function login(argv: string[], out: Out, env: NodeJS.ProcessEnv, open: (url: string) => Promise<boolean>): Promise<number> {
  const interlude = cliClient(env)
  await interlude.account.ready
  const current = interlude.account.user
  if (current) {
    out(`Already signed in as ${current.email ?? current.accountId}. Run \`npx interlude-sdk logout\` first to switch accounts.`)
    return 0
  }

  const user = await interlude.account.signInWithDevice({
    clientName: `Interlude CLI on ${machineName()}`,
    onCode: async (code) => {
      out(`Your code: ${code.userCode}`)
      const opened = !argv.includes("--no-browser") && (await open(code.verificationUriComplete))
      out(opened ? `Opened ${code.verificationUri} in your browser. Check the code matches, then approve.` : `Open ${code.verificationUriComplete} and approve this code.`)
      out(`Waiting for approval (the code works for ${Math.round(code.expiresIn / 60)} minutes)...`)
    },
  })
  out(`Signed in as ${user.email ?? user.accountId}.`)
  out(`The session is kept in ${credentialsPath(env)}. Sign it out with \`npx interlude-sdk logout\`, or from Settings → Sessions.`)
  return 0
}

async function logout(out: Out, env: NodeJS.ProcessEnv): Promise<number> {
  const interlude = cliClient(env)
  await interlude.account.ready
  if (!interlude.account.user) {
    out("Not signed in.")
    return 0
  }
  await interlude.account.signOut()
  out("Signed out.")
  return 0
}

async function whoami(out: Out, env: NodeJS.ProcessEnv): Promise<number> {
  const interlude = cliClient(env)
  await interlude.account.ready
  const user = interlude.account.user
  if (!user) {
    out("Not signed in. Run `npx interlude-sdk login`.")
    return 1
  }
  out(user.displayName ? `${user.displayName} <${user.email}>` : user.email ?? user.accountId)
  return 0
}

async function projects(out: Out, env: NodeJS.ProcessEnv): Promise<number> {
  const interlude = cliClient(env)
  await interlude.account.ready
  if (!interlude.account.user) {
    out("Not signed in. Run `npx interlude-sdk login`.")
    return 1
  }
  const list = await interlude.account.projects()
  if (list.length === 0) {
    out("No projects yet. Create one in the dashboard.")
    return 0
  }
  const width = Math.max(...list.map((p) => p.name.length))
  for (const p of list) out(`${p.name.padEnd(width)}  ${p.id}`)
  return 0
}

/** Opens a link with the system's own opener. Never throws: a terminal with
 * no browser just prints the link instead. */
function openBrowser(url: string): Promise<boolean> {
  const [cmd, args] =
    process.platform === "darwin" ? ["open", [url]]
      : process.platform === "win32" ? ["cmd", ["/c", "start", "", url]]
        : ["xdg-open", [url]]
  return new Promise((resolve) => {
    try {
      const child = spawn(cmd, args as string[], { stdio: "ignore", detached: true })
      child.once("error", () => resolve(false))
      child.once("spawn", () => {
        child.unref()
        resolve(true)
      })
    } catch {
      resolve(false)
    }
  })
}
