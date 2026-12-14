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
}])
