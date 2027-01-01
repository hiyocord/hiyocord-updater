/** サービスが使うリソースを作成し、削除する */
import { api } from "./cloudflare.ts";
import { createKv, deleteIfExists, deleteKv } from "./provision.ts";
import type { Account, ReleaseBinding, ResourceBinding } from "./types.ts";

interface Resource {
  /** @returns bindingに必要な値 */
  create: (account: Account, name: string, binding: ReleaseBinding) => Promise<Record<string, string>>;
  remove: (account: Account, binding: ResourceBinding) => Promise<void>;
}

const accountPath = ({ ACCOUNT_ID }: Account) => `/accounts/${ACCOUNT_ID}`;
export const d1Path = (account: Account) => `${accountPath(account)}/d1/database`;
export const queuesPath = (account: Account) => `${accountPath(account)}/queues`;
export const bucketsPath = (account: Account) => `${accountPath(account)}/r2/buckets`;
export const workflowPath = (account: Account, name = "") => `${accountPath(account)}/workflows/${name}`;

export const RESOURCES: Record<string, Resource> = {
  kv_namespace: {
    create: async (account, name) => ({ namespace_id: await createKv(account, uniqueName(name)) }),
    remove: (account, { namespace_id: id = "" }) => deleteKv(account, id),
  },
  d1: {
    create: async (account, name) => {
      const { uuid } = await api<{ uuid: string }>(account, "POST", d1Path(account), { name: uniqueName(name) });
      return { database_id: uuid };
    },
    remove: (account, { database_id: id }) => deleteIfExists(account, `${d1Path(account)}/${id}`),
  },
  queue: {
    create: async (account, name) => {
      const queueName = uniqueName(name);
      await api(account, "POST", queuesPath(account), { queue_name: queueName });
      return { queue_name: queueName };
    },
    remove: async (account, { queue_name: name = "" }) => {
      const id = await findQueueId(account, name);
      if (!id) {
        return;
      }
      const path = `${queuesPath(account)}/${id}`;
      for (const { consumer_id } of await api<Consumer[]>(account, "GET", `${path}/consumers`)) {
        await deleteIfExists(account, `${path}/consumers/${consumer_id}`);
      }
      await deleteIfExists(account, path);
    },
  },
  r2_bucket: {
    create: async (account, name) => {
      const bucketName = uniqueName(name);
      await api(account, "POST", bucketsPath(account), { name: bucketName });
      return { bucket_name: bucketName };
    },
    remove: (account, { bucket_name: name }) => deleteIfExists(account, `${bucketsPath(account)}/${name}`),
  },
  // Workflowの本体は、コードをデプロイした後にregisterTriggersで登録する
  workflow: {
    create: async (_account, name, { class_name = "" }) => ({ workflow_name: name, class_name }),
    remove: (account, { workflow_name: name }) => deleteIfExists(account, workflowPath(account, name)),
  },
};

/** 既存のリソースと重複しないように、末尾に一意な値を付ける */
export const uniqueName = (name: string) => `${name}-${crypto.randomUUID().slice(0, 8)}`;

export async function deleteResources(account: Account, bindings: ResourceBinding[]) {
  for (const binding of bindings) {
    await RESOURCES[binding.type]?.remove(account, binding);
  }
}

export interface Consumer {
  consumer_id: string;
  type: string;
  script_name?: string;
  script?: string;
}

export async function findQueueId(account: Account, name: string) {
  const queues = await api<{ queue_id: string; queue_name: string }[]>(
    account,
    "GET",
    `${queuesPath(account)}?name=${encodeURIComponent(name)}`,
  );
  return queues.find((it) => it.queue_name === name)?.queue_id;
}
