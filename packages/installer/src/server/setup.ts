/** 利用者のCloudflareに、nexus、updater、updater loaderをデプロイする */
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

// 無料プランの外部通信の上限(1回のリクエストで50回)に、失敗したときの後片付けまで収める
const READY_CHECKS = 4;
const READY_INTERVAL_MS = 8_000;
const WORKFLOW_CHECKS = 6;
const WORKFLOW_INTERVAL_MS = 30_000;
const TOKENS_PER_PAGE = 50;

/** トークンに必要な権限。名前はCloudflareが変えることがあるので、それぞれ候補を順に探す */
const UPDATER_PERMISSIONS = [["Workers Admin", "Workers Scripts Write"], ["Workers KV Storage Write"]];
const LOADER_PERMISSIONS = [["Individual Workers Editor"]];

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
}

interface Token {
  id: string;
  name: string;
  policies?: { permission_groups?: { id: string }[] }[];
}

/** ログインのときに、利用者が許可したアカウント */
export async function findAccountId(token: string) {
  const [account, another] = await api<{ id: string }[]>(
    { ACCOUNT_ID: "", UPDATE_TOKEN: token },
    "GET",
    "/accounts?per_page=2",
  );
  if (!account) {
    throw new Error("使えるアカウントがありません");
  }
  if (another) {
    throw new Error("配置するアカウントを決められません。もう一度ログインし、アカウントを1つだけ選んでください");
  }
  return account.id;
}

export async function install(options: SetupOptions, secrets: Record<string, string>): Promise<SetupResult> {
  const { account, name, log } = options;
  for (const workerName of [name, updaterName(name), loaderName(name)]) {
    if (await findWorker(account, workerName)) {
      throw new Error(`「${workerName}」というWorkerが既にあります。別の名前にしてください`);
    }
  }

  const setup = new Setup(options);
  try {
    const nexus = await setup.createNexus(secrets);
    log("nexusの設定を用意しました");
    await setup.deployUpdater(nexus);
    await setup.waitUntilReady(nexus.url);
    const { version, warning } = await setup.updateNexus();
    log(`nexus ${version} を配置し、動作を確認しました`);
    return { nexusUrl: nexus.url, warning };
  } catch (e) {
    await setup.rollback();
    throw e;
  }
}

/** デプロイ済みのnexusに、updaterとupdater loaderをデプロイし直す。失敗しても、もう一度実行すれば直せる */
export async function repair(options: SetupOptions): Promise<SetupResult> {
  const setup = new Setup(options);
  const nexus = await findNexus(options);
  await setup.deployUpdater(nexus);
  await setup.deleteOldTokens();
  const { version, warning } = await setup.updateNexus();
  options.log(`updaterが動きました(nexus ${version})`);
  return { nexusUrl: nexus.url, warning };
}

async function findNexus({ account, name }: SetupOptions): Promise<Nexus> {
  const worker = await findWorker(account, name);
  const bindings = worker ? (await getActiveVersion(account, name)).bindings : [];
  const kvId = bindings.find((it) => it.name === "KV")?.namespace_id;
  const hasKey = bindings.some((it) => it.name === "NEXUS_PUBLIC_KEY");
  if (!worker || !kvId || !hasKey) {
    throw new Error(`「${name}」というnexusが見つかりません`);
  }
  // 独自ドメインを使うnexusのURLは、今のupdaterの設定にしか残っていない
  const updated = await findOwnTarget<PublicTarget>(account, updaterName(name), "NEXUS", name);
  await findOwnTarget(account, loaderName(name), "UPDATER", name);
  return { name, kvId, url: updated?.url ?? worker.url };
}

/**
 * デプロイし直すWorkerの、更新する対象の設定を読む。同じ名前の、関係のないWorkerなら失敗する
 * @param setting 更新する対象を書いた設定の名前
 * @returns Workerか設定がなければundefined
 */
async function findOwnTarget<T extends Target>(account: Account, name: string, setting: string, nexusName: string) {
  const worker = await findWorker(account, name);
  if (!worker) {
    return undefined;
  }
  // 前回のデプロイが途中で失敗していると、まだコードがない
  const [deployed] = await getDeployedVersions(account, name);
  const version = deployed && (await getVersion(account, name, deployed.version_id));
  const target = readTarget<T>(version, setting);
  const expected = setting === "NEXUS" ? nexusName : updaterName(nexusName);
  // 手動でデプロイしたWorkerにはタグがないので、設定で見分ける
  if (!worker.tags.includes(updaterTag(nexusName)) && target?.name !== expected) {
    throw new Error(`「${name}」は、hiyocordのものではないWorkerです。名前を変えるか削除してから、やり直してください`);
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

class Setup {
  /** 作ったもののパス */
  private readonly created: string[] = [];
  private readonly tokenIds = new Set<string>();
  /** トークンの名前ごとの、installerが付けることのある権限のID */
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
    log(`updater ${release.version} を配置しました`);

    await this.deployWorkflow({
      name: loaderName(name),
      className: "LoaderWorkflow",
      code: readCode("loader/index.js"),
      version: release.version,
      permissions: LOADER_PERMISSIONS,
      resources: { [accountResource]: { [`com.cloudflare.edge.worker.script.${updater.id}`]: "*" } },
      bindings: [...kvBindings({ KV: nexus.kvId }), ...textBindings(loaderSettings(account.ACCOUNT_ID, name))],
    });
    log("updater loaderを配置しました");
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

  /** 定期実行を待たずに、updaterにnexusを更新させる */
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
          throw new Error(output.updated ? "版が分かりません" : output.reason);
        }
        return { version: output.version, warning: output.warning };
      }
      if (status === "errored" || status === "terminated") {
        // 作った直後のWorkerは、Workflowsから見つからないことがある
        if (!/Worker not found/i.test(error?.message ?? "")) {
          throw new Error(error?.message ?? status);
        }
        instance = await this.startWorkflow(workflow, params);
      }
    }
    throw new Error("nexusの配置が時間内に終わりませんでした");
  }

  /** 名前と権限が、installerの作るものと同じトークンだけを消す */
  async deleteOldTokens() {
    const old: string[] = [];
    let hasUnknown = false;
    for (let page = 1; ; page++) {
      const tokens = await this.call<Token[]>("GET", `/tokens?per_page=${TOKENS_PER_PAGE}&page=${page}`);
      for (const token of tokens) {
        const permissionIds = this.permissionIds.get(token.name);
        if (!permissionIds || this.tokenIds.has(token.id)) {
          continue;
        }
        const groups = token.policies?.flatMap((it) => it.permission_groups ?? []) ?? [];
        if (groups.length > 0 && groups.every((it) => permissionIds.has(it.id))) {
          old.push(token.id);
        } else {
          hasUnknown = true;
        }
      }
      if (tokens.length < TOKENS_PER_PAGE) {
        break;
      }
    }
    for (const id of old) {
      await this.call("DELETE", `/tokens/${id}`);
    }
    const { log, name } = this.options;
    log("古いトークンを無効にしました");
    if (hasUnknown) {
      log(
        `名前が「${updaterName(name)}」で始まる、権限の違うトークンは残しました。不要ならCloudflareの画面で消してください`,
      );
    }
  }

  /** 作ったものを、新しい順にすべて消す */
  async rollback() {
    const { account, log } = this.options;
    let isClean = true;
    for (const path of this.created.reverse()) {
      try {
        // 中断した後でも実行できるように、callを使わない
        await deleteIfExists(account, `/accounts/${account.ACCOUNT_ID}${path}`);
      } catch (e) {
        isClean = false;
        log(`消せませんでした。Cloudflareの画面で消してください: ${path} (${messageOf(e)})`);
      }
    }
    if (isClean) {
      log("作成途中のものを削除しました");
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
    const groups = await this.call<{ id: string; name: string }[]>("GET", "/tokens/permission_groups");
    const candidateNames = permissions.flat();
    this.permissionIds.set(name, new Set(groups.filter((it) => candidateNames.includes(it.name)).map((it) => it.id)));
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

  /** 画面を閉じた後に使える時間は短いので、中断されたらすぐに待つのをやめる */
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
