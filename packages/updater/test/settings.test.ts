import type { Input, Permission } from "hiyocord-shared/types";
import { beforeEach, describe, expect, test } from "vitest";
import { clearKv, env, fakeInternet, type Options, readResult, runUpdater, runWorkflow, updater } from "./fake.ts";

const SERVICE = "nexus-app";
const BOT: Permission = { type: "DISCORD_BOT" };
const inputs: Input[] = [
  { name: "API_KEY", label: "APIキー", help: "管理画面で発行する", secret: true },
  { name: "REGION", label: "地域", required: false },
];

beforeEach(clearKv);

const prepare = async (options: Options = {}, tag = "0.1.0") => {
  const internet = await fakeInternet({ release: { inputs }, ...options });
  internet.cloudflare.addWorker(SERVICE, tag, [
    { type: "kv_namespace", name: "KV", namespace_id: "existing" },
    { type: "plain_text", name: "HIYOCORD_SOURCE", text: JSON.stringify(env.SOURCE) },
    { type: "plain_text", name: "HIYOCORD_PUBLIC_KEY", text: "key" },
    { type: "secret_text", name: "REGION", text: "current" },
  ]).tags = ["hiyocord-service:nexus"];
  return internet;
};

/** nexusと同じ手順で、値を書き込んで設定を依頼する */
const configure = async (values: object, consented?: Permission[]) => {
  const key = `updater:values:${SERVICE}:${crypto.randomUUID()}`;
  await env.KV.put(key, JSON.stringify(values));
  await runWorkflow(env.UPDATE as Workflow, async () => await updater.configure(SERVICE, key, consented));
  expect(await env.KV.get(key)).toBeNull();
  const result = await readResult(`configure:${SERVICE}`);
  expect(JSON.stringify(result)).not.toContain("user-secret");
  return result;
};

const readStatus = () => readResult(`status:${SERVICE}`);

test("入力する値の一覧を、値を含めずに返す", async () => {
  await prepare();
  expect(await updater.getSettings(SERVICE)).toEqual({
    inputs: [
      {
        name: "API_KEY",
        label: "APIキー",
        help: "管理画面で発行する",
        secret: true,
        required: true,
        configured: false,
      },
      { name: "REGION", label: "地域", help: "", secret: false, required: false, configured: true },
    ],
  });
});

test("サービスが作る値は、変更を許可されたものだけを設定できる", async () => {
  const { cloudflare } = await prepare({
    release: {
      inputs: [
        { name: "JWT_KEY", setup: true },
        { name: "TOKEN", setup: true, editable: true },
      ],
    },
  });
  const { inputs } = await updater.getSettings(SERVICE);
  expect(inputs).toEqual([expect.objectContaining({ name: "TOKEN", required: false, configured: false })]);
  expect((await configure({ JWT_KEY: "x" }))?.error).toMatch(/設定できない値です: JWT_KEY/);
  expect(await configure({ TOKEN: "x" })).toMatchObject({ ok: true });
  expect(cloudflare.settings(SERVICE)).toMatchObject({ TOKEN: "x" });
});

test("サービスが作る値が増えても、更新を保留しない", async () => {
  await prepare({ release: { inputs: [{ name: "JWT_KEY", setup: true }] } });
  await runUpdater({ type: "service", name: SERVICE });
  expect(await readStatus()).toMatchObject({ updated: true, version: "0.2.0" });
});

test("サービス以外のWorkerの設定は返さない", async () => {
  await prepare();
  await expect(async () => await updater.getSettings("nexus")).rejects.toThrow(/サービスのWorkerではありません/);
});

test("現在のバージョンのまま、値だけを変更する", async () => {
  const { cloudflare } = await prepare();
  expect(await configure({ API_KEY: "user-secret", REGION: "new" })).toMatchObject({ ok: true });
  const { id, tag } = cloudflare.latestVersion(SERVICE);
  expect(tag).toBe("0.1.0");
  expect(cloudflare.settings(SERVICE)).toMatchObject({ KV: "existing", API_KEY: "user-secret", REGION: "new" });
  expect(cloudflare.workers.get(SERVICE)?.deployments).toEqual([
    [{ version_id: id, percentage: 100 }],
    [
      { version_id: "v1", percentage: 100 },
      { version_id: id, percentage: 0 },
    ],
    [{ version_id: "v1", percentage: 100 }],
  ]);
  expect(await readStatus()).toBeNull();
});

test("動作しなければ、元の値に戻す", async () => {
  const { cloudflare } = await prepare({ health: () => new Response(null, { status: 503 }) });
  expect((await configure({ REGION: "user-secret" }))?.error).toMatch(/503.*元の設定に戻しました/);
  expect(cloudflare.workers.get(SERVICE)?.deployments[0]).toEqual([{ version_id: "v1", percentage: 100 }]);
  // 次の更新は、最後にアップロードしたバージョンの値を引き継ぐ
  expect(cloudflare.settings(SERVICE)).toMatchObject({ REGION: "current" });
});

test.each([
  ["宣言されていない値", { UNKNOWN: "x" }, /設定できない値です: UNKNOWN/],
  ["updaterが作成したリソース", { KV: "x" }, /設定できない値です: KV/],
  ["空の入力", {}, /入力がありません/],
])("%sは設定しない", async (_, values, message) => {
  const { cloudflare } = await prepare();
  expect((await configure(values))?.error).toMatch(message);
  expect(cloudflare.workers.get(SERVICE)?.versions).toHaveLength(1);
});

test("ほかのサービスの値のキーは拒否する", async () => {
  await expect(async () => await updater.configure(SERVICE, "updater:values:nexus-other:1")).rejects.toThrow(
    /キーが正しくありません/,
  );
});

test("更新に失敗したバージョンが残っていれば、変更しない", async () => {
  const { cloudflare } = await prepare();
  const worker = cloudflare.workers.get(SERVICE);
  if (worker) {
    cloudflare.addVersion(worker, { tag: "0.2.0", bindings: [] });
  }
  cloudflare.failAlways("DELETE /workers/workers");
  expect((await configure({ API_KEY: "user-secret" }))?.error).toMatch(/更新に失敗したバージョンが残っています/);
});

describe("必須の入力が増える更新", () => {
  const update = async () => {
    await runUpdater({ type: "service", name: SERVICE });
    return readStatus();
  };

  test("入力されるまで保留し、入力したら更新する", async () => {
    const { cloudflare } = await prepare();
    expect(await update()).toMatchObject({
      ok: true,
      updated: false,
      version: "0.1.0",
      reason: "0.2.0への更新には、入力(APIキー)が必要です",
      pending: { version: "0.2.0", permissions: [], inputs: [{ name: "API_KEY", label: "APIキー" }] },
    });
    expect(cloudflare.writes).toEqual([]);

    await env.KV.put("updater:settings", JSON.stringify({ paused: true }));
    expect(await configure({ API_KEY: "user-secret" }, [])).toMatchObject({ ok: true });
    expect(await readStatus()).toMatchObject({ updated: true, version: "0.2.0" });
    expect(cloudflare.settings(SERVICE)).toMatchObject({ API_KEY: "user-secret", REGION: "current" });
  });

  test("権限も増えるなら、同意と入力の両方を待つ", async () => {
    await prepare({ release: { inputs, manifest: { permissions: [BOT] } } });
    expect(await update()).toMatchObject({
      reason: "0.2.0への更新には、権限の追加への同意と入力(APIキー)が必要です",
      pending: { permissions: [BOT], inputs: [{ name: "API_KEY" }] },
    });
    await configure({ API_KEY: "user-secret" });
    expect(await update()).toMatchObject({ updated: false, pending: { permissions: [BOT], inputs: [] } });
    await configure({ REGION: "new" }, [BOT]);
    expect(await readStatus()).toMatchObject({ updated: true, version: "0.2.0" });
  });

  test("設定に失敗したら、更新しない", async () => {
    const { cloudflare } = await prepare({ health: () => new Response(null, { status: 503 }) });
    expect(await configure({ API_KEY: "user-secret" }, [])).toMatchObject({ ok: false });
    expect(await readStatus()).toBeNull();
    expect(cloudflare.settings(SERVICE)).not.toHaveProperty("API_KEY");
  });

  test("updaterが設定する値を、入力として求める成果物には更新しない", async () => {
    await prepare({ release: { inputs: [{ name: "NEXUS_URL" }] } });
    expect((await update())?.error).toMatch(/NEXUS_URLという名前は使えません/);
  });
});

test("更新に失敗した後も、値を変更できる", async () => {
  let isHealthy = false;
  const { cloudflare } = await prepare({
    release: { inputs: [{ name: "REGION" }] },
    health: (version_id) => Response.json({ version_id }, { status: isHealthy ? 200 : 503 }),
  });
  await runUpdater({ type: "service", name: SERVICE });
  expect(await readStatus()).toMatchObject({ ok: false });
  isHealthy = true;
  expect(await configure({ REGION: "new" })).toMatchObject({ ok: true });
  expect(cloudflare.latestVersion(SERVICE).tag).toBe("0.1.0");
});
