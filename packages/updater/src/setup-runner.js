/**
 * サービスのSetupを呼び出し、作られた値をupdaterに渡す。
 * updaterが、このファイルをそのまま一時的なWorkerとしてデプロイする。値はWorkflowsに保存されるため、ステップの外に出さない
 */
import { WorkflowEntrypoint } from "cloudflare:workers";

const RETRY = { retries: { limit: 4, delay: "5 seconds", backoff: "constant" }, timeout: "30 seconds" };

/** @returns 値を保存したバージョンのID */
export async function runSetup({ SERVICE, UPDATER }, params) {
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
  const { version_id, values } = await response.json();
  // デプロイが反映されるまでは、前のバージョンが応答することがある
  if (version_id !== version) {
    throw new Error("Setupに前のバージョンが応答した");
  }
  return UPDATER.save(params, values);
}

export class SetupRunner extends WorkflowEntrypoint {
  run({ payload }, step) {
    return step.do("setup", RETRY, () => runSetup(this.env, payload));
  }
}

export default { fetch: () => new Response(null, { status: 404 }) };
