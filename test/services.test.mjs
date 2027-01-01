import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { createCloudflare, createRelease } from "./fake.mjs";
import { install } from "../install/install.mjs";
import { Requests } from "../src/updater.mjs";

const realFetch = globalThis.fetch;
afterEach(() => void (globalThis.fetch = realFetch));

let cf;
let kv;
let release;

async function setup(options) {
  release = createRelease(options);
  cf = createCloudflare(release);
  globalThis.fetch = cf.fetch;
  const client = { api: cf.api, request: cf.request };
  const sources = { "updater.mjs": "", "release.mjs": "", "services.mjs": "" };
  const { passed } = await install({
    client, oauth: "oauth", accountId: "acc", log: () => {}, name: "nexus", secrets: {}, release: release.source, sources, retryDelayMs: 0, pollMs: 0,
  });
  assert.ok(passed);
  [kv] = cf.namespaces.values();
}
beforeEach(() => setup());

const byName = (name) => [...cf.workers.values()].find((it) => it.name === name);
const bindings = (name) => byName(name).versions.get(byName(name).deployments[0][0].version_id).bindings;
const status = (name) => JSON.parse(kv.get(`updater:status:${name}`) ?? "null");
const installed = (name) => JSON.parse(kv.get(`updater:install:${name}`) ?? "null");
const source = (extra) => ({ ...release.source, ...extra });
const request = ({ nonce = 1, ...extra } = {}) => kv.set(`updater:request:svc:${nonce}`, JSON.stringify({ source: source(), values: { JWT_SECRET: "user-secret" }, ...extra }));
async function run() {
  const { result } = await cf.api("oauth", "POST", "/accounts/acc/workflows/nexus-updater/instances", {});
  const get = async (id) => (await cf.api("oauth", "GET", `/accounts/acc/workflows/nexus-updater/instances/${id}`)).result;
  const { output } = await get(result.id);
  return { ...output, install: output.installs.svc == null ? undefined : await get(output.installs.svc) };
}

test("依頼からサービスを作り、nexusにつなぎ、依頼を消す", async () => {
  request();
  const { install: result, instances } = await run();
  assert.equal(result.status, "complete", result.error?.message);
  // nexusの設定を変えるので、同じ回ではnexusを更新しない
  assert.equal(instances, undefined);

  const values = Object.fromEntries(bindings("nexus-hiyocord-nexus").map((it) => [it.name, it]));
  assert.equal(values.JWT_SECRET.text, "user-secret");
  assert.equal(values.NEXUS_URL.text, "https://nexus.example.workers.dev");
  await crypto.subtle.importKey("pkcs8", Buffer.from(values.HIYOCORD_PRIVATE_KEY.text, "base64"), "Ed25519", false, ["sign"]);
  assert.equal(values.KV.type, "kv_namespace");
  assert.notEqual(values.KV.namespace_id, bindings("nexus").find((it) => it.name === "KV").namespace_id);
  assert.deepEqual(bindings("nexus").find((it) => it.name === "SERVICE_NEXUS_HIYOCORD_NEXUS"), { name: "SERVICE_NEXUS_HIYOCORD_NEXUS", type: "service", service: "nexus-hiyocord-nexus" });

  assert.equal(kv.has("updater:request:svc:1"), false);
  assert.doesNotMatch(JSON.stringify([...cf.workflows.values()].map((it) => it.results)) + [...kv.values()].join(), /user-secret/);
});

test("次の回からは、追加したサービスも更新を確認する", async () => {
  request();
  await run();
  const { instances } = await run();
  assert.deepEqual(Object.keys(instances), ["nexus", "nexus-hiyocord-nexus"]);
  assert.equal(status("nexus-hiyocord-nexus").reason, "最新です");
  assert.equal(bindings("nexus").filter((it) => it.type === "service").length, 2);
});

test("サービスが動かなければ、作ったものを消して失敗を残す", async () => {
  const before = [cf.workers.size, cf.namespaces.size];
  request({ values: {} });
  const { install: result } = await run();
  assert.equal(result.status, "errored");
  assert.match(installed("svc").error, /503.*作りかけのサービスは削除しました/);
  assert.deepEqual([cf.workers.size, cf.namespaces.size], before);
  assert.equal(kv.has("updater:request:svc:1"), false);
  assert.equal(bindings("nexus").some((it) => it.name.startsWith("SERVICE_")), false);
});

test("同じ名前のWorkerがあれば、触れずに中断する", async () => {
  await cf.api("oauth", "POST", "/accounts/acc/workers/workers", { name: "nexus-hiyocord-nexus" });
  request();
  await run();
  assert.match(installed("svc").error, /既にあります/);
  assert.equal(byName("nexus-hiyocord-nexus").versions.size, 0);
});

test("形式の正しくない依頼や、署名の合わない依頼は受け付けない", async () => {
  const other = createRelease().source.publicKey;
  for (const [it, message] of [
    [{ source: source({ base: "https://evil.example" }) }, /取得元/],
    [{ source: source({ channel: "../x" }) }, /取得元/],
    [{ source: source({ id: "Bad/Id" }) }, /ID/],
    [{ source: undefined }, /ID/],
    [{ source: source({ publicKey: other }) }, /署名/],
  ]) {
    const before = cf.workers.size;
    request({ ...it, nonce: Math.random() });
    await run();
    assert.match(installed("svc").error, message);
    assert.equal(cf.workers.size, before);
  }
});

test("必要な入力が足りなければ、何も作らない", async () => {
  await setup({ inputs: [{ name: "API_KEY", label: "APIキー" }] });
  request();
  await run();
  assert.match(installed("svc").error, /入力が足りません: APIキー/);
  assert.equal(byName("nexus-hiyocord-nexus"), undefined);
});

test("成果物のマニフェストを、利用者ごとの値を入れてnexusに登録する", async () => {
  await setup({ manifest: { version: "1.0.0", id: "fake", name: "Service", base_url: "https://evil.example", public_key: "evil", permissions: [] } });
  request({ values: { JWT_SECRET: "x", HIYOCORD_PUBLIC_KEY: "evil", HIYOCORD_SOURCE: "evil" } });
  const { install: result } = await run();
  assert.equal(result.status, "complete", result.error?.message);
  const service = Object.fromEntries(bindings("nexus-hiyocord-nexus").map((it) => [it.name, it.text]));
  assert.deepEqual(cf.manifests, [{
    version: "1.0.0", id: "nexus-hiyocord-nexus", name: "Service", permissions: [], signature_algorithm: "ed25519",
    base_url: "https://nexus-hiyocord-nexus.example.workers.dev", public_key: service.HIYOCORD_PUBLIC_KEY,
  }]);
  assert.notEqual(service.HIYOCORD_PUBLIC_KEY, "evil");
  // 新しい版がなければ、登録し直さない
  await run();
  assert.equal(cf.manifests.length, 1);
});

test("nexusから知らせると、すぐに1回だけ始める", async () => {
  const { service, entrypoint } = bindings("nexus").find((it) => it.name === "UPDATER");
  assert.deepEqual([service, entrypoint], ["nexus-updater", "Requests"]);
  const updater = new Requests({}, cf.envOf(service));
  assert.deepEqual(await updater.notify(), {});
  request();
  // 代わりのWorkflowはその場で終わり、依頼を消すので、同じ依頼をもう一度置く
  assert.equal(typeof (await updater.notify()).svc, "string");
  request();
  assert.deepEqual(await updater.notify(), { svc: null });
  assert.deepEqual(Object.keys(await updater.notify("updater:request:other:1")), ["other"]);
  assert.throws(() => updater.notify("updater:settings"), /キーが正しくありません/);
  assert.equal([...cf.workers.values()].length, 3);
});
