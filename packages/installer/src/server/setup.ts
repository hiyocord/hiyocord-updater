/** 利用者のCloudflareアカウントに、nexus、updater、updater loaderをデプロイする */
import { randomBytes, randomInt } from "node:crypto";
import {
  api,
  getActiveVersion,
  getDeployedVersions,
  getVersion,
  messageOf,
  sleep,
  type WorkerVersion,
} from "hiyocord-shared/cloudflare";
import { attachDomain } from "hiyocord-shared/domains";
import { downloadFiles, downloadRelease } from "hiyocord-shared/github";
import {
  type Binding,
  createKeyPair,
  createKv,
  createWorker,
  deleteIfExists,
  findWorker,
  isPlaceholderReady,
  kvBindings,
  PLACEHOLDER,
  secretBindings,
  textBindings,
  uploadWorker,
  type Worker,
} from "hiyocord-shared/provision";
import {
  loaderName,
  loaderSettings,
  UPDATER,
  updaterName,
  updaterSettings,
  updaterTag,
} from "hiyocord-shared/settings";
import type { Account, PublicTarget, Target, UpdateParams, UpdateResult } from "hiyocord-shared/types";

// 無料プランの外部通信の上限(1回のリクエストで50回)に、失敗時のクリーンアップを含めて収める
const READY_CHECKS = 4;
const READY_INTERVAL_MS = 8_000;
const WORKFLOW_CHECKS = 6;
const WORKFLOW_INTERVAL_MS = 30_000;
const TOKENS_PER_PAGE = 50;

/** トークンに必要な権限。名前はCloudflareが変えることがあるので、それぞれ候補を順に探す */
export const UPDATER_PERMISSIONS = [
  ["Workers Admin", "Workers Scripts Write"],
  ["Workers KV Storage Write"],
  ["D1 Write"],
  ["Workers R2 Storage Write"],
];
export const LOADER_PERMISSIONS = [["Individual Workers Editor"]];

export interface SetupOptions {
  /** ログインした利用者のアカウント */
  account: Account;
  /** nexusのWorkerの名前 */
  name: string;
  log: (message: string) => void;
  /** 利用者が画面を閉じたら中断する */
  signal: AbortSignal;
}

interface Nexus {
  name: string;
  url: string;
  kvId: string;
}

export interface SetupResult {
  nexusUrl: string;
  warning?: string;
  /** 独自ドメインを割り当てた場合の、すぐに使えるworkers.devのURL */
  fallbackUrl?: string;
  /** 独自ドメインを割り当てられなかった理由 */
  domainError?: string;
}

interface Token {
  id: string;
  name: string;
  policies?: { permission_groups?: { id: string }[] }[];
}

/** ログイン時に利用者が許可したアカウント */
export async function findAccountId(token: string) {
  const [account, another] = await api<{ id: string }[]>(
    { ACCOUNT_ID: "", UPDATE_TOKEN: token },
    "GET",
    "/accounts?per_page=2",
  );
  if (!account) {
    throw new Error("利用できるアカウントがありません");
  }
  if (another) {
    throw new Error("デプロイ先のアカウントを特定できません。もう一度ログインして、アカウントを1つだけ選んでください");
  }
  return account.id;
}

/** @param domain nexusに割り当てる独自ドメイン */
export async function install(
  options: SetupOptions,
  secrets: Record<string, string>,
  domain?: string,
): Promise<SetupResult> {
  const { account, name, log } = options;
  for (const workerName of [name, updaterName(name), loaderName(name)]) {
    if (await findWorker(account, workerName)) {
      throw new Error(`「${workerName}」というWorkerが既にあります。別の名前にしてください`);
    }
  }

  const setup = new Setup(options);
  let result: SetupResult;
  try {
    const nexus = await setup.createNexus(secrets);
    log("nexusの設定を作成しました");
    await setup.deployUpdater(nexus);
    await setup.waitUntilReady(nexus.url);
    const { version, warning } = await setup.updateNexus();
    log(`nexus ${version} をデプロイし、動作を確認しました`);
    result = { nexusUrl: nexus.url, warning };
  } catch (e) {
    await setup.rollback();
    throw e;
  }
  return domain ? assignDomain(options, domain, result) : result;
}

/**
 * 証明書の発行を待たずに動作を確認できるように、デプロイが終わってから割り当てる。updaterは、次の実行から独自ドメインを使う。
 * 失敗しても、後からCloudflareの画面で割り当てられるため、デプロイは取り消さない
 */
async function assignDomain(
  { account, name, log }: SetupOptions,
  domain: string,
  result: SetupResult,
): Promise<SetupResult> {
  try {
    await attachDomain(account, name, domain);
  } catch (e) {
    return { ...result, domainError: messageOf(e) };
  }
  log(`独自ドメイン ${domain} を割り当てました`);
  return { ...result, nexusUrl: `https://${domain}`, fallbackUrl: result.nexusUrl };
}

/** デプロイ済みのnexusに、updaterとupdater loaderを再デプロイする。失敗した場合は再実行できる */
export async function repair(options: SetupOptions): Promise<SetupResult> {
  const setup = new Setup(options);
  const nexus = await findNexus(options);
  await setup.deployUpdater(nexus);
  await setup.deleteOldTokens();
  const { version, warning } = await setup.updateNexus();
  options.log(`updaterの動作を確認しました(nexus ${version})`);
  return { nexusUrl: nexus.url, warning };
}

/** nexusと、あればupdaterとupdater loaderが、hiyocordのWorkerであることを確認する */
export async function findNexus({ account, name }: SetupOptions) {
  const worker = await findWorker(account, name);
  const bindings = worker ? (await getActiveVersion(account, name)).bindings : [];
  const kvId = bindings.find((it) => it.name === "KV")?.namespace_id;
  const hasKey = bindings.some((it) => it.name === "NEXUS_PUBLIC_KEY");
  if (!worker || !kvId || !hasKey) {
    throw new Error(`「${name}」というnexusが見つかりません`);
  }
  // nexusの独自ドメインは、現在のupdaterの設定からしか取得できない
  const updated = await findOwnTarget<PublicTarget>(account, updaterName(name), "NEXUS", name);
  await findOwnTarget(account, loaderName(name), "UPDATER", name);
  return { name, kvId, url: updated?.url ?? worker.url, bindings };
}

/**
 * 再デプロイするWorkerから、更新対象の設定を読み取る。同名の無関係なWorkerの場合はエラーにする
 * @param setting 更新対象を保持する設定の名前
 * @returns Workerか設定がなければundefined
 */
async function findOwnTarget<T extends Target>(account: Account, name: string, setting: string, nexusName: string) {
  const worker = await findWorker(account, name);
  if (!worker) {
    return undefined;
  }
  // 前回のデプロイが途中で失敗していると、コードがアップロードされていない
  const [deployed] = await getDeployedVersions(account, name);
  const version = deployed && (await getVersion(account, name, deployed.version_id));
  const target = readTarget<T>(version, setting);
  const expected = setting === "NEXUS" ? nexusName : updaterName(nexusName);
  // 手動でデプロイしたWorkerにはタグがないので、設定で判別する
  if (!worker.tags.includes(updaterTag(nexusName)) && target?.name !== expected) {
    throw new Error(`「${name}」は、hiyocordのWorkerではありません。名前を変更するか削除してから、再実行してください`);
  }
  return target;
}

function readTarget<T extends Target>(version: WorkerVersion | undefined, setting: string): T | undefined {
  const text = version?.bindings.find((it) => it.name === setting)?.text;
  try {
    return text ? JSON.parse(text) : undefined;
  } catch {
    return undefined;
  }
}

interface PermissionGroup {
  id: string;
  name: string;
}

const tokensPath = (account: Account) => `/accounts/${account.ACCOUNT_ID}/tokens`;

export const fetchPermissionGroups = (account: Account) =>
  api<PermissionGroup[]>(account, "GET", `${tokensPath(account)}/permission_groups`);

/** installerが付与し得る権限のID */
export function toPermissionIds(groups: PermissionGroup[], permissions: string[][]) {
  const names = permissions.flat();
  return new Set(groups.filter((it) => names.includes(it.name)).map((it) => it.id));
}

/**
 * 名前と権限が、installerの発行するものと一致するトークンを探す
 * @param permissionIds トークンの名前ごとの、installerが付与し得る権限のID
 * @returns hasUnknownは、名前だけが一致するトークンがあるか
 */
export async function findTokens({ account, signal }: SetupOptions, permissionIds: Map<string, Set<string>>) {
  const found: Token[] = [];
  let hasUnknown = false;
  for (let page = 1; ; page++) {
    signal.throwIfAborted();
    const path = `${tokensPath(account)}?per_page=${TOKENS_PER_PAGE}&page=${page}`;
    const tokens = await api<Token[]>(account, "GET", path);
    for (const token of tokens) {
      const ids = permissionIds.get(token.name);
      if (!ids) {
        continue;
      }
      const groups = token.policies?.flatMap((it) => it.permission_groups ?? []) ?? [];
      if (groups.length > 0 && groups.every((it) => ids.has(it.id))) {
        found.push(token);
      } else {
        hasUnknown = true;
      }
    }
    if (tokens.length < TOKENS_PER_PAGE) {
      return { found, hasUnknown };
    }
  }
}

/** @param kept 削除しないトークンのID */
export async function deleteTokens(
  options: SetupOptions,
  permissionIds: Map<string, Set<string>>,
  kept = new Set<string>(),
) {
  const { account, name, log, signal } = options;
  const { found, hasUnknown } = await findTokens(options, permissionIds);
  for (const { id } of found.filter((it) => !kept.has(it.id))) {
    signal.throwIfAborted();
    await api(account, "DELETE", `${tokensPath(account)}/${id}`);
  }
  if (hasUnknown) {
    log(
      `名前が「${updaterName(name)}」で始まる、権限の異なるトークンは削除していません。不要な場合はCloudflareの画面で削除してください`,
    );
  }
}

class Setup {
  /** 作成したリソースのパス */
  private readonly created: string[] = [];
  private readonly tokenIds = new Set<string>();
  /** トークン名ごとの、installerが付与し得る権限のID */
  private readonly permissionIds = new Map<string, Set<string>>();

  private readonly options: SetupOptions;

  constructor(options: SetupOptions) {
    this.options = options;
  }

  async createNexus(secrets: Record<string, string>): Promise<Nexus> {
    const { account, name } = this.options;
    const kvId = await createKv(account, name);
    this.created.push(`/storage/kv/namespaces/${kvId}`);
    const worker = await this.createWorker(name, true);
    const keys = await createKeyPair();
    await uploadWorker(account, worker.id, {
      code: PLACEHOLDER,
      bindings: [
        ...kvBindings({ KV: kvId }),
        ...secretBindings({
          ...secrets,
          NEXUS_PUBLIC_KEY: keys.publicKey,
          NEXUS_PRIVATE_KEY: keys.privateKey,
          NEXUS_SIGNATURE_ALGORITHM: keys.algorithm,
          JWT_SECRET: randomBytes(32).toString("base64"),
        }),
      ],
    });
    return { name, kvId, url: worker.url };
  }

  /** 配布中のupdaterとupdater loaderをデプロイする */
  async deployUpdater(nexus: Nexus) {
    const { account, name, log } = this.options;
    const release = await downloadRelease(UPDATER);
    const files = await downloadFiles(UPDATER, release);
    const readCode = (path: string) => {
      const file = files.get(path);
      if (!file) {
        throw new Error(`updaterの成果物に${path}がありません`);
      }
      return new TextDecoder().decode(file);
    };
    const accountResource = `com.cloudflare.api.account.${account.ACCOUNT_ID}`;

    const updater = await this.deployWorkflow({
      name: updaterName(name),
      className: "UpdateWorkflow",
      code: readCode("worker/index.js"),
      version: release.version,
      permissions: UPDATER_PERMISSIONS,
      resources: { [accountResource]: "*" },
      bindings: [
        ...kvBindings({ KV: nexus.kvId }),
        ...textBindings(updaterSettings(account.ACCOUNT_ID, nexus)),
        { type: "workflow", name: "UPDATE", workflow_name: updaterName(name), class_name: "UpdateWorkflow" },
        { type: "durable_object_namespace", name: "LOCK", class_name: "NexusLock" },
      ],
      exports: release.worker.exports,
    });
    log(`updater ${release.version} をデプロイしました`);

    await this.deployWorkflow({
      name: loaderName(name),
      className: "LoaderWorkflow",
      code: readCode("loader/index.js"),
      version: release.version,
      permissions: LOADER_PERMISSIONS,
      resources: { [accountResource]: { [`com.cloudflare.edge.worker.script.${updater.id}`]: "*" } },
      bindings: [...kvBindings({ KV: nexus.kvId }), ...textBindings(loaderSettings(account.ACCOUNT_ID, name))],
    });
    log("updater loaderをデプロイしました");
  }

  async waitUntilReady(url: string) {
    for (let i = 0; i < READY_CHECKS; i++) {
      if (await isPlaceholderReady(url)) {
        return;
      }
      await this.wait(READY_INTERVAL_MS);
    }
    throw new Error("nexusのURLが応答しません");
  }

  /** 定期実行を待たずに、updaterでnexusを更新する */
  async updateNexus() {
    const workflow = updaterName(this.options.name);
    const params: UpdateParams = { type: "nexus" };
    let instance = await this.startWorkflow(workflow, params);
    for (let i = 0; i < WORKFLOW_CHECKS; i++) {
      await this.wait(WORKFLOW_INTERVAL_MS);
      const { status, output, error } = await this.call<WorkflowInstanceStatus>(
        "GET",
        `/workflows/${workflow}/instances/${instance}?simple=true`,
      );
      if (status === "complete") {
        if (!output.version) {
          throw new Error(output.updated ? "バージョンを取得できません" : output.reason);
        }
        return { version: output.version, warning: output.warning };
      }
      if (status === "errored" || status === "terminated") {
        // 作成直後のWorkerは、Workflowsから見つからないことがある
        if (!/Worker not found/i.test(error?.message ?? "")) {
          throw new Error(error?.message ?? status);
        }
        instance = await this.startWorkflow(workflow, params);
      }
    }
    throw new Error("nexusのデプロイがタイムアウトしました");
  }

  async deleteOldTokens() {
    await deleteTokens(this.options, this.permissionIds, this.tokenIds);
    this.options.log("古いトークンを削除しました");
  }

  /** 作成したリソースを、新しい順にすべて削除する */
  async rollback() {
    const { account, log } = this.options;
    let isClean = true;
    for (const path of this.created.reverse()) {
      try {
        // 中断後も実行できるように、callを使わない
        await deleteIfExists(account, `/accounts/${account.ACCOUNT_ID}${path}`);
      } catch (e) {
        isClean = false;
        log(`削除できませんでした。Cloudflareの画面で削除してください: ${path} (${messageOf(e)})`);
      }
    }
    if (isClean) {
      log("作成したリソースを削除しました");
    }
  }

  private async deployWorkflow(options: WorkflowOptions) {
    const { account } = this.options;
    const { name, className, code, version, bindings, exports } = options;
    const worker = (await findWorker(account, name)) ?? (await this.createWorker(name, false));
    const token = await this.issueToken(options);
    await uploadWorker(account, worker.id, {
      code,
      version,
      exports,
      bindings: [...bindings, ...secretBindings({ UPDATE_TOKEN: token })],
    });
    await this.call("PUT", `/workflows/${name}`, {
      class_name: className,
      script_name: name,
      // 配布元への集中を避けるため、利用者ごとに時刻をずらす
      schedules: [{ cron: `${randomInt(60)} ${randomInt(24)} * * *` }],
    });
    this.created.push(`/workflows/${name}`);
    return worker;
  }

  private async createWorker(name: string, isPublic: boolean): Promise<Worker> {
    this.options.signal.throwIfAborted();
    const { account, name: nexusName } = this.options;
    const tags = name === nexusName ? [] : [updaterTag(nexusName)];
    const worker = await createWorker(account, name, { isPublic, tags });
    this.created.push(`/workers/workers/${worker.id}?force=true`);
    return worker;
  }

  private async issueToken({ name, permissions, resources }: WorkflowOptions) {
    this.options.signal.throwIfAborted();
    const groups = await fetchPermissionGroups(this.options.account);
    this.permissionIds.set(name, toPermissionIds(groups, permissions));
    const permissionGroups = permissions.map((candidates) => {
      const group = candidates.map((candidate) => groups.find((it) => it.name === candidate)).find(Boolean);
      if (!group) {
        throw new Error(`権限「${candidates[0]}」がありません`);
      }
      return { id: group.id };
    });
    const token = await this.call<{ id: string; value: string }>("POST", "/tokens", {
      name,
      policies: [{ effect: "allow", permission_groups: permissionGroups, resources }],
    });
    this.created.push(`/tokens/${token.id}`);
    this.tokenIds.add(token.id);
    return token.value;
  }

  private async startWorkflow(name: string, params: UpdateParams) {
    const { id } = await this.call<{ id: string }>("POST", `/workflows/${name}/instances`, { params });
    return id;
  }

  private call<T>(method: string, path: string, body?: object) {
    const { account, signal } = this.options;
    signal.throwIfAborted();
    return api<T>(account, method, `/accounts/${account.ACCOUNT_ID}${path}`, body);
  }

  /** 画面を閉じた後に使える時間は短いため、中断されたらすぐに待機を終了する */
  private async wait(ms: number) {
    const { signal } = this.options;
    signal.throwIfAborted();
    await new Promise<void>((resolve, reject) => {
      const abort = () => reject(signal.reason);
      signal.addEventListener("abort", abort, { once: true });
      sleep(ms).then(() => {
        signal.removeEventListener("abort", abort);
        resolve();
      });
    });
  }
}

interface WorkflowOptions {
  name: string;
  className: string;
  code: string;
  version: string;
  bindings: Binding[];
  exports?: Record<string, unknown>;
  permissions: string[][];
  resources: object;
}

interface WorkflowInstanceStatus {
  status: string;
  output: UpdateResult;
  error?: { message: string } | null;
}
