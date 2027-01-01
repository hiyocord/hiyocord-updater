import { bindings, defineConfig } from "cf/config";
import * as entrypoint from "./src/server/index.ts" with { type: "cf-worker" };

const { OAUTH_CLIENT_ID, INSTALLER_DOMAIN } = process.env;

export default defineConfig({
  worker: {
    name: "hiyocord-installer",
    entrypoint,
    compatibilityDate: "2026-08-20",
    // enable_request_signal: 利用者が画面を閉じたことを知るために必要
    compatibilityFlags: ["nodejs_compat", "global_fetch_strictly_public", "enable_request_signal"],
    assets: { notFoundHandling: "single-page-application", runWorkerFirst: ["/api/*"] },
    // 独自ドメインがなければ、workers.devで公開する
    domains: INSTALLER_DOMAIN ? [INSTALLER_DOMAIN] : [],
    workersDev: !INSTALLER_DOMAIN,
    previewUrls: false,
    env: { OAUTH_CLIENT_ID: bindings.text(OAUTH_CLIENT_ID ?? "") },
  },
});
