import { mkdir } from "node:fs/promises";
import { build } from "esbuild";

await mkdir("dist/opc/ui/assets", { recursive: true });
await build({
  entryPoints: ["src/opc/ui/client/main.tsx"],
  outfile: "dist/opc/ui/assets/research.js",
  bundle: true,
  minify: true,
  format: "iife",
  platform: "browser",
  target: "es2022",
  jsx: "automatic",
  legalComments: "none",
  charset: "utf8",
  define: {
    "process.env.NODE_ENV": '"production"',
  },
});
