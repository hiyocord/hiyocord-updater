/** サービスの、利用者が入力する値を確認し、変更する */
import type { WorkflowStepConfig } from "cloudflare:workers";
import { NonRetryableError } from "cloudflare:workflows";
import {
  api,
  getActiveVersion,
  getVersion,
  messageOf,
  type WorkerVersion,
  workersPath,
} from "hiyocord-shared/cloudflare";
import { downloadRelease } from "hiyocord-shared/github";
import type { Input, Release, ServiceSettings, ServiceTarget, Step, UpdaterEnv } from "hiyocord-shared/types";
import { deploy, RETRY } from "hiyocord-shared/update";
import { checkReserved, isEditable, needsInput } from "./inputs.ts";
import { getConfigurableVersion } from "./nexus.ts";
import { waitUntilHealthy } from "./update.ts";

const PREFIX = "updater:values:";

// KVに書き込んだ値が、ほかのロケーションに反映されるまで待つ
const WAIT_FOR_KV: WorkflowStepConfig = {
  retries: { limit: 15, delay: "5 seconds", backoff: "constant" },
  timeout: "1 minute",
};

/** ほかのサービスに入力された値を使わせない */
export function checkValuesKey(name: string, key: string) {
  if (typeof key !== "string" || !key.startsWith(`${PREFIX}${name}:`)) {
    throw new Error("値のキーが正しくありません");
  }
}

/** 現在のバージョンと配布中のバージョンの、利用者が変更できる値の一覧と、設定済みかどうか。値は返さない */
export async function readSettings(env: UpdaterEnv, service: ServiceTarget): Promise<ServiceSettings> {
  const current = await getActiveVersion(env, service.name);
  const { inputs } = await findReleases(service, current);
  return {
    inputs: inputs.map((input) => ({
      name: input.name,
      label: input.label ?? input.name,
      help: input.help ?? "",
      secret: input.secret ?? false,
      required: needsInput(input),
      configured: current.bindings.some((it) => it.name === input.name),
    })),
  };
}

async function findReleases(service: ServiceTarget, current: WorkerVersion) {
  const installed = current.annotations?.["workers/tag"];
  const latest = await downloadRelease(service);
  const release = installed === latest.version ? latest : await downloadRelease(service, installed);
  checkReserved(latest);
  checkReserved(release);
  // 更新する前に、新しいバージョンで増えた値も設定できるようにする
  const inputs = new Map<string, Input>();
  for (const input of [...(release.inputs ?? []), ...(latest.inputs ?? [])]) {
    inputs.set(input.name, input);
  }
  return { release, inputs: [...inputs.values()].filter(isEditable) };
}

/**
 * 現在のバージョンに値だけを加え、動作を確認してから切り替える。動作しなければ、元の値に戻す
 * @param key 値を書き込んだKVのキー。値はWorkflowsに保存されるため、ステップの外に出さない
 */
export async function configureService(env: UpdaterEnv, service: ServiceTarget, key: string, step: Step) {
  const { current, tag, path } = await step.do("check-values", WAIT_FOR_KV, async () => {
    const version = await getConfigurableVersion(env, service.name, {
      updating: `${service.name}を更新中です`,
      failed: "更新に失敗したバージョンが残っています。更新が成功するまで、設定を変更できません",
    });
    const { release, inputs } = await findReleases(service, version);
    checkNames(Object.keys(await readValues(env, key)), inputs, version);
    return { current: version.id, tag: release.version, path: getHealthPath(release) };
  });

  try {
    const version = await step.do("save-values", RETRY, () => saveValues(env, service.name, { key, current, tag }));
    await step.do("stage", RETRY, () => deploy(env, service, { [current]: 100, [version]: 0 }));
    // ほかの値が足りなくても、入力された値は保存する
    await waitUntilHealthy(step, "health", { url: service.url, name: service.name, path, version });
    await step.do("promote", RETRY, () => deploy(env, service, { [version]: 100 }));
  } catch (e) {
    await step.do("restore", RETRY, () => deploy(env, service, { [current]: 100 }));
    const notes = ["元の設定に戻しました"];
    try {
      await step.do("delete-version", RETRY, () => deleteNewVersion(env, service.name, current));
    } catch {
      notes.push("変更に失敗したバージョンを削除できませんでした。次の更新で、入力した値が使われることがあります");
    }
    throw new NonRetryableError(`${messageOf(e)}(${notes.join("。")})`);
  }
}

async function readValues(env: UpdaterEnv, key: string) {
  const values = await env.KV.get<Record<string, string>>(key, "json");
  if (!values) {
    throw new Error("入力された値が見つかりません");
  }
  return values;
}

function checkNames(names: string[], inputs: Input[], { bindings }: WorkerVersion) {
  const invalid = names.filter(
    (name) =>
      !inputs.some((it) => it.name === name) ||
      // D1などの設定を、入力された値で置き換えない
      bindings.some((it) => it.name === name && it.type !== "secret_text"),
  );
  if (names.length === 0 || invalid.length > 0) {
    throw new NonRetryableError(`設定できない値です: ${invalid.join("、") || "入力がありません"}`);
  }
}

function getHealthPath({ health_path: path }: Release) {
  if (!path) {
    throw new NonRetryableError("health_pathがないため、動作を確認できません");
  }
  return path;
}

async function saveValues(
  env: UpdaterEnv,
  name: string,
  { key, current, tag }: { key: string; current: string; tag: string },
) {
  // 応答を受信できずに再試行した場合は、作成済みのバージョンを使わずに作り直す
  await deleteNewVersion(env, name, current);
  const values = Object.entries(await readValues(env, key));
  const { id } = await api<{ id: string }>(env, "PATCH", `${workersPath(env)}/${name}/versions/latest`, {
    env: Object.fromEntries(values.map(([input, text]) => [input, { type: "secret_text", text }])),
    annotations: { "workers/tag": tag },
  });
  return id;
}

/** 排他制御により、現在のバージョンより新しいものは、この処理で作成したものに限られる */
async function deleteNewVersion(env: UpdaterEnv, name: string, current: string) {
  const { id } = await getVersion(env, name, "latest");
  if (id !== current) {
    await api(env, "DELETE", `${workersPath(env)}/${name}/versions/${id}`);
  }
}
