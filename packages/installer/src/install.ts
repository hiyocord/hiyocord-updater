/** 利用者のCloudflareに、nexus、updater、updater loaderを配置する */
import { randomBytes, randomInt } from "node:crypto";
import { api, ApiError, findActive, messageOf } from "../../updater/src/cloudflare.ts";
import type { BaseEnv, Source, UpdateResult, WorkerVersion } from "../../updater/src/types.ts";

const NEXUS: Source = { id: "hiyocord-nexus", repository: "hiyocord/hiyocord-nexus" };
const UPDATER: Source = { id: "hiyocord-updater", repository: "hiyocord/hiyocord-updater" };
// 名前はCloudflareが変えることがあるので、候補を順に探す
const INSTALL_PERMISSIONS = [["Workers Admin", "Workers Scripts Write"], ["Workers KV Storage Write"]];
const UPDATE_PERMISSIONS = [["Individual Workers Editor"]];
const PLACEHOLDER = 'export default { fetch: () => new Response("installing", { status: 503 }) };';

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

interface Worker {
  id: string;
  name: string;
  url: string;
}

type Binding = { type: string; name: string } & Record<string, unknown>;

/** @returns nexusのURL */
export async function install(options: Options, secrets: Record<string, string>) {
  const cloudflare = connect(options);
  const { name, log } = options;
  for (const it of [name, `${name}-updater`, `${name}-updater-loader`]) {
    if (await cloudflare.find(it)) throw new Error(`「${it}」というWorkerが既にあります。別の名前にしてください`);
  }
  try {
    const kv = await cloudflare.createKv(name);
    const nexus = await cloudflare.createWorker(name, { subdomain: { enabled: true, previews_enabled: false }, observability: { enabled: true } });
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
  await cloudflare.deleteOldTokens([`${name}-updater`, `${name}-updater-loader`]);
  log("古いトークンを無効にした");
  log(`updaterが動いた: nexus ${await updateNexus(cloudflare, nexus)}`);
  return nexus.url;
}

type Cloudflare = ReturnType<typeof connect>;

async function deployUpdater(cloudflare: Cloudflare, { name, sources, accountId, log }: Options, nexus: Worker, kv: string) {
  const deploy = async (name: string, code: string, token: (worker: Worker) => Promise<string>, workflow: { binding: string; className: string }, vars: Record<string, string>) => {
    const worker = (await cloudflare.find(name)) ?? (await cloudflare.createWorker(name, { subdomain: { enabled: false, previews_enabled: false } }));
    await cloudflare.upload(worker, code, [
      { type: "kv_namespace", name: "KV", namespace_id: kv },
      { type: "workflow", name: workflow.binding, workflow_name: name, class_name: workflow.className },
      ...Object.entries({ ACCOUNT_ID: accountId, ...vars }).map(([key, text]) => ({ type: "plain_text", name: key, text })),
      ...secretBindings({ UPDATE_TOKEN: await token(worker) }),
    ], sources.version);
    await cloudflare.register(name, workflow.className);
  };

  const updater = `${name}-updater`;
  const account = `com.cloudflare.api.account.${accountId}`;
  await deploy(updater, sources.updater, () => cloudflare.issueToken(updater, INSTALL_PERMISSIONS, { [account]: "*" }), { binding: "UPDATE", className: "UpdateWorkflow" }, {
    SELF: updater,
    CAN_INSTALL: "1",
    TARGETS: JSON.stringify([{ name: nexus.name, url: nexus.url, ...NEXUS }]),
  });
  log("updaterを配置した");

  const { id } = (await cloudflare.find(updater))!;
  const loader = `${name}-updater-loader`;
  const only = { [account]: { [`com.cloudflare.edge.worker.script.${id}`]: "*" } };
  await deploy(loader, sources.loader, () => cloudflare.issueToken(loader, UPDATE_PERMISSIONS, only), { binding: "LOAD", className: "LoaderWorkflow" }, {
    TARGET: JSON.stringify({ name: updater, ...UPDATER }),
  });
  log("updater loaderを配置した");
}

/** 定期実行を待たずに更新させる。nexusとupdaterもここでつながる */
async function updateNexus(cloudflare: Cloudflare, { name }: Worker) {
  const result = await cloudflare.run(`${name}-updater`, { target: name });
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
    async find(name: string): Promise<Worker | undefined> {
      try {
        const { id, subdomain } = await call<{ id: string; subdomain: { url: string } }>("GET", `/workers/workers/${name}`);
        return { id, name, url: subdomain.url };
      } catch (e) {
        if (e instanceof ApiError && e.status === 404) return undefined;
        throw e;
      }
    },
    async bindings(name: string) {
      const current = await findActive(env, name);
      return (await call<WorkerVersion>("GET", `/workers/workers/${name}/versions/${current}`)).bindings;
    },
    async createKv(title: string) {
      const { id } = await call<{ id: string }>("POST", "/storage/kv/namespaces", { title });
      created.push(`/storage/kv/namespaces/${id}`);
      return id;
    },
    async createWorker(name: string, settings: object): Promise<Worker> {
      const { id, subdomain } = await call<{ id: string; subdomain: { url: string } }>("POST", "/workers/workers", { name, ...settings });
      created.push(`/workers/workers/${id}`);
      return { id, name, url: subdomain.url };
    },
    upload: ({ id }: Worker, code: string, bindings: Binding[], version?: string) =>
      call("POST", `/workers/workers/${id}/versions?deploy=true`, {
        compatibility_date: "2026-08-20",
        compatibility_flags: ["nodejs_compat", "global_fetch_strictly_public"],
        main_module: "index.js",
        modules: [{ name: "index.js", content_type: "application/javascript+module", content_base64: Buffer.from(code).toString("base64") }],
        bindings,
        ...(version && { annotations: { "workers/tag": version } }),
      }),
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
        const text = await fetch(url, { signal: AbortSignal.timeout(10_000) }).then((res) => res.text(), () => "");
        if (text === "installing") return;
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

const secretBindings = (secrets: Record<string, string>) => Object.entries(secrets).map(([name, text]) => ({ type: "secret_text", name, text }));

/** 秘密鍵は利用者のWorkerにだけ保存し、このアプリには残さない */
async function createKeys() {
  const { publicKey, privateKey } = (await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"])) as CryptoKeyPair;
  const encode = async (format: "spki" | "pkcs8", key: CryptoKey) => Buffer.from((await crypto.subtle.exportKey(format, key)) as ArrayBuffer).toString("base64");
  return {
    NEXUS_PUBLIC_KEY: await encode("spki", publicKey),
    NEXUS_PRIVATE_KEY: await encode("pkcs8", privateKey),
    NEXUS_SIGNATURE_ALGORITHM: "ed25519",
    JWT_SECRET: randomBytes(32).toString("base64"),
  };
}
