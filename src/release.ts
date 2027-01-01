/** 署名付きの成果物を取得し、Workerの新しい版としてアップロードする。起動役とupdaterが共有する */
import type { WorkflowStepConfig } from "cloudflare:workers";
import { NonRetryableError } from "cloudflare:workflows";
import type { BaseEnv, Deployments, Release, Source, Target, WorkerVersion } from "./types.ts";

const API = "https://api.cloudflare.com/client/v4";
export const RETRY: WorkflowStepConfig = { retries: { limit: 2, delay: "5 seconds", backoff: "constant" }, timeout: "2 minutes" };

export const scriptPath = (env: BaseEnv, target: { name: string }) => `/accounts/${env.ACCOUNT_ID}/workers/scripts/${target.name}`;

/** 版と割合の組を配置する */
export async function deploy(env: BaseEnv, target: Target, versions: [id: string, percentage: number][]) {
  await api(env, "POST", `${scriptPath(env, target)}/deployments`, {
    strategy: "percentage",
    versions: versions.map(([version_id, percentage]) => ({ version_id, percentage })),
  });
}

type Found =
  | { skipped: string; installed?: string }
  | { skipped?: undefined; release: Release; current: string };

/** 今の版より新しく、自動で入れてよい版があるか調べる */
export async function findUpdate(env: BaseEnv, target: Target): Promise<Found> {
  const release = await downloadRelease(target);
  const current = await findActive(env, target.name);
  if (!current) throw new NonRetryableError("現在の版を特定できません");

  const path = `/accounts/${env.ACCOUNT_ID}/workers/workers/${target.name}/versions/${current}`;
  const installed = (await api<WorkerVersion>(env, "GET", path)).annotations?.["workers/tag"];
  const skipped = (installed && reasonToSkip(installed, release.version)) || (await reasonToWait(env, target, release.version));
  return skipped ? { installed, skipped } : { release, current };
}

/** 100%で配置されている版。切り替えの途中なら見つからない */
export async function findActive(env: BaseEnv, name: string) {
  const { deployments } = await api<Deployments>(env, "GET", `${scriptPath(env, { name })}/deployments`);
  return deployments[0]?.versions.find((it) => it.percentage === 100)?.version_id;
}

/** 古い版に戻されないように、大きい版だけを受け入れる */
export function reasonToSkip(installed: string, next: string) {
  const parse = (version: string) => {
    const parts = /^(\d+)\.(\d+)\.(\d+)$/.exec(version);
    if (!parts) throw new NonRetryableError(`バージョンを読み取れません: ${version}`);
    return [Number(parts[1]), Number(parts[2]), Number(parts[3])] as const;
  };
  const [a, b] = [parse(installed), parse(next)];
  const diff = b[0] - a[0] || b[1] - a[1] || b[2] - a[2];
  if (diff <= 0) return "最新です";
  if (a[0] !== b[0]) return `${next}へのメジャー更新は、managerで行ってください`;
}

/**
 * nexusの画面で変えられる設定。nexusとは、このKVだけでやり取りする。
 * KVはnexusが書き換えられるので、更新を止めるか遅らせることしかできないようにする。
 * 更新対象、取得元、公開鍵はここに置かず、配置するときに決める
 */
async function readSettings(env: BaseEnv) {
  const settings = await env.KV?.get<{ paused?: unknown; delay_hours?: unknown }>("updater:settings", "json");
  const { paused = false, delay_hours: delayHours = 0 } = settings ?? {};
  // 設定の誤りで、意図に反して更新してしまわないようにする
  if (typeof paused !== "boolean" || typeof delayHours !== "number" || !(delayHours >= 0)) {
    throw new NonRetryableError("自動更新の設定が正しくありません");
  }
  return { paused, delayHours };
}

/** 利用者の設定により、今は更新しない理由。脆弱性の修正が遅れないように、初期設定では待たない */
async function reasonToWait(env: BaseEnv, target: Target, version: string) {
  const { paused, delayHours } = await readSettings(env);
  if (paused) return `自動更新を停止中です(${version}があります)`;
  // KVがなければ、待つ時間も設定されていない
  if (delayHours === 0 || !env.KV) return;
  const key = `updater:seen:${target.name}`;
  const seen = await env.KV.get<{ version: string; at: number }>(key, "json");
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
export async function record(env: BaseEnv, target: { name: string }, result: { ok: boolean; error?: string }, kind: "status" | "install" = "status") {
  // Workflowsは、ステップをまたぐエラーの文に種類の名前を付ける
  const error = result.error?.replace(/^(\w*Error: )+/, "");
  await env.KV?.put(`updater:${kind}:${target.name}`, JSON.stringify({ at: Date.now(), ...result, error }));
}

/** 署名を検証したrelease.jsonを返す */
export async function downloadRelease({ id, base, channel, publicKey }: Source): Promise<Release> {
  const [payload, signature] = await Promise.all([get(`${base}/${channel}/release.json`), get(`${base}/${channel}/release.json.sig`)]);
  const key = await crypto.subtle.importKey("spki", Buffer.from(publicKey, "base64"), "Ed25519", false, ["verify"]);
  const signed = await crypto.subtle.verify("Ed25519", key, Buffer.from(new TextDecoder().decode(signature), "base64"), payload);
  if (!signed) throw new NonRetryableError("署名が正しくありません");

  const release: Release = JSON.parse(new TextDecoder().decode(payload));
  if (release.schema_version !== 1 || release.id !== id) throw new NonRetryableError("対象と違う成果物です");
  return release;
}

/** 検証済みのrelease.jsonとハッシュが一致する成果物だけを展開する */
export async function downloadFiles({ base }: Source, { id, version, bundle: { sha256: expected } }: Release) {
  const bundle = await get(`${base}/${id}@${version}/bundle.tar.gz`);
  if ((await sha256(bundle)) !== expected) throw new NonRetryableError("bundle.tar.gzのハッシュが一致しません");
  const tar = await new Response(new Blob([bundle]).stream().pipeThrough(new DecompressionStream("gzip"))).arrayBuffer();
  return readTar(new Uint8Array(tar));
}

async function get(url: string) {
  const res = await fetch(url, { signal: AbortSignal.timeout(30_000) });
  if (!res.ok) throw new Error(`${url.split("/").at(-1)}を取得できません (${res.status})`);
  return new Uint8Array(await res.arrayBuffer());
}

/** scripts/packが作るustar形式だけを読む */
export function readTar(tar: Uint8Array<ArrayBuffer>) {
  const text = (offset: number, length: number) => new TextDecoder().decode(tar.subarray(offset, offset + length)).replace(/\0.*$/s, "");
  const files = new Map<string, Uint8Array<ArrayBuffer>>();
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
export async function uploadCode(env: BaseEnv, target: Target, release: Release, jwt?: string) {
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
  return (await api<{ id: string }>(env, "POST", `${scriptPath(env, target)}/versions`, form)).id;
}

interface ApiResponse<T> {
  success?: boolean;
  result: T;
  errors?: { code: number; message: string }[];
}

export class ApiError extends Error {
  readonly status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

/** Cloudflare APIを呼び出す。応答の形は検証しないので、Tは使う側が書く */
export async function api<T = unknown>(env: BaseEnv, method: string, path: string, body?: object, token = env.UPDATE_TOKEN): Promise<T> {
  const form = body instanceof FormData ? body : undefined;
  const json = body && !form;
  const contentType = method === "PATCH" ? "application/merge-patch+json" : "application/json";
  const request = () => fetch(`${API}${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, ...(json && { "Content-Type": contentType }) },
    body: json ? JSON.stringify(body) : form,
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
  const result = (await res.json().catch(() => ({}))) as ApiResponse<T>;
  if (!res.ok || result.success === false) {
    const errors = (result.errors ?? []).map((it) => `${it.code}: ${it.message}`).join(", ");
    // パスにはアカウントIDが含まれるので、末尾だけを出す
    throw new ApiError(`${method} ${path.replace(/\?.*$/, "").split("/").at(-1)} に失敗 (${res.status} ${errors})`, res.status);
  }
  return result.result;
}

export async function sha256(data: Blob | Uint8Array<ArrayBuffer>) {
  const bytes = data instanceof Blob ? await data.arrayBuffer() : data;
  return Buffer.from(await crypto.subtle.digest("SHA-256", bytes)).toString("hex");
}

export const messageOf = (e: unknown) => (e instanceof Error ? e.message : String(e));
