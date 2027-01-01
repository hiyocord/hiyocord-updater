/** managerの画面から、nexusとupdaterを利用者のCloudflareに配置する */
import { randomBytes, randomInt } from "node:crypto";
import type { Deployments, Source, WorkerVersion } from "../src/types.ts";
import { NEXUS_RELEASE } from "./releases.ts";
import { createTools, type Tools } from "./tools.ts";
import type { Created, CreatedWorker, ToolOptions } from "./types.ts";

/** managerが配置したWorkerの目印。ほかの方法で配置されたWorkerを変更しないために使う */
const TAG = "hiyocord-manager";
const PLACEHOLDER = 'export default { fetch: () => new Response("installing", { status: 503 }) };';

interface FoundWorker {
  id: string;
  tags?: string[];
  subdomain: { url: string };
}

export interface RepairOptions extends ToolOptions {
  /** nexusのWorkerの名前 */
  name: string;
  release?: Source;
}

export interface InstallOptions extends RepairOptions {
  /** 利用者が入力したDiscordの値 */
  secrets: Record<string, string>;
}

/**
 * 仮のnexusとupdaterを置き、nexusの本体はupdaterに取り込ませる。
 * 途中で失敗したときは、作ったものをcreatedで返す
 */
export async function install(options: InstallOptions) {
  const { client, oauth, log, name, secrets } = options;
  const tools = createTools(options);
  const { account, call, report } = tools;
  const created: Created = { workers: [] };
  let url: string | undefined;

  const passed = await tools.guard(async () => {
    for (const it of [name, `${name}-updater`]) {
      const found = await client.api<FoundWorker>(oauth, "GET", `${account}/workers/workers/${it}`);
      if (found.ok) throw new Error(`「${it}」というWorkerが既にあります。別の名前にするか、「直す」を使ってください`);
      if (found.status !== 404) throw new Error(`同じ名前のWorkerがあるか確認できません (${found.status} ${found.errors})`);
    }

    const kv = (await call<{ id: string }>("KVの作成", "POST", `${account}/storage/kv/namespaces`, { title: name })).id;
    created.kv = kv;
    const nexus = await tools.createWorker(name, true, { tags: [TAG], observability: { enabled: true } });
    created.workers.push({ id: nexus.id, name });
    const nexusUrl = nexus.url;
    if (!nexusUrl) throw new Error("nexusのURLを取得できません。workers.devのサブドメインが未設定の可能性があります");
    const keys = await generateKeys();
    const uploaded = await tools.upload(nexus, PLACEHOLDER, [
      { type: "kv_namespace", name: "KV", namespace_id: kv },
      ...Object.entries({ ...secrets, ...keys }).map(([key, text]) => ({ type: "secret_text", name: key, text })),
    ]);
    if (!uploaded.ok) throw new Error(`nexusの配置に失敗しました (${uploaded.status} ${uploaded.errors})`);
    report(true, "KVとnexusの設定を用意した");

    const updater = await tools.createWorker(`${name}-updater`, false, { tags: [TAG] });
    created.workers.push({ id: updater.id, name: updater.name });
    await deployUpdater(tools, options, { nexus, updater, kv, onToken: (id) => void (created.tokenId = id) });
    created.workflow = updater.name;
    report(true, "updaterを配置した");

    const ready = await tools.until(15, async () => (await (await client.request(nexusUrl)).text()) === "installing");
    if (!ready) throw new Error("nexusのURLが応答しません");
    const updated = await tools.runUpdater(updater, nexus);
    if (!updated.ok || !updated.updated) throw new Error(`nexusを取り込めませんでした: ${updated.ok ? updated.reason : updated.error}`);
    report(true, "nexusを取り込み、動作を確認した", updated.version);
    url = nexusUrl;
  });
  return { passed, url, created: passed ? { workers: [] } satisfies Created : created, oauth };
}

/** updaterとトークンを作り直す。nexusの設定とデータは変更しない */
export async function repair(options: RepairOptions) {
  const { client, oauth, name } = options;
  const tools = createTools(options);
  const { account, call, report } = tools;
  const created: Created = { workers: [] };
  let url: string | undefined;

  const passed = await tools.guard(async () => {
    const find = async (it: string): Promise<CreatedWorker | undefined> => {
      const found = await client.api<FoundWorker>(oauth, "GET", `${account}/workers/workers/${it}`);
      if (!found.ok && found.status !== 404) throw new Error(`「${it}」を確認できません (${found.status} ${found.errors})`);
      if (found.ok && !found.result.tags?.includes(TAG)) throw new Error(`「${it}」はmanagerで配置したものではないので、変更しません`);
      return found.ok ? { id: found.result.id, name: it, url: found.result.subdomain.url } : undefined;
    };
    const nexus = await find(name);
    if (!nexus) throw new Error(`「${name}」というWorkerが見つかりません`);

    const { deployments } = await call<Deployments>("配置の取得", "GET", `${account}/workers/scripts/${name}/deployments`);
    const current = deployments[0]?.versions.find((it) => it.percentage === 100)?.version_id;
    const { bindings } = await call<WorkerVersion>("設定の取得", "GET", `${account}/workers/workers/${nexus.id}/versions/${current}`);
    const kv = bindings.find((it) => it.type === "kv_namespace" && it.name === "KV")?.namespace_id;
    if (!kv) throw new Error("nexusのKVを特定できません");

    let updater = await find(`${name}-updater`);
    if (!updater) {
      updater = await tools.createWorker(`${name}-updater`, false, { tags: [TAG] });
      created.workers.push({ id: updater.id, name: updater.name });
    }
    const tokenId = await deployUpdater(tools, options, { nexus, updater, kv, onToken: (id) => void (created.tokenId = id) });
    // ここから先で失敗しても、配置したupdaterは残す
    created.workers = [];
    delete created.tokenId;
    report(true, "updaterを配置し直した");

    const tokens = await call<{ id: string; name: string }[]>("トークンの一覧の取得", "GET", `${account}/tokens?per_page=50`);
    for (const it of tokens.filter(({ id, name: title }) => title === updater.name && id !== tokenId)) {
      await call("古いトークンの削除", "DELETE", `${account}/tokens/${it.id}`);
    }
    report(true, "古いトークンを無効にした");

    const updated = await tools.runUpdater(updater, nexus);
    report(updated.ok, "updaterが動いた", !updated.ok ? updated.error : updated.updated ? updated.version : updated.reason);
    url = nexus.url;
  });
  return { passed, url, created, oauth };
}

/** 利用者ごとに時刻をずらし、配布元への集中を避ける */
function dailyCron() {
  return `${randomInt(60)} ${randomInt(24)} * * *`;
}

/** 配置済みのupdaterの定期実行の間隔だけを変える。自動更新を短い時間で確かめるために使う */
export async function setSchedule(options: ToolOptions & { name: string; frequent: boolean }) {
  const { client, oauth, name, frequent } = options;
  const tools = createTools(options);
  const passed = await tools.guard(async () => {
    const updater = `${name}-updater`;
    const found = await client.api<FoundWorker>(oauth, "GET", `${tools.account}/workers/workers/${updater}`);
    if (!found.ok) throw new Error(`「${updater}」を確認できません (${found.status} ${found.errors})`);
    if (!found.result.tags?.includes(TAG)) throw new Error(`「${updater}」はmanagerで配置したものではないので、変更しません`);
    const cron = frequent ? "*/5 * * * *" : dailyCron();
    await tools.register({ name: updater }, "UpdateWorkflow", { schedules: [{ cron }] });
    tools.report(true, frequent ? "5分ごとに実行するようにした。反映に最大15分ほどかかることがあります" : "1日1回に戻した", cron);
  });
  return { passed, created: { workers: [] } satisfies Created, oauth };
}

async function deployUpdater(tools: Tools, { release = NEXUS_RELEASE }: RepairOptions, { nexus, updater, kv, onToken }: {
  nexus: CreatedWorker;
  updater: CreatedWorker;
  kv: string;
  onToken: (id: string) => void;
}) {
  const token = await tools.issueInstallToken(updater.name);
  onToken(token.id);
  const settings = { token: token.value, CAN_INSTALL: "1", SELF: updater.name, TARGETS: JSON.stringify([{ name: nexus.name, url: nexus.url, ...release }]) };
  const bindings = [tools.selfBinding(updater), { type: "kv_namespace", name: "KV", namespace_id: kv }];
  const res = await tools.uploadWorkflow(updater, "updater.js", settings, bindings);
  if (!res.ok) throw new Error(`updaterの配置に失敗しました (${res.status} ${res.errors})`);
  await tools.register(updater, "UpdateWorkflow", { schedules: [{ cron: dailyCron() }] });
  return token.id;
}

/** 秘密鍵は利用者のWorkerにだけ保存し、managerには残さない */
async function generateKeys() {
  const { publicKey, privateKey } = (await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"])) as CryptoKeyPair;
  const encode = async (format: "spki" | "pkcs8", key: CryptoKey) => Buffer.from((await crypto.subtle.exportKey(format, key)) as ArrayBuffer).toString("base64");
  return {
    NEXUS_PUBLIC_KEY: await encode("spki", publicKey),
    NEXUS_PRIVATE_KEY: await encode("pkcs8", privateKey),
    NEXUS_SIGNATURE_ALGORITHM: "ed25519",
    JWT_SECRET: randomBytes(32).toString("base64"),
  };
}
