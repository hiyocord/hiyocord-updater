import { SELF } from "cloudflare:test";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { env, fakeCloudflare, record, run, update } from "./fake.ts";

beforeEach(async () => {
  for (const { name } of (await env.KV.list()).keys) await env.KV.delete(name);
});
afterEach(() => vi.restoreAllMocks());

test("設定とSecretを引き継いで更新し、動作を確認してから切り替える", async () => {
  const { workers, assets } = await fakeCloudflare();
  await update();
  expect(await record("status:nexus")).toMatchObject({ ok: true, version: "0.2.0" });

  const { versions, deployments } = workers.get("nexus")!;
  expect(deployments.slice(-3)).toEqual([
    [{ version_id: "v2", percentage: 100 }],
    [{ version_id: "v1", percentage: 100 }, { version_id: "v2", percentage: 0 }],
    [{ version_id: "v1", percentage: 100 }],
  ]);
  expect(versions[1]!.uploaded).toMatchObject({
    bindings: [{ type: "inherit", name: "KV" }],
    keep_bindings: ["secret_text", "secret_key", "service"],
    assets: { jwt: "completed" },
  });
  expect(assets).toContainEqual({ type: "text/html; charset=utf-8", text: "<html></html>\n" });
  // サービスの追加を知らせてもらえるように、nexusとつなぐ
  expect(versions.at(-1)!.bindings).toEqual([{ type: "service", name: "UPDATER", service: "nexus-updater", entrypoint: "Requests" }]);
});

test.each([
  ["503を返す", () => new Response(null, { status: 503 }), /503 を返した/],
  ["前の版が応答する", () => Response.json({ version_id: "v1" }), /前の版が応答した/],
])("新しい版が%sなら、前の版に戻す", async (_name, health, message) => {
  const { workers } = await fakeCloudflare({ health });
  await update();
  expect((await record("status:nexus"))?.error).toMatch(message);
  expect(workers.get("nexus")!.deployments[0]).toEqual([{ version_id: "v1", percentage: 100 }]);
});

test.each([
  ["署名が違う", { signature: btoa("x".repeat(64)) }, /署名/],
  ["ハッシュが違う", { bundle: btoa("evil") }, /ハッシュ/],
  ["別の製品", { release: { id: "other" } }, /対象と違う/],
  ["動作を確かめられない", { release: { health_path: undefined } }, /動作を確かめる方法がない/],
])("%s成果物は使わない", async (_name, options, message) => {
  const { writes } = await fakeCloudflare(options);
  await update();
  expect((await record("status:nexus"))?.error).toMatch(message);
  expect(writes).toEqual([]);
});

test.each([
  ["1.9.0", "1.10.0", undefined],
  ["1.2.3", "1.2.3", /最新/],
  ["1.10.0", "1.9.9", /最新/],
  ["2.0.0", "1.9.9", /最新/],
  ["1.2.3", "2.0.0", /メジャー更新/],
])("%sから%sへの更新を判断する", async (installed, version, reason) => {
  await fakeCloudflare({ installed, release: { version } });
  await update();
  const result = await record("status:nexus");
  expect(result?.ok).toBe(true);
  if (reason) expect(result?.reason).toMatch(reason);
  else expect(result?.version).toBe(version);
});

const HOUR = 60 * 60 * 1000;
test.each([
  ["停止中なら待つ", { paused: true }, undefined, { reason: expect.stringMatching(/停止中/) }],
  ["見つけたばかりなら待つ", { delay_hours: 20 }, undefined, { reason: expect.stringMatching(/20時間待って/) }],
  ["時間が過ぎたら入れる", { delay_hours: 20 }, { version: "0.2.0", age: 21 }, { version: "0.2.0", updated: true }],
  ["別の版に変わったら数え直す", { delay_hours: 20 }, { version: "0.1.9", age: 21 }, { reason: expect.stringMatching(/20時間待って/) }],
  ["設定が誤っていたら中断する", { delay_hours: "20" }, undefined, { ok: false }],
])("%s", async (_name, settings, seen, expected) => {
  await fakeCloudflare();
  await env.KV.put("updater:settings", JSON.stringify(settings));
  if (seen) await env.KV.put("updater:seen:nexus", JSON.stringify({ version: seen.version, at: Date.now() - seen.age * HOUR }));
  await update();
  expect(await record("status:nexus")).toMatchObject(expected);
});

test("updater loaderは、署名の正しいupdaterだけを配置する", async () => {
  const load = () => run(env.LOAD, () => env.LOAD.create());
  const { writes } = await fakeCloudflare({ signature: btoa("x".repeat(64)) });
  await load();
  expect((await record("status:nexus-updater"))?.error).toMatch(/署名/);
  expect(writes).toEqual([]);

  const { workers } = await fakeCloudflare();
  await load();
  expect(workers.get("nexus-updater")!.deployments[0]).toEqual([{ version_id: "v2", percentage: 100 }]);
});

test("APIの回数の制限に当たったら、待ってやり直す", async () => {
  await fakeCloudflare();
  const original = vi.mocked(fetch).getMockImplementation()!;
  let limited = 3;
  vi.mocked(fetch).mockReset().mockImplementation(async (input, init) =>
    String(input).includes("/deployments") && limited-- > 0 ? new Response("{}", { status: 429, headers: { "Retry-After": "0.01" } }) : original(input, init));
  await update();
  expect(await record("status:nexus")).toMatchObject({ ok: true, version: "0.2.0" });
});

test("外からのリクエストには404を返す", async () => {
  expect((await SELF.fetch("https://x/")).status).toBe(404);
});
