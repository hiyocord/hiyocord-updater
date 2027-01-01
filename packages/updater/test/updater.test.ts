import { SELF } from "cloudflare:test";
import type { Release } from "hiyocord-shared/types";
import { beforeEach, describe, expect, test } from "vitest";
import { clearKv, env, fakeInternet, packFiles, packTar, readResult, runLoader, runUpdater } from "./fake.ts";

const HOUR = 60 * 60 * 1000;

const updateNexus = async () => {
  await runUpdater({ type: "nexus" });
  return readResult("status:nexus");
};

beforeEach(clearKv);

test("設定とSecretを引き継いで更新し、動作を確認してから切り替える", async () => {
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

describe("静的ファイルの_headersと_redirects", () => {
  const files = { "worker/index.js": "export default {};", "assets/index.html": "<html></html>\n" };
  const headers = "/*\n  X-Frame-Options: DENY\n";
  const redirects = "/old /new 301\n";
  const worker = {
    main_module: "index.js",
    compatibility_date: "2026-08-20",
    bindings: [],
    assets: { not_found_handling: "single-page-application", run_worker_first: ["/api/*"] },
  };

  const updateWith = async (added: Record<string, string>) => {
    const bundle = await packFiles({ ...files, ...added });
    const { cloudflare } = await fakeInternet({ bundle, release: { worker } });
    expect(await updateNexus()).toMatchObject({ ok: true, version: "0.2.0" });
    const { upload } = cloudflare.workers.get("nexus")?.versions.find((it) => it.id === "v2") ?? {};
    return { cloudflare, config: upload.assets.config };
  };

  test.each([
    ["両方", { _headers: headers, _redirects: redirects }],
    ["_headersだけ", { _headers: headers }],
    ["_redirectsだけ", { _redirects: redirects }],
    ["どちらもない", {}],
  ])("配信せず、配信の設定として渡す(%s)", async (_name, expected) => {
    const added = Object.fromEntries(Object.entries(expected).map(([name, content]) => [`assets/${name}`, content]));
    const { cloudflare, config } = await updateWith(added);
    expect(config).toEqual({ ...worker.assets, ...expected });
    expect(Object.keys(cloudflare.manifest)).toEqual(["/index.html"]);
    expect(cloudflare.assets.map((it) => it.text)).toEqual(["<html></html>\n"]);
  });

  test("ディレクトリの中にある同名のファイルは、静的ファイルとして配信する", async () => {
    const { cloudflare, config } = await updateWith({ "assets/docs/_headers": headers });
    expect(config).toEqual(worker.assets);
    expect(Object.keys(cloudflare.manifest)).toEqual(["/index.html", "/docs/_headers"]);
  });
});

test("nexusから呼び出せるように、updaterを接続する", async () => {
  const { cloudflare } = await fakeInternet();
  await updateNexus();
  expect(cloudflare.latestVersion("nexus")).toMatchObject({
    tag: "0.2.0",
    bindings: [
      { type: "kv_namespace", name: "KV", namespace_id: "nexus-kv" },
      { type: "service", name: "UPDATER", service: "nexus-updater", entrypoint: "Requests" },
    ],
  });
});

test("nexusの独自ドメインがあれば、そのURLで動作を確認する", async () => {
  const { cloudflare, fetch } = await fakeInternet();
  cloudflare.domains.set("other.example", "other");
  cloudflare.domains.set("nexus.example", "nexus");
  expect(await updateNexus()).toMatchObject({ ok: true, version: "0.2.0" });
  const urls = fetch.mock.calls.map(([input]) => String(input)).filter((it) => it.includes("nexus."));
  expect(new Set(urls)).toEqual(new Set(["https://nexus.example/", "https://nexus.example/health"]));
});

test("独自ドメインを調べられなければ、設定されたURLを使う", async () => {
  const { cloudflare } = await fakeInternet();
  cloudflare.failAlways("GET /workers/domains");
  expect(await updateNexus()).toMatchObject({ ok: true, version: "0.2.0" });
});

test("updaterを接続できなければ、更新は成功とし、警告を記録する", async () => {
  const { cloudflare } = await fakeInternet();
  cloudflare.failAlways("PATCH /workers/workers/nexus");
  expect(await updateNexus()).toMatchObject({
    ok: true,
    version: "0.2.0",
    warning: expect.stringMatching(/サービスを追加できません: PATCH/),
  });
});

test("updaterのDurable Objectを、新しいバージョンにも引き継ぐ", async () => {
  const exports = { NexusLock: { type: "durable-object", storage: "sqlite" } };
  const worker = { main_module: "index.js", compatibility_date: "2026-08-20", bindings: [], exports };
  const { cloudflare } = await fakeInternet({ release: { worker } });
  await runLoader();
  expect(cloudflare.latestVersion("nexus-updater").upload.exports).toEqual(exports);
});

test.each([
  ["503を返す", () => new Response(null, { status: 503 }), /503 を返した/],
  ["前のバージョンが応答する", () => Response.json({ version_id: "v1" }), /前のバージョンが応答した/],
])("%sなら、前のバージョンに戻す", async (_name, health, message) => {
  const { cloudflare } = await fakeInternet({ health });
  expect((await updateNexus())?.error).toMatch(message);
  expect(cloudflare.workers.get("nexus")?.deployments[0]).toEqual([{ version_id: "v1", percentage: 100 }]);
});

test.each([
  ["ハッシュが一致しない", { bundle: { sha256: "0".repeat(64) } }, /ハッシュ/],
  ["health_pathが別のサイトを指す", { health_path: "//evil.example/health" }, /health_path/],
  ["health_pathが絶対URLの", { health_path: "https://evil.example/" }, /health_path/],
  ["設定が足りない", { worker: {} as Release["worker"] }, /worker\.main_module/],
  ["入力の名前が重複した", { inputs: [{ name: "KV" }] }, /KVが重複/],
  ["別の製品の", { id: "other" }, /対象と異なる/],
  ["health_pathがない", { health_path: undefined }, /health_pathがない/],
])("%s成果物は使わない", async (_name, release, message) => {
  const { cloudflare } = await fakeInternet({ release });
  expect((await updateNexus())?.error).toMatch(message);
  expect(cloudflare.writes).toEqual([]);
});

test.each([
  ["ファイルが途中で切れた", [{ name: "worker/index.js", content: "a", size: 4096 }], /破損しています/],
  [
    "ファイルが重複した",
    [
      { name: "worker/index.js", content: "a" },
      { name: "worker/index.js", content: "a" },
    ],
    /ファイル名が正しくありません/,
  ],
  ["親のディレクトリをたどる", [{ name: "worker/../index.js", content: "a" }], /ファイル名が正しくありません/],
])("%s成果物は使わない", async (_name, entries, message) => {
  const bundle = await packTar(entries);
  const { cloudflare } = await fakeInternet({ bundle });
  expect((await updateNexus())?.error).toMatch(message);
  expect(cloudflare.writes).toEqual([]);
});

test.each([
  ["1.9.0", "1.10.0", { version: "1.10.0", updated: true }],
  ["1.2.3", "1.2.3", { reason: "最新です" }],
  ["1.10.0", "1.9.9", { reason: "最新です" }],
  ["1.2.3", "2.0.0", { reason: expect.stringContaining("メジャーアップデート") }],
])("%sから%sへの更新を判断する", async (installed, version, expected) => {
  await fakeInternet({ installed, release: { version } });
  expect(await updateNexus()).toMatchObject({ ok: true, ...expected });
});

describe("nexusの画面での設定", () => {
  const saveSettings = (settings: object) => env.KV.put("updater:settings", JSON.stringify(settings));
  const saveSeen = (version: string, hoursAgo: number) =>
    env.KV.put("updater:seen:nexus", JSON.stringify({ version, at: Date.now() - hoursAgo * HOUR }));
  const waiting = { updated: false, reason: expect.stringContaining("20時間が経過した後") };

  beforeEach(async () => {
    await fakeInternet();
  });

  test("停止中は更新しない", async () => {
    await saveSettings({ paused: true });
    expect(await updateNexus()).toMatchObject({ updated: false, reason: expect.stringContaining("停止中") });
  });

  test("検出してから、設定した時間だけ待機する", async () => {
    await saveSettings({ delay_hours: 20 });
    expect(await updateNexus()).toMatchObject(waiting);
    await saveSeen("0.2.0", 21);
    expect(await updateNexus()).toMatchObject({ updated: true, version: "0.2.0" });
  });

  test("待機中に別のバージョンが公開されたら、待機時間をリセットする", async () => {
    await saveSettings({ delay_hours: 20 });
    await saveSeen("0.1.9", 21);
    expect(await updateNexus()).toMatchObject(waiting);
  });

  test("設定が正しくなければ、更新しない", async () => {
    await saveSettings({ delay_hours: "20" });
    expect(await updateNexus()).toMatchObject({ ok: false, error: expect.stringContaining("正しくありません") });
  });
});

test("updater loaderは、正しいupdaterだけをデプロイする", async () => {
  const { cloudflare: untouched } = await fakeInternet({ release: { id: "other" } });
  await runLoader();
  expect((await readResult("status:nexus-updater"))?.error).toMatch(/対象と異なる/);
  expect(untouched.writes).toEqual([]);

  const { cloudflare } = await fakeInternet();
  await runLoader();
  expect(cloudflare.workers.get("nexus-updater")?.deployments[0]).toEqual([{ version_id: "v2", percentage: 100 }]);
});

test("Cloudflare APIのレート制限を受けたら、待機して再試行する", async () => {
  const { cloudflare, fetch } = await fakeInternet();
  const respond = fetch.getMockImplementation();
  // ステップの再試行だけでは成功しない回数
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

test("外部からのリクエストには404を返す", async () => {
  expect((await SELF.fetch("https://updater.example/")).status).toBe(404);
});
