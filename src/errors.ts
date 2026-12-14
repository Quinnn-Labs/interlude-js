/**
 * Everything this SDK throws is an InterludeError — one type to check for,
 * whether the failure came from the API (status/code set from the
 * response) or from the SDK itself refusing to make a request it already
 * knows is invalid (status 0, e.g. calling a browser-only sign-in method
 * outside a browser).
 */
export class InterludeError extends Error {
  code: string
  status: number
  /**
   * Extra facts the API attaches to a few errors, as it sent them. For
   * `row_count_mismatch` it is `{ expected, actual }`: how many rows the
   * filters really matched. Undefined for every other error.
   */
  details?: unknown

  constructor(message: string, code: string, status: number, details?: unknown) {
    super(message)
    this.name = "InterludeError"
    this.code = code
    this.status = status
    this.details = details
  }
}
