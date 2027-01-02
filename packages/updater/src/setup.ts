/** サービスのSetupを公開URLを使わずに呼び出し、作られた値をSecretに保存する */
import { WorkerEntrypoint } from "cloudflare:workers";
import { NonRetryableError } from "cloudflare:workflows";
import { api, getVersion, type WorkerVersion, workersPath } from "hiyocord-shared/cloudflare";
import { createWorker, deleteIfExists, deleteWorker, findWorker, uploadWorker } from "hiyocord-shared/provision";
import { uniqueName, workflowPath } from "hiyocord-shared/resources";
import type { Release, Step, Target, UpdaterEnv } from "hiyocord-shared/types";
import { RETRY } from "hiyocord-shared/update";
import { toLabels } from "./inputs.ts";
import { toResourceName } from "./resources.ts";
import runnerCode from "./setup-runner.ts?stripped";

const MAX_CHECKS = 8;

export interface SetupParams {
  /** サービスのWorkerの名前 */
  service: string;
  /** Setupを呼び出すバージョンのID */
  version: string;
  /** Releaseのバージョン */
  tag: string;
  /** 必要な値の名前 */
  names: string[];
}

/** health_pathが足りないと応答した値を、Setupで作れるか確認する */
export function checkMissing({ inputs = [] }: Release, current: WorkerVersion["bindings"], missing: string[]) {
  // 設定済みの値を作り直すと、発行済みのトークンなどが使えなくなる
  const existing = missing.filter((name) => current.some((it) => it.name === name));
  if (existing.length > 0) {
    throw new NonRetryableError(`設定済みの値が足りないと応答しました: ${existing.join("、")}`);
  }
  const unknown = missing.filter((name) => !inputs.some((it) => it.name === name));
  if (unknown.length > 0) {
    throw new NonRetryableError(`release.jsonにない値が足りないと応答しました: ${unknown.join("、")}`);
  }
  const needed = inputs.filter((it) => missing.includes(it.name) && !it.setup);
  if (needed.length > 0) {
    throw new NonRetryableError(`入力が足りません: ${toLabels(needed)}`);
  }
}

/** 一時的なWorkerが、service bindingで呼び出す */
export class SetupResults extends WorkerEntrypoint<UpdaterEnv> {
  /**
   * 値を加えた新しいバージョンを作成する。デプロイはしない
   * @returns 新しいバージョンのID
   */
  async save({ service, version, tag, names }: SetupParams, values: unknown) {
    const secrets = checkValues(names, values);
    // 最後にアップロードしたバージョンを基に作成されるため、対象のバージョンであることを確認する
    const latest = await getVersion(this.env, service, "latest");
    if (latest.id !== version) {
      throw new Error("ほかのバージョンがアップロードされたため、値を保存できません");
    }
    const path = `${workersPath(this.env)}/${service}/versions/latest`;
    const { id } = await api<{ id: string }>(this.env, "PATCH", path, {
      env: Object.fromEntries(secrets.map(([name, text]) => [name, { type: "secret_text", text }])),
      annotations: { "workers/tag": tag },
    });
    return id;
  }
}

/** エラーは記録されるので、値を含めない */
function checkValues(names: string[], values: unknown) {
  const entries = Object.entries(values ?? {});
  const invalid = [
    ...names.filter((name) => !entries.some(([key, value]) => key === name && typeof value === "string" && value)),
    ...entries.map(([key]) => key).filter((key) => !names.includes(key)),
  ];
  if (invalid.length > 0) {
    throw new Error(`Setupが返した値が正しくありません: ${invalid.join("、")}`);
  }
  return entries as [string, string][];
}

/**
 * 公開URLのない一時的なWorkerからSetupを呼び出す。updaterのbindingは変更できないため、別のWorkerが必要
 * @param version 0%でデプロイしたバージョンのID
 * @returns 値を保存したバージョンのIDと、一時的なWorkerを削除できたか
 */
export async function setUp(
  env: UpdaterEnv,
  target: Target,
  { version: tag }: Release,
  version: string,
  names: string[],
  step: Step,
) {
  const params: SetupParams = { service: target.name, version, tag, names };
  const runner = await step.do("setup-name", RETRY, async () => uniqueName(toResourceName(target.name, "setup")));
  let saved: string;
  try {
    await step.do("setup-create", RETRY, async () => {
      const worker = (await findWorker(env, runner)) ?? (await createWorker(env, runner, { isPublic: false }));
      await uploadWorker(env, worker.id, {
        code: runnerCode,
        bindings: [
          { type: "service", name: "SERVICE", service: target.name, entrypoint: "Setup" },
          { type: "service", name: "UPDATER", service: env.SELF, entrypoint: "SetupResults" },
        ],
      });
      await api(env, "PUT", workflowPath(env, runner), { class_name: "SetupRunner", script_name: runner });
    });
    const { id } = await step.do("setup-start", RETRY, () =>
      api<{ id: string }>(env, "POST", `${workflowPath(env, runner)}/instances`, { params }),
    );
    saved = await waitForResult(env, `${workflowPath(env, runner)}/instances/${id}`, step);
  } catch (e) {
    await discard(env, runner, step);
    throw e;
  }
  return { version: saved, isClean: await discard(env, runner, step) };
}

async function waitForResult(env: UpdaterEnv, path: string, step: Step) {
  for (let i = 1; i <= MAX_CHECKS; i++) {
    await step.sleep(`setup-wait-${i}`, "10 seconds");
    const { status, output, error } = await step.do(`setup-check-${i}`, RETRY, async () => {
      const instance = await api<InstanceStatus>(env, "GET", path);
      return { status: instance.status, output: instance.output, error: instance.error?.message };
    });
    if (status === "complete" && output) {
      return output;
    }
    if (status === "errored" || status === "terminated") {
      throw new NonRetryableError(`サービスのセットアップに失敗しました: ${error ?? status}`);
    }
  }
  throw new NonRetryableError("サービスのセットアップが完了しません");
}

interface InstanceStatus {
  status: string;
  output?: string | null;
  error?: { message: string } | null;
}

async function discard(env: UpdaterEnv, runner: string, step: Step) {
  try {
    await step.do("setup-delete", RETRY, async () => {
      await deleteIfExists(env, workflowPath(env, runner));
      await deleteWorker(env, runner);
    });
    return true;
  } catch {
    return false;
  }
}
