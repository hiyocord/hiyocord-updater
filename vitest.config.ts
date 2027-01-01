import { execFileSync } from "node:child_process";
import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

const source = { id: "app", repository: "someone/app" };

export default defineConfig({
  plugins: [
    cloudflareTest({
      main: "./test/worker.ts",
      miniflare: {
        compatibilityDate: "2026-08-15",
        compatibilityFlags: ["nodejs_compat", "global_fetch_strictly_public"],
        kvNamespaces: ["KV"],
        workflows: {
          UPDATE: { name: "updater", className: "UpdateWorkflow" },
          LOAD: { name: "loader", className: "LoaderWorkflow" },
        },
        bindings: {
          ACCOUNT_ID: "acc",
          UPDATE_TOKEN: "token",
          SELF: "nexus-updater",
          CAN_INSTALL: "1",
          TARGETS: JSON.stringify([{ ...source, name: "nexus", url: "https://nexus.example" }]),
          TARGET: JSON.stringify({ ...source, name: "nexus-updater" }),
          SOURCE: source,
          BUNDLE: execFileSync("tar", ["--format=ustar", "-czf", "-", "-C", "test/fixture", "assets", "worker"]).toString("base64"),
        },
      },
    }),
  ],
});
