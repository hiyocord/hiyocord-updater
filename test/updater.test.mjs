import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { createCloudflare, createRelease, fakeStep, INDEX, tar } from "./fake.mjs";
import { LaunchWorkflow } from "../src/launcher.mjs";
import { readTar, reasonToSkip } from "../src/release.mjs";
import { update, UpdateWorkflow } from "../src/updater.mjs";

const realFetch = globalThis.fetch;
afterEach(() => void (globalThis.fetch = realFetch));

async function setup(release, secrets = [{ type: "secret_text", name: "JWT_SECRET", text: "key" }]) {
  const cf = createCloudflare(release);
  globalThis.fetch = cf.fetch;
  const { result: worker } = await cf.api("oauth", "POST", "/accounts/acc/workers/workers", { name: "x-target" });
  await cf.api("oauth", "POST", `/accounts/acc/workers/workers/${worker.id}/versions?deploy=true`, {
    modules: [{ content_base64: "" }],
    bindings: [{ type: "plain_text", name: "KV", text: "dummy" }, ...secrets],
  });
  const env = { ACCOUNT_ID: "acc", UPDATE_TOKEN: "updater-token" };
  const config = { name: "x-target", url: worker.subdomain.url, ...release.source };
  return { cf, env, config, target: cf.workers.get(worker.id) };
}

test("設定とSecretを引き継いで更新し、確認できてから切り替える", async () => {
  const { cf, env, config, target } = await setup(createRelease());
  const steps = [];
  const { updated, versionId } = await update(env, config, fakeStep(steps));
  assert.equal(updated, true);
  assert.deepEqual(steps, ["check", "assets", "code", "stage", "health-1", "promote"]);
  assert.deepEqual(target.deployments.map((it) => it.map(({ percentage }) => percentage)), [[100], [100, 0], [100]]);
  assert.equal(target.deployments[0][0].version_id, versionId);
  const { code, files, bindings } = target.versions.get(versionId);
  assert.equal(code, "nexus");
  assert.deepEqual(files.get("/index.html"), { type: "text/html; charset=utf-8", text: INDEX });
  assert.equal(files.get("/assets/a.js").text, "1");
  assert.deepEqual(bindings.map((it) => it.text), ["dummy", "key"]);
  assert.ok(Object.values(cf.assets().manifest).every((it) => /^[0-9a-f]{32}$/.test(it.hash)));
});

test("同じ版なら、確認だけで終える", async () => {
  const { env, config } = await setup(createRelease());
  await update(env, config, fakeStep());
  const steps = [];
  assert.deepEqual(await update(env, config, fakeStep(steps)), { updated: false, version: "0.1.0", reason: "最新です" });
  assert.deepEqual(steps, ["check"]);
});

test("新しい版が動かなければ、前の版だけに戻す", async () => {
  const { env, config, target } = await setup(createRelease(), []);
  const before = target.deployments[0];
  await assert.rejects(update(env, config, fakeStep()), /が 503 を返した\(前の版に戻しました\)/);
  assert.deepEqual(target.deployments[0], before);
});

test("前の版が応答していれば、切り替えない", async () => {
  const { env, config } = await setup(createRelease({ health_path: "/.well-known/nexus-public-key" }), [
    { type: "secret_text", name: "NEXUS_PUBLIC_KEY", text: "key" },
  ]);
  await assert.rejects(update(env, config, fakeStep()), /前の版が応答した/);
});

test("動作を確かめる方法がない成果物は使わない", async () => {
  const { env, config } = await setup(createRelease({ health_path: undefined }));
  await assert.rejects(update(env, config, fakeStep()), /動作を確かめる方法がない/);
});

test("古い版には戻さず、メジャー更新は自動で行わない", () => {
  assert.equal(reasonToSkip("1.2.3", "1.2.4"), undefined);
  assert.equal(reasonToSkip("1.9.0", "1.10.0"), undefined);
  assert.equal(reasonToSkip("1.2.3", "1.2.3"), "最新です");
  assert.equal(reasonToSkip("1.10.0", "1.9.9"), "最新です");
  assert.equal(reasonToSkip("2.0.0", "1.9.9"), "最新です");
  assert.match(reasonToSkip("1.2.3", "2.0.0"), /メジャー/);
  assert.throws(() => reasonToSkip("1.2.3", "2.0.0-beta"), /読み取れません/);
});

for (const [name, edit, message] of [
  ["release.json", (it) => ({ ...it, "release.json": Buffer.from(it["release.json"].toString().replace("0.1.0", "9.9.9")) }), /署名/],
  ["署名", (it) => ({ ...it, "release.json.sig": createRelease().files["release.json.sig"] }), /署名/],
  ["bundle.tar.gz", (it) => ({ ...it, "bundle.tar.gz": createRelease({ files: { "worker/index.js": "evil" } }).files["bundle.tar.gz"] }), /ハッシュ/],
]) {
  test(`${name}が書き換えられていたら、何も変更せずに中断する`, async () => {
    const { cf, env, config } = await setup(createRelease({ edit }));
    const before = cf.calls.length;
    await assert.rejects(update(env, config, fakeStep()), message);
    assert.ok(cf.calls.slice(before).every((it) => it.startsWith("GET ")));
  });
}

test("正しい署名でも、別の製品の成果物は使わない", async () => {
  const { env, config } = await setup(createRelease());
  await assert.rejects(update(env, { ...config, id: "other" }, fakeStep()), /対象と違う/);
});

test("ustarのファイルを読み、リンクは拒否する", () => {
  const files = readTar(tar({ "a/": "", "a/empty": "", "a/b": "x".repeat(513) }));
  assert.deepEqual([...files].map(([path, it]) => [path, it.length]), [["a/empty", 0], ["a/b", 513]]);
  const link = tar({ a: "" });
  link.write("2", 156);
  assert.throws(() => readTar(link), /対応していない/);
});

const fakeKv = () => {
  const data = new Map();
  return { data, get: async (key) => JSON.parse(data.get(key) ?? "null"), put: async (key, value) => void data.set(key, value), list: async () => ({ keys: [] }) };
};

test("待機時間を設定すると、見つけてからその時間だけ待ち、その間に取り下げられたら入れない", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 0 });
  const { env, config } = await setup(createRelease());
  env.KV = fakeKv();
  await env.KV.put("updater:settings", JSON.stringify({ delay_hours: 20 }));
  assert.match((await update(env, config, fakeStep())).reason, /20時間待って/);
  t.mock.timers.tick(19 * 60 * 60 * 1000);
  assert.equal((await update(env, config, fakeStep())).updated, false);
  // 別の版に差し替わったら、数え直す
  await env.KV.put("updater:seen:x-target", JSON.stringify({ version: "0.0.9", at: 0 }));
  t.mock.timers.tick(60 * 60 * 1000);
  assert.equal((await update(env, config, fakeStep())).updated, false);
  t.mock.timers.tick(20 * 60 * 60 * 1000);
  assert.equal((await update(env, config, fakeStep())).updated, true);
});

test("停止中は更新せず、再開すれば更新する", async () => {
  const { env, config } = await setup(createRelease());
  env.KV = fakeKv();
  await env.KV.put("updater:settings", JSON.stringify({ paused: true }));
  assert.match((await update(env, config, fakeStep())).reason, /停止中です\(0\.1\.0があります\)/);
  await env.KV.put("updater:settings", JSON.stringify({ paused: false }));
  assert.equal((await update(env, config, fakeStep())).updated, true);
});

test("設定が誤っていたら、更新せず中断する", async () => {
  const { env, config } = await setup(createRelease());
  env.KV = fakeKv();
  for (const settings of [{ paused: "true" }, { delay_hours: "20" }, { delay_hours: -1 }]) {
    await env.KV.put("updater:settings", JSON.stringify(settings));
    await assert.rejects(update(env, config, fakeStep()), /設定が正しくありません/);
  }
});

test("KVを書き換えても、更新対象や取得元や公開鍵は変えられない", async () => {
  const { env, config, target } = await setup(createRelease());
  env.KV = fakeKv();
  const evil = createRelease({ version: "9.9.9" }).source;
  await env.KV.put("updater:settings", JSON.stringify({ ...evil, name: "other", targets: [evil], version: "9.9.9" }));
  const { version, versionId } = await update(env, config, fakeStep());
  assert.equal(version, "0.1.0");
  assert.equal(target.deployments[0][0].version_id, versionId);
});

test("起動役もupdaterも、外からのリクエストには404だけを返す", async () => {
  for (const { default: worker } of [await import("../src/launcher.mjs"), await import("../src/updater.mjs")]) {
    for (const method of ["GET", "POST"]) assert.equal((await worker.fetch(new Request("https://x/", { method }), {})).status, 404);
  }
});

test("定期実行は対象ごとの実行を始め、それぞれの結果を残す", async () => {
  const { env, config } = await setup(createRelease());
  const started = [];
  env.KV = fakeKv();
  env.TARGETS = JSON.stringify([config, { ...config, name: "y-target" }]);
  env.UPDATE = { create: async ({ params }) => ({ id: `i${started.push(params.target)}` }) };
  const workflow = new UpdateWorkflow({}, env);
  assert.deepEqual(await workflow.run({}, fakeStep()), { installs: {}, instances: { "x-target": "i1", "y-target": "i2" } });

  await workflow.run({ payload: { target: "x-target" } }, fakeStep());
  const ok = await env.KV.get("updater:status:x-target");
  assert.deepEqual([ok.ok, ok.version], [true, "0.1.0"]);
  env.TARGETS = JSON.stringify([{ ...config, id: "other" }]);
  await assert.rejects(workflow.run({ payload: { target: "x-target" } }, fakeStep()));
  assert.match((await env.KV.get("updater:status:x-target")).error, /対象と違う/);
  await assert.rejects(workflow.run({ payload: { target: "z" } }, fakeStep()), /更新対象ではありません/);
});

test("起動役は、署名が正しくない版を配置せず、失敗を残す", async () => {
  const edit = (it) => ({ ...it, "release.json.sig": createRelease().files["release.json.sig"] });
  const { env, config, target } = await setup(createRelease({ edit }));
  const before = target.deployments.length;
  Object.assign(env, { KV: fakeKv(), TARGET: JSON.stringify(config) });
  await assert.rejects(new LaunchWorkflow({}, env).run({}, fakeStep()), /署名/);
  assert.equal(target.deployments.length, before);
  assert.equal((await env.KV.get("updater:status:x-target")).ok, false);
});

test("回数の制限に当たったら、指定された時間だけ待ってやり直す", async () => {
  const { cf, env, config } = await setup(createRelease());
  let limited = 2;
  globalThis.fetch = async (input, init) =>
    String(input).includes("/deployments") && limited-- > 0
      ? new Response("{}", { status: 429, headers: { "Retry-After": "0.01" } })
      : cf.fetch(input, init);
  assert.equal((await update(env, config, fakeStep())).updated, true);
  assert.ok(limited < 0);
});
