import { exports } from "cloudflare:workers";
import { beforeEach, expect, test } from "vitest";
import type { Requests } from "../src/index.ts";
import { clearKv, env, fakeInternet, readResult, runUpdater, runWorkflow } from "./fake.ts";

const SERVICE = "nexus-app";
const updater = (exports as unknown as { Requests: Service<Requests> }).Requests;

const runNotify = (key?: string) => runWorkflow(env.UPDATE as Workflow, async () => await updater.notify(key));

/** nexusと同じように、依頼を置いて知らせる */
async function installService(request: object = {}) {
  const key = `updater:request:svc:${crypto.randomUUID()}`;
  await env.KV.put(key, JSON.stringify({ source: env.SOURCE, values: { API_KEY: "user-secret" }, ...request }));
  await runNotify(key);
  expect(await env.KV.get(key)).toBeNull();
  return readResult("install:svc");
}

beforeEach(clearKv);

test("サービスのWorkerを作り、nexusにつなぐ", async () => {
  const { cloudflare } = await fakeInternet();
  const result = await installService({ values: { API_KEY: "user-secret", HIYOCORD_PUBLIC_KEY: "fake" } });
  expect(result).toMatchObject({ ok: true, name: SERVICE, version: "0.2.0" });
  expect(JSON.stringify(result)).not.toContain("user-secret");

  const settings = cloudflare.settings(SERVICE);
  expect(settings).toMatchObject({
    KV: `${SERVICE}-KV`,
    API_KEY: "user-secret",
    NEXUS_URL: "https://nexus.example",
    NEXUS_PUBLIC_KEY: "nexus-key",
  });
  expect(settings.HIYOCORD_PUBLIC_KEY).not.toBe("fake");
  expect(cloudflare.settings("nexus")).toMatchObject({ SERVICE_NEXUS_APP: SERVICE });
});

test("成果物のマニフェストを、利用者ごとの値に置き換えて登録する", async () => {
  const manifest = { name: "Service", id: "fake", base_url: "https://evil.example", public_key: "fake" };
  const { cloudflare, manifests } = await fakeInternet({ release: { manifest } });
  await installService();
  expect(manifests).toEqual([
    {
      name: "Service",
      id: SERVICE,
      base_url: `https://${SERVICE}.example`,
      public_key: cloudflare.settings(SERVICE).HIYOCORD_PUBLIC_KEY,
      signature_algorithm: "ed25519",
    },
  ]);
});

test("マニフェストを登録できなければ、新しい版に切り替えない", async () => {
  await fakeInternet();
  await installService();
  const { cloudflare, fetch } = await fakeInternet({ release: { manifest: {} } });
  cloudflare.addWorker(SERVICE, "0.1.0", [
    { type: "plain_text", name: "HIYOCORD_SOURCE", text: JSON.stringify(env.SOURCE) },
    { type: "plain_text", name: "HIYOCORD_PUBLIC_KEY", text: "key" },
  ]).tags = ["hiyocord-service:nexus"];
  const respond = fetch.getMockImplementation();
  fetch.mockImplementation(async (input, init) => {
    if (String(input).includes("/api/manifests")) {
      return new Response(null, { status: 500 });
    }
    return respond?.(input, init) ?? new Response();
  });

  await runUpdater({ type: "service", name: SERVICE });
  expect((await readResult(`status:${SERVICE}`))?.error).toMatch(/登録できません.*前の版に戻しました/);
  expect(cloudflare.workers.get(SERVICE)?.deployments[0]).toEqual([{ version_id: "v1", percentage: 100 }]);
});

test("定期実行で、nexusと追加したサービスを更新する", async () => {
  await fakeInternet();
  await installService();
  await runUpdater();
  expect(await readResult("status:nexus")).toMatchObject({ ok: true, version: "0.2.0" });
  expect(await readResult(`status:${SERVICE}`)).toMatchObject({ ok: true, reason: "最新です" });
});

test("定期実行のとき、追加中のサービスがあれば、nexusを更新しない", async () => {
  await fakeInternet();
  await env.KV.put("updater:request:svc:stuck", "{}");
  await runNotify("updater:request:svc:stuck");
  await env.KV.put("updater:request:svc:stuck", "{}");
  await runUpdater();
  expect(await readResult("status:nexus")).toBeNull();
});

test("サービスが動かなければ、作ったものを消す", async () => {
  const { cloudflare } = await fakeInternet({ health: () => new Response(null, { status: 503 }) });
  expect((await installService())?.error).toMatch(/503.*作りかけのサービスは削除しました/);
  expect([...cloudflare.workers.keys()]).toEqual(["nexus", "nexus-updater"]);
  expect(cloudflare.namespaces.size).toBe(0);
});

test.each([
  ["取得元の形式が違う", { repository: "https://evil.example/a" }, /取得元が正しくありません/],
  ["取得元が親をたどる", { repository: "someone/.." }, /取得元が正しくありません/],
  ["IDの形式が違う", { id: "Bad/Id" }, /IDが正しくありません/],
  ["取得元に成果物がない", { repository: "someone/other" }, /取得できません/],
])("%s依頼は受け付けない", async (_name, source, message) => {
  const { cloudflare } = await fakeInternet();
  expect((await installService({ source: { ...env.SOURCE, ...source } }))?.error).toMatch(message);
  expect(cloudflare.writes).toEqual([]);
});

test("必要な入力が足りなければ、何も作らない", async () => {
  const { cloudflare } = await fakeInternet({ release: { inputs: [{ name: "TOKEN", label: "トークン" }] } });
  expect((await installService())?.error).toMatch(/入力が足りません: トークン/);
  expect(cloudflare.writes).toEqual([]);
});

test.each([{ paused: true }, { delay_hours: 20 }])(
  "自動更新の設定が%oでも、頼まれたサービスは追加する",
  async (settings) => {
    await fakeInternet();
    await env.KV.put("updater:settings", JSON.stringify(settings));
    expect(await installService()).toMatchObject({ ok: true, version: "0.2.0" });
  },
);

test("削除の途中で失敗しても、やり直してすべて消し、元の理由を残す", async () => {
  const { cloudflare } = await fakeInternet({ health: () => new Response(null, { status: 503 }) });
  cloudflare.failOnce("DELETE /storage/kv/");
  expect((await installService())?.error).toMatch(/503.*作りかけのサービスは削除しました/);
  expect(cloudflare.namespaces.size).toBe(0);
});

test("同じ名前のWorkerがあれば、何も作らない", async () => {
  const { cloudflare } = await fakeInternet();
  cloudflare.addWorker(SERVICE);
  expect((await installService())?.error).toMatch(/既にあります/);
  expect(cloudflare.writes).toEqual([]);
});

test("nexusの更新に失敗した版が残っていれば、何も作らない", async () => {
  const { cloudflare } = await fakeInternet();
  const nexus = cloudflare.workers.get("nexus");
  if (nexus) {
    cloudflare.addVersion(nexus, { tag: "0.2.0", bindings: [] });
  }
  expect((await installService())?.error).toMatch(/失敗した版が残っています/);
  expect(cloudflare.writes).toEqual([]);
});

test("依頼のキーでなければ、始めない", async () => {
  await expect(async () => await updater.notify("updater:settings")).rejects.toThrow(/キーが正しくありません/);
});

test("同じ依頼は、1回だけ始める", async () => {
  await fakeInternet();
  await env.KV.put("updater:request:svc:same", "{}");
  await runWorkflow(env.UPDATE as Workflow, async () => {
    expect(await updater.notify()).toEqual({ svc: "svc_same" });
    expect(await updater.notify("updater:request:svc:same")).toEqual({ svc: null });
  });
});
