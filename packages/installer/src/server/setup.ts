/** 利用者のCloudflareに、nexus、updater、updater loaderを配置する */
import { randomBytes, randomInt } from "node:crypto";
import { api, getActiveVersion, messageOf, sleep } from "hiyocord-shared/cloudflare";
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
import { loaderName, loaderSettings, UPDATER, updaterName, updaterSettings } from "hiyocord-shared/settings";
import type { Account, PublicTarget, UpdateParams, UpdateResult } from "hiyocord-shared/types";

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

/** @returns nexusのURL */
export async function install(options: SetupOptions, secrets: Record<string, string>) {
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
    const version = await setup.updateNexus();
    log(`nexus ${version} を配置し、動作を確認しました`);
    return nexus.url;
  } catch (e) {
    await setup.rollback();
    throw e;
  }
}

/** 配置済みのnexusに、updaterとupdater loaderを入れ直す。失敗しても、もう一度実行すれば直せる */
export async function repair(options: SetupOptions) {
  const setup = new Setup(options);
  const nexus = await findNexus(options);
  await setup.deployUpdater(nexus);
  await setup.deleteOldTokens();
  options.log("古いトークンを無効にしました");
  const version = await setup.updateNexus();
  options.log(`updaterが動きました(nexus ${version})`);
  return nexus.url;
}

async function findNexus({ account, name }: SetupOptions): Promise<Nexus> {
  const worker = await findWorker(account, name);
  const bindings = worker ? (await getActiveVersion(account, name)).bindings : [];
  const kvId = bindings.find((it) => it.name === "KV")?.namespace_id;
  const hasKey = bindings.some((it) => it.name === "NEXUS_PUBLIC_KEY");
  if (!worker || !kvId || !hasKey) {
    throw new Error(`「${name}」というnexusが見つかりません`);
  }
  return { name, kvId, url: (await findConfiguredUrl(account, name)) ?? worker.url };
}

/** 独自ドメインを使うnexusのURLは、今のupdaterの設定にしか残っていない */
async function findConfiguredUrl(account: Account, name: string) {
  const updater = updaterName(name);
  if (!(await findWorker(account, updater))) {
    return undefined;
  }
  const { bindings } = await getActiveVersion(account, updater);
  const nexus = bindings.find((it) => it.name === "NEXUS")?.text;
  return nexus ? (JSON.parse(nexus) as PublicTarget).url : undefined;
}

class Setup {
  /** 作ったもののパス */
  private readonly created: string[] = [];
  private readonly tokenIds = new Set<string>();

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

  /** 配布中のupdaterとupdater loaderを配置する */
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
      ],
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
        return output.version;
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

  async deleteOldTokens() {
    const { name } = this.options;
    const names = [updaterName(name), loaderName(name)];
    const old: string[] = [];
    for (let page = 1; ; page++) {
      const tokens = await this.call<{ id: string; name: string }[]>(
        "GET",
        `/tokens?per_page=${TOKENS_PER_PAGE}&page=${page}`,
      );
      old.push(...tokens.filter((it) => names.includes(it.name) && !this.tokenIds.has(it.id)).map((it) => it.id));
      if (tokens.length < TOKENS_PER_PAGE) {
        break;
      }
    }
    for (const id of old) {
      await this.call("DELETE", `/tokens/${id}`);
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
      log("作りかけのものを片付けました");
    }
  }

  private async deployWorkflow(options: WorkflowOptions) {
    const { account } = this.options;
    const { name, className, code, version, bindings } = options;
    const worker = (await findWorker(account, name)) ?? (await this.createWorker(name, false));
    const token = await this.issueToken(options);
    await uploadWorker(account, worker.id, {
      code,
      version,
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
    const worker = await createWorker(this.options.account, name, { isPublic });
    this.created.push(`/workers/workers/${worker.id}?force=true`);
    return worker;
  }

  /** 名前が同じトークンは、直すときに古いものとして消す */
  private async issueToken({ name, permissions, resources }: WorkflowOptions) {
    const groups = await this.call<{ id: string; name: string }[]>("GET", "/tokens/permission_groups");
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
  permissions: string[][];
  resources: object;
}

interface WorkflowInstanceStatus {
  status: string;
  output: UpdateResult;
  error?: { message: string } | null;
}
