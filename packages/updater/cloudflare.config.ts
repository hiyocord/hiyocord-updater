import { bindings, defineConfig, exports } from "cf/config";
import { RUNTIME } from "hiyocord-shared/provision";
import { readEnv, updaterName, updaterSettings } from "hiyocord-shared/settings";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

export default defineConfig(({ mode }) => {
  const { accountId, kv, nexus } = readEnv(mode);
  const name = updaterName(nexus.name);
  const { ACCOUNT_ID, SELF, CAN_INSTALL, TARGETS } = updaterSettings(accountId, nexus);
  return {
    worker: {
      ...RUNTIME,
      name,
      entrypoint,
      workersDev: false,
      exports: { UpdateWorkflow: exports.workflow({ name, schedules: "17 4 * * *" }) },
      env: {
        KV: bindings.kv({ id: kv }),
        UPDATE: bindings.workflow({ name, worker: name, exportName: "UpdateWorkflow" }),
        ACCOUNT_ID: bindings.text(ACCOUNT_ID),
        SELF: bindings.text(SELF),
        CAN_INSTALL: bindings.text(CAN_INSTALL),
        TARGETS: bindings.text(TARGETS),
        UPDATE_TOKEN: bindings.secret(),
      },
    },
  };
});
