/** 利用者のCloudflareに、nexus、updater、updater loaderを配置する */
import { randomBytes, randomInt } from "node:crypto";
import { api, findActive, messageOf } from "hiyocord-shared/cloudflare";
import {
  type Binding, createKeyPair, createKv, createWorker, findWorker, isInstalling, PLACEHOLDER, secretBindings, textBindings, uploadWorker, type Worker,
} from "hiyocord-shared/provision";
import { loaderName, loaderSettings, updaterName, updaterSettings } from "hiyocord-shared/settings";
import type { BaseEnv, UpdateResult, WorkerVersion } from "hiyocord-shared/types";

// 名前はCloudflareが変えることがあるので、候補を順に探す
const INSTALL_PERMISSIONS = [["Workers Admin", "Workers Scripts Write"], ["Workers KV Storage Write"]];
const UPDATE_PERMISSIONS = [["Individual Workers Editor"]];

/** 配置する、ビルド済みのコード */
export interface Sources {
  updater: string;
  loader: string;
  version: string;
}

export interface Options {
  accountId: string;
  /** 利用者がログインして得たトークン */
  token: string;
  /** nexusのWorkerの名前 */
  name: string;
  sources: Sources;
  log: (line: string) => void;
  /** テストで差し替える */
  wait?: (ms: number) => Promise<void>;
}

/** @returns nexusのURL */
export async function install(options: Options, secrets: Record<string, string>) {
  const cloudflare = connect(options);
  const { name, log } = options;
  for (const it of [name, updaterName(name), loaderName(name)]) {
    if (await cloudflare.find(it)) throw new Error(`「${it}」というWorkerが既にあります。別の名前にしてください`);
  }
  try {
    const kv = await cloudflare.createKv(name);
    const nexus = await cloudflare.createWorker(name, true, { observability: { enabled: true } });
    await cloudflare.upload(nexus, PLACEHOLDER, [
      { type: "kv_namespace", name: "KV", namespace_id: kv },
      ...secretBindings({ ...secrets, ...(await createKeys()) }),
    ]);
    log("nexusの設定を用意した");
    await deployUpdater(cloudflare, options, nexus, kv);
    await cloudflare.untilReady(nexus.url);
    log(`nexus ${await updateNexus(cloudflare, nexus)} を配置し、動作を確認した`);
    return nexus.url;
  } catch (e) {
    await cloudflare.rollback();
    throw e;
  }
}

/** 配置済みのnexusの、updaterとトークンを入れ直す。nexusの設定とデータは変えない */
export async function repair(options: Options) {
  const cloudflare = connect(options);
  const { name, log } = options;
  const nexus = await cloudflare.find(name);
  const bindings = nexus && (await cloudflare.bindings(name));
  const kv = bindings?.find((it) => it.type === "kv_namespace" && it.name === "KV")?.namespace_id;
  if (!nexus || !kv || !bindings?.some((it) => it.name === "NEXUS_PUBLIC_KEY")) throw new Error(`「${name}」というnexusが見つかりません`);

  // 途中で失敗したときは、動いているものまで消さないように、そのまま残す。もう一度直せば、余ったトークンも消える
  await deployUpdater(cloudflare, options, nexus, kv);
  await cloudflare.deleteOldTokens([updaterName(name), loaderName(name)]);
  log("古いトークンを無効にした");
  log(`updaterが動いた: nexus ${await updateNexus(cloudflare, nexus)}`);
  return nexus.url;
}

/** ログインのときに、利用者が許可したアカウント */
export async function findAccount(token: string) {
  const accounts = await api<{ id: string }[]>({ ACCOUNT_ID: "", UPDATE_TOKEN: token }, "GET", "/accounts?per_page=2");
  const [account, another] = accounts;
  if (!account) throw new Error("使えるアカウントがありません");
  if (another) throw new Error("どのアカウントに配置するか決められません。もう一度ログインし、許可するアカウントを1つだけ選んでください");
  return account.id;
}

type Cloudflare = ReturnType<typeof connect>;

async function deployUpdater(cloudflare: Cloudflare, { name, sources, accountId, log }: Options, nexus: Worker, kv: string) {
  const deploy = async (name: string, code: string, className: string, issueToken: () => Promise<string>, bindings: Binding[]) => {
    const worker = (await cloudflare.find(name)) ?? (await cloudflare.createWorker(name, false));
    await cloudflare.upload(worker, code, [
      { type: "kv_namespace", name: "KV", namespace_id: kv },
      ...bindings,
      ...secretBindings({ UPDATE_TOKEN: await issueToken() }),
    ], sources.version);
    await cloudflare.register(name, className);
    return worker;
  };
  const account = `com.cloudflare.api.account.${accountId}`;

  const updater = updaterName(name);
  const { id } = await deploy(updater, sources.updater, "UpdateWorkflow", () => cloudflare.issueToken(updater, INSTALL_PERMISSIONS, { [account]: "*" }), [
    { type: "workflow", name: "UPDATE", workflow_name: updater, class_name: "UpdateWorkflow" },
    ...textBindings(updaterSettings(accountId, nexus)),
  ]);
  log("updaterを配置した");

  const loader = loaderName(name);
  const only = { [account]: { [`com.cloudflare.edge.worker.script.${id}`]: "*" } };
  await deploy(loader, sources.loader, "LoaderWorkflow", () => cloudflare.issueToken(loader, UPDATE_PERMISSIONS, only), textBindings(loaderSettings(accountId, name)));
  log("updater loaderを配置した");
}

/** 定期実行を待たずに更新させる。nexusとupdaterもここでつながる */
async function updateNexus(cloudflare: Cloudflare, { name }: Worker) {
  const result = await cloudflare.run(updaterName(name), { target: name });
  if (!result.updated && !result.version) throw new Error(`nexusを配置できませんでした: ${result.reason}`);
  return result.version;
}

/** Cloudflareを操作し、作ったものを覚えておく */
function connect({ accountId, token, log, wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms)) }: Options) {
  const env: BaseEnv = { ACCOUNT_ID: accountId, UPDATE_TOKEN: token };
  const call = <T>(method: string, path: string, body?: object) => api<T>(env, method, `/accounts/${accountId}${path}`, body);
  const created: string[] = [];
  const issued = new Set<string>();

  return {
    find: (name: string) => findWorker(env, name),
    async bindings(name: string) {
      const current = await findActive(env, name);
      return (await call<WorkerVersion>("GET", `/workers/workers/${name}/versions/${current}`)).bindings;
    },
    async createKv(title: string) {
      const id = await createKv(env, title);
      created.push(`/storage/kv/namespaces/${id}`);
      return id;
    },
    async createWorker(name: string, isPublic: boolean, settings?: object) {
      const worker = await createWorker(env, name, isPublic, settings);
      created.push(`/workers/workers/${worker.id}`);
      return worker;
    },
    upload: (worker: Worker, code: string, bindings: Binding[], version?: string) => uploadWorker(env, worker, code, bindings, version),
    /** 1日1回実行する。配布元への集中を避けるため、利用者ごとに時刻をずらす */
    async register(name: string, className: string) {
      await call("PUT", `/workflows/${name}`, { class_name: className, script_name: name, schedules: [{ cron: `${randomInt(60)} ${randomInt(24)} * * *` }] });
      created.push(`/workflows/${name}`);
    },
    async issueToken(name: string, permissions: string[][], resources: object) {
      const groups = await call<{ id: string; name: string }[]>("GET", "/tokens/permission_groups");
      const permission_groups = permissions.map((candidates) => {
        const group = candidates.map((it) => groups.find((group) => group.name === it)).find(Boolean);
        if (!group) throw new Error(`権限「${candidates[0]}」がありません`);
        return { id: group.id };
      });
      const { id, value } = await call<{ id: string; value: string }>("POST", "/tokens", { name, policies: [{ effect: "allow", permission_groups, resources }] });
      created.push(`/tokens/${id}`);
      issued.add(id);
      return value;
    },
    async deleteOldTokens(names: string[]) {
      const tokens = await call<{ id: string; name: string }[]>("GET", "/tokens?per_page=50");
      for (const { id, name } of tokens) if (names.includes(name) && !issued.has(id)) await call("DELETE", `/tokens/${id}`);
    },
    /** 作った直後のWorkerは、応答するまで時間がかかることがある */
    async untilReady(url: string) {
      for (let i = 0; i < 6; i++) {
        if (await isInstalling(url)) return;
        await wait(5_000);
      }
      throw new Error("nexusのURLが応答しません");
    },
    async run(workflow: string, params: object): Promise<UpdateResult> {
      for (let retry = 0; ; retry++) {
        const { id } = await call<{ id: string }>("POST", `/workflows/${workflow}/instances`, { params });
        let error = "時間内に終わりませんでした";
        for (let i = 0; i < 18; i++) {
          await wait(10_000);
          const result = await call<{ status: string; output: UpdateResult; error?: { message: string } }>("GET", `/workflows/${workflow}/instances/${id}?simple=true`);
          if (result.status === "complete") return result.output;
          if (result.status === "errored" || result.status === "terminated") {
            error = result.error?.message ?? result.status;
            break;
          }
        }
        // 作った直後のWorkerは、Workflowsから見つからないことがある
        if (retry >= 3 || !/Worker not found/i.test(error)) throw new Error(error);
      }
    },
    /** 作ったものを、新しい順にすべて消す */
    async rollback() {
      for (const path of created.reverse()) {
        await call("DELETE", path).catch((e: unknown) => log(`消せませんでした。Cloudflareの画面で消してください: ${messageOf(e)} ${path}`));
      }
      if (created.length) log("作りかけのものを片付けた");
    },
  };
}

/** 秘密鍵は利用者のWorkerにだけ保存し、このアプリには残さない */
async function createKeys() {
  const { publicKey, privateKey, algorithm } = await createKeyPair();
  return {
    NEXUS_PUBLIC_KEY: publicKey,
    NEXUS_PRIVATE_KEY: privateKey,
    NEXUS_SIGNATURE_ALGORITHM: algorithm,
    JWT_SECRET: randomBytes(32).toString("base64"),
  };
}
