/** 利用者のCloudflareアカウントから、nexus、サービス、updater、updater loaderを削除する */
import { api, getActiveVersion, sleep, type WorkerVersion } from "hiyocord-shared/cloudflare";
import { detachAllDomains, listHostnames } from "hiyocord-shared/domains";
import { deleteIfExists, deleteKv, deleteWorker, findWorker } from "hiyocord-shared/provision";
import { bucketsPath, RESOURCES, workflowPath } from "hiyocord-shared/resources";
import { loaderName, serviceTag, updaterName } from "hiyocord-shared/settings";
import type { Account, ResourceBinding } from "hiyocord-shared/types";
import type { UninstallPlan } from "../shared/events.ts";
import {
  deleteTokens,
  fetchPermissionGroups,
  findNexus,
  findTokens,
  LOADER_PERMISSIONS,
  type SetupOptions,
  toPermissionIds,
  UPDATER_PERMISSIONS,
} from "./setup.ts";

/** 無料プランの外部通信の上限(1回のリクエストで50回)から、サービス以外の削除に使う回数と余裕を引いた、サービスに使える回数 */
const SERVICE_REQUESTS = 24;
/** Workerの確認(3回)、独自ドメインの取得、Workerの削除 */
const REQUESTS_PER_SERVICE = 5;
/** R2を空にする処理の、完了を確認する回数と間隔 */
const EMPTY_CHECKS = 3;
const EMPTY_INTERVAL_MS = 5_000;
const REQUESTS_PER_RESOURCE: Record<string, number> = {
  // IDと受信の設定を取得してから削除する
  queue: 4,
  // 空にする処理を始め、完了を確認してから削除する
  r2_bucket: EMPTY_CHECKS + 2,
};

/** 一覧を作るときに、サービスに使える回数。1つにつき、Workerの確認(3回)と独自ドメインの取得に使う */
const PLAN_REQUESTS = 30;
const PLAN_REQUESTS_PER_SERVICE = 4;

/** サービスの動作に使うもので、データを保存しないリソース */
const WORKFLOW = "workflow";

export interface UninstallResult {
  remaining: string[];
  kept: string[];
  failed: string[];
}

/** 何も変更せずに、削除するものを調べる */
export async function planUninstall(options: SetupOptions): Promise<UninstallPlan> {
  const { account, name, signal } = options;
  const { kvId, bindings } = await findNexus(options);
  const workers = [name];
  for (const worker of [updaterName(name), loaderName(name)]) {
    if (await findWorker(account, worker)) {
      workers.push(worker);
    }
  }
  const { found } = await findTokens(options, await fetchTokenPermissions(options));
  const plan: UninstallPlan = {
    workers,
    domains: await listHostnames(account, name),
    kvId,
    tokens: found.map((it) => it.name),
    services: [],
    rest: [],
    excluded: [],
  };

  const connected = findConnected(name, bindings);
  let requests = PLAN_REQUESTS;
  for (const [index, service] of connected.entries()) {
    signal.throwIfAborted();
    if (requests < PLAN_REQUESTS_PER_SERVICE) {
      plan.rest = connected.slice(index);
      break;
    }
    const worker = await findService(options, service);
    if (!worker?.isOwn) {
      requests--;
      if (worker) {
        plan.excluded.push(service);
      }
      continue;
    }
    requests -= PLAN_REQUESTS_PER_SERVICE;
    plan.services.push({
      name: service,
      domains: await listHostnames(account, service),
      workflows: worker.resources.filter((it) => it.type === WORKFLOW).map(describe),
      data: worker.resources.filter((it) => it.type !== WORKFLOW).map(describe),
      hasDurableObjects: worker.hasDurableObjects,
    });
  }
  return plan;
}

/**
 * 途中で失敗しても、もう一度実行すれば続きから削除できるように、サービスの一覧を持つnexusを最後に削除する
 * @param confirmed.services 利用者が内容を確認したサービス。それ以外は削除しない
 * @param confirmed.deletesData サービスのデータも削除する
 */
export async function uninstall(
  options: SetupOptions,
  confirmed: { services: string[]; deletesData: boolean },
): Promise<UninstallResult> {
  const { account, name, log, signal } = options;
  const { kvId, bindings } = await findNexus(options);
  const connected = findConnected(name, bindings);
  const result: UninstallResult = { remaining: [], kept: [], failed: [] };

  // 削除している間に、サービスの追加や更新が行われないようにする
  await deleteUpdater(options);
  log("自動更新を停止し、updaterを削除しました");

  let requests = SERVICE_REQUESTS;
  let hasDeleted = false;
  for (const [index, service] of connected.entries()) {
    signal.throwIfAborted();
    const stop = () => ({ ...result, remaining: connected.slice(index) });
    if (requests < REQUESTS_PER_SERVICE) {
      return stop();
    }
    const worker = await findService(options, service);
    if (!worker?.isOwn) {
      requests--;
      continue;
    }
    const resources = worker.resources.filter((it) => confirmed.deletesData || it.type === WORKFLOW);
    const cost = resources.reduce(
      (total, { type }) => total + (REQUESTS_PER_RESOURCE[type] ?? 1),
      REQUESTS_PER_SERVICE,
    );
    // 1つ目は、上限を超えるおそれがあっても削除する。そうしないと、何度実行しても進まない
    if (!confirmed.services.includes(service) || (hasDeleted && cost > requests)) {
      return stop();
    }
    requests -= cost;
    hasDeleted = true;
    await detachAllDomains(account, service);
    await deleteWorker(account, worker.id);
    for (const resource of worker.resources) {
      const label = `${service}の${describe(resource)}`;
      if (!resources.includes(resource)) {
        result.kept.push(label);
      } else if (!(await succeeds(() => removeResource(account, resource)))) {
        result.failed.push(label);
      }
    }
    log(`${service}を削除しました`);
  }

  signal.throwIfAborted();
  await detachAllDomains(account, name);
  await deleteWorker(account, name);
  if (!(await succeeds(() => deleteKv(account, kvId)))) {
    result.failed.push(`${name}の${describe({ type: "kv_namespace", name: "KV", namespace_id: kvId })}`);
  }
  log("nexusを削除しました");
  return result;
}

/** updater loaderはupdaterを更新するので、先に削除する */
async function deleteUpdater(options: SetupOptions) {
  const { account, name, signal } = options;
  for (const worker of [loaderName(name), updaterName(name)]) {
    signal.throwIfAborted();
    await deleteIfExists(account, workflowPath(account, worker));
    await deleteWorker(account, worker);
  }
  await deleteTokens(options, await fetchTokenPermissions(options));
}

async function fetchTokenPermissions({ account, name }: SetupOptions) {
  const groups = await fetchPermissionGroups(account);
  return new Map([
    [updaterName(name), toPermissionIds(groups, UPDATER_PERMISSIONS)],
    [loaderName(name), toPermissionIds(groups, LOADER_PERMISSIONS)],
  ]);
}

/** nexusに接続しているWorker。削除済みのものや、サービスでないものを含むことがある */
const findConnected = (name: string, bindings: WorkerVersion["bindings"]) =>
  bindings.flatMap(({ type, service }) =>
    type === "service" && service && service !== updaterName(name) ? [service] : [],
  );

/** @returns 削除済みならundefined。hiyocordが作成したサービスでなければ、isOwnがfalse */
async function findService({ account, name }: SetupOptions, service: string) {
  const worker = await findWorker(account, service);
  if (!worker) {
    return undefined;
  }
  if (!worker.tags.includes(serviceTag(name))) {
    return { isOwn: false } as const;
  }
  const { bindings } = await getActiveVersion(account, service);
  return {
    isOwn: true,
    id: worker.id,
    resources: bindings.filter(isResource),
    hasDurableObjects: bindings.some((it) => it.type === "durable_object_namespace"),
  } as const;
}

async function removeResource(account: Account, resource: ResourceBinding) {
  if (resource.type === "r2_bucket") {
    await emptyBucket(account, `${bucketsPath(account)}/${resource.bucket_name}`);
  }
  await RESOURCES[resource.type]?.remove(account, resource);
}

interface BucketJob {
  id: string;
  status: "ENQUEUED" | "RUNNING" | "COMPLETED" | "FAILED" | "CANCELLED";
}

/**
 * R2は空でなければ削除できない。ファイルが多いと完了を待ちきれないが、空にする処理はCloudflareで続く
 * @see https://developers.cloudflare.com/r2/buckets/delete-buckets/#background-delete-job
 */
async function emptyBucket(account: Account, path: string) {
  let job = await api<BucketJob>(account, "POST", `${path}/jobs`, { jobType: "prefixDelete", prefix: "" });
  for (let i = 0; i < EMPTY_CHECKS && (job.status === "ENQUEUED" || job.status === "RUNNING"); i++) {
    await sleep(EMPTY_INTERVAL_MS);
    job = await api<BucketJob>(account, "GET", `${path}/jobs/${job.id}`);
  }
  if (job.status !== "COMPLETED") {
    throw new Error(`R2を空にできませんでした (${job.status})`);
  }
}

const isResource = (binding: WorkerVersion["bindings"][number]): binding is ResourceBinding =>
  Object.hasOwn(RESOURCES, binding.type);

const LABELS: Record<string, string> = {
  kv_namespace: "KV",
  d1: "D1",
  queue: "Queue",
  r2_bucket: "R2",
  workflow: "Workflow",
};

/** Cloudflareの画面で探せるように、名前かIDを含める */
function describe({ type, namespace_id, database_id, queue_name, bucket_name, workflow_name }: ResourceBinding) {
  return `${LABELS[type]}(${namespace_id ?? database_id ?? queue_name ?? bucket_name ?? workflow_name})`;
}

async function succeeds(remove: () => Promise<void>) {
  try {
    await remove();
    return true;
  } catch {
    return false;
  }
}
