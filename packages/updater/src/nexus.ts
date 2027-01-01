/** nexusとサービスを接続する */
import { NonRetryableError } from "cloudflare:workflows";
import {
  api,
  getActiveVersion,
  getDeployedVersions,
  getVersion,
  type WorkerVersion,
  workersPath,
} from "hiyocord-shared/cloudflare";
import { sha256 } from "hiyocord-shared/github";
import type { PublicTarget, Release, ServiceTarget, UpdaterEnv } from "hiyocord-shared/types";

/** nexusは、サービスのWorkerの名前からbindingの名前を決めて使う */
const bindingName = (service: string) => `SERVICE_${service.toUpperCase().replaceAll("-", "_")}`;

/**
 * デプロイ後に独自ドメインを付けた場合や、workers.devを無効にした場合にも、nexusに接続できるようにする
 * @returns 独自ドメインがあれば、そのURLに置き換えた更新対象
 */
export async function resolveNexus(env: UpdaterEnv, nexus: PublicTarget): Promise<PublicTarget> {
  // workers.dev以外のURLは、利用者が指定したもの
  if (!new URL(nexus.url).hostname.endsWith(".workers.dev")) {
    return nexus;
  }
  const path = `/accounts/${env.ACCOUNT_ID}/workers/domains?service=${nexus.name}`;
  const domains = await api<{ hostname: string; service: string; enabled?: boolean }[]>(env, "GET", path);
  const [hostname] = domains
    .filter((it) => it.service === nexus.name && it.enabled !== false)
    .map((it) => it.hostname)
    .sort();
  return hostname ? { ...nexus, url: `https://${hostname}` } : nexus;
}

/** 追加済みのサービスを、nexusのservice bindingから取得する */
export async function findServices(env: UpdaterEnv, nexus: PublicTarget) {
  const { bindings } = await getActiveVersion(env, nexus.name);
  return bindings.flatMap(({ type, name, service }) =>
    type === "service" && service && name === bindingName(service) ? [service] : [],
  );
}

export const NEXUS_MESSAGES = {
  updating: "nexusを更新中です",
  failed: "更新に失敗したバージョンがnexusに残っています。nexusの更新が成功するまで、サービスを追加できません",
};

/** updaterと、新しいサービスへのservice bindingを、nexusに追加する */
export async function bindServices(env: UpdaterEnv, nexus: PublicTarget, services: string[] = []) {
  const current = await getConfigurableVersion(env, nexus.name, NEXUS_MESSAGES);
  const connected = new Set(current.bindings.map(({ name }) => name));
  const wanted = [
    ["UPDATER", { type: "service", service: env.SELF, entrypoint: "Requests" }] as const,
    ...services.map((service) => [bindingName(service), { type: "service", service }] as const),
  ];
  const missing = wanted.filter(([name]) => !connected.has(name));
  if (missing.length === 0) {
    return;
  }
  await api(env, "PATCH", `${workersPath(env)}/${nexus.name}/versions/latest?deploy=true`, {
    env: Object.fromEntries(missing),
    annotations: { "workers/tag": current.annotations?.["workers/tag"] },
  });
}

/**
 * 現在のバージョンを、設定を変更できる状態か確認してから返す。
 * 設定の変更は最後にアップロードしたバージョンを基に行われる。それがデプロイ中のバージョンでなければ、変更によって別のバージョンに切り替わってしまう
 */
export async function getConfigurableVersion(
  env: UpdaterEnv,
  name: string,
  messages: { updating: string; failed: string },
): Promise<WorkerVersion> {
  const [active, another] = await getDeployedVersions(env, name);
  if (!active || another) {
    throw new Error(messages.updating);
  }
  const latest = await getVersion(env, name, "latest");
  if (latest.id !== active.version_id) {
    throw new NonRetryableError(messages.failed);
  }
  return latest;
}

// nexusの認証のないエンドポイントを呼び出す前に、KVにキーを書き込む。nexusは、このキーでupdaterからのリクエストであることを確認する
const REQUEST_OPTIONS = { expirationTtl: 10 * 60 };

/** 成果物のマニフェスト(コマンドや権限)をnexusに登録する。利用者の承認は不要で、すぐに有効になる */
export async function registerManifest(
  env: UpdaterEnv,
  nexus: PublicTarget,
  service: ServiceTarget,
  { manifest, version }: Release,
) {
  if (!manifest) {
    return;
  }
  const content = JSON.stringify({
    ...manifest,
    // マニフェストのversionは、マニフェストの形式のバージョンなので、別の項目で伝える
    service_version: version,
    id: service.name,
    base_url: service.url,
    public_key: service.publicKey,
    signature_algorithm: "ed25519",
  });
  // KVの古い内容が読まれないように、内容ごとに異なるキーを使う
  const hash = await sha256(new Blob([content]));
  await env.KV.put(`updater:manifest:${service.name}:${hash}`, content, REQUEST_OPTIONS);
  await callNexus(nexus, `/api/manifests/${service.name}/register?sha256=${hash}`, "nexusに登録できません");
}

/** 追加に失敗したサービスの登録を取り消す */
export async function discardManifest(env: UpdaterEnv, nexus: PublicTarget, name: string) {
  await env.KV.put(`updater:discard:${name}`, "1", REQUEST_OPTIONS);
  await callNexus(nexus, `/api/manifests/${name}/discard`, "nexusへの登録を取り消せません");
}

async function callNexus(nexus: PublicTarget, path: string, message: string) {
  const response = await fetch(new URL(path, nexus.url), { method: "POST", signal: AbortSignal.timeout(30_000) });
  if (!response.ok) {
    throw new Error(`${message} (${response.status})`);
  }
}

export async function fetchPublicKey(nexus: PublicTarget) {
  const response = await fetch(new URL("/.well-known/nexus-public-key", nexus.url), {
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) {
    throw new Error(`nexusの公開鍵を取得できません (${response.status})`);
  }
  const { public_key: publicKey } = (await response.json()) as { public_key: string };
  return publicKey;
}
