import { afterEach, describe, expect, it, vi } from "vitest"
import type { TokenSource } from "./auth"
import { InterludeError } from "./errors"
import { StorageClient } from "./storage"

const BASE_URL = "https://api.example.com"
const fakeAuth: TokenSource = { getAccessToken: async () => "the-token" }

function jsonResponse(status: number, body: unknown) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } })
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe("StorageClient.upload", () => {
  it("does the full request-upload -> PUT -> confirm dance in one call", async () => {
    const calls: string[] = []
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      calls.push(`${init?.method ?? "GET"} ${url}`)
      if (url === `${BASE_URL}/projects/proj-1/storage/objects`) {
        return jsonResponse(201, { data: { object_id: "obj-1", put_url: "https://bucket.example.com/obj-1?sig=abc" } })
      }
      if (url === "https://bucket.example.com/obj-1?sig=abc") {
        return new Response(null, { status: 200 })
      }
      if (url === `${BASE_URL}/projects/proj-1/storage/objects/obj-1/confirm`) {
        return jsonResponse(201, {
          data: {
            id: "obj-1",
            project_id: "proj-1",
            provider: "interlude",
            file_name: "photo.png",
            content_type: "image/png",
            size_bytes: 1234,
            created_at: "2026-01-01T00:00:00Z",
          },
        })
      }
      throw new Error(`unexpected fetch to ${url}`)
    })
    vi.stubGlobal("fetch", fetchMock)

    const storage = new StorageClient(BASE_URL, "proj-1", undefined, fakeAuth)
    const file = new File(["hello"], "photo.png", { type: "image/png" })

    const object = await storage.upload(file)

    expect(object).toEqual({
      id: "obj-1",
      projectId: "proj-1",
      provider: "interlude",
      fileName: "photo.png",
      contentType: "image/png",
      sizeBytes: 1234,
      createdAt: "2026-01-01T00:00:00Z",
      public: false,
      endUserId: null,
      url: undefined,
      downloadUrl: undefined,
    })
    expect(calls).toEqual([
      `POST ${BASE_URL}/projects/proj-1/storage/objects`,
      "PUT https://bucket.example.com/obj-1?sig=abc",
      `POST ${BASE_URL}/projects/proj-1/storage/objects/obj-1/confirm`,
    ])
  })

  it("throws file_name_required when uploading a bare Blob without an explicit fileName", async () => {
    const storage = new StorageClient(BASE_URL, "proj-1", undefined, fakeAuth)
    const blob = new Blob(["hello"], { type: "text/plain" })

    await expect(storage.upload(blob)).rejects.toBeInstanceOf(InterludeError)
    await expect(storage.upload(blob)).rejects.toMatchObject({ code: "file_name_required" })
  })

  it("accepts an explicit fileName for a bare Blob", async () => {
    const fetchMock = vi.fn(async (url: string) => {
      if (url === `${BASE_URL}/projects/proj-1/storage/objects`) {
        return jsonResponse(201, { data: { object_id: "obj-2", put_url: "https://bucket.example.com/obj-2" } })
      }
      if (url === "https://bucket.example.com/obj-2") {
        return new Response(null, { status: 200 })
      }
      return jsonResponse(201, {
        data: {
          id: "obj-2",
          project_id: "proj-1",
          provider: "interlude",
          file_name: "notes.txt",
          content_type: "text/plain",
          size_bytes: 5,
          created_at: "2026-01-01T00:00:00Z",
        },
      })
    })
    vi.stubGlobal("fetch", fetchMock)

    const storage = new StorageClient(BASE_URL, "proj-1", undefined, fakeAuth)
    const blob = new Blob(["hello"], { type: "text/plain" })

    const object = await storage.upload(blob, { fileName: "notes.txt" })
    expect(object.fileName).toBe("notes.txt")
  })

  it("throws upload_failed if the PUT to storage fails", async () => {
    const fetchMock = vi.fn(async (url: string) => {
      if (url === `${BASE_URL}/projects/proj-1/storage/objects`) {
        return jsonResponse(201, { data: { object_id: "obj-3", put_url: "https://bucket.example.com/obj-3" } })
      }
      return new Response(null, { status: 500 })
    })
    vi.stubGlobal("fetch", fetchMock)

    const storage = new StorageClient(BASE_URL, "proj-1", undefined, fakeAuth)
    const file = new File(["hello"], "photo.png", { type: "image/png" })

    await expect(storage.upload(file)).rejects.toMatchObject({ code: "upload_failed" })
  })
})

describe("StorageClient list/get/delete", () => {
  it("list() unwraps {objects: [...]}", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        jsonResponse(200, {
          data: {
            objects: [
              {
                id: "obj-1",
                project_id: "proj-1",
                provider: "interlude",
                file_name: "a.png",
                content_type: "image/png",
                size_bytes: 1,
                created_at: "2026-01-01T00:00:00Z",
              },
            ],
          },
        })
      )
    )

    const storage = new StorageClient(BASE_URL, "proj-1", undefined, fakeAuth)
    const objects = await storage.list()
    expect(objects).toHaveLength(1)
    expect(objects[0]?.id).toBe("obj-1")
  })

  it("get() includes the download URL", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        jsonResponse(200, {
          data: {
            object: {
              id: "obj-1",
              project_id: "proj-1",
              provider: "interlude",
              file_name: "a.png",
              content_type: "image/png",
              size_bytes: 1,
              created_at: "2026-01-01T00:00:00Z",
            },
            download_url: "https://bucket.example.com/obj-1?sig=xyz",
          },
        })
      )
    )

    const storage = new StorageClient(BASE_URL, "proj-1", undefined, fakeAuth)
    const object = await storage.get("obj-1")
    expect(object.downloadUrl).toBe("https://bucket.example.com/obj-1?sig=xyz")
  })

  it("delete() sends DELETE to /storage/objects/{id}", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 204 }))
    vi.stubGlobal("fetch", fetchMock)

    const storage = new StorageClient(BASE_URL, "proj-1", undefined, fakeAuth)
    await storage.delete("obj-1")

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(url).toBe(`${BASE_URL}/projects/proj-1/storage/objects/obj-1`)
    expect(init.method).toBe("DELETE")
  })
})

describe("end-user storage", () => {
  const endUser = {
    publishableKey: "il_pk_v1_test",
    session: { getAccessToken: async () => "end-user-token" } as TokenSource,
  }
  const signedOutAccount: TokenSource = { getAccessToken: async () => null }

  it("uploads a public file as the signed-in end user and returns its link", async () => {
    const requests: { url: string; headers: Headers; body?: string }[] = []
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        requests.push({ url, headers: new Headers(init?.headers), body: init?.body as string | undefined })
        if (url === `${BASE_URL}/projects/proj-1/storage/objects`) {
          return jsonResponse(201, { data: { object_id: "obj-9", put_url: "https://bucket.example.com/obj-9" } })
        }
        if (url === "https://bucket.example.com/obj-9") return new Response(null, { status: 200 })
        return jsonResponse(201, {
          data: {
            id: "obj-9", project_id: "proj-1", provider: "interlude", file_name: "gift.png", content_type: "image/png",
            size_bytes: 5, created_at: "2026-01-01T00:00:00Z", public: true, end_user_id: "user-1",
          },
        })
      })
    )

    const storage = new StorageClient(BASE_URL, "proj-1", undefined, signedOutAccount, endUser)
    const object = await storage.upload(new File(["hello"], "gift.png", { type: "image/png" }), { public: true })

    const [first] = requests
    expect(JSON.parse(first!.body!)).toMatchObject({ public: true, size_bytes: 5 })
    expect(first!.headers.get("Authorization")).toBe("Bearer end-user-token")
    expect(first!.headers.get("X-Publishable-Key")).toBe("il_pk_v1_test")
    expect(object.public).toBe(true)
    expect(object.endUserId).toBe("user-1")
    expect(object.url).toBe(`${BASE_URL}/projects/proj-1/storage/public/obj-9`)
  })

  it("builds a public link without a request", () => {
    vi.stubGlobal("fetch", vi.fn())
    const storage = new StorageClient(BASE_URL, "proj-1", undefined, fakeAuth)
    expect(storage.publicUrl("a/b")).toBe(`${BASE_URL}/projects/proj-1/storage/public/a%2Fb`)
    expect(fetch).not.toHaveBeenCalled()
  })

  it("sets the project's end-user upload rules", async () => {
    let sent: unknown
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        expect(url).toBe(`${BASE_URL}/projects/proj-1/storage/access`)
        expect(init?.method).toBe("PUT")
        sent = JSON.parse(init?.body as string)
        return jsonResponse(200, {
          data: { end_user_uploads: true, max_file_bytes: 5242880, max_user_bytes: 52428800, content_types: ["image/png"] },
        })
      })
    )
    const storage = new StorageClient(BASE_URL, "proj-1", undefined, fakeAuth)
    const saved = await storage.setAccess({ endUserUploads: true, contentTypes: ["image/png"] })

    expect(sent).toEqual({ end_user_uploads: true, max_file_bytes: 0, max_user_bytes: 0, content_types: ["image/png"] })
    expect(saved).toEqual({ endUserUploads: true, maxFileBytes: 5242880, maxUserBytes: 52428800, contentTypes: ["image/png"] })
  })
})
