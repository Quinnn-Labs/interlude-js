import type { TokenSource } from "./auth"
import { InterludeError } from "./errors"
import { pickCredentials, requestAs, segment, type EndUserCredentials } from "./http"
import type { StorageObject } from "./types"

/**
 * Where files' bytes travel, as Content-Security-Policy sources: uploads go
 * straight to storage, and downloads and public links are served from
 * Interlude's files address. A policy that uploads or shows files needs it in
 * `img-src` (or `media-src`) and `connect-src`, beside `DEFAULT_BASE_URL`.
 * Two sources, separated by a space, so it can be dropped into a directive
 * as it is.
 */
export const STORAGE_ORIGIN = "https://files.useinterlude.com https://*.backblazeb2.com"

interface ObjectResponseBody {
  id: string
  project_id: string
  provider: string
  file_name: string
  content_type: string
  size_bytes: number
  created_at: string
  public: boolean
  end_user_id: string | null
}

interface AccessBody {
  end_user_uploads: boolean
  max_file_bytes: number
  max_user_bytes: number
  content_types: string[]
}

/**
 * What a project lets its end users upload. With `endUserUploads` off they
 * may not upload at all, which is the default.
 */
export interface StorageAccess {
  endUserUploads: boolean
  /** The largest single file. Defaults to 5 MB. */
  maxFileBytes?: number
  /** The most one end user may store, all files together. Defaults to 50 MB. */
  maxUserBytes?: number
  /** Media types accepted, such as `"image/png"`. Empty accepts any. */
  contentTypes?: string[]
}

export interface UploadOptions {
  /** Required when uploading a Blob that isn't a File. */
  fileName?: string
  /**
   * Anyone with the file's `url` can open it, without a key or a session.
   * Use it for what a page shows to visitors, like a profile photo. Fixed at
   * upload. Defaults to false.
   */
  public?: boolean
}

export class StorageClient {
  readonly #baseUrl: string
  readonly #projectId: string
  readonly #apiKey?: string
  readonly #auth: TokenSource
  readonly #endUser?: EndUserCredentials

  constructor(
    baseUrl: string,
    projectId: string,
    apiKey: string | undefined,
    auth: TokenSource,
    endUser?: EndUserCredentials
  ) {
    this.#baseUrl = baseUrl
    this.#projectId = projectId
    this.#apiKey = apiKey
    this.#auth = auth
    this.#endUser = endUser
  }

  /**
   * Uploads a file in one call. Behind the scenes this is three real HTTP
   * steps — request a presigned URL, PUT the bytes to it, then confirm —
   * because the bytes go straight to storage, never through the API, and
   * their size is checked there before the file counts. There's no reason the caller needs to
   * know that; pass a File (from an <input type="file">, drag-and-drop,
   * or a mobile file picker) or a plain Blob with an explicit fileName.
   *
   * In a browser app, a signed-in end user uploads as themselves, within the
   * limits the project set with `setAccess`.
   */
  async upload(file: Blob, options?: UploadOptions): Promise<StorageObject> {
    const fileName = options?.fileName ?? (file as { name?: string }).name
    if (!fileName) {
      throw new InterludeError(
        "fileName is required — pass { fileName } when uploading a Blob that isn't a File.",
        "file_name_required",
        0
      )
    }
    const contentType = file.type || "application/octet-stream"

    const { object_id, put_url } = await this.#request<{ object_id: string; put_url: string }>("", "POST", {
      file_name: fileName,
      content_type: contentType,
      size_bytes: file.size,
      public: options?.public ?? false,
    })

    let putResponse: Response
    try {
      putResponse = await fetch(put_url, { method: "PUT", body: file })
    } catch {
      throw new InterludeError("could not reach storage to upload the file", "network_error", 0)
    }
    if (!putResponse.ok) {
      throw new InterludeError(`upload failed with status ${putResponse.status}`, "upload_failed", putResponse.status)
    }

    const confirmed = await this.#request<ObjectResponseBody>(`/${segment(object_id)}/confirm`, "POST", {
      file_name: fileName,
      content_type: contentType,
    })
    return this.#toStorageObject(confirmed)
  }

  /** Every file in the project; an end user gets only their own. */
  async list(): Promise<StorageObject[]> {
    const { objects } = await this.#request<{ objects: ObjectResponseBody[] }>("", "GET")
    return objects.map((o) => this.#toStorageObject(o))
  }

  async get(id: string): Promise<StorageObject> {
    const result = await this.#request<{ object: ObjectResponseBody; download_url: string }>(`/${segment(id)}`, "GET")
    return this.#toStorageObject(result.object, result.download_url)
  }

  async delete(id: string): Promise<void> {
    await this.#request<void>(`/${segment(id)}`, "DELETE")
  }

  /**
   * The permanent link to a public file, for an `<img src>` or an `<a href>`.
   * It works for anyone, with no key or session; a file that isn't public,
   * or doesn't exist, answers 404. Makes no request.
   */
  publicUrl(id: string): string {
    return `${this.#baseUrl}/projects/${segment(this.#projectId)}/storage/public/${segment(id)}`
  }

  /** What the project lets its end users upload. Needs the owner's session. */
  async getAccess(): Promise<StorageAccess> {
    const { data } = await requestAs<AccessBody>(await this.#credentials(), this.#baseUrl, this.#accessPath(), { method: "GET" })
    return toStorageAccess(data)
  }

  /**
   * Lets the project's end users upload, within limits, or stops them. Needs
   * the owner's (or an admin's) account session, like `table().setAccess`.
   * Files already uploaded are untouched.
   */
  async setAccess(access: StorageAccess): Promise<StorageAccess> {
    const { data } = await requestAs<AccessBody>(await this.#credentials(), this.#baseUrl, this.#accessPath(), {
      method: "PUT",
      body: {
        end_user_uploads: access.endUserUploads,
        max_file_bytes: access.maxFileBytes ?? 0,
        max_user_bytes: access.maxUserBytes ?? 0,
        content_types: access.contentTypes ?? [],
      },
    })
    return toStorageAccess(data)
  }

  #accessPath(): string {
    return `/projects/${segment(this.#projectId)}/storage/access`
  }

  #credentials() {
    return pickCredentials(this.#apiKey, this.#auth, this.#endUser)
  }

  async #request<T>(path: string, method: string, body?: unknown): Promise<T> {
    const { data } = await requestAs<T>(
      await this.#credentials(),
      this.#baseUrl,
      `/projects/${segment(this.#projectId)}/storage/objects${path}`,
      { method, body }
    )
    return data
  }

  #toStorageObject(o: ObjectResponseBody, downloadUrl?: string): StorageObject {
    return {
      id: o.id,
      projectId: o.project_id,
      provider: o.provider,
      fileName: o.file_name,
      contentType: o.content_type,
      sizeBytes: o.size_bytes,
      createdAt: o.created_at,
      public: o.public ?? false,
      endUserId: o.end_user_id ?? null,
      url: o.public ? this.publicUrl(o.id) : undefined,
      downloadUrl,
    }
  }
}

function toStorageAccess(body: AccessBody): StorageAccess {
  return {
    endUserUploads: body.end_user_uploads,
    maxFileBytes: body.max_file_bytes,
    maxUserBytes: body.max_user_bytes,
    contentTypes: body.content_types ?? [],
  }
}
