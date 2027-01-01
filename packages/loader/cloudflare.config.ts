import { bindings, defineConfig, exports } from "cf/config";
import { RUNTIME } from "hiyocord-shared/provision";
import { loaderName, loaderSettings, readDeployEnv } from "hiyocord-shared/settings";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

export default defineConfig(({ mode }) => {
  const { accountId, kvId, nexus } = readDeployEnv(mode);
  const name = loaderName(nexus.name);
  const { ACCOUNT_ID, UPDATER } = loaderSettings(accountId, nexus.name);
  return {
    worker: {
      ...RUNTIME,
      name,
      entrypoint,
      workersDev: false,
      exports: { LoaderWorkflow: exports.workflow({ name, schedules: "47 3 * * *" }) },
      env: {
        KV: bindings.kv({ id: kvId }),
        ACCOUNT_ID: bindings.text(ACCOUNT_ID),
        UPDATER: bindings.text(UPDATER),
        UPDATE_TOKEN: bindings.secret(),
      },
    },
  };
});
