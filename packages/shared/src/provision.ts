/** WorkerやKVを新しく作る処理。installerと、サービスを追加するupdaterが使う */
import { api, ApiError } from "./cloudflare.ts";
import type { BaseEnv } from "./types.ts";

export interface Worker {
  id: string;
  name: string;
  url: string;
  tags: string[];
}

export type Binding = { type: string; name: string } & Record<string, unknown>;

/** 本体を取り込むまでの間、置いておくコード */
export const PLACEHOLDER = 'export default { fetch: () => new Response("installing", { status: 503 }) };';

// 同じworkers.devにあるWorkerをURLで呼び出すには、global_fetch_strictly_publicが必要
export const RUNTIME = { compatibilityDate: "2026-08-20", compatibilityFlags: ["nodejs_compat", "global_fetch_strictly_public"] };

const workers = (env: BaseEnv) => `/accounts/${env.ACCOUNT_ID}/workers/workers`;
const namespaces = (env: BaseEnv) => `/accounts/${env.ACCOUNT_ID}/storage/kv/namespaces`;

type ApiWorker = { id: string; tags?: string[]; subdomain: { url: string } };
const toWorker = (name: string, { id, tags = [], subdomain }: ApiWorker): Worker => ({ id, name, url: subdomain.url, tags });

export async function findWorker(env: BaseEnv, name: string) {
  try {
    return toWorker(name, await api<ApiWorker>(env, "GET", `${workers(env)}/${name}`));
  } catch (e) {
    if (e instanceof ApiError && e.status === 404) return undefined;
    throw e;
  }
}

/** @param isPublic workers.devのURLを使えるようにする */
export async function createWorker(env: BaseEnv, name: string, isPublic: boolean, settings?: object) {
  const body = { name, subdomain: { enabled: isPublic, previews_enabled: false }, ...settings };
  return toWorker(name, await api<ApiWorker>(env, "POST", workers(env), body));
}

/** コードをアップロードし、すぐに配置する */
export const uploadWorker = (env: BaseEnv, { id }: { id: string }, code: string, bindings: Binding[], version?: string) =>
  api(env, "POST", `${workers(env)}/${id}/versions?deploy=true`, {
    compatibility_date: RUNTIME.compatibilityDate,
    compatibility_flags: RUNTIME.compatibilityFlags,
    main_module: "index.js",
    modules: [{ name: "index.js", content_type: "application/javascript+module", content_base64: Buffer.from(code).toString("base64") }],
    bindings,
    ...(version && { annotations: { "workers/tag": version } }),
  });

export const deleteWorker = (env: BaseEnv, id: string) => api(env, "DELETE", `${workers(env)}/${id}`);

export const createKv = async (env: BaseEnv, title: string) => (await api<{ id: string }>(env, "POST", namespaces(env), { title })).id;
export const deleteKv = (env: BaseEnv, id: string) => api(env, "DELETE", `${namespaces(env)}/${id}`);

export const isInstalling = (url: string) =>
  fetch(url, { signal: AbortSignal.timeout(10_000) }).then(async (it) => (await it.text()) === "installing", () => false);

const bind = (type: string) => (values: Record<string, unknown>): Binding[] =>
  Object.entries(values).map(([name, value]) => ({ type, name, text: String(value) }));
export const textBindings = bind("plain_text");
export const secretBindings = bind("secret_text");

/** nexusとサービスが互いを確かめるための鍵 */
export async function createKeyPair() {
  const { publicKey, privateKey } = (await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"])) as CryptoKeyPair;
  const encode = async (format: "spki" | "pkcs8", key: CryptoKey) => Buffer.from((await crypto.subtle.exportKey(format, key)) as ArrayBuffer).toString("base64");
  return { publicKey: await encode("spki", publicKey), privateKey: await encode("pkcs8", privateKey), algorithm: "ed25519" };
}
