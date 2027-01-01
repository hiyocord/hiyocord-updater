import { SELF } from "cloudflare:test";
import type { Release } from "hiyocord-shared/types";
import { beforeEach, describe, expect, test } from "vitest";
import { clearKv, env, fakeInternet, readResult, runLoader, runUpdater } from "./fake.ts";

const HOUR = 60 * 60 * 1000;

const updateNexus = async () => {
  await runUpdater({ type: "nexus" });
  return readResult("status:nexus");
};

beforeEach(clearKv);

test("設定とSecretを引き継いで更新し、動作を確かめてから切り替える", async () => {
  const { cloudflare } = await fakeInternet();
  expect(await updateNexus()).toMatchObject({ ok: true, version: "0.2.0" });

  const nexus = cloudflare.workers.get("nexus");
  expect(nexus?.deployments.slice(-3)).toEqual([
    [{ version_id: "v2", percentage: 100 }],
    [
      { version_id: "v1", percentage: 100 },
      { version_id: "v2", percentage: 0 },
    ],
    [{ version_id: "v1", percentage: 100 }],
  ]);
  expect(nexus?.versions[1]?.upload).toMatchObject({
    bindings: [{ type: "inherit", name: "KV" }],
    keep_bindings: ["secret_text", "secret_key", "service"],
    assets: { jwt: "completed" },
  });
  expect(cloudflare.assets).toContainEqual({ type: "text/html; charset=utf-8", text: "<html></html>\n" });
});

test("nexusから呼び出せるように、updaterをつなぐ", async () => {
  const { cloudflare } = await fakeInternet();
  await updateNexus();
  expect(cloudflare.latestVersion("nexus")).toMatchObject({
    tag: "0.2.0",
    bindings: [{ type: "service", name: "UPDATER", service: "nexus-updater", entrypoint: "Requests" }],
  });
});

test("updaterをつなげなければ、更新は成功とし、警告を残す", async () => {
  const { cloudflare } = await fakeInternet();
  cloudflare.failAlways("PATCH /workers/workers/nexus");
  expect(await updateNexus()).toMatchObject({
    ok: true,
    version: "0.2.0",
    warning: expect.stringMatching(/まだサービスを追加できません: PATCH/),
  });
});

test("updaterのDurable Objectを、新しい版にも引き継ぐ", async () => {
  const exports = { NexusLock: { type: "durable-object", storage: "sqlite" } };
  const worker = { main_module: "index.js", compatibility_date: "2026-08-20", bindings: [], exports };
  const { cloudflare } = await fakeInternet({ release: { worker } });
  await runLoader();
  expect(cloudflare.latestVersion("nexus-updater").upload.exports).toEqual(exports);
});

test.each([
  ["503を返す", () => new Response(null, { status: 503 }), /503 を返した/],
  ["前の版が応答する", () => Response.json({ version_id: "v1" }), /前の版が応答した/],
])("%sなら、前の版に戻す", async (_name, health, message) => {
  const { cloudflare } = await fakeInternet({ health });
  expect((await updateNexus())?.error).toMatch(message);
  expect(cloudflare.workers.get("nexus")?.deployments[0]).toEqual([{ version_id: "v1", percentage: 100 }]);
});

test.each([
  ["ハッシュが違う", { bundle: { sha256: "0".repeat(64) } }, /ハッシュ/],
  ["別のサイトで動作を確かめる", { health_path: "//evil.example/health" }, /health_path/],
  ["動作を確かめるURLが絶対URLの", { health_path: "https://evil.example/" }, /health_path/],
  ["設定が足りない", { worker: {} as Release["worker"] }, /worker\.main_module/],
  ["入力の名前が重複した", { inputs: [{ name: "KV" }] }, /KVが重複/],
  ["別の製品の", { id: "other" }, /対象と違う/],
  ["動作を確かめられない", { health_path: undefined }, /動作を確かめる方法がない/],
])("%s成果物は使わない", async (_name, release, message) => {
  const { cloudflare } = await fakeInternet({ release });
  expect((await updateNexus())?.error).toMatch(message);
  expect(cloudflare.writes).toEqual([]);
});

/** 1つのファイルだけの、ustar形式の成果物 */
async function packTar(name: string, { size = 1, count = 1 } = {}) {
  const header = new Uint8Array(512);
  header.set(new TextEncoder().encode(name));
  header.set(new TextEncoder().encode(size.toString(8).padStart(11, "0")), 124);
  header.set(new TextEncoder().encode("0"), 156);
  const entries = Array.from({ length: count }, () => [header, new Uint8Array(512)]).flat();
  const gzip = new Blob(entries).stream().pipeThrough(new CompressionStream("gzip"));
  return Buffer.from(await new Response(gzip).arrayBuffer()).toString("base64");
}

test.each([
  ["ファイルが途中で切れた", ["worker/index.js", { size: 4096 }], /壊れています/],
  ["ファイルが重複した", ["worker/index.js", { count: 2 }], /名前が正しくありません/],
  ["親のディレクトリをたどる", ["worker/../index.js", {}], /名前が正しくありません/],
] as const)("%s成果物は使わない", async (_name, [name, options], message) => {
  const bundle = await packTar(name, options);
  const { cloudflare } = await fakeInternet({ bundle });
  expect((await updateNexus())?.error).toMatch(message);
  expect(cloudflare.writes).toEqual([]);
});

test.each([
  ["1.9.0", "1.10.0", { version: "1.10.0", updated: true }],
  ["1.2.3", "1.2.3", { reason: "最新です" }],
  ["1.10.0", "1.9.9", { reason: "最新です" }],
  ["1.2.3", "2.0.0", { reason: expect.stringContaining("メジャー更新") }],
])("%sから%sへの更新を判断する", async (installed, version, expected) => {
  await fakeInternet({ installed, release: { version } });
  expect(await updateNexus()).toMatchObject({ ok: true, ...expected });
});

describe("nexusの画面での設定", () => {
  const saveSettings = (settings: object) => env.KV.put("updater:settings", JSON.stringify(settings));
  const saveSeen = (version: string, hoursAgo: number) =>
    env.KV.put("updater:seen:nexus", JSON.stringify({ version, at: Date.now() - hoursAgo * HOUR }));
  const waiting = { updated: false, reason: expect.stringContaining("20時間待って") };

  beforeEach(async () => {
    await fakeInternet();
  });

  test("停止中は更新しない", async () => {
    await saveSettings({ paused: true });
    expect(await updateNexus()).toMatchObject({ updated: false, reason: expect.stringContaining("停止中") });
  });

  test("見つけてから、設定した時間だけ待つ", async () => {
    await saveSettings({ delay_hours: 20 });
    expect(await updateNexus()).toMatchObject(waiting);
    await saveSeen("0.2.0", 21);
    expect(await updateNexus()).toMatchObject({ updated: true, version: "0.2.0" });
  });

  test("待っている間に別の版が出たら、数え直す", async () => {
    await saveSettings({ delay_hours: 20 });
    await saveSeen("0.1.9", 21);
    expect(await updateNexus()).toMatchObject(waiting);
  });

  test("正しくなければ、更新しない", async () => {
    await saveSettings({ delay_hours: "20" });
    expect(await updateNexus()).toMatchObject({ ok: false, error: expect.stringContaining("正しくありません") });
  });
});

test("updater loaderは、正しいupdaterだけを配置する", async () => {
  const { cloudflare: untouched } = await fakeInternet({ release: { id: "other" } });
  await runLoader();
  expect((await readResult("status:nexus-updater"))?.error).toMatch(/対象と違う/);
  expect(untouched.writes).toEqual([]);

  const { cloudflare } = await fakeInternet();
  await runLoader();
  expect(cloudflare.workers.get("nexus-updater")?.deployments[0]).toEqual([{ version_id: "v2", percentage: 100 }]);
});

test("Cloudflare APIの回数の制限に当たったら、待ってやり直す", async () => {
  const { cloudflare, fetch } = await fakeInternet();
  const respond = fetch.getMockImplementation();
  // ステップのやり直しだけでは足りない回数
  let limited = 3;
  fetch.mockImplementation(async (input, init) => {
    if (String(input).includes("/deployments") && limited > 0) {
      limited--;
      return new Response("{}", { status: 429, headers: { "Retry-After": "0.01" } });
    }
    return respond?.(input, init) ?? cloudflare.fetch(new Request(input, init));
  });
  expect(await updateNexus()).toMatchObject({ ok: true, version: "0.2.0" });
});

test("外からのリクエストには404を返す", async () => {
  expect((await SELF.fetch("https://updater.example/")).status).toBe(404);
});
