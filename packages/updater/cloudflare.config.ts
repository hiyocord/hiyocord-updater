import { bindings, defineConfig, exports } from "cf/config";
import { RUNTIME } from "hiyocord-shared/provision";
import { readDeployEnv, updaterName, updaterSettings } from "hiyocord-shared/settings";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

export default defineConfig(({ mode }) => {
  const { accountId, kvId, nexus } = readDeployEnv(mode);
  const name = updaterName(nexus.name);
  const { ACCOUNT_ID, SELF, NEXUS } = updaterSettings(accountId, nexus);
  return {
    worker: {
      ...RUNTIME,
      name,
      entrypoint,
      workersDev: false,
      exports: {
        UpdateWorkflow: exports.workflow({ name, schedules: "17 4 * * *" }),
        NexusLock: exports.durableObject({ storage: "sqlite" }),
      },
      env: {
        KV: bindings.kv({ id: kvId }),
        UPDATE: bindings.workflow({ name, worker: name, exportName: "UpdateWorkflow" }),
        LOCK: bindings.durableObject({ worker: name, exportName: "NexusLock" }),
        ACCOUNT_ID: bindings.text(ACCOUNT_ID),
        SELF: bindings.text(SELF),
        NEXUS: bindings.text(NEXUS),
        UPDATE_TOKEN: bindings.secret(),
      },
    },
  };
});
