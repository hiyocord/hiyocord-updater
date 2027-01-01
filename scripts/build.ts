/** updater loaderとupdaterを、それぞれ1つのファイルにまとめてdistに置く */
import { build } from "esbuild";

await build({
  entryPoints: ["src/loader.ts", "src/updater.ts"],
  outdir: "dist",
  bundle: true,
  format: "esm",
  target: "es2024",
  external: ["cloudflare:*", "node:*"],
  // 配られるコードを、利用者が読んで確かめられるようにする
  charset: "utf8",
  logLevel: "info",
});
