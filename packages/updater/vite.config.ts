import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig } from "vite";
import { stripTypes } from "./strip-types.ts";

// デプロイされたコードを、利用者が読んで確認できるようにする
export default defineConfig({ plugins: [stripTypes(), cloudflare()], build: { minify: false } });
