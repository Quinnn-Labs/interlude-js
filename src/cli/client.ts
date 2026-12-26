/**
 * The client every CLI command uses when it acts as the signed-in account
 * (ADR-0058): its session in the credentials file, its requests labelled as
 * this terminal, so Settings → Sessions says which computer it is.
 */
import { hostname } from "node:os"
import { createClient, DEFAULT_BASE_URL, type InterludeClient } from "../client"
import { normalizeBaseUrl } from "../http"
import { SDK_VERSION } from "../version"
import { credentialStorage, credentialsPath } from "./credentials"

/** The account client the CLI signs in with: its session in the credentials
 * file, its requests labelled as this terminal. */
export function cliClient(env: NodeJS.ProcessEnv = process.env, projectId?: string): InterludeClient {
  const baseUrl = normalizeBaseUrl(env.INTERLUDE_BASE_URL || DEFAULT_BASE_URL)
  return createClient({
    baseUrl,
    projectId,
    storage: credentialStorage(baseUrl, credentialsPath(env)),
    userAgent: `interlude-cli/${SDK_VERSION} (${process.platform}; ${machineName()})`,
  })
}

export function machineName(): string {
  return hostname().replace(/\.local$/, "").slice(0, 60) || "this computer"
}

