/** Cloudflare API */
import type { Account } from "./types.ts";

const API = "https://api.cloudflare.com/client/v4";
const MAX_RATE_LIMIT_RETRIES = 3;
const MAX_RATE_LIMIT_WAIT_SECONDS = 20;

interface ApiResponse<T> {
  success?: boolean;
  result: T;
  errors?: { code: number; message: string }[];
}

export interface WorkerVersion {
  id: string;
  annotations?: { "workers/tag"?: string };
  bindings: {
    type: string;
    name: string;
    text?: string;
    service?: string;
    namespace_id?: string;
    database_id?: string;
    queue_name?: string;
    workflow_name?: string;
  }[];
}

export interface DeployedVersion {
  version_id: string;
  percentage: number;
}

export class ApiError extends Error {
  readonly status: number;
  /** Cloudflareのエラーコード */
  readonly codes: number[];

  constructor(message: string, status: number, codes: number[]) {
    super(message);
    this.status = status;
    this.codes = codes;
  }
}

/** 応答の型は検証しないため、Tは呼び出し側で指定する */
export async function api<T = unknown>(
  account: Account,
  method: string,
  path: string,
  body?: object,
  token = account.UPDATE_TOKEN,
): Promise<T> {
  const headers = new Headers({ Authorization: `Bearer ${token}` });
  let payload: BodyInit | undefined;
  if (body instanceof FormData) {
    payload = body;
  } else if (body) {
    headers.set("Content-Type", method === "PATCH" ? "application/merge-patch+json" : "application/json");
    payload = JSON.stringify(body);
  }

  const response = await fetchWithinRateLimit(() =>
    fetch(`${API}${path}`, { method, headers, body: payload, signal: AbortSignal.timeout(60_000) }),
  );
  const json = (await response.json().catch(() => ({}))) as ApiResponse<T>;
  if (!response.ok || json.success === false) {
    const errors = json.errors ?? [];
    const details = errors.map(({ code, message }) => `${code}: ${message}`).join(", ");
    // アカウントIDを出力しないように、パスの末尾だけを使う
    const resource = path.replace(/\?.*$/, "").split("/").at(-1);
    throw new ApiError(
      `${method} ${resource} に失敗 (${response.status} ${details})`,
      response.status,
      errors.map(({ code }) => code),
    );
  }
  return json.result;
}

async function fetchWithinRateLimit(request: () => Promise<Response>) {
  let response = await request();
  for (let retry = 0; response.status === 429 && retry < MAX_RATE_LIMIT_RETRIES; retry++) {
    await response.body?.cancel();
    const seconds = Number(response.headers.get("Retry-After")) || 10;
    await sleep(Math.min(seconds, MAX_RATE_LIMIT_WAIT_SECONDS) * 1000);
    response = await request();
  }
  return response;
}

export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export const workersPath = (account: Account) => `/accounts/${account.ACCOUNT_ID}/workers/workers`;

export const scriptPath = (account: Account, name: string) => `/accounts/${account.ACCOUNT_ID}/workers/scripts/${name}`;

export const getVersion = (account: Account, name: string, version: string) =>
  api<WorkerVersion>(account, "GET", `${workersPath(account)}/${name}/versions/${version}`);

/** 現在デプロイされているバージョン。段階的な切り替え中は2つになる */
export async function getDeployedVersions(account: Account, name: string) {
  const { deployments } = await api<{ deployments: { versions: DeployedVersion[] }[] }>(
    account,
    "GET",
    `${scriptPath(account, name)}/deployments`,
  );
  return deployments[0]?.versions ?? [];
}

export async function getActiveVersion(account: Account, name: string) {
  const versions = await getDeployedVersions(account, name);
  const active = versions.find((it) => it.percentage === 100);
  if (!active) {
    throw new Error(`${name}の現在のバージョンを特定できません`);
  }
  return getVersion(account, name, active.version_id);
}

export const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));
