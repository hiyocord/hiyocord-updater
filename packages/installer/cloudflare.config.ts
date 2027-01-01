import { bindings, defineConfig } from "cf/config";
import { RUNTIME } from "hiyocord-shared/provision";
import * as entrypoint from "./src/server/index.ts" with { type: "cf-worker" };

const { OAUTH_CLIENT_ID, INSTALLER_DOMAIN } = process.env;

export default defineConfig({
  worker: {
    name: "hiyocord-installer",
    entrypoint,
    compatibilityDate: RUNTIME.compatibilityDate,
    // enable_request_signal: 利用者が画面を閉じたことを知るために必要
    compatibilityFlags: [...RUNTIME.compatibilityFlags, "enable_request_signal"],
    assets: { notFoundHandling: "single-page-application", runWorkerFirst: ["/api/*"] },
    // 独自ドメインがなければ、workers.devで公開する
    domains: INSTALLER_DOMAIN ? [INSTALLER_DOMAIN] : [],
    workersDev: !INSTALLER_DOMAIN,
    previewUrls: false,
    env: { OAUTH_CLIENT_ID: bindings.text(OAUTH_CLIENT_ID ?? "") },
  },
});
