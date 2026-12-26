/**
 * Interlude's MCP server (ADR-0045): lets an AI coding tool (Claude Code,
 * Cursor, Windsurf) look at a project's tables and rows through this SDK.
 *
 *   INTERLUDE_PROJECT_ID=… INTERLUDE_API_KEY=il_sk_… npx -p interlude-sdk interlude-mcp
 *
 * Read-only unless started with --allow-writes. It speaks MCP over stdio
 * (newline-delimited JSON-RPC 2.0), written by hand so the SDK keeps no
 * dependencies. Every call goes through the SDK, like any other app.
 */
import { createClient, type InterludeClient } from "./client"
import { SDK_VERSION } from "./version"
import { InterludeError } from "./errors"
import type { Filter, FilterOp, Measure } from "./table"

const PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"]
const MAX_ROWS = 100

interface JsonRpcMessage {
  jsonrpc?: string
  id?: string | number | null
  method?: string
  params?: Record<string, unknown>
}

interface Tool {
  name: string
  description: string
  inputSchema: Record<string, unknown>
  write?: boolean
  run: (client: InterludeClient, args: Record<string, unknown>) => Promise<unknown>
}

const filterSchema = {
  type: "array",
  description: "Conditions every row must meet.",
  items: {
    type: "object",
    properties: {
      column: { type: "string" },
      op: { type: "string", enum: ["eq", "neq", "gt", "gte", "lt", "lte", "contains", "is"] },
      value: { description: "Compared value. For op \"is\": null, true or false." },
    },
    required: ["column", "op", "value"],
  },
}

const str = (v: unknown, name: string): string => {
  if (typeof v !== "string" || v === "") throw new InterludeError(`${name} is required`, "invalid_arguments", 0)
  return v
}
const filters = (v: unknown): Filter[] | undefined =>
  Array.isArray(v) ? v.map((f) => ({ column: String(f.column), op: f.op as FilterOp, value: f.value })) : undefined

const TOOLS: Tool[] = [
  {
    name: "list_tables",
    description: "The project's tables with an approximate row count.",
    inputSchema: { type: "object", properties: {} },
    run: (c) => c.listTables(),
  },
  {
    name: "describe_table",
    description: "A table's columns: name, type, nullable, default, unique.",
    inputSchema: { type: "object", properties: { table: { type: "string" } }, required: ["table"] },
    run: (c, a) => c.table(str(a.table, "table")).columns(),
  },
  {
    name: "query_rows",
    description: `Rows of a table, filtered and ordered. At most ${MAX_ROWS} per call; page with offset while has_more is true.`,
    inputSchema: {
      type: "object",
      properties: {
        table: { type: "string" },
        filters: filterSchema,
        order_by: { type: "string" },
        order: { type: "string", enum: ["ASC", "DESC"] },
        limit: { type: "integer", minimum: 1, maximum: MAX_ROWS, default: 20 },
        offset: { type: "integer", minimum: 0, default: 0 },
      },
      required: ["table"],
    },
    run: async (c, a) => {
      const page = await c.table(str(a.table, "table")).page({
        filters: filters(a.filters),
        orderBy: typeof a.order_by === "string" ? a.order_by : undefined,
        order: a.order === "ASC" || a.order === "DESC" ? a.order : undefined,
        limit: Math.min(Math.max(Number(a.limit ?? 20), 1), MAX_ROWS),
        offset: Math.max(Number(a.offset ?? 0), 0),
      })
      return { rows: page.rows, has_more: page.hasMore }
    },
  },
  {
    name: "get_row",
    description: "One row by its id.",
    inputSchema: { type: "object", properties: { table: { type: "string" }, id: { type: "string" } }, required: ["table", "id"] },
    run: (c, a) => c.table(str(a.table, "table")).get(str(a.id, "id")),
  },
  {
    name: "summarize",
    description: "Count, sum, average, minimum or maximum over matching rows, optionally one result per value of group_by.",
    inputSchema: {
      type: "object",
      properties: {
        table: { type: "string" },
        measure: { type: "string", enum: ["count", "sum", "avg", "min", "max"], default: "count" },
        column: { type: "string", description: "Required for every measure but count." },
        group_by: { type: "string" },
        filters: filterSchema,
      },
      required: ["table"],
    },
    run: (c, a) =>
      c.table(str(a.table, "table")).summarize({
        measure: (a.measure as Measure) ?? "count",
        column: typeof a.column === "string" ? a.column : undefined,
        groupBy: typeof a.group_by === "string" ? a.group_by : undefined,
        filters: filters(a.filters),
      }),
  },
  {
    name: "insert_row",
    description: "Inserts a row and returns it.",
    write: true,
    inputSchema: { type: "object", properties: { table: { type: "string" }, row: { type: "object" } }, required: ["table", "row"] },
    run: (c, a) => c.table(str(a.table, "table")).insert((a.row ?? {}) as Record<string, unknown>),
  },
  {
    name: "update_row",
    description: "Changes the given columns of one row and returns it.",
    write: true,
    inputSchema: {
      type: "object",
      properties: { table: { type: "string" }, id: { type: "string" }, changes: { type: "object" } },
      required: ["table", "id", "changes"],
    },
    run: (c, a) => c.table(str(a.table, "table")).update(str(a.id, "id"), (a.changes ?? {}) as Record<string, unknown>),
  },
  {
    name: "delete_row",
    description: "Deletes one row.",
    write: true,
    inputSchema: { type: "object", properties: { table: { type: "string" }, id: { type: "string" } }, required: ["table", "id"] },
    run: async (c, a) => {
      await c.table(str(a.table, "table")).delete(str(a.id, "id"))
      return { deleted: true }
    },
  },
]

/** Answers MCP messages. Separate from stdio so it can be tested directly. */
export class McpServer {
  readonly #client: InterludeClient
  readonly #tools: Tool[]

  constructor(client: InterludeClient, options: { allowWrites?: boolean } = {}) {
    this.#client = client
    this.#tools = TOOLS.filter((t) => options.allowWrites || !t.write)
  }

  /** The reply to one message, or null for a notification. */
  async handle(msg: JsonRpcMessage): Promise<Record<string, unknown> | null> {
    if (msg.id === undefined || msg.id === null) return null
    const reply = (result: unknown) => ({ jsonrpc: "2.0", id: msg.id, result })
    const fail = (code: number, message: string) => ({ jsonrpc: "2.0", id: msg.id, error: { code, message } })

    switch (msg.method) {
      case "initialize": {
        const asked = String(msg.params?.protocolVersion ?? "")
        return reply({
          protocolVersion: PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[0],
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: "interlude", version: SDK_VERSION },
          instructions:
            "Interlude project tools. Start with list_tables, then describe_table before querying. " +
            "Rows come back as JSON. Writes are " + (this.#tools.some((t) => t.write) ? "enabled." : "disabled (start with --allow-writes)."),
        })
      }
      case "ping":
        return reply({})
      case "tools/list":
        return reply({ tools: this.#tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) })
      case "tools/call": {
        const name = String(msg.params?.name ?? "")
        const tool = this.#tools.find((t) => t.name === name)
        if (!tool) {
          const hidden = TOOLS.some((t) => t.name === name)
          return reply({
            content: [{ type: "text", text: hidden ? `${name} changes data; start the server with --allow-writes to use it.` : `Unknown tool ${name}.` }],
            isError: true,
          })
        }
        try {
          const out = await tool.run(this.#client, (msg.params?.arguments ?? {}) as Record<string, unknown>)
          return reply({ content: [{ type: "text", text: JSON.stringify(out, null, 2) }] })
        } catch (err) {
          const text = err instanceof InterludeError ? `[Interlude] ${err.code}: ${err.message}` : String(err)
          return reply({ content: [{ type: "text", text }], isError: true })
        }
      }
      default:
        return fail(-32601, `Method not found: ${msg.method}`)
    }
  }
}

/** Runs the server on stdin and stdout. */
export async function main(argv: string[] = process.argv.slice(2), env: Record<string, string | undefined> = process.env): Promise<void> {
  const projectId = env.INTERLUDE_PROJECT_ID
  const apiKey = env.INTERLUDE_API_KEY
  if (!projectId || !apiKey) {
    process.stderr.write("[Interlude] Set INTERLUDE_PROJECT_ID and INTERLUDE_API_KEY (a secret key, il_sk_…) to start the MCP server.\n")
    process.exit(1)
  }
  const server = new McpServer(
    createClient({ projectId, apiKey, baseUrl: env.INTERLUDE_BASE_URL }),
    { allowWrites: argv.includes("--allow-writes") }
  )
  let buffer = ""
  process.stdin.setEncoding("utf8")
  process.stdin.on("data", async (chunk: string) => {
    buffer += chunk
    let nl: number
    while ((nl = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, nl).trim()
      buffer = buffer.slice(nl + 1)
      if (!line) continue
      let msg: JsonRpcMessage
      try {
        msg = JSON.parse(line)
      } catch {
        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }) + "\n")
        continue
      }
      const out = await server.handle(msg)
      if (out) process.stdout.write(JSON.stringify(out) + "\n")
    }
  })
}
