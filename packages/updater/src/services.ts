/** サービスを追加し、更新する */
import type { WorkflowStepConfig } from "cloudflare:workers";
import { NonRetryableError } from "cloudflare:workflows";
import { getActiveVersion, messageOf } from "hiyocord-shared/cloudflare";
import { downloadRelease } from "hiyocord-shared/github";
import {
  createKeyPair,
  createKv,
  createWorker,
  deleteKv,
  deleteWorker,
  findWorker,
  isPlaceholderReady,
  kvBindings,
  PLACEHOLDER,
  secretBindings,
  textBindings,
  uploadWorker,
} from "hiyocord-shared/provision";
import type { PublicTarget, Release, ServiceTarget, Source, Step, UpdaterEnv } from "hiyocord-shared/types";
import { RETRY } from "hiyocord-shared/update";
import { bindServices, discardManifest, fetchPublicKey, getConfigurableVersion, registerManifest } from "./nexus.ts";
import { readRequest } from "./requests.ts";
import { update } from "./update.ts";

// 取得元は、後から差し替えられないように、KVではなくサービスのWorkerに保存する
const SOURCE = "HIYOCORD_SOURCE";
const PUBLIC_KEY = "HIYOCORD_PUBLIC_KEY";

// updaterが設定する値の名前
const RESERVED = /^(HIYOCORD_.*|NEXUS_URL|NEXUS_PUBLIC_KEY)$/;

const MAX_WORKER_NAME = 63;
const MAX_READY_CHECKS = 8;

// KVに書き込んだ値が、ほかのロケーションに反映されるまで待つ
const WAIT_FOR_KV: WorkflowStepConfig = {
  retries: { limit: 15, delay: "5 seconds", backoff: "constant" },
  timeout: "1 minute",
};
const REGISTER: WorkflowStepConfig = {
  retries: { limit: 3, delay: "20 seconds", backoff: "constant" },
  timeout: "1 minute",
};

const serviceTag = (nexus: PublicTarget) => `hiyocord-service:${nexus.name}`;

const toTarget = (name: string, url: string, source: Source, publicKey: string): ServiceTarget => ({
  ...source,
  name,
  url,
  publicKey,
  inherit: [SOURCE, PUBLIC_KEY],
});

export async function readService(env: UpdaterEnv, nexus: PublicTarget, name: string) {
  const worker = await findWorker(env, name);
  if (!worker?.tags.includes(serviceTag(nexus))) {
    throw new NonRetryableError(`${name}はサービスのWorkerではありません`);
  }
  const { bindings } = await getActiveVersion(env, name);
  const source = bindings.find((it) => it.name === SOURCE)?.text;
  const publicKey = bindings.find((it) => it.name === PUBLIC_KEY)?.text;
  if (!source || !publicKey) {
    throw new NonRetryableError(`${name}の取得元を特定できません`);
  }
  return toTarget(name, worker.url, JSON.parse(source), publicKey);
}

const register = (nexus: PublicTarget, service: ServiceTarget, release: Release, step: Step) =>
  step.do("register", REGISTER, () => registerManifest(nexus, service, release));

/** サービスを更新し、新しいバージョンのコマンドや権限をnexusに登録する */
export const updateService = (env: UpdaterEnv, nexus: PublicTarget, service: ServiceTarget, step: Step) =>
  update(env, service, step, { afterPromote: (release) => register(nexus, service, release, step) });

/** 仮のWorkerを作成し、更新と同じ手順で本体をデプロイする */
export async function installService(env: UpdaterEnv, nexus: PublicTarget, key: string, step: Step) {
  const { source, name, release } = await step.do("request", WAIT_FOR_KV, () => checkRequest(env, nexus, key));
  await step.do("available", RETRY, async () => {
    if (await findWorker(env, name)) {
      throw new NonRetryableError(`「${name}」というWorkerが既にあります`);
    }
    await getConfigurableVersion(env, nexus);
  });

  const namespaces: Record<string, string> = {};
  let workerId: string | undefined;
  // 応答を受信できなかった場合も、nexusには登録されている可能性がある
  let mayBeRegistered = false;
  try {
    for (const { name: kvName } of release.worker.bindings.filter((it) => it.type === "kv_namespace")) {
      namespaces[kvName] = await step.do(`kv-${kvName}`, RETRY, () => createKv(env, `${name}-${kvName}`));
    }
    const worker = await step.do("create", RETRY, () =>
      createWorker(env, name, { isPublic: true, tags: [serviceTag(nexus)] }),
    );
    workerId = worker.id;
    const publicKey = await step.do("prepare", RETRY, () =>
      uploadPlaceholder(env, nexus, key, { id: worker.id, name, source, namespaces }),
    );
    await waitUntilReady(worker.url, step);

    const service = toTarget(name, worker.url, source, publicKey);
    const result = await update(env, service, step, {
      release,
      afterPromote: () => {
        mayBeRegistered = release.manifest !== undefined;
        return register(nexus, service, release, step);
      },
    });
    if (!result.updated) {
      throw new NonRetryableError(result.reason);
    }
    // nexusに接続したサービスが、以後の自動更新の対象になる
    await step.do("bind", RETRY, () => bindServices(env, nexus, [name]));
    return { version: result.version, name, url: worker.url };
  } catch (e) {
    const notes: string[] = [];
    const discarded = await succeeds(step, "discard", RETRY, () => discard(env, workerId, namespaces));
    notes.push(discarded ? "作成途中のサービスは削除しました" : `作成途中の${name}を削除できませんでした`);
    if (mayBeRegistered) {
      const unregistered = await succeeds(step, "discard-manifest", WAIT_FOR_KV, () =>
        discardManifest(env, nexus, name),
      );
      if (!unregistered) {
        notes.push(`nexusに${name}の登録が残っている可能性があります。承認せずに削除してください`);
      }
    }
    throw new NonRetryableError(`${messageOf(e)}(${notes.join("。")})`);
  }
}

async function succeeds(step: Step, name: string, config: WorkflowStepConfig, callback: () => Promise<void>) {
  try {
    await step.do(name, config, callback);
    return true;
  } catch {
    return false;
  }
}

async function discard(env: UpdaterEnv, workerId: string | undefined, namespaces: Record<string, string>) {
  if (workerId) {
    await deleteWorker(env, workerId);
  }
  for (const id of Object.values(namespaces)) {
    await deleteKv(env, id);
  }
}

/** ステップの結果はWorkflowsに保存されるので、利用者が入力した値は返さない */
async function checkRequest(env: UpdaterEnv, nexus: PublicTarget, key: string) {
  const { source, values } = await readRequest(env, key);
  const name = `${nexus.name}-${source.id}`;
  if (name.length > MAX_WORKER_NAME) {
    throw new NonRetryableError(`Workerの名前が長すぎます: ${name}`);
  }

  const release = await downloadRelease(source);
  const { inputs = [], worker } = release;
  const reserved = [...worker.bindings, ...inputs].find((it) => RESERVED.test(it.name));
  if (reserved) {
    throw new NonRetryableError(`${reserved.name}という名前は使えません`);
  }
  const missing = inputs.filter((it) => it.required !== false && !values[it.name]);
  if (missing.length > 0) {
    const labels = missing.map((it) => it.label ?? it.name).join("、");
    throw new NonRetryableError(`入力が足りません: ${labels}`);
  }

  return { source, name, release };
}

interface NewService {
  id: string;
  name: string;
  source: Source;
  namespaces: Record<string, string>;
}

/** @returns サービスの公開鍵 */
async function uploadPlaceholder(
  env: UpdaterEnv,
  nexus: PublicTarget,
  key: string,
  { id, name, source, namespaces }: NewService,
) {
  const { values } = await readRequest(env, key);
  const keys = await createKeyPair();
  const inputs = Object.fromEntries(Object.entries(values).filter(([input]) => !RESERVED.test(input)));
  await uploadWorker(env, id, {
    code: PLACEHOLDER,
    bindings: [
      ...kvBindings(namespaces),
      ...textBindings({ [SOURCE]: JSON.stringify(source), [PUBLIC_KEY]: keys.publicKey }),
      ...secretBindings({
        ...inputs,
        NEXUS_URL: nexus.url,
        NEXUS_PUBLIC_KEY: await fetchPublicKey(nexus),
        HIYOCORD_MANIFEST_ID: name,
        HIYOCORD_PRIVATE_KEY: keys.privateKey,
        HIYOCORD_KEY_ALGORITHM: keys.algorithm,
      }),
    ],
  });
  return keys.publicKey;
}

async function waitUntilReady(url: string, step: Step) {
  for (let i = 1; i <= MAX_READY_CHECKS; i++) {
    await step.sleep(`ready-wait-${i}`, "5 seconds");
    if (await step.do(`ready-${i}`, RETRY, () => isPlaceholderReady(url))) {
      return;
    }
  }
  throw new NonRetryableError("作成したWorkerが応答しません");
}
