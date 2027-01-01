import { exports } from "cloudflare:workers";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { Requests } from "../src/updater.ts";
import { env, fakeCloudflare, record, run, update } from "./fake.ts";

beforeEach(async () => {
  for (const { name } of (await env.KV.list()).keys) await env.KV.delete(name);
});
afterEach(() => vi.restoreAllMocks());

const updater = (exports as unknown as { Requests: Service<Requests> }).Requests;
const SERVICE = "nexus-app";

/** nexusと同じように依頼を置いて知らせる */
async function request(body: object = {}) {
  const key = `updater:request:svc:${crypto.randomUUID()}`;
  await env.KV.put(key, JSON.stringify({ source: env.SOURCE, values: { API_KEY: "user-secret" }, ...body }));
  await run(env.UPDATE as Workflow, () => updater.notify(key));
  expect(await env.KV.get(key)).toBeNull();
  return record("install:svc");
}

test("依頼からサービスを作り、nexusにつなぎ、以後は更新する", async () => {
  const manifest = { name: "Service", id: "fake", base_url: "https://evil.example", public_key: "evil" };
  const { workers, manifests } = await fakeCloudflare({ release: { manifest } });
  const result = await request({ values: { API_KEY: "user-secret", HIYOCORD_PUBLIC_KEY: "evil" } });
  expect(result).toMatchObject({ ok: true, name: SERVICE, version: "0.2.0" });
  expect(JSON.stringify(result)).not.toContain("user-secret");

  const values = Object.fromEntries(workers.get(SERVICE)!.versions[0]!.bindings.map((it) => [it.name, it.text ?? it.namespace_id]));
  expect(values).toMatchObject({ API_KEY: "user-secret", NEXUS_URL: "https://nexus.example", NEXUS_PUBLIC_KEY: "nexus-key", KV: `${SERVICE}-KV` });
  expect(values.HIYOCORD_PUBLIC_KEY).not.toBe("evil");
  expect(manifests).toEqual([{
    name: "Service", id: SERVICE, base_url: `https://${SERVICE}.example`, public_key: values.HIYOCORD_PUBLIC_KEY, signature_algorithm: "ed25519",
  }]);
  expect(workers.get("nexus")!.versions.at(-1)!.bindings).toContainEqual({ type: "service", name: "SERVICE_NEXUS_APP", service: SERVICE });

  // 定期実行
  await update({});
  expect(await record(`status:${SERVICE}`)).toMatchObject({ ok: true, reason: "最新です" });
  expect(await record("status:nexus")).toMatchObject({ ok: true, version: "0.2.0" });
  expect(manifests).toHaveLength(1);
});

test("サービスが動かなければ、作ったものを消す", async () => {
  const { workers, namespaces } = await fakeCloudflare({ health: () => new Response(null, { status: 503 }) });
  expect((await request())?.error).toMatch(/503.*作りかけのサービスは削除しました/);
  expect([...workers.keys()]).toEqual(["nexus", "nexus-updater"]);
  expect(namespaces.size).toBe(0);
});

test.each([
  ["取得元がGitHubでない", { base: "https://evil.example" }, /取得元/],
  ["チャンネルの形式が違う", { channel: "../x" }, /取得元/],
  ["IDの形式が違う", { id: "Bad/Id" }, /ID/],
  ["公開鍵が違う", { publicKey: "MCowBQYDK2VwAyEAcqrWI92Yaxiy4b2lpJeCZQVpFT0fcq4VmDn1l0wUZQs=" }, /署名/],
])("%s依頼は受け付けない", async (_name, source, message) => {
  const { writes } = await fakeCloudflare();
  expect((await request({ source: { ...env.SOURCE, ...source } }))?.error).toMatch(message);
  expect(writes).toEqual([]);
});

test("必要な入力が足りないか、同じ名前のWorkerがあれば、何も作らない", async () => {
  const { workers, writes } = await fakeCloudflare({ release: { inputs: [{ name: "TOKEN", label: "トークン" }] } });
  expect((await request())?.error).toMatch(/入力が足りません: トークン/);
  workers.set(SERVICE, { tags: [], versions: [], deployments: [] });
  expect((await request({ values: { TOKEN: "x" } }))?.error).toMatch(/既にあります/);
  expect(writes).toEqual([]);
});

test("依頼のキーでなければ始めず、同じ依頼は1回だけ始める", async () => {
  await fakeCloudflare();
  await expect(async () => await updater.notify("updater:settings")).rejects.toThrow(/キーが正しくありません/);
  await env.KV.put("updater:request:svc:same", "{}");
  await run(env.UPDATE as Workflow, async () => {
    expect(await updater.notify()).toEqual({ svc: "svc_same" });
    expect(await updater.notify("updater:request:svc:same")).toEqual({ svc: null });
  });
});
