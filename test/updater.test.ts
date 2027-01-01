import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { createCloudflare, createRelease, ctx, fakeKv, type FakeRelease, fakeStep, type Files, INDEX, must, resultOf, tar } from "./fake.ts";
import { LoaderWorkflow } from "../src/loader.ts";
import { readTar, reasonToSkip } from "../src/release.ts";
import type { LoaderEnv, UpdateParams, UpdaterEnv } from "../src/types.ts";
import { update, UpdateWorkflow } from "../src/updater.ts";

const realFetch = globalThis.fetch;
afterEach(() => void (globalThis.fetch = realFetch));

async function setup(release: FakeRelease, secrets = [{ type: "secret_text", name: "JWT_SECRET", text: "key" }]) {
  const cf = createCloudflare(release);
  globalThis.fetch = cf.fetch;
  const worker = await resultOf(cf.api<any>("oauth", "POST", "/accounts/acc/workers/workers", { name: "x-target" }));
  await cf.api("oauth", "POST", `/accounts/acc/workers/workers/${worker.id}/versions?deploy=true`, {
    modules: [{ content_base64: "" }],
    bindings: [{ type: "plain_text", name: "KV", text: "dummy" }, ...secrets],
  });
  const env = { ACCOUNT_ID: "acc", UPDATE_TOKEN: "updater-token" } as UpdaterEnv;
  const config = { name: "x-target", url: worker.subdomain.url, ...release.source };
  return { cf, env, config, target: must(cf.workers.get(worker.id)) };
}

const event = (payload?: UpdateParams) => ({ payload }) as Parameters<UpdateWorkflow["run"]>[0];
const workflowStep = () => fakeStep() as Parameters<UpdateWorkflow["run"]>[1];

/** 更新したときは版のID、しなかったときは理由を返す */
async function run(...args: Parameters<typeof update>) {
  const result = await update(...args);
  return result.updated ? { ...result, reason: undefined } : { ...result, versionId: undefined };
}

test("設定とSecretを引き継いで更新し、確認できてから切り替える", async () => {
  const { cf, env, config, target } = await setup(createRelease());
  const steps: string[] = [];
  const { updated, versionId } = await run(env, config, fakeStep(steps));
  assert.equal(updated, true);
  assert.deepEqual(steps, ["check", "assets", "code", "stage", "health-1", "promote"]);
  assert.deepEqual(target.deployments.map((it) => it.map(({ percentage }) => percentage)), [[100], [100, 0], [100]]);
  assert.equal(target.deployments[0]?.[0]?.version_id, versionId);
  const { code, files, bindings } = must(target.versions.get(must(versionId)));
  assert.equal(code, "nexus");
  assert.deepEqual(files?.get("/index.html"), { type: "text/html; charset=utf-8", text: INDEX });
  assert.equal(files?.get("/assets/a.js")?.text, "1");
  assert.deepEqual(bindings.map((it) => it.text), ["dummy", "key"]);
  assert.ok(Object.values(must(cf.assets()).manifest).every((it) => /^[0-9a-f]{32}$/.test(it.hash)));
});

test("同じ版なら、確認だけで終える", async () => {
  const { env, config } = await setup(createRelease());
  await update(env, config, fakeStep());
  const steps: string[] = [];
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
  assert.match(must(reasonToSkip("1.2.3", "2.0.0")), /メジャー/);
  assert.throws(() => reasonToSkip("1.2.3", "2.0.0-beta"), /読み取れません/);
});

const edits: [name: string, edit: (files: Files) => Files, message: RegExp][] = [
  ["release.json", (it) => ({ ...it, "release.json": Buffer.from(it["release.json"].toString().replace("0.1.0", "9.9.9")) }), /署名/],
  ["署名", (it) => ({ ...it, "release.json.sig": createRelease().files["release.json.sig"] }), /署名/],
  ["bundle.tar.gz", (it) => ({ ...it, "bundle.tar.gz": createRelease({ files: { "worker/index.js": "evil" } }).files["bundle.tar.gz"] }), /ハッシュ/],
];
for (const [name, edit, message] of edits) {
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

test("待機時間を設定すると、見つけてからその時間だけ待ち、その間に取り下げられたら入れない", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 0 });
  const { env, config } = await setup(createRelease());
  const KV = (env.KV = fakeKv());
  await KV.put("updater:settings", JSON.stringify({ delay_hours: 20 }));
  assert.match(must((await run(env, config, fakeStep())).reason), /20時間待って/);
  t.mock.timers.tick(19 * 60 * 60 * 1000);
  assert.equal((await update(env, config, fakeStep())).updated, false);
  // 別の版に差し替わったら、数え直す
  await KV.put("updater:seen:x-target", JSON.stringify({ version: "0.0.9", at: 0 }));
  t.mock.timers.tick(60 * 60 * 1000);
  assert.equal((await update(env, config, fakeStep())).updated, false);
  t.mock.timers.tick(20 * 60 * 60 * 1000);
  assert.equal((await update(env, config, fakeStep())).updated, true);
});

test("停止中は更新せず、再開すれば更新する", async () => {
  const { env, config } = await setup(createRelease());
  const KV = (env.KV = fakeKv());
  await KV.put("updater:settings", JSON.stringify({ paused: true }));
  assert.match(must((await run(env, config, fakeStep())).reason), /停止中です\(0\.1\.0があります\)/);
  await KV.put("updater:settings", JSON.stringify({ paused: false }));
  assert.equal((await update(env, config, fakeStep())).updated, true);
});

test("設定が誤っていたら、更新せず中断する", async () => {
  const { env, config } = await setup(createRelease());
  const KV = (env.KV = fakeKv());
  for (const settings of [{ paused: "true" }, { delay_hours: "20" }, { delay_hours: -1 }]) {
    await KV.put("updater:settings", JSON.stringify(settings));
    await assert.rejects(update(env, config, fakeStep()), /設定が正しくありません/);
  }
});

test("KVを書き換えても、更新対象や取得元や公開鍵は変えられない", async () => {
  const { env, config, target } = await setup(createRelease());
  const KV = (env.KV = fakeKv());
  const evil = createRelease({ version: "9.9.9" }).source;
  await KV.put("updater:settings", JSON.stringify({ ...evil, name: "other", targets: [evil], version: "9.9.9" }));
  const { version, versionId } = await run(env, config, fakeStep());
  assert.equal(version, "0.1.0");
  assert.equal(target.deployments[0]?.[0]?.version_id, versionId);
});

test("updater loaderもupdaterも、外からのリクエストには404だけを返す", async () => {
  for (const { default: worker } of [await import("../src/loader.ts"), await import("../src/updater.ts")]) assert.equal(worker.fetch().status, 404);
});

test("定期実行は対象ごとの実行を始め、それぞれの結果を残す", async () => {
  const { env, config } = await setup(createRelease());
  const started: (string | undefined)[] = [];
  const KV = (env.KV = fakeKv());
  env.TARGETS = JSON.stringify([config, { ...config, name: "y-target" }]);
  env.UPDATE = { create: async ({ params }: { params: UpdateParams }) => ({ id: `i${started.push(params.target)}` }) } as unknown as UpdaterEnv["UPDATE"];
  const workflow = new UpdateWorkflow(ctx, env);
  assert.deepEqual(await workflow.run(event(), workflowStep()), { installs: {}, instances: { "x-target": "i1", "y-target": "i2" } });

  await workflow.run(event({ target: "x-target" }), workflowStep());
  const ok = must(await KV.get<{ ok: boolean; version: string }>("updater:status:x-target", "json"));
  assert.deepEqual([ok.ok, ok.version], [true, "0.1.0"]);
  env.TARGETS = JSON.stringify([{ ...config, id: "other" }]);
  await assert.rejects(workflow.run(event({ target: "x-target" }), workflowStep()));
  assert.match(must(await KV.get<{ error: string }>("updater:status:x-target", "json")).error, /対象と違う/);
  await assert.rejects(workflow.run(event({ target: "z" }), workflowStep()), /更新対象ではありません/);
});

test("updater loaderは、署名が正しくない版を配置せず、失敗を残す", async () => {
  const edit = (it: Files) => ({ ...it, "release.json.sig": createRelease().files["release.json.sig"] });
  const { env, config, target } = await setup(createRelease({ edit }));
  const before = target.deployments.length;
  const KV = fakeKv();
  const loaderEnv: LoaderEnv = { ...env, KV, TARGET: JSON.stringify(config) };
  await assert.rejects(new LoaderWorkflow(ctx, loaderEnv).run(event(), workflowStep()), /署名/);
  assert.equal(target.deployments.length, before);
  assert.equal((await KV.get<{ ok: boolean }>("updater:status:x-target", "json"))?.ok, false);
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
