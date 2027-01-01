import type { UpdateResult, WorkerVersion } from "../src/types.ts";

/** Cloudflare APIの応答。resultの形は検証しないので、Tは使う側が書く */
export type ApiResult<T> =
  | { ok: true; status: number; result: T; errors: string }
  | { ok: false; status: number; result?: undefined; errors: string };

export type Api = <T = unknown>(token: string, method: string, path: string, body?: object) => Promise<ApiResult<T>>;

/** 外部との通信。テストで差し替える */
export interface Client {
  api: Api;
  /** workers.devへのfetch */
  request(input: string | URL, init?: RequestInit): Promise<Response>;
}

/** 配置するファイル名と、ビルド済みの内容 */
export type Sources = Partial<Record<"loader.js" | "updater.js", string>>;

export interface ToolOptions {
  client: Client;
  oauth: string;
  accountId: string;
  sources: Sources;
  log: (line: string) => void;
  retryDelayMs?: number;
  pollMs?: number;
}

export interface CreatedWorker {
  id: string;
  name: string;
  url?: string;
}

/** 後片付けが必要なもの */
export interface Created {
  workers: { id: string; name: string }[];
  tokenId?: string;
  workflow?: string;
  kv?: string | string[];
}

export type Binding = WorkerVersion["bindings"][number] & { entrypoint?: string; workflow_name?: string; class_name?: string };

/** updater loaderかupdaterの実行の結果 */
export type RunResult<T = UpdateResult> = (T & { ok: true; steps: number }) | { ok: false; steps?: number; error: string };
