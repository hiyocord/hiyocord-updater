import { bindings, defineConfig, exports } from "cf/config";
import { RUNTIME } from "hiyocord-shared/provision";
import { loaderName, loaderSettings, readEnv } from "hiyocord-shared/settings";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

export default defineConfig(({ mode }) => {
  const { accountId, kv, nexus } = readEnv(mode);
  const name = loaderName(nexus.name);
  const { ACCOUNT_ID, TARGET } = loaderSettings(accountId, nexus.name);
  return {
    worker: {
      ...RUNTIME,
      name,
      entrypoint,
      workersDev: false,
      exports: { LoaderWorkflow: exports.workflow({ name, schedules: "47 3 * * *" }) },
      env: {
        KV: bindings.kv({ id: kv }),
        ACCOUNT_ID: bindings.text(ACCOUNT_ID),
        TARGET: bindings.text(TARGET),
        UPDATE_TOKEN: bindings.secret(),
      },
    },
  };
});
