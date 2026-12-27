/**
 * Which project a command acts on (ADR-0059). In order:
 *
 *   1. --project <id>
 *   2. INTERLUDE_PROJECT_ID
 *   3. the nearest .interlude/project.json, written by `interlude-sdk link`,
 *      in this folder or any folder above it (so it works from src/ too)
 *
 * The file holds a project id and its name, nothing secret, so it is safe to
 * commit: everyone on a repository then works against the same project.
 */
import { mkdir, readFile, rm, rmdir, writeFile } from "node:fs/promises"
import { dirname, join, resolve } from "node:path"

export const LINK_DIR = ".interlude"
export const LINK_FILE = "project.json"

export interface ProjectLink {
  projectId: string
  name?: string
}

export interface ResolvedProject {
  projectId: string
  /** Where it came from, to say so in messages. */
  source: "flag" | "env" | "link"
  name?: string
  /** The link file, when source is "link". */
  path?: string
}

/** Reads the nearest link file at or above `dir`, or null. */
export async function findLink(dir: string): Promise<{ link: ProjectLink; path: string } | null> {
  for (let d = resolve(dir); ; d = dirname(d)) {
    const path = join(d, LINK_DIR, LINK_FILE)
    try {
      const parsed = JSON.parse(await readFile(path, "utf8")) as Partial<ProjectLink>
      if (typeof parsed.projectId === "string" && parsed.projectId) {
        return { link: { projectId: parsed.projectId, name: typeof parsed.name === "string" ? parsed.name : undefined }, path }
      }
    } catch {
      // Missing or unreadable here; keep looking above.
    }
    if (dirname(d) === d) return null
  }
}

export async function resolveProject(flag: string | undefined, env: NodeJS.ProcessEnv, cwd: string): Promise<ResolvedProject | null> {
  if (flag) return { projectId: flag, source: "flag" }
  if (env.INTERLUDE_PROJECT_ID) return { projectId: env.INTERLUDE_PROJECT_ID, source: "env" }
  const found = await findLink(cwd)
  return found ? { projectId: found.link.projectId, name: found.link.name, source: "link", path: found.path } : null
}

/** Writes `dir`/.interlude/project.json and returns its path. */
export async function writeLink(dir: string, link: ProjectLink): Promise<string> {
  const path = join(resolve(dir), LINK_DIR, LINK_FILE)
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, JSON.stringify(link, null, 2) + "\n")
  return path
}

/** Removes a link file, and its folder if nothing else is in it. */
export async function removeLink(path: string): Promise<void> {
  await rm(path, { force: true })
  await rmdir(dirname(path)).catch(() => undefined)
}
