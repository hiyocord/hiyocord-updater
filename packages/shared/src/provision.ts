/** WorkerやKVを作成する */
import { ApiError, api, workersPath } from "./cloudflare.ts";
import type { Account } from "./types.ts";

export interface Worker {
  id: string;
  name: string;
  url: string;
  tags: string[];
}

interface WorkerResponse {
  id: string;
  tags?: string[];
  subdomain: { url: string };
}

export type Binding = { type: string; name: string } & Record<string, unknown>;

/** 本体をデプロイするまでの間、仮にデプロイするコード */
export const PLACEHOLDER = 'export default { fetch: () => new Response("installing", { status: 503 }) };';

/** @param durableObjects 仮のコードにも必要な、Durable Objectのクラス */
export function placeholderCode(durableObjects: { class_name?: string }[]) {
  const classNames = new Set(durableObjects.map((it) => it.class_name));
  const classes = [...classNames].map((name) => `export class ${name} extends DurableObject {}`);
  return ['import { DurableObject } from "cloudflare:workers";', ...classes, PLACEHOLDER].join("\n");
}

export const RUNTIME = {
  compatibilityDate: "2026-08-20",
  // global_fetch_strictly_public: 同じworkers.devにあるWorkerを、URLで呼び出すために必要
  compatibilityFlags: ["nodejs_compat", "global_fetch_strictly_public"],
};

const toWorker = (name: string, { id, tags = [], subdomain }: WorkerResponse): Worker => ({
  id,
  name,
  url: subdomain.url,
  tags,
});

export async function findWorker(account: Account, name: string) {
  try {
    return toWorker(name, await api<WorkerResponse>(account, "GET", `${workersPath(account)}/${name}`));
  } catch (e) {
    if (e instanceof ApiError && e.status === 404) {
      return undefined;
    }
    throw e;
  }
}

interface WorkerOptions {
  /** workers.devのURLで公開する */
  isPublic: boolean;
  tags?: string[];
}

export async function createWorker(account: Account, name: string, { isPublic, tags }: WorkerOptions) {
  const response = await api<WorkerResponse>(account, "POST", workersPath(account), {
    name,
    tags,
    subdomain: { enabled: isPublic, previews_enabled: false },
  });
  return toWorker(name, response);
}

interface WorkerCode {
  code: string;
  bindings: Binding[];
  version?: string;
  /** Durable Objectのクラス */
  exports?: Record<string, unknown>;
}

/** コードをアップロードし、すぐにデプロイする */
export async function uploadWorker(
  account: Account,
  workerId: string,
  { code, bindings, version, exports }: WorkerCode,
) {
  await api(account, "POST", `${workersPath(account)}/${workerId}/versions?deploy=true`, {
    compatibility_date: RUNTIME.compatibilityDate,
    compatibility_flags: RUNTIME.compatibilityFlags,
    main_module: "index.js",
    modules: [
      {
        name: "index.js",
        content_type: "application/javascript+module",
        content_base64: Buffer.from(code).toString("base64"),
      },
    ],
    bindings,
    ...(exports && { exports }),
    ...(version && { annotations: { "workers/tag": version } }),
  });
}

/** 存在しなければ何もしない。再試行しても失敗しないようにする */
export async function deleteIfExists(account: Account, path: string) {
  try {
    await api(account, "DELETE", path);
  } catch (e) {
    if (!(e instanceof ApiError && e.status === 404)) {
      throw e;
    }
  }
}

/** ほかのWorkerからバインドされていても削除する */
export const deleteWorker = (account: Account, id: string) =>
  deleteIfExists(account, `${workersPath(account)}/${id}?force=true`);

const KV_TITLE_EXISTS = 10014;

const kvPath = (account: Account) => `/accounts/${account.ACCOUNT_ID}/storage/kv/namespaces`;

/** 同じ名前のKVが既にあれば、既存のKVは変更せず、末尾に一意な値を付けた名前で作成する */
export async function createKv(account: Account, title: string) {
  const create = (name: string) => api<{ id: string }>(account, "POST", kvPath(account), { title: name });
  try {
    return (await create(title)).id;
  } catch (e) {
    if (e instanceof ApiError && e.codes.includes(KV_TITLE_EXISTS)) {
      return (await create(`${title}-${crypto.randomUUID().slice(0, 8)}`)).id;
    }
    throw e;
  }
}

export const deleteKv = (account: Account, id: string) => deleteIfExists(account, `${kvPath(account)}/${id}`);

/** 作成直後のWorkerは、応答するまでに時間がかかることがある */
export async function isPlaceholderReady(url: string) {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(10_000) });
    return (await response.text()) === "installing";
  } catch {
    return false;
  }
}

export const kvBindings = (namespaces: Record<string, string>): Binding[] =>
  Object.entries(namespaces).map(([name, id]) => ({ type: "kv_namespace", name, namespace_id: id }));

export const textBindings = (values: Record<string, string>): Binding[] =>
  Object.entries(values).map(([name, text]) => ({ type: "plain_text", name, text }));

export const secretBindings = (values: Record<string, string>): Binding[] =>
  Object.entries(values).map(([name, text]) => ({ type: "secret_text", name, text }));

/** nexusとサービスが相互に認証するための鍵 */
export async function createKeyPair() {
  const keys = (await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"])) as CryptoKeyPair;
  return {
    algorithm: "ed25519",
    publicKey: await exportKey("spki", keys.publicKey),
    privateKey: await exportKey("pkcs8", keys.privateKey),
  };
}

async function exportKey(format: "spki" | "pkcs8", key: CryptoKey) {
  const exported = (await crypto.subtle.exportKey(format, key)) as ArrayBuffer;
  return Buffer.from(exported).toString("base64");
}
