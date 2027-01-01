import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig } from "vite";

// デプロイされたコードを、利用者が読んで確認できるようにする
export default defineConfig({ plugins: [cloudflare()], build: { minify: false } });
