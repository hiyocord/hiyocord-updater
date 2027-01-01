import type { Release } from "hiyocord-shared/types";
import { beforeEach, expect, test } from "vitest";
import { clearKv, env, fakeInternet, installService, readResult, runUpdater } from "./fake.ts";

const SERVICE = "nexus-app";

const release: Partial<Release> = {
  worker: {
    main_module: "index.js",
    compatibility_date: "2026-08-20",
    bindings: [{ type: "kv_namespace", name: "KV" }],
  },
  inputs: [
    { name: "JWT_KEY", setup: true },
    { name: "WEBHOOK_TOKEN", setup: true, editable: true },
  ],
};

const respond = (version_id: string, names: string[]) =>
  Response.json({ version_id, values: Object.fromEntries(names.map((it) => [it, `secret-${it}`])) });

type Cloudflare = Awaited<ReturnType<typeof fakeInternet>>["cloudflare"];

/** 値が足りなければ、その名前を返すサービス */
async function fakeService(options: Parameters<typeof fakeInternet>[0]) {
  const names = ["JWT_KEY", "WEBHOOK_TOKEN"];
  const internet = await fakeInternet({
    release,
    health: (version_id, worker) => {
      const { bindings = [] } =
        internet.cloudflare.workers.get(worker)?.versions.find((it) => it.id === version_id) ?? {};
      const missing = names.filter((name) => !bindings.some((it) => it.name === name));
      return Response.json({ version_id, missing }, { status: missing.length > 0 ? 503 : 200 });
    },
    ...options,
  });
  return internet;
}

const addService = (cloudflare: Cloudflare, bindings: object[]) => {
  cloudflare.addWorker(SERVICE, "0.1.0", [
    { type: "plain_text", name: "HIYOCORD_SOURCE", text: JSON.stringify(env.SOURCE) },
    { type: "plain_text", name: "HIYOCORD_PUBLIC_KEY", text: "key" },
    { type: "kv_namespace", name: "KV", namespace_id: "kv" },
    ...(bindings as []),
  ]).tags = ["hiyocord-service:nexus"];
};

const updateService = async () => {
  await runUpdater({ type: "service", name: SERVICE });
  return readResult(`status:${SERVICE}`);
};

/** サービス、nexus、updater以外のWorker */
const findLeftovers = (cloudflare: Cloudflare) =>
  [...cloudflare.workers.keys()].filter((it) => !["nexus", "nexus-updater", SERVICE].includes(it));

beforeEach(clearKv);

test("サービスが作った値を、Secretに保存してから切り替える", async () => {
  const { cloudflare } = await fakeService({ setup: respond });
  const result = await installService();
  expect(result).toMatchObject({ ok: true });
  expect(JSON.stringify(result)).not.toContain("secret-");

  const { id, tag, bindings } = cloudflare.latestVersion(SERVICE);
  expect(tag).toBe("0.2.0");
  expect(bindings).toEqual(
    expect.arrayContaining([
      { type: "secret_text", name: "JWT_KEY", text: "secret-JWT_KEY" },
      { type: "secret_text", name: "WEBHOOK_TOKEN", text: "secret-WEBHOOK_TOKEN" },
    ]),
  );
  // 入力された値も引き継がれる
  expect(cloudflare.settings(SERVICE)).toMatchObject({ API_KEY: "user-secret" });
  expect(cloudflare.workers.get(SERVICE)?.deployments[0]).toEqual([{ version_id: id, percentage: 100 }]);
});

test("変更を許可された値だけを、利用者の入力で置き換える", async () => {
  const { cloudflare } = await fakeService({ setup: respond });
  await installService({ values: { JWT_KEY: "user", WEBHOOK_TOKEN: "user" } });
  expect(cloudflare.settings(SERVICE)).toMatchObject({ JWT_KEY: "secret-JWT_KEY", WEBHOOK_TOKEN: "user" });
});

test("サービスも利用者も設定できない値は拒否する", async () => {
  await fakeService({ release: { inputs: [{ name: "KEY", editable: false }] } });
  expect((await installService())?.error).toMatch(/inputs/);
});

test("一時的なWorkerは公開せず、終わったら削除する", async () => {
  const { cloudflare, fetch } = await fakeService({ setup: respond });
  await installService();
  const requests = fetch.mock.calls.map(([input, init]) => new Request(input, init));
  const created = requests.filter((it) => it.method === "POST" && it.url.endsWith("/workers/workers"));
  const bodies = (await Promise.all(created.map((it) => it.json()))) as { name: string; subdomain: object }[];
  expect(bodies.find((it) => it.name !== SERVICE)).toMatchObject({
    name: expect.stringMatching(/^nexus-app-setup-[0-9a-f]{8}$/),
    subdomain: { enabled: false, previews_enabled: false },
  });
  // 作られた値は、Cloudflare以外には送らない
  expect(requests.some((it) => it.url.includes("/setup") && !it.url.includes("api.cloudflare.com"))).toBe(false);
  expect(findLeftovers(cloudflare)).toEqual([]);
  expect([...cloudflare.workflows.keys()]).toEqual([]);
});

test("更新では、現在のバージョンにない値だけを作る", async () => {
  const requested: string[][] = [];
  const { cloudflare } = await fakeService({
    setup: (version, names) => {
      requested.push(names);
      return respond(version, names);
    },
  });
  addService(cloudflare, [{ type: "secret_text", name: "JWT_KEY", text: "current" }]);
  expect(await updateService()).toMatchObject({ ok: true, version: "0.2.0" });
  expect(requested).toEqual([["WEBHOOK_TOKEN"]]);
  expect(cloudflare.settings(SERVICE)).toMatchObject({ JWT_KEY: "current", WEBHOOK_TOKEN: "secret-WEBHOOK_TOKEN" });
});

test("必要な値がすべてあれば、Setupを呼び出さない", async () => {
  const { cloudflare } = await fakeService({});
  addService(cloudflare, [
    { type: "secret_text", name: "JWT_KEY", text: "current" },
    { type: "secret_text", name: "WEBHOOK_TOKEN", text: "current" },
  ]);
  expect(await updateService()).toMatchObject({ ok: true, version: "0.2.0" });
  expect(cloudflare.writes.some((it) => it.includes("/workflows/"))).toBe(false);
});

test.each([
  ["応答がエラー", () => new Response("secret-body", { status: 500 }), /Setupが 500 を返した/],
  ["前のバージョンが応答", (_: string, names: string[]) => respond("v0", names), /前のバージョンが応答した/],
  ["値が不足", (version: string) => respond(version, ["JWT_KEY"]), /正しくありません: WEBHOOK_TOKEN/],
  [
    "要求していない値",
    (version: string, names: string[]) => respond(version, [...names, "HIYOCORD_SOURCE"]),
    /正しくありません: HIYOCORD_SOURCE/,
  ],
  [
    "値が空",
    (version_id: string) => Response.json({ version_id, values: { JWT_KEY: "", WEBHOOK_TOKEN: "secret-1" } }),
    /正しくありません: JWT_KEY/,
  ],
])("%sなら、前のバージョンに戻す", async (_, setup, message) => {
  const { cloudflare } = await fakeService({ setup });
  addService(cloudflare, []);
  const result = await updateService();
  expect(result?.error).toMatch(message);
  expect(result?.error).toContain("前のバージョンに戻しました");
  expect(result?.error).not.toContain("secret-");
  expect(cloudflare.workers.get(SERVICE)?.deployments[0]).toEqual([{ version_id: "v1", percentage: 100 }]);
  expect(findLeftovers(cloudflare)).toEqual([]);
});

test("一時的なWorkerを削除できなければ、更新は成功とし、警告を記録する", async () => {
  const { cloudflare } = await fakeService({ setup: respond });
  addService(cloudflare, []);
  cloudflare.failAlways("DELETE /workflows/");
  expect(await updateService()).toMatchObject({
    ok: true,
    version: "0.2.0",
    warning: "セットアップに使った一時的なWorkerを削除できませんでした",
  });
});

test.each([
  ["設定済みの値", ["KV"], /設定済みの値が足りないと応答しました: KV/],
  ["利用者が入力する値", ["NEW_KEY"], /入力が足りません: 新しいAPIキー/],
  ["release.jsonにない値", ["UNKNOWN"], /release.jsonにない値が足りないと応答しました: UNKNOWN/],
])("%sが足りなければ、Setupを呼び出さずに前のバージョンに戻す", async (_, missing, message) => {
  const { cloudflare } = await fakeService({
    release: { ...release, inputs: [{ name: "NEW_KEY", label: "新しいAPIキー", required: false }] },
    health: (version_id) => Response.json({ version_id, missing }, { status: 503 }),
  });
  addService(cloudflare, []);
  expect((await updateService())?.error).toMatch(message);
  expect(cloudflare.workers.get(SERVICE)?.deployments[0]).toEqual([{ version_id: "v1", percentage: 100 }]);
  expect(cloudflare.writes.some((it) => it.includes("/workflows/"))).toBe(false);
});

test("値を設定しても足りないままなら、前のバージョンに戻す", async () => {
  const { cloudflare } = await fakeService({
    setup: respond,
    health: (version_id) => Response.json({ version_id, missing: ["JWT_KEY"] }, { status: 503 }),
  });
  addService(cloudflare, []);
  expect((await updateService())?.error).toMatch(/まだ足りないと応答しました: JWT_KEY/);
  expect(cloudflare.workers.get(SERVICE)?.deployments[0]).toEqual([{ version_id: "v1", percentage: 100 }]);
});
