/** Cloudflare API。updater、updater loader、installerが共有する */
import type { BaseEnv, Deployments } from "./types.ts";

const API = "https://api.cloudflare.com/client/v4";

export const scriptPath = (env: BaseEnv, target: { name: string }) => `/accounts/${env.ACCOUNT_ID}/workers/scripts/${target.name}`;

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

/** 100%で配置されている版。切り替えの途中なら見つからない */
export async function findActive(env: BaseEnv, name: string) {
  const { deployments } = await api<Deployments>(env, "GET", `${scriptPath(env, { name })}/deployments`);
  return deployments[0]?.versions.find((it) => it.percentage === 100)?.version_id;
}

export const messageOf = (e: unknown) => (e instanceof Error ? e.message : String(e));
