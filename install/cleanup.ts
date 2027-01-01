import { messageOf } from "../src/release.ts";
import type { Api, Created } from "./types.ts";

/** 検証で作ったものや、途中で失敗した配置の後片付け */
export const hasLeftovers = (created: Created) => Boolean(created.workers.length || created.tokenId || created.workflow || created.kv?.length);

/**
 * 作ったものを削除し、権限を失効させる
 * @returns すべて削除できたらtrue
 */
export async function cleanup({ client, oauth, accountId, created, log }: {
  client: { api: Api; revoke: (token: string) => Promise<void> };
  oauth: string;
  accountId: string;
  created: Created;
  log: (line: string) => void;
}) {
  const account = `/accounts/${accountId}`;
  let passed = true;
  const remove = async (name: string, path: string) => {
    const res = await client.api(oauth, "DELETE", `${account}${path}`);
    const ok = res.ok || res.status === 404;
    passed &&= ok;
    log(`${ok ? "OK" : "NG"}  ${name}を削除 [${res.status}${res.errors && ` ${res.errors}`}]`);
  };
  try {
    if (created.tokenId) await remove("更新専用トークン", `/tokens/${created.tokenId}`);
    if (created.workflow) await remove("Workflow", `/workflows/${created.workflow}`);
    for (const { id, name } of created.workers) await remove(name, `/workers/workers/${id}`);
    for (const id of [created.kv ?? []].flat()) await remove("KV", `/storage/kv/namespaces/${id}`);
  } catch (e) {
    passed = false;
    log(`NG  ${messageOf(e)}`);
  }
  await client.revoke(oauth).catch((e: unknown) => {
    passed = false;
    log(`NG  ${messageOf(e)}`);
  });
  if (!passed) log("Cloudflareの画面で、上のNGのものが残っていないか確認してください");
  return passed;
}
