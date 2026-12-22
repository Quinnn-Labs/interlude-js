/**
 * What the client runner reads from a source (ADR-0056). A reader only
 * describes: it sends source-native types and values, and the API decides
 * every mapping, so the client runner and the server runner import a source
 * the same way.
 */
import type { FirebaseHashConfig, ReportInput, SourceFile, SourceTable, SourceUser } from "../imports"

export interface SourceDescription {
  tables: SourceTable[]
}

/** A file's bytes, as a stream of known length. */
export interface FileBody {
  stream: ReadableStream<Uint8Array>
  sizeBytes: number
}

export interface ImportSourceReader {
  describe(): Promise<SourceDescription>
  /** The parameters the users' password hashes need (Firebase), or null. */
  hashConfig(): Promise<FirebaseHashConfig | null>
  /** The source's users, in batches of at most 500. */
  users(): AsyncIterable<SourceUser[]>
  /**
   * A table's rows as JSON text, in batches. Ordered by `orderBy` when given,
   * so a copy can resume at `skip`; unordered otherwise, and then `skip`
   * must be 0.
   */
  rows(table: string, orderBy: string | null, skip: number): AsyncIterable<string[]>
  /** The table's exact row count. */
  count(table: string): Promise<number>
  /** The source's access control, for the report: policies, or rules. */
  report(): Promise<ReportInput>
  /** Every file, or none when the reader has no access to storage. */
  files(): AsyncIterable<SourceFile>
  download(file: SourceFile): Promise<FileBody>
  close(): Promise<void>
}

/** Batches stay under the API's 1 MiB body limit, with room for the envelope. */
export const MAX_BATCH_BYTES = 900_000
export const MAX_BATCH_ROWS = 1000
export const USER_BATCH = 500
