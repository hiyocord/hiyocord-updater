/** managerの画面から、nexusとupdaterを利用者のCloudflareに配置する */
import { randomBytes } from "node:crypto";
import { NEXUS_RELEASE } from "./releases.mjs";
import { createTools } from "./tools.mjs";

/** managerが配置したWorkerの目印。ほかの方法で配置されたWorkerを変更しないために使う */
const TAG = "hiyocord-manager";
const PLACEHOLDER = 'export default { fetch: () => new Response("installing", { status: 503 }) };';

/**
 * 仮のnexusとupdaterを置き、nexusの本体はupdaterに取り込ませる。
 * 途中で失敗したときは、作ったものをcreatedで返す
 * @param name nexusのWorkerの名前
 * @param secrets 利用者が入力したDiscordの値
 */
export async function install(options) {
  const { client, oauth, log, name, secrets } = options;
  const tools = createTools(options);
  const { account, call, report } = tools;
  const created = { workers: [], tokenId: undefined, workflow: undefined, kv: undefined };
  let url;

  const passed = await tools.guard(async () => {
    for (const it of [name, `${name}-updater`]) {
      const found = await client.api(oauth, "GET", `${account}/workers/workers/${it}`);
      if (found.ok) throw new Error(`「${it}」というWorkerが既にあります。別の名前にするか、「直す」を使ってください`);
      if (found.status !== 404) throw new Error(`同じ名前のWorkerがあるか確認できません (${found.status} ${found.errors})`);
    }

    created.kv = (await call("KVの作成", "POST", `${account}/storage/kv/namespaces`, { title: name })).id;
    const nexus = await tools.createWorker(name, true, { tags: [TAG], observability: { enabled: true } });
    created.workers.push({ id: nexus.id, name });
    if (!nexus.url) throw new Error("nexusのURLを取得できません。workers.devのサブドメインが未設定の可能性があります");
    const keys = await generateKeys();
    const uploaded = await tools.upload(nexus, { "index.mjs": PLACEHOLDER }, [
      { type: "kv_namespace", name: "KV", namespace_id: created.kv },
      ...Object.entries({ ...secrets, ...keys }).map(([key, text]) => ({ type: "secret_text", name: key, text })),
    ]);
    if (!uploaded.ok) throw new Error(`nexusの配置に失敗しました (${uploaded.status} ${uploaded.errors})`);
    report(true, "KVとnexusの設定を用意した");

    const updater = await tools.createWorker(`${name}-updater`, false, { tags: [TAG] });
    created.workers.push({ id: updater.id, name: updater.name });
    await deployUpdater(tools, options, { nexus, updater, kv: created.kv, onToken: (id) => (created.tokenId = id) });
    created.workflow = updater.name;
    report(true, "updaterを配置した");

    const ready = await tools.until(15, async () => (await (await client.request(nexus.url)).text()) === "installing");
    if (!ready) throw new Error("nexusのURLが応答しません");
    const updated = await tools.runUpdater(updater, nexus);
    if (!updated.ok || !updated.updated) throw new Error(`nexusを取り込めませんでした: ${updated.error ?? updated.reason}`);
    report(true, "nexusを取り込み、動作を確認した", updated.version);
    url = nexus.url;
  });
  return { passed, url, created: passed ? { workers: [] } : created, oauth };
}

/** updaterとトークンを作り直す。nexusの設定とデータは変更しない */
export async function repair(options) {
  const { client, oauth, name } = options;
  const tools = createTools(options);
  const { account, call, report } = tools;
  const created = { workers: [], tokenId: undefined };
  let url;

  const passed = await tools.guard(async () => {
    const find = async (it) => {
      const found = await client.api(oauth, "GET", `${account}/workers/workers/${it}`);
      if (!found.ok && found.status !== 404) throw new Error(`「${it}」を確認できません (${found.status} ${found.errors})`);
      if (found.ok && !found.result.tags?.includes(TAG)) throw new Error(`「${it}」はmanagerで配置したものではないので、変更しません`);
      return found.ok ? { id: found.result.id, name: it, url: found.result.subdomain.url } : undefined;
    };
    const nexus = await find(name);
    if (!nexus) throw new Error(`「${name}」というWorkerが見つかりません`);

    const { deployments } = await call("配置の取得", "GET", `${account}/workers/scripts/${name}/deployments`);
    const current = deployments[0].versions.find((it) => it.percentage === 100)?.version_id;
    const { bindings } = await call("設定の取得", "GET", `${account}/workers/workers/${nexus.id}/versions/${current}`);
    const kv = bindings.find((it) => it.type === "kv_namespace" && it.name === "KV")?.namespace_id;
    if (!kv) throw new Error("nexusのKVを特定できません");

    let updater = await find(`${name}-updater`);
    if (!updater) {
      updater = await tools.createWorker(`${name}-updater`, false, { tags: [TAG] });
      created.workers.push({ id: updater.id, name: updater.name });
    }
    const tokenId = await deployUpdater(tools, options, { nexus, updater, kv, onToken: (id) => (created.tokenId = id) });
    // ここから先で失敗しても、配置したupdaterは残す
    created.workers = [];
    created.tokenId = undefined;
    report(true, "updaterを配置し直した");

    const tokens = await call("トークンの一覧の取得", "GET", `${account}/tokens?per_page=50`);
    for (const it of tokens.filter(({ id, name: title }) => title === updater.name && id !== tokenId)) {
      await call("古いトークンの削除", "DELETE", `${account}/tokens/${it.id}`);
    }
    report(true, "古いトークンを無効にした");

    const updated = await tools.runUpdater(updater, nexus);
    report(updated.ok, "updaterが動いた", updated.error ?? updated.reason ?? updated.version);
    url = nexus.url;
  });
  return { passed, url, created, oauth };
}

/** 利用者ごとに時刻をずらし、配布元への集中を避ける */
function dailyCron() {
  const [minute, hour] = randomBytes(2);
  return `${minute % 60} ${hour % 24} * * *`;
}

/** 配置済みのupdaterの定期実行の間隔だけを変える。自動更新を短い時間で確かめるために使う */
export async function setSchedule(options) {
  const { client, oauth, name, frequent } = options;
  const tools = createTools(options);
  const passed = await tools.guard(async () => {
    const updater = `${name}-updater`;
    const found = await client.api(oauth, "GET", `${tools.account}/workers/workers/${updater}`);
    if (!found.ok) throw new Error(`「${updater}」を確認できません (${found.status} ${found.errors})`);
    if (!found.result.tags?.includes(TAG)) throw new Error(`「${updater}」はmanagerで配置したものではないので、変更しません`);
    const cron = frequent ? "*/5 * * * *" : dailyCron();
    await tools.register({ name: updater }, "UpdateWorkflow", { schedules: [{ cron }] });
    tools.report(true, frequent ? "5分ごとに実行するようにした。反映に最大15分ほどかかることがあります" : "1日1回に戻した", cron);
  });
  return { passed, created: { workers: [] }, oauth };
}

async function deployUpdater(tools, { release = NEXUS_RELEASE }, { nexus, updater, kv, onToken }) {
  const token = await tools.issueInstallToken(updater.name);
  onToken(token.id);
  const settings = { token: token.value, CAN_INSTALL: "1", SELF: updater.name, TARGETS: JSON.stringify([{ name: nexus.name, url: nexus.url, ...release }]) };
  const bindings = [tools.selfBinding(updater), { type: "kv_namespace", name: "KV", namespace_id: kv }];
  const res = await tools.uploadWorkflow(updater, "updater.mjs", settings, bindings);
  if (!res.ok) throw new Error(`updaterの配置に失敗しました (${res.status} ${res.errors})`);
  await tools.register(updater, "UpdateWorkflow", { schedules: [{ cron: dailyCron() }] });
  return token.id;
}

/** 秘密鍵は利用者のWorkerにだけ保存し、managerには残さない */
async function generateKeys() {
  const { publicKey, privateKey } = await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"]);
  const encode = async (format, key) => Buffer.from(await crypto.subtle.exportKey(format, key)).toString("base64");
  return {
    NEXUS_PUBLIC_KEY: await encode("spki", publicKey),
    NEXUS_PRIVATE_KEY: await encode("pkcs8", privateKey),
    NEXUS_SIGNATURE_ALGORITHM: "ed25519",
    JWT_SECRET: randomBytes(32).toString("base64"),
  };
}
