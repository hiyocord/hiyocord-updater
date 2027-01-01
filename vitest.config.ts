import { execFileSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const source = {
  id: "app",
  base: "https://github.com/someone/app/releases/download",
  channel: "app-stable",
  publicKey: publicKey.export({ format: "der", type: "spki" }).toString("base64"),
};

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
          SIGNING_KEY: privateKey.export({ format: "der", type: "pkcs8" }).toString("base64"),
          BUNDLE: execFileSync("tar", ["--format=ustar", "-czf", "-", "-C", "test/fixture", "assets", "worker"]).toString("base64"),
        },
      },
    }),
  ],
});
