/** 成果物のbindingに必要なリソースを作成する */
import { NonRetryableError } from "cloudflare:workflows";
import { ApiError, api, messageOf, scriptPath, type WorkerVersion } from "hiyocord-shared/cloudflare";
import type { Migration } from "hiyocord-shared/github";
import { createKv, deleteIfExists, deleteKv } from "hiyocord-shared/provision";
import type { Account, Release, ReleaseBinding, ResourceBinding, Step } from "hiyocord-shared/types";
import { BUILTIN_BINDINGS, RETRY } from "hiyocord-shared/update";

const MAX_NAME = 63;

interface Resource {
  /** @returns bindingに必要な値 */
  create: (account: Account, name: string, binding: ReleaseBinding) => Promise<Record<string, string>>;
  remove: (account: Account, binding: ResourceBinding) => Promise<void>;
}

const accountPath = ({ ACCOUNT_ID }: Account) => `/accounts/${ACCOUNT_ID}`;
const d1Path = (account: Account) => `${accountPath(account)}/d1/database`;
const queuesPath = (account: Account) => `${accountPath(account)}/queues`;
const bucketsPath = (account: Account) => `${accountPath(account)}/r2/buckets`;
export const workflowPath = (account: Account, name = "") => `${accountPath(account)}/workflows/${name}`;

const RESOURCES: Record<string, Resource> = {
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

/**
 * 現在のバージョンにないリソースを作成する
 * @param onCreate 作成するたびに呼び出す。更新に失敗したときに削除するために使う
 */
export async function createResources(
  account: Account,
  worker: string,
  { worker: { bindings } }: Release,
  current: WorkerVersion["bindings"],
  step: Step,
  onCreate: (binding: ResourceBinding) => void,
) {
  const existing = new Set(current.map((it) => it.name));
  // secret_textの値は、デプロイした後にサービスが作る
  const missing = bindings.filter(
    (it) => !existing.has(it.name) && !BUILTIN_BINDINGS.has(it.type) && it.type !== "secret_text",
  );
  for (const binding of missing) {
    const { type, name } = binding;
    if (type === "durable_object_namespace") {
      // 新しいクラスを含むバージョンは0%でデプロイできず、動作を確認してから切り替えられない
      throw new NonRetryableError(`Durable Object(${name})が追加されたため、自動では更新できません`);
    }
    const resource = RESOURCES[type];
    if (!resource) {
      throw new NonRetryableError(`${type}(${name})には対応していません`);
    }
    const resourceName = toResourceName(worker, name);
    const created = await step.do(`create-${name}`, RETRY, async () => ({
      type,
      name,
      ...(await explainForbidden(() => resource.create(account, resourceName, binding))),
    }));
    onCreate(created);
  }
}

export async function deleteResources(account: Account, bindings: ResourceBinding[]) {
  for (const binding of bindings) {
    await RESOURCES[binding.type]?.remove(account, binding);
  }
}

/** WorkerやQueue、R2の名前に使える文字に合わせる */
export function toResourceName(worker: string, binding: string) {
  const name = `${worker}-${binding}`.toLowerCase().replaceAll("_", "-").replace(/-+$/, "");
  if (name.length + 9 > MAX_NAME) {
    throw new NonRetryableError(`リソースの名前が長すぎます: ${name}`);
  }
  return name;
}

/** 対応するリソースが増える前に発行したトークンには、権限がない */
async function explainForbidden<T>(create: () => Promise<T>) {
  try {
    return await create();
  } catch (e) {
    if (e instanceof ApiError && (e.status === 401 || e.status === 403)) {
      throw new NonRetryableError(
        `リソースを作成する権限がありません。installerの「自動更新を復旧する」を実行してください: ${messageOf(e)}`,
      );
    }
    throw e;
  }
}

const MIGRATIONS_TABLE =
  "CREATE TABLE IF NOT EXISTS d1_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL)";

/** D1のテーブルを更新する。適用済みのSQLは、wranglerと同じテーブルに記録する */
export async function migrate(account: Account, databaseId: string, migrations: Migration[]) {
  const query = (sql: string) =>
    api<{ results?: { name: string }[] }[]>(account, "POST", `${d1Path(account)}/${databaseId}/query`, { sql });
  const applied = (await query(`${MIGRATIONS_TABLE}; SELECT name FROM d1_migrations;`)).at(-1)?.results ?? [];
  const names = new Set(applied.map((it) => it.name));
  for (const migration of migrations.filter((it) => !names.has(it.name))) {
    await query(withRecord(migration));
  }
}

/** ファイルの名前は、listMigrationsで検証済み */
function withRecord({ name, sql }: Migration) {
  const separator = /;\s*$/.test(sql) ? "" : ";";
  return `${sql}\n${separator}INSERT INTO d1_migrations (name) VALUES ('${name}');`;
}

/** 切り替えた後に、Workflow、Queueの受信、定期実行を登録する。何度実行しても結果は変わらない */
export async function registerTriggers(
  account: Account,
  worker: string,
  { worker: { bindings, queue_consumers: consumers = [], crons } }: Release,
  deployed: WorkerVersion["bindings"],
) {
  const find = (name: string) => deployed.find((it) => it.name === name);

  for (const { name, class_name, schedules } of bindings.filter((it) => it.type === "workflow")) {
    await api(account, "PUT", workflowPath(account, find(name)?.workflow_name), {
      class_name,
      script_name: worker,
      ...(schedules && { schedules: schedules.map((cron) => ({ cron })) }),
    });
  }

  for (const { binding, dead_letter_queue: deadLetter, settings } of consumers) {
    const queue = find(binding)?.queue_name;
    const id = queue && (await findQueueId(account, queue));
    if (!id) {
      throw new Error(`${binding}のQueueが見つかりません`);
    }
    const path = `${queuesPath(account)}/${id}/consumers`;
    const current = (await api<Consumer[]>(account, "GET", path)).find(
      (it) => it.type === "worker" && (it.script_name ?? it.script) === worker,
    );
    await api(account, current ? "PUT" : "POST", current ? `${path}/${current.consumer_id}` : path, {
      type: "worker",
      script_name: worker,
      ...(deadLetter && { dead_letter_queue: find(deadLetter)?.queue_name }),
      ...(settings && { settings }),
    });
  }

  if (crons) {
    await api(
      account,
      "PUT",
      `${scriptPath(account, worker)}/schedules`,
      crons.map((cron) => ({ cron })),
    );
  }
}

interface Consumer {
  consumer_id: string;
  type: string;
  script_name?: string;
  script?: string;
}

async function findQueueId(account: Account, name: string) {
  const queues = await api<{ queue_id: string; queue_name: string }[]>(
    account,
    "GET",
    `${queuesPath(account)}?name=${encodeURIComponent(name)}`,
  );
  return queues.find((it) => it.queue_name === name)?.queue_id;
}
