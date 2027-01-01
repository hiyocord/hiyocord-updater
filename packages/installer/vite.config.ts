import { cloudflare } from "@cloudflare/vite-plugin";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import { brandAssets } from "./brand-assets.ts";

export default defineConfig({
  plugins: [react(), brandAssets(), cloudflare()],
});
