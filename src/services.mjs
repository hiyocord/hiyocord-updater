/** nexusからの依頼を受けて、サービスのWorkerを作る */
import { NonRetryableError } from "cloudflare:workflows";
import { api, downloadRelease, RETRY } from "./release.mjs";

const REQUEST_PREFIX = "updater:request:";
/** サービスの取得元と公開鍵。nexusが書き換えられるKVではなく、Worker自身の設定に残す */
export const SOURCE_BINDING = "HIYOCORD_SOURCE";
const PUBLIC_KEY_BINDING = "HIYOCORD_PUBLIC_KEY";
// KVへの書き込みが、別の場所から見えるようになるまで待つ
// nexusの更新中は、終わるのを待つ
const BIND_RETRY = { retries: { limit: 10, delay: "15 seconds", backoff: "constant" }, timeout: "2 minutes" };
const READ_REQUEST = { retries: { limit: 15, delay: "5 seconds", backoff: "constant" }, timeout: "1 minute" };
const TAG = "hiyocord-manager";
const serviceTag = (nexus) => `hiyocord-service:${nexus.name}`;
const workers = (env) => `/accounts/${env.ACCOUNT_ID}/workers/workers`;

/**
 * nexusが書いた依頼を探す。キーは「updater:request:<名前>:<依頼ごとに違う値>」。
 * 毎回違うキーにすると、KVに残る古い内容を読まずに済み、同じ依頼を二重に始めることも防げる
 */
export async function findRequests(env) {
  const { keys } = (await env.KV?.list({ prefix: REQUEST_PREFIX })) ?? { keys: [] };
  return keys.map(({ name }) => parseKey(name));
}

/** nexusからキーを直接知らされたとき。一覧に出るまでの遅れを待たずに始められる */
export function parseKey(key) {
  if (typeof key !== "string" || !key.startsWith(REQUEST_PREFIX)) throw new Error("依頼のキーが正しくありません");
  const name = key.slice(REQUEST_PREFIX.length);
  return { key, name: name.split(":")[0], id: name.replace(/[^a-zA-Z0-9-]/g, "_").slice(-100) };
}

/**
 * 追加済みのサービスを、nexusに付けたservice bindingから調べる。
 * アカウントのWorkerの一覧は、回数の制限が厳しいので使わない
 */
export async function findServices(env, nexus) {
  const { current } = await readNexus(env, nexus);
  return current.bindings.filter((it) => it.type === "service" && it.name === bindingName(it.service)).map((it) => it.service);
}

async function readNexus(env, nexus) {
  const versions = `${workers(env)}/${nexus.name}/versions`;
  const { deployments } = await api(env, "GET", `/accounts/${env.ACCOUNT_ID}/workers/scripts/${nexus.name}/deployments`);
  const [active, ...others] = deployments[0].versions;
  return { versions, active, others, current: await api(env, "GET", `${versions}/${active.version_id}`) };
}

/** サービスのWorkerに残した設定から、更新対象を組み立てる */
export async function readService(env, nexus, name) {
  const worker = await api(env, "GET", `${workers(env)}/${name}`);
  if (!worker.tags?.includes(serviceTag(nexus))) throw new NonRetryableError(`${name}はサービスのWorkerではありません`);
  const { deployments } = await api(env, "GET", `/accounts/${env.ACCOUNT_ID}/workers/scripts/${name}/deployments`);
  const current = deployments[0].versions.find((it) => it.percentage === 100)?.version_id;
  const { bindings } = await api(env, "GET", `${workers(env)}/${name}/versions/${current}`);
  const source = bindings.find((it) => it.name === SOURCE_BINDING)?.text;
  if (!source) throw new NonRetryableError(`${name}の取得元が分かりません`);
  const publicKey = bindings.find((it) => it.name === PUBLIC_KEY_BINDING)?.text;
  return serviceTarget(name, worker.subdomain.url, JSON.parse(source), publicKey);
}

/** servicePublicKeyは、nexusがサービスを確かめる鍵。成果物の署名を確かめるpublicKeyとは別のもの */
const serviceTarget = (name, url, source, servicePublicKey) => ({
  ...source, name, url, servicePublicKey, inherit: [SOURCE_BINDING, PUBLIC_KEY_BINDING],
});

/**
 * 成果物に書かれたマニフェスト(コマンドや権限)をnexusに登録する。
 * 新しいサービスや、権限が変わったサービスは、利用者がnexusの画面で承認するまで使われない
 */
export async function registerManifest(nexus, service, { manifest }) {
  if (!manifest) return;
  const res = await fetch(new URL("/api/manifests", nexus.url), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      ...manifest,
      // 利用者ごとに違う値と、成果物に決めさせない値
      id: service.name,
      base_url: service.url,
      public_key: service.servicePublicKey,
      signature_algorithm: "ed25519",
    }),
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) throw new Error(`nexusに登録できません (${res.status})`);
}

/** 依頼の内容を確かめる。KVはnexusが書き換えられるので、形式の正しくないものは受け付けない */
function parseRequest(request, nexus) {
  const { id, base, channel, publicKey } = request?.source ?? {};
  if (!/^[a-z0-9]([a-z0-9-]{0,28}[a-z0-9])?$/.test(id ?? "")) throw new NonRetryableError("サービスのIDが正しくありません");
  if (!/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/releases\/download$/.test(base ?? "")) throw new NonRetryableError("取得元が正しくありません");
  if (!/^[\w.@-]+$/.test(channel ?? "") || !/^[A-Za-z0-9+/]+=*$/.test(publicKey ?? "")) throw new NonRetryableError("取得元が正しくありません");
  const name = `${nexus.name}-${id}`;
  // workers.devのURLに使える長さの上限
  if (name.length > 63) throw new NonRetryableError(`Workerの名前が長すぎます: ${name}`);
  return { source: { id, base, channel, publicKey }, name };
}

/**
 * 空のWorkerを用意し、本体はupdateに取り込ませる。失敗したら作ったものを消す
 * @param update 更新対象を受け取り、本体を取り込む処理
 */
export async function installService(env, nexus, key, step, update) {
  // ステップの結果は保存されるので、利用者が入力した秘密の値を返さない
  const { source, name, kv } = await step.do("request", READ_REQUEST, async () => {
    const request = await env.KV.get(key, "json");
    if (!request) throw new Error("依頼が見つかりません");
    const parsed = parseRequest(request, nexus);
    const release = await downloadRelease(parsed.source);
    const missing = (release.inputs ?? []).filter((it) => it.required !== false && !request.values?.[it.name]);
    if (missing.length) throw new NonRetryableError(`入力が足りません: ${missing.map((it) => it.label ?? it.name).join("、")}`);
    return { ...parsed, kv: release.worker.bindings.filter((it) => it.type === "kv_namespace").map((it) => it.name) };
  });
  await step.do("available", RETRY, async () => {
    const exists = await api(env, "GET", `${workers(env)}/${name}`).then(() => true, (e) => {
      if (e.status === 404) return false;
      throw e;
    });
    if (exists) throw new NonRetryableError(`「${name}」というWorkerが既にあります`);
  });

  const namespaces = {};
  let worker;
  try {
    for (const binding of kv) {
      namespaces[binding] = await step.do(`kv-${binding}`, RETRY, async () =>
        (await api(env, "POST", `/accounts/${env.ACCOUNT_ID}/storage/kv/namespaces`, { title: `${name}-${binding}` })).id);
    }
    worker = await step.do("create", RETRY, async () => {
      const { id, subdomain } = await api(env, "POST", workers(env), {
        name, tags: [TAG, serviceTag(nexus)], subdomain: { enabled: true, previews_enabled: false },
      });
      return { id, url: subdomain.url };
    });
    const servicePublicKey = await step.do("prepare", RETRY, async () => {
      const { values = {} } = (await env.KV.get(key, "json")) ?? {};
      const { publicKey, ...secrets } = await createSecrets(nexus, name);
      await api(env, "POST", `${workers(env)}/${worker.id}/versions?deploy=true`, {
        compatibility_date: "2026-08-20",
        main_module: "index.mjs",
        modules: [{
          name: "index.mjs",
          content_type: "application/javascript+module",
          content_base64: btoa('export default { fetch: () => new Response("installing", { status: 503 }) };'),
        }],
        bindings: [
          ...Object.entries(namespaces).map(([binding, id]) => ({ type: "kv_namespace", name: binding, namespace_id: id })),
          { type: "plain_text", name: SOURCE_BINDING, text: JSON.stringify(source) },
          { type: "plain_text", name: PUBLIC_KEY_BINDING, text: publicKey },
          ...Object.entries({ ...withoutReserved(values), ...secrets }).map(([secret, text]) => ({ type: "secret_text", name: secret, text: String(text) })),
        ],
      });
      return publicKey;
    });
    for (let i = 1; i <= 8; i++) {
      // 作った直後のWorkerは、応答するまで時間がかかることがある
      await step.sleep(`ready-wait-${i}`, "5 seconds");
      const ready = await step.do(`ready-${i}`, RETRY, () =>
        fetch(worker.url, { signal: AbortSignal.timeout(10_000) }).then(async (it) => (await it.text()) === "installing", () => false));
      if (ready) break;
    }
    const result = await update(serviceTarget(name, worker.url, source, servicePublicKey));
    if (!result.updated) throw new NonRetryableError(result.reason);
    // ここでつないだサービスだけが、以後の自動更新の対象になる
    await step.do("bind", BIND_RETRY, () => bindServices(env, nexus, [name]));
    return { ...result, name, url: worker.url, workerId: worker.id, namespaces: Object.values(namespaces) };
  } catch (e) {
    await step.do("discard", RETRY, async () => {
      if (worker) await api(env, "DELETE", `${workers(env)}/${worker.id}`);
      for (const id of Object.values(namespaces)) await api(env, "DELETE", `/accounts/${env.ACCOUNT_ID}/storage/kv/namespaces/${id}`);
    });
    throw new NonRetryableError(`${e.message}(作りかけのサービスは削除しました)`);
  }
}

/** nexusは、マニフェストのID(Workerの名前)から同じ名前を組み立てて使う */
const bindingName = (service) => `SERVICE_${service.toUpperCase().replaceAll("-", "_")}`;

/**
 * サービスとupdaterをservice bindingでnexusにつなぐ。nexusのコードは変えない
 * @param services 新しくつなぐサービスのWorkerの名前
 */
export async function bindServices(env, nexus, services = []) {
  const { versions, active, others, current } = await readNexus(env, nexus);
  const connected = new Set(current.bindings.filter((it) => it.type === "service").map((it) => it.name));
  const wanted = {
    // nexusが、依頼を置いたことをupdaterに知らせるため
    UPDATER: { type: "service", service: env.SELF, entrypoint: "Requests" },
    ...Object.fromEntries(services.map((it) => [bindingName(it), { type: "service", service: it }])),
  };
  const missing = Object.entries(wanted).filter(([name]) => !connected.has(name));
  if (!missing.length) return;

  // 変更は最後にアップロードした版が元になる。更新中や、失敗した版が残っているときに、それを配置しないようにする
  const latest = await api(env, "GET", `${versions}/latest`);
  if (others.length || latest.id !== active.version_id) throw new Error("nexusの最後の版が使われていないため、サービスをつなげません");
  await api(env, "PATCH", `${versions}/latest?deploy=true`, {
    env: Object.fromEntries(missing),
    // どの版が入っているかを、更新の判断に使う
    annotations: { "workers/tag": current.annotations?.["workers/tag"] },
  });
}

/** updaterが決める設定と同じ名前の入力は使わない */
const withoutReserved = (values) => Object.fromEntries(Object.entries(values).filter(([name]) => !name.startsWith("HIYOCORD_")));

/** nexusとサービスが互いを確かめるための鍵。秘密鍵はサービスのWorkerにだけ残す */
async function createSecrets(nexus, name) {
  const res = await fetch(new URL("/.well-known/nexus-public-key", nexus.url), { signal: AbortSignal.timeout(10_000) });
  if (!res.ok) throw new Error(`nexusの公開鍵を取得できません (${res.status})`);
  const { public_key: nexusKey } = await res.json();
  const { publicKey, privateKey } = await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"]);
  const encode = async (format, it) => Buffer.from(await crypto.subtle.exportKey(format, it)).toString("base64");
  return {
    NEXUS_URL: nexus.url,
    // nexusに登録するときのID
    HIYOCORD_MANIFEST_ID: name,
    NEXUS_PUBLIC_KEY: nexusKey,
    publicKey: await encode("spki", publicKey),
    HIYOCORD_PRIVATE_KEY: await encode("pkcs8", privateKey),
    HIYOCORD_KEY_ALGORITHM: "ed25519",
  };
}
