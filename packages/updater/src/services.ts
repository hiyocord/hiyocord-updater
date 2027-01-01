/** サービスを追加し、更新する */
import type { WorkflowStepConfig } from "cloudflare:workers";
import { NonRetryableError } from "cloudflare:workflows";
import { ApiError, getActiveVersion, getVersion, messageOf } from "hiyocord-shared/cloudflare";
import { attachDomain } from "hiyocord-shared/domains";
import { downloadRelease } from "hiyocord-shared/github";
import {
  createKeyPair,
  createWorker,
  deleteWorker,
  findWorker,
  isPlaceholderReady,
  placeholderCode,
  secretBindings,
  textBindings,
  uploadWorker,
} from "hiyocord-shared/provision";
import type { Permission, PublicTarget, Release, ServiceTarget, Source, Step, UpdaterEnv } from "hiyocord-shared/types";
import { RETRY, stepErrorOf } from "hiyocord-shared/update";
import { checkReserved, findMissing, isEditable, RESERVED, toLabels } from "./inputs.ts";
import type { Versions } from "./log.ts";
import {
  bindServices,
  discardManifest,
  fetchPublicKey,
  getConfigurableVersion,
  NEXUS_MESSAGES,
  registerManifest,
} from "./nexus.ts";
import { findAdded, readGranted } from "./permissions.ts";
import { readRequest } from "./requests.ts";
import { update } from "./update.ts";

// 取得元は、後から差し替えられないように、KVではなくサービスのWorkerに保存する
const SOURCE = "HIYOCORD_SOURCE";
const PUBLIC_KEY = "HIYOCORD_PUBLIC_KEY";

const MAX_WORKER_NAME = 63;
const MAX_READY_CHECKS = 8;

// KVに書き込んだ値が、ほかのロケーションに反映されるまで待つ
const WAIT_FOR_KV: WorkflowStepConfig = {
  retries: { limit: 15, delay: "5 seconds", backoff: "constant" },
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

const register = (env: UpdaterEnv, nexus: PublicTarget, service: ServiceTarget, release: Release, step: Step) =>
  step.do("register", WAIT_FOR_KV, () => registerManifest(env, nexus, service, release));

/**
 * サービスを更新し、新しいバージョンのコマンドや権限をnexusに登録する。
 * 権限か必須の入力が増える場合は、利用者が同意または入力するまで、現在のバージョンのまま更新を保留する
 * @param options.consented 利用者が追加で同意した権限。利用者が更新を指示していない場合は省略する
 */
export const updateService = (
  env: UpdaterEnv,
  nexus: PublicTarget,
  service: ServiceTarget,
  step: Step,
  { consented, onStart }: { consented?: Permission[]; onStart: (versions: Versions) => void },
) =>
  update(env, service, step, {
    isRequested: consented !== undefined,
    onStart,
    review: async (release, current) => {
      const { version, manifest } = release;
      checkReserved(release);
      const granted = await step.do("permissions", RETRY, () => readGranted(env, service.name));
      const permissions = findAdded([...granted, ...(consented ?? [])], manifest?.permissions ?? []);
      const inputs = await step.do("inputs", RETRY, async () => {
        if (findMissing(release, () => false).length === 0) {
          return [];
        }
        const { bindings } = await getVersion(env, service.name, current);
        return findMissing(release, (name) => bindings.some((it) => it.name === name));
      });
      const needs = [
        ...(permissions.length > 0 ? ["権限の追加への同意"] : []),
        ...(inputs.length > 0 ? [`入力(${toLabels(inputs)})`] : []),
      ];
      if (needs.length === 0) {
        return undefined;
      }
      return {
        reason: `${version}への更新には、${needs.join("と")}が必要です`,
        pending: { version, permissions, inputs: inputs.map(({ name, label = name }) => ({ name, label })) },
      };
    },
    afterPromote: (release) => register(env, nexus, service, release, step),
  });

/** 仮のWorkerを作成し、更新と同じ手順で本体をデプロイする */
export async function installService(env: UpdaterEnv, nexus: PublicTarget, key: string, step: Step) {
  const { source, name, release, domain } = await step.do("request", WAIT_FOR_KV, () => checkRequest(env, nexus, key));
  await step.do("available", RETRY, async () => {
    if (await findWorker(env, name)) {
      throw new NonRetryableError(`「${name}」というWorkerが既にあります`);
    }
    await getConfigurableVersion(env, nexus.name, NEXUS_MESSAGES);
  });

  let workerId: string | undefined;
  // 応答を受信できなかった場合も、nexusには登録されている可能性がある
  let mayBeRegistered = false;
  let installed: { version: string; name: string; url: string };
  try {
    const worker = await step.do("create", RETRY, () =>
      createWorker(env, name, { isPublic: true, tags: [serviceTag(nexus)] }),
    );
    workerId = worker.id;
    const publicKey = await step.do("prepare", RETRY, () =>
      uploadPlaceholder(env, nexus, key, { id: worker.id, name, source, release }),
    );
    await waitUntilReady(worker.url, step);

    const service = toTarget(name, worker.url, source, publicKey);
    const result = await update(env, service, step, {
      release,
      afterPromote: () => {
        mayBeRegistered = release.manifest !== undefined;
        return register(env, nexus, service, release, step);
      },
    });
    if (!result.updated) {
      throw new NonRetryableError(result.reason);
    }
    // nexusに接続したサービスが、以後の自動更新の対象になる
    await step.do("bind", RETRY, () => bindServices(env, nexus, [name]));
    installed = { version: result.version, name, url: worker.url };
  } catch (e) {
    const notes: string[] = [];
    const discarded = await succeeds(step, "discard", RETRY, async () => {
      if (workerId) {
        await deleteWorker(env, workerId);
      }
    });
    notes.push(discarded ? "作成途中のサービスは削除しました" : `作成途中の${name}を削除できませんでした`);
    if (mayBeRegistered) {
      const unregistered = await succeeds(step, "discard-manifest", WAIT_FOR_KV, () =>
        discardManifest(env, nexus, name),
      );
      if (!unregistered) {
        notes.push(`nexusに${name}の登録が残っている可能性があります。管理画面で削除してください`);
      }
    }
    throw new NonRetryableError(`${messageOf(e)}(${notes.join("。")})`);
  }
  return domain ? { ...installed, ...(await assignDomain(env, name, domain, step)) } : installed;
}

/** サービスは独自ドメインがなくても動作するため、割り当てに失敗しても追加を取り消さない */
async function assignDomain(env: UpdaterEnv, name: string, domain: string, step: Step) {
  try {
    await step.do("domain", RETRY, async () => {
      try {
        await attachDomain(env, name, domain);
      } catch (e) {
        // ドメインの指定の誤りは、再試行しても解決しない
        throw e instanceof ApiError && e.status < 500 ? new NonRetryableError(e.message) : e;
      }
    });
    return { domain };
  } catch (e) {
    return { warning: `独自ドメインを割り当てられませんでした: ${stepErrorOf(e)}` };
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

/** ステップの結果はWorkflowsに保存されるので、利用者が入力した値は返さない */
async function checkRequest(env: UpdaterEnv, nexus: PublicTarget, key: string) {
  const { source, values, domain, version } = await readRequest(env, key);
  const name = `${nexus.name}-${source.id}`;
  if (name.length > MAX_WORKER_NAME) {
    throw new NonRetryableError(`Workerの名前が長すぎます: ${name}`);
  }

  // nexusが画面に表示したバージョンを固定して導入する(最新にずらさない)。省略時のみ最新
  const release = await downloadRelease(source, version);
  checkReserved(release);
  const missing = findMissing(release, (input) => Boolean(values[input]));
  if (missing.length > 0) {
    throw new NonRetryableError(`入力が足りません: ${toLabels(missing)}`);
  }

  return { source, name, release, domain };
}

interface NewService {
  id: string;
  name: string;
  source: Source;
  release: Release;
}

/** @returns サービスの公開鍵 */
async function uploadPlaceholder(
  env: UpdaterEnv,
  nexus: PublicTarget,
  key: string,
  { id, name, source, release }: NewService,
) {
  const { values } = await readRequest(env, key);
  const keys = await createKeyPair();
  const fixed = new Set(release.inputs?.filter((it) => !isEditable(it)).map((it) => it.name));
  const inputs = Object.fromEntries(
    Object.entries(values).filter(([input]) => !RESERVED.test(input) && !fixed.has(input)),
  );
  // Durable Objectのクラスは0%でデプロイできないため、仮のWorkerのときに作成しておく
  const durableObjects = release.worker.bindings
    .filter((it) => it.type === "durable_object_namespace")
    .map(({ type, name, class_name }) => ({ type, name, class_name }));
  await uploadWorker(env, id, {
    code: placeholderCode(durableObjects),
    exports: release.worker.exports,
    bindings: [
      ...durableObjects,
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
