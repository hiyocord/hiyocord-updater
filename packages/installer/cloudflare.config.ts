import { bindings, defineConfig } from "cf/config";
import { RUNTIME } from "hiyocord-shared/provision";
import * as entrypoint from "./src/main.ts" with { type: "cf-worker" };

export default defineConfig({
  worker: {
    ...RUNTIME,
    name: "hiyocord-installer",
    entrypoint,
    workersDev: false,
    previewUrls: false,
    domains: ["setup.hiyocord.org"],
    env: { OAUTH_CLIENT_ID: bindings.text(process.env.OAUTH_CLIENT_ID ?? "") },
  },
});
