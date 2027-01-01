/** 署名付きの成果物を取得し、Workerの新しい版としてアップロードする。起動役とupdaterが共有する */
import { NonRetryableError } from "cloudflare:workflows";

const API = "https://api.cloudflare.com/client/v4";
export const RETRY = { retries: { limit: 2, delay: "5 seconds", backoff: "constant" }, timeout: "2 minutes" };

/**
 * 更新対象
 * @typedef {object} Target
 * @property {string} name Workerの名前
 * @property {string} id 成果物のID
 * @property {string} base GitHub Releasesのダウンロード先
 * @property {string} channel 配布中の版を示すReleaseのタグ
 * @property {string} publicKey 署名を確かめる公開鍵
 * @property {string[]} [inherit] 成果物には書かれていないが、引き継ぐ設定
 */

export const scriptPath = (env, target) => `/accounts/${env.ACCOUNT_ID}/workers/scripts/${target.name}`;

/** 版と割合の組を配置する */
export async function deploy(env, target, versions) {
  await api(env, "POST", `${scriptPath(env, target)}/deployments`, {
    strategy: "percentage",
    versions: versions.map(([version_id, percentage]) => ({ version_id, percentage })),
  });
}

/** 今の版より新しく、自動で入れてよい版があるか調べる */
export async function findUpdate(env, target) {
  const release = await downloadRelease(target);
  const { deployments } = await api(env, "GET", `${scriptPath(env, target)}/deployments`);
  const current = deployments[0].versions.find((it) => it.percentage === 100)?.version_id;
  if (!current) throw new NonRetryableError("現在の版を特定できません");

  const path = `/accounts/${env.ACCOUNT_ID}/workers/workers/${target.name}/versions/${current}`;
  const installed = (await api(env, "GET", path)).annotations?.["workers/tag"];
  const skipped = (installed && reasonToSkip(installed, release.version)) || (await reasonToWait(env, target, release.version));
  return skipped ? { installed, skipped } : { release, current };
}

/** 古い版に戻されないように、大きい版だけを受け入れる */
export function reasonToSkip(installed, next) {
  const parse = (version) => {
    const parts = /^(\d+)\.(\d+)\.(\d+)$/.exec(version)?.slice(1).map(Number);
    if (!parts) throw new NonRetryableError(`バージョンを読み取れません: ${version}`);
    return parts;
  };
  const [a, b] = [parse(installed), parse(next)];
  const diff = b.map((it, i) => it - a[i]).find((it) => it !== 0) ?? 0;
  if (diff <= 0) return "最新です";
  if (a[0] !== b[0]) return `${next}へのメジャー更新は、managerで行ってください`;
}

/**
 * nexusの画面で変えられる設定。nexusとは、このKVだけでやり取りする。
 * KVはnexusが書き換えられるので、更新を止めるか遅らせることしかできないようにする。
 * 更新対象、取得元、公開鍵はここに置かず、配置するときに決める
 */
async function readSettings(env) {
  const { paused = false, delay_hours: delayHours = 0 } = (await env.KV?.get("updater:settings", "json")) ?? {};
  // 設定の誤りで、意図に反して更新してしまわないようにする
  if (typeof paused !== "boolean" || typeof delayHours !== "number" || !(delayHours >= 0)) {
    throw new NonRetryableError("自動更新の設定が正しくありません");
  }
  return { paused, delayHours };
}

/** 利用者の設定により、今は更新しない理由。脆弱性の修正が遅れないように、初期設定では待たない */
async function reasonToWait(env, target, version) {
  const { paused, delayHours } = await readSettings(env);
  if (paused) return `自動更新を停止中です(${version}があります)`;
  if (delayHours === 0) return;
  const key = `updater:seen:${target.name}`;
  const seen = await env.KV.get(key, "json");
  if (seen?.version === version) {
    if (Date.now() - seen.at >= delayHours * 60 * 60 * 1000) return;
  } else {
    await env.KV.put(key, JSON.stringify({ version, at: Date.now() }));
  }
  return `${version}を見つけました。${delayHours}時間待ってから更新します`;
}

/**
 * 結果を残す。nexusの画面で、自動更新が止まっていることに気づけるようにする
 * @param kind status: 更新の結果 / install: サービスの追加の結果
 */
export async function record(env, target, result, kind = "status") {
  // Workflowsは、ステップをまたぐエラーの文に種類の名前を付ける
  const error = result.error?.replace(/^(\w*Error: )+/, "");
  await env.KV?.put(`updater:${kind}:${target.name}`, JSON.stringify({ at: Date.now(), ...result, error }));
}

/** 署名を検証したrelease.jsonを返す */
export async function downloadRelease({ id, base, channel, publicKey }) {
  const [payload, signature] = await Promise.all([get(`${base}/${channel}/release.json`), get(`${base}/${channel}/release.json.sig`)]);
  const key = await crypto.subtle.importKey("spki", Buffer.from(publicKey, "base64"), "Ed25519", false, ["verify"]);
  const signed = await crypto.subtle.verify("Ed25519", key, Buffer.from(new TextDecoder().decode(signature), "base64"), payload);
  if (!signed) throw new NonRetryableError("署名が正しくありません");

  const release = JSON.parse(new TextDecoder().decode(payload));
  if (release.schema_version !== 1 || release.id !== id) throw new NonRetryableError("対象と違う成果物です");
  return release;
}

/** 検証済みのrelease.jsonとハッシュが一致する成果物だけを展開する */
export async function downloadFiles({ base }, { id, version, bundle: { sha256: expected } }) {
  const bundle = await get(`${base}/${id}@${version}/bundle.tar.gz`);
  if ((await sha256(bundle)) !== expected) throw new NonRetryableError("bundle.tar.gzのハッシュが一致しません");
  const tar = await new Response(new Blob([bundle]).stream().pipeThrough(new DecompressionStream("gzip"))).arrayBuffer();
  return readTar(new Uint8Array(tar));
}

async function get(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(30_000) });
  if (!res.ok) throw new Error(`${url.split("/").at(-1)}を取得できません (${res.status})`);
  return new Uint8Array(await res.arrayBuffer());
}

/** pack.mjsが作るustar形式だけを読む */
export function readTar(tar) {
  const text = (offset, length) => new TextDecoder().decode(tar.subarray(offset, offset + length)).split("\0")[0];
  const files = new Map();
  for (let offset = 0; offset + 512 <= tar.length && tar[offset] !== 0; ) {
    const prefix = text(offset + 345, 155);
    const path = (prefix && `${prefix}/`) + text(offset, 100);
    const size = parseInt(text(offset + 124, 12), 8);
    const type = text(offset + 156, 1) || "0";
    if (type !== "0" && type !== "5") throw new NonRetryableError(`対応していない種類のファイルです: ${path}`);
    if (type === "0") files.set(path, tar.subarray(offset + 512, offset + 512 + size));
    offset += 512 + Math.ceil(size / 512) * 512;
  }
  return files;
}

/** コードを新しい版としてアップロードする。まだ配置はしない */
export async function uploadCode(env, target, release, jwt) {
  const { worker } = release;
  const modules = [...(await downloadFiles(target, release))].filter(([path]) => path.startsWith("worker/"));
  if (!modules.some(([path]) => path === `worker/${worker.main_module}`)) throw new NonRetryableError("Workerのコードがありません");
  const metadata = {
    main_module: worker.main_module,
    compatibility_date: worker.compatibility_date,
    compatibility_flags: worker.compatibility_flags,
    // KVのIDなど利用者ごとに違う値は、今の設定を引き継ぐ
    bindings: [
      ...worker.bindings.map(({ type, name }) => ({ type: type === "version_metadata" ? type : "inherit", name })),
      ...(target.inherit ?? []).map((name) => ({ type: "inherit", name })),
    ],
    // serviceは、サービスを追加したときにnexusへ足したもの
    keep_bindings: ["secret_text", "secret_key", "service"],
    annotations: { "workers/tag": release.version },
    ...(jwt && { assets: { jwt, config: worker.assets } }),
  };
  const form = new FormData();
  form.set("metadata", new Blob([JSON.stringify(metadata)], { type: "application/json" }));
  for (const [path, content] of modules) {
    const name = path.slice("worker/".length);
    form.set(name, new Blob([content], { type: "application/javascript+module" }), name);
  }
  return (await api(env, "POST", `${scriptPath(env, target)}/versions`, form)).id;
}

export async function api(env, method, path, body, token = env.UPDATE_TOKEN) {
  const json = body && !(body instanceof FormData);
  const contentType = method === "PATCH" ? "application/merge-patch+json" : "application/json";
  const request = () => fetch(`${API}${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, ...(json && { "Content-Type": contentType }) },
    body: json ? JSON.stringify(body) : body,
    signal: AbortSignal.timeout(60_000),
  });
  let res = await request();
  // 回数の制限に当たったら、指定された時間だけ待ってやり直す
  for (let i = 0; res.status === 429 && i < 3; i++) {
    await res.body?.cancel();
    const seconds = Number(res.headers.get("Retry-After") ?? 10);
    await new Promise((resolve) => setTimeout(resolve, Math.min(seconds || 10, 20) * 1000));
    res = await request();
  }
  const result = await res.json().catch(() => ({}));
  if (!res.ok || result.success === false) {
    const errors = (result.errors ?? []).map((it) => `${it.code}: ${it.message}`).join(", ");
    // パスにはアカウントIDが含まれるので、末尾だけを出す
    throw Object.assign(new Error(`${method} ${path.split("?")[0].split("/").at(-1)} に失敗 (${res.status} ${errors})`), { status: res.status });
  }
  return result.result;
}

export async function sha256(data) {
  const bytes = data instanceof Blob ? await data.arrayBuffer() : data;
  return Buffer.from(await crypto.subtle.digest("SHA-256", bytes)).toString("hex");
}
