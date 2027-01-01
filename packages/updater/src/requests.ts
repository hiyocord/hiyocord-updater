/** サービスを追加する依頼。nexusが、KVの「updater:request:<名前>:<一意な値>」に書く */
import { NonRetryableError } from "cloudflare:workflows";
import { isHostname } from "hiyocord-shared/hostname";
import type { InstallRequest, Source, UpdaterEnv } from "hiyocord-shared/types";

const PREFIX = "updater:request:";

export interface InstallRequestKey {
  key: string;
  name: string;
  /** WorkflowインスタンスのID */
  id: string;
}

export async function findRequests(env: UpdaterEnv) {
  const { keys } = await env.KV.list({ prefix: PREFIX });
  return keys.map(({ name }) => parseKey(name));
}

export function parseKey(key: string): InstallRequestKey {
  if (typeof key !== "string" || !key.startsWith(PREFIX)) {
    throw new Error("依頼のキーが正しくありません");
  }
  const rest = key.slice(PREFIX.length);
  return {
    key,
    name: rest.replace(/:.*$/s, ""),
    // インスタンスIDに使える文字種と長さに合わせる
    id: rest.replace(/[^a-zA-Z0-9-]/g, "_").slice(-100),
  };
}

export async function readRequest(env: UpdaterEnv, key: string) {
  const request = await env.KV.get<InstallRequest>(key, "json");
  if (!request) {
    throw new Error("依頼が見つかりません");
  }
  const { source, values = {}, domain, version } = request;
  if (domain !== undefined && !isHostname(domain)) {
    throw new NonRetryableError("独自ドメインが正しくありません");
  }
  return { source: parseSource(source), values, domain, version: parseRequestedVersion(version) };
}

/** nexusが固定したバージョン。省略時は最新を使う */
function parseRequestedVersion(version: unknown): string | undefined {
  if (version === undefined) {
    return undefined;
  }
  if (typeof version !== "string" || !/^\d+\.\d+\.\d+$/.test(version)) {
    throw new NonRetryableError("バージョンが正しくありません");
  }
  return version;
}

function parseSource({ id = "", repository = "" }: Partial<Source> = {}): Source {
  if (!/^[a-z0-9]([a-z0-9-]{0,28}[a-z0-9])?$/.test(id)) {
    throw new NonRetryableError("サービスのIDが正しくありません");
  }
  if (!/^[\w-]+\/(?!\.\.?$)[\w.-]+$/.test(repository)) {
    throw new NonRetryableError("取得元が正しくありません");
  }
  return { id, repository };
}
