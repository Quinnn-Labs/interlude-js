import { describe, expect, it } from "vitest"
import { localStorageAdapter, memoryStorage } from "./storage-adapter"

describe("memoryStorage", () => {
  it("round-trips get/set/remove", async () => {
    const storage = memoryStorage()
    expect(await storage.get("k")).toBeNull()

    await storage.set("k", "v")
    expect(await storage.get("k")).toBe("v")

    await storage.remove("k")
    expect(await storage.get("k")).toBeNull()
  })

  it("keeps separate instances independent", async () => {
    const a = memoryStorage()
    const b = memoryStorage()
    await a.set("k", "a-value")
    expect(await b.get("k")).toBeNull()
  })
})

describe("localStorageAdapter", () => {
  it("wraps a localStorage-shaped object", async () => {
    const backing = new Map<string, string>()
    const fakeLocalStorage = {
      getItem: (k: string) => backing.get(k) ?? null,
      setItem: (k: string, v: string) => {
        backing.set(k, v)
      },
      removeItem: (k: string) => {
        backing.delete(k)
      },
    }
    const storage = localStorageAdapter(fakeLocalStorage)

    await storage.set("k", "v")
    expect(backing.get("k")).toBe("v")
    expect(await storage.get("k")).toBe("v")

    await storage.remove("k")
    expect(backing.has("k")).toBe(false)
  })
})
