import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { RUNTIME } from "hiyocord-shared/provision";
import { defineConfig } from "vitest/config";
import { packFixture } from "../shared/test/fixture.ts";
import { stripTypes } from "./strip-types.ts";

const source = { id: "app", repository: "someone/app" };

export default defineConfig({
  test: { restoreMocks: true },
  plugins: [
    stripTypes(),
    cloudflareTest({
      main: "./test/worker.ts",
      miniflare: {
        ...RUNTIME,
        kvNamespaces: ["KV"],
        workflows: {
          UPDATE: { name: "updater", className: "UpdateWorkflow" },
          LOAD: { name: "loader", className: "LoaderWorkflow" },
        },
        durableObjects: { LOCK: { className: "NexusLock", useSQLite: true } },
        bindings: {
          ACCOUNT_ID: "account",
          UPDATE_TOKEN: "token",
          SELF: "nexus-updater",
          NEXUS: JSON.stringify({ ...source, name: "nexus", url: "https://nexus.someone.workers.dev" }),
          UPDATER: JSON.stringify({ ...source, name: "nexus-updater" }),
          SOURCE: source,
          BUNDLE: packFixture(),
        },
      },
    }),
  ],
});
