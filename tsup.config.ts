import { defineConfig } from "tsup"

export default defineConfig([{
  entry: ["src/index.ts"],
  format: ["esm", "cjs"],
  dts: true,
  sourcemap: true,
  clean: true,
  // ES2020 covers every environment this SDK targets (modern browsers,
  // Node 18+, React Native/Hermes) without needing a heavier polyfill story.
  target: "es2020",
},
// The MCP server (ADR-0045): one ESM file Node runs directly. No types, no
// CJS twin; it is a program, not an import.
{
  entry: { "bin/interlude-mcp": "src/bin/interlude-mcp.ts" },
  format: ["esm"],
  platform: "node",
  target: "node18",
  clean: false,
  banner: { js: "#!/usr/bin/env node" },
},
// The importer (ADR-0056): `npx interlude-sdk import supabase`. Postgres is
// read with pg, bundled into this one file so the published package keeps
// no runtime dependencies and an app importing the SDK never loads it.
// pg is CommonJS; the banner gives the bundle a require for its built-ins.
{
  entry: { "bin/interlude-sdk": "src/bin/interlude-sdk.ts" },
  format: ["esm"],
  platform: "node",
  target: "node18",
  clean: false,
  noExternal: ["pg"],
  external: ["pg-native"],
  banner: { js: "#!/usr/bin/env node\nimport { createRequire as __interludeRequire } from \"node:module\";\nconst require = __interludeRequire(import.meta.url);" },
}])
