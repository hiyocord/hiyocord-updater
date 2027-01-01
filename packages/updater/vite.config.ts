import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig } from "vite";

// 配置されたコードを、利用者が読んで確かめられるようにする
export default defineConfig({ plugins: [cloudflare()], build: { minify: false } });
