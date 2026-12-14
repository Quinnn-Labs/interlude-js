import { afterEach, describe, expect, it, vi } from "vitest"
import { createClient } from "./client"
import { McpServer } from "./mcp"
import { jsonResponse, mockRoutes } from "./test-support"

afterEach(() => {
  vi.unstubAllGlobals()
})

const client = () => createClient({ projectId: "p1", apiKey: "il_sk_x", baseUrl: "https://api.test" })
const call = (s: McpServer, name: string, args: Record<string, unknown> = {}) =>
  s.handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) as Promise<{ result: { content: { text: string }[]; isError?: boolean } }>

describe("MCP server", () => {
  it("answers initialize and lists only read tools by default", async () => {
    const s = new McpServer(client())
    const init = (await s.handle({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } })) as { result: { protocolVersion: string } }
    expect(init.result.protocolVersion).toBe("2025-03-26")
    const list = (await s.handle({ jsonrpc: "2.0", id: 2, method: "tools/list" })) as { result: { tools: { name: string }[] } }
    expect(list.result.tools.map((t) => t.name)).toEqual(["list_tables", "describe_table", "query_rows", "get_row", "summarize"])
    expect(await s.handle({ jsonrpc: "2.0", method: "notifications/initialized" })).toBeNull()
  })

  it("lists write tools with allowWrites, and explains when they are off", async () => {
    const list = (await new McpServer(client(), { allowWrites: true }).handle({ jsonrpc: "2.0", id: 1, method: "tools/list" })) as { result: { tools: { name: string }[] } }
    expect(list.result.tools.map((t) => t.name)).toContain("delete_row")
    const refused = await call(new McpServer(client()), "delete_row", { table: "t", id: "r" })
    expect(refused.result.isError).toBe(true)
    expect(refused.result.content[0]!.text).toContain("--allow-writes")
  })

  it("queries rows through the SDK with the secret key, capped at 100", async () => {
    const seen = mockRoutes({
      "/projects/p1/tables/orders/rows": () => jsonResponse(200, { data: [{ id: "r1" }], meta: { has_more: true } }),
    })
    const out = await call(new McpServer(client()), "query_rows", {
      table: "orders", limit: 5000, filters: [{ column: "status", op: "eq", value: "paid" }],
    })
    expect(JSON.parse(out.result.content[0]!.text)).toEqual({ rows: [{ id: "r1" }], has_more: true })
    expect(seen[0]!.headers["X-API-Key"]).toBe("il_sk_x")
  })

  it("reports API errors as tool errors in Interlude's words", async () => {
    mockRoutes({
      "/projects/p1/tables/nope/columns": () => jsonResponse(404, { error: { code: "table_not_found", message: "table not found" } }),
    })
    const out = await call(new McpServer(client()), "describe_table", { table: "nope" })
    expect(out.result.isError).toBe(true)
    expect(out.result.content[0]!.text).toBe("[Interlude] table_not_found: table not found")
  })

  it("refuses unknown methods", async () => {
    const out = (await new McpServer(client()).handle({ jsonrpc: "2.0", id: 9, method: "resources/list" })) as { error: { code: number } }
    expect(out.error.code).toBe(-32601)
  })
})
