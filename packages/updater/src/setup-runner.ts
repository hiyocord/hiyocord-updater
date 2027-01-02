/**
 * サービスのSetupを呼び出し、作られた値をupdaterに渡す。
 * updaterが、このファイルから型を取り除き、一時的なWorkerとしてデプロイする。ほかのファイルの値はインポートできない。
 * 値はWorkflowsに保存されるため、ステップの外に出さない
 */
import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import type { SetupParams } from "./setup.ts";

interface RunnerEnv {
  /** サービスのSetup */
  SERVICE: Pick<Fetcher, "fetch">;
  /** updaterのSetupResults */
  UPDATER: { save: (params: SetupParams, values: unknown) => Promise<string> };
}

const RETRY = { retries: { limit: 4, delay: "5 seconds", backoff: "constant" }, timeout: "30 seconds" } as const;

/** @returns 値を保存したバージョンのID */
export async function runSetup({ SERVICE, UPDATER }: RunnerEnv, params: SetupParams) {
  const { service, version, names } = params;
  const response = await SERVICE.fetch("https://service/setup", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Cloudflare-Workers-Version-Overrides": `${service}="${version}"`,
    },
    body: JSON.stringify({ names }),
  });
  if (!response.ok) {
    throw new Error(`Setupが ${response.status} を返した`);
  }
  const { version_id, values } = await response.json<{ version_id: string; values: unknown }>();
  // デプロイが反映されるまでは、前のバージョンが応答することがある
  if (version_id !== version) {
    throw new Error("Setupに前のバージョンが応答した");
  }
  return UPDATER.save(params, values);
}

export class SetupRunner extends WorkflowEntrypoint<RunnerEnv, SetupParams> {
  override run({ payload }: WorkflowEvent<SetupParams>, step: WorkflowStep) {
    return step.do("setup", RETRY, () => runSetup(this.env, payload));
  }
}

export default { fetch: () => new Response(null, { status: 404 }) };
