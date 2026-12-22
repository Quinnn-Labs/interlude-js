import { request as httpsRequest } from "node:https"
import { request as httpRequest } from "node:http"
import { Readable } from "node:stream"
import { InterludeError } from "../errors"

/**
 * PUTs a stream of known length to a presigned upload URL.
 *
 * Not fetch: Node's fetch sends a stream chunked, without Content-Length,
 * and the presigned URL is signed for an exact Content-Length, so storage
 * would refuse it. node:http sends the length and pipes the bytes through, so
 * a file is never held in memory whole.
 */
export function putStream(url: string, body: ReadableStream<Uint8Array>, sizeBytes: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const target = new URL(url)
    const send = target.protocol === "http:" ? httpRequest : httpsRequest
    const req = send(target, { method: "PUT", headers: { "Content-Length": String(sizeBytes) } }, (res) => {
      res.resume()
      res.on("end", () => {
        if (res.statusCode && res.statusCode >= 200 && res.statusCode < 300) resolve()
        else reject(new InterludeError(`storage refused the upload (status ${res.statusCode})`, "upload_failed", res.statusCode ?? 0))
      })
    })
    req.on("error", () => reject(new InterludeError("could not reach storage to upload", "network_error", 0)))
    const source = Readable.fromWeb(body as Parameters<typeof Readable.fromWeb>[0])
    source.on("error", () => {
      req.destroy()
      reject(new InterludeError("the file's download from the source broke off", "import_source_file_unreadable", 0))
    })
    source.pipe(req)
  })
}
