import type { Permission } from "hiyocord-shared/types";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { createFakeGitHub } from "../../shared/test/fake-github.ts";
import {
  clearKv,
  env,
  fakeInternet,
  installService,
  type Options,
  readResult,
  runUpdater,
  runWorkflow,
  updater,
} from "./fake.ts";

const SERVICE = "nexus-app";
beforeEach(clearKv);

test("依頼で指定されたバージョンを固定して導入する(最新にずらさない)", async () => {
  await fakeInternet(); // 最新は0.2.0だが、依頼で0.1.0を指定する
  const result = await installService({ version: "0.1.0" });
  expect(result).toMatchObject({ ok: true, version: "0.1.0" });
});

test("バージョンを指定しなければ最新を導入する", async () => {
  await fakeInternet();
  expect(await installService()).toMatchObject({ ok: true, version: "0.2.0" });
});

test("依頼のバージョンが不正なら拒否する", async () => {
  await fakeInternet();
  expect((await installService({ version: "latest" }))?.error).toMatch(/バージョンが正しくありません/);
});

test("サービスのWorkerを作成し、nexusに接続する", async () => {
  const { cloudflare } = await fakeInternet();
  const result = await installService({ values: { API_KEY: "user-secret", HIYOCORD_PUBLIC_KEY: "fake" } });
  expect(result).toMatchObject({ ok: true, name: SERVICE, version: "0.2.0" });
  expect(JSON.stringify(result)).not.toContain("user-secret");

  const settings = cloudflare.settings(SERVICE);
  expect(settings).toMatchObject({
    KV: expect.stringMatching(/^nexus-app-kv-[0-9a-f]{8}$/),
    API_KEY: "user-secret",
    NEXUS_URL: "https://nexus.someone.workers.dev",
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
      service_version: "0.2.0",
    },
  ]);
});

test("マニフェストを登録できなければ、前のバージョンに戻す", async () => {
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
  expect((await readResult(`status:${SERVICE}`))?.error).toMatch(/登録できません.*前のバージョンに戻しました/);
  expect(cloudflare.workers.get(SERVICE)?.deployments[0]).toEqual([{ version_id: "v1", percentage: 100 }]);
});

test("定期実行で、nexusと追加したサービスを更新する", async () => {
  await fakeInternet();
  await installService();
  await runUpdater();
  expect(await readResult("status:nexus")).toMatchObject({ ok: true, version: "0.2.0" });
  expect(await readResult(`status:${SERVICE}`)).toMatchObject({ ok: true, reason: "最新です" });
});

test("定期実行で、未処理の依頼とnexusの更新の両方を開始する", async () => {
  await fakeInternet();
  await env.KV.put("updater:request:svc:left", "{}");
  await runUpdater();
  expect(await readResult("install:svc")).toMatchObject({ ok: false });
  expect(await readResult("status:nexus")).toMatchObject({ ok: true, version: "0.2.0" });
});

test("nexusの更新が終わるまで、サービスを追加しない", async () => {
  const { cloudflare, fetch } = await fakeInternet();
  const respond = fetch.getMockImplementation();
  const upload = { isStarted: false, isBlocked: true };
  fetch.mockImplementation(async (input, init) => {
    if (String(input).includes("/scripts/nexus/versions")) {
      upload.isStarted = true;
      while (upload.isBlocked) {
        await scheduler.wait(10);
      }
    }
    return respond?.(input, init) ?? new Response();
  });

  const updating = await env.UPDATE.create({ params: { type: "nexus" } });
  await vi.waitFor(() => expect(upload.isStarted).toBe(true));
  expect((await installService())?.error).toMatch(/ほかの更新またはサービスの追加が完了しないため、中止しました/);
  expect(cloudflare.workers.has(SERVICE)).toBe(false);

  upload.isBlocked = false;
  await vi.waitFor(async () => expect((await updating.status()).status).toBe("complete"), 20_000);
  expect(await installService()).toMatchObject({ ok: true });
  expect(cloudflare.latestVersion("nexus").tag).toBe("0.2.0");
  const { id } = cloudflare.latestVersion("nexus");
  expect(cloudflare.workers.get("nexus")?.deployments[0]).toEqual([{ version_id: id, percentage: 100 }]);
}, 30_000);

test("ロックを取得したインスタンスが異常終了しても、次のインスタンスがロックを取得できる", async () => {
  const { fetch } = await fakeInternet();
  const lock = env.LOCK.getByName("nexus");
  let isStuck = false;
  const respond = fetch.getMockImplementation();
  fetch.mockImplementation(async (input, init) => {
    if (String(input).includes("github.com")) {
      isStuck = true;
      await scheduler.wait(60_000);
    }
    return respond?.(input, init) ?? new Response();
  });
  const stuck = await env.UPDATE.create({ params: { type: "nexus" } });
  await vi.waitFor(() => expect(isStuck).toBe(true));
  expect(await lock.acquire("next")).toBe(false);
  await stuck.terminate();
  expect(await lock.acquire("next")).toBe(true);
});

test("nexusに接続できなければ、作成したリソースと登録を削除する", async () => {
  const { cloudflare, manifests } = await fakeInternet({ release: { manifest: { name: "Service" } } });
  cloudflare.failAlways("PATCH /workers/workers/nexus");
  expect((await installService())?.error).toMatch(/PATCH.*\(作成途中のサービスは削除しました\)/);
  expect(manifests).toEqual([]);
  expect(cloudflare.workers.has(SERVICE)).toBe(false);
});

test("登録を取り消せなければ、その旨を結果に含める", async () => {
  const { cloudflare, fetch } = await fakeInternet({ release: { manifest: { name: "Service" } } });
  cloudflare.failAlways("PATCH /workers/workers/nexus");
  const respond = fetch.getMockImplementation();
  fetch.mockImplementation(async (input, init) =>
    String(input).endsWith("/discard")
      ? new Response(null, { status: 404 })
      : (respond?.(input, init) ?? new Response()),
  );
  expect((await installService())?.error).toMatch(/登録が残っている可能性があります/);
});

test("追加の途中で新しいバージョンが公開されても、検証済みのバージョンをデプロイする", async () => {
  const { cloudflare, fetch } = await fakeInternet();
  const newer = await createFakeGitHub(env.SOURCE, {
    bundle: env.BUNDLE,
    release: { version: "0.3.0", inputs: [{ name: "ADDED" }] },
  });
  const respond = fetch.getMockImplementation();
  fetch.mockImplementation(async (input, init) => {
    const url = new URL(new Request(input, init).url);
    const isCreated = cloudflare.workers.has(SERVICE);
    return isCreated && url.pathname.endsWith("git-upload-pack")
      ? newer(url)
      : (respond?.(input, init) ?? new Response());
  });
  expect(await installService()).toMatchObject({ ok: true, version: "0.2.0" });
});

test.each([
  [
    "設定",
    {
      worker: {
        main_module: "index.js",
        compatibility_date: "2026-08-20",
        bindings: [{ type: "kv_namespace", name: "HIYOCORD_SOURCE" }],
      },
    },
  ],
  ["入力", { inputs: [{ name: "NEXUS_URL" }] }],
])("updaterが使う名前の%sがあるサービスは、追加しない", async (_name, release) => {
  const { cloudflare } = await fakeInternet({ release });
  expect((await installService())?.error).toMatch(/という名前は使えません/);
  expect(cloudflare.writes).toEqual([]);
});

test("サービスが動作しなければ、作成したリソースを削除する", async () => {
  const { cloudflare } = await fakeInternet({ health: () => new Response(null, { status: 503 }) });
  expect((await installService())?.error).toMatch(/503.*作成途中のサービスは削除しました/);
  expect([...cloudflare.workers.keys()]).toEqual(["nexus", "nexus-updater"]);
  expect(cloudflare.namespaces.size).toBe(0);
});

test.each([
  ["取得元の形式が正しくない", { repository: "https://evil.example/a" }, /取得元が正しくありません/],
  ["取得元が親をたどる", { repository: "someone/.." }, /取得元が正しくありません/],
  ["IDの形式が正しくない", { id: "Bad/Id" }, /IDが正しくありません/],
  ["取得元に成果物がない", { repository: "someone/other" }, /取得できません/],
])("%s依頼は受け付けない", async (_name, source, message) => {
  const { cloudflare } = await fakeInternet();
  expect((await installService({ source: { ...env.SOURCE, ...source } }))?.error).toMatch(message);
  expect(cloudflare.writes).toEqual([]);
});

test("必要な入力が足りなければ、何も作成しない", async () => {
  const { cloudflare } = await fakeInternet({ release: { inputs: [{ name: "TOKEN", label: "トークン" }] } });
  expect((await installService())?.error).toMatch(/入力が足りません: トークン/);
  expect(cloudflare.writes).toEqual([]);
});

test.each([{ paused: true }, { delay_hours: 20 }])(
  "自動更新の設定が%oでも、依頼されたサービスは追加する",
  async (settings) => {
    await fakeInternet();
    await env.KV.put("updater:settings", JSON.stringify(settings));
    expect(await installService()).toMatchObject({ ok: true, version: "0.2.0" });
  },
);

test("削除の途中で失敗しても、再試行してすべて削除し、元のエラーを記録する", async () => {
  const { cloudflare } = await fakeInternet({ health: () => new Response(null, { status: 503 }) });
  cloudflare.failOnce("DELETE /storage/kv/");
  expect((await installService())?.error).toMatch(/503.*作成途中のサービスは削除しました/);
  expect(cloudflare.namespaces.size).toBe(0);
});

test("同じ名前のWorkerがあれば、何も作成しない", async () => {
  const { cloudflare } = await fakeInternet();
  cloudflare.addWorker(SERVICE);
  expect((await installService())?.error).toMatch(/既にあります/);
  expect(cloudflare.writes).toEqual([]);
});

test("更新に失敗したバージョンがnexusに残っていれば、何も作成しない", async () => {
  const { cloudflare } = await fakeInternet();
  const nexus = cloudflare.workers.get("nexus");
  if (nexus) {
    cloudflare.addVersion(nexus, { tag: "0.2.0", bindings: [] });
  }
  expect((await installService())?.error).toMatch(/失敗したバージョンがnexusに残っています/);
  expect(cloudflare.writes).toEqual([]);
});

test("依頼のキーでなければ拒否する", async () => {
  await expect(async () => await updater.notify("updater:settings")).rejects.toThrow(/キーが正しくありません/);
});

test("同じ依頼は、1回だけ処理する", async () => {
  await fakeInternet();
  await env.KV.put("updater:request:svc:same", "{}");
  await runWorkflow(env.UPDATE as Workflow, async () => {
    expect(await updater.notify()).toEqual({ svc: "svc_same" });
    expect(await updater.notify("updater:request:svc:same")).toEqual({ svc: null });
  });
});

/** 0.1.0のサービスがあり、0.2.0を配布している状態にする */
const prepare = async (granted: Permission[] = [], requested: Permission[] = [], options: Options = {}) => {
  const internet = await fakeInternet({ release: { manifest: { permissions: requested } }, ...options });
  internet.cloudflare.addWorker(SERVICE, "0.1.0", [
    { type: "kv_namespace", name: "KV", namespace_id: "existing" },
    { type: "plain_text", name: "HIYOCORD_SOURCE", text: JSON.stringify(env.SOURCE) },
    { type: "plain_text", name: "HIYOCORD_PUBLIC_KEY", text: "key" },
  ]).tags = ["hiyocord-service:nexus"];
  await env.KV.put(`manifest:${SERVICE}`, JSON.stringify({ permissions: granted }));
  return internet;
};
const updateService = async () => {
  await runUpdater({ type: "service", name: SERVICE });
  return readResult(`status:${SERVICE}`);
};
/** nexusの画面から更新する */
const requestUpdate = async (permissions: Permission[] = []) => {
  await runWorkflow(env.UPDATE as Workflow, async () => await updater.update(SERVICE, permissions));
  return readResult(`status:${SERVICE}`);
};

const scope = (scopes: Record<string, string[]>): Permission => ({ type: "DISCORD_API_SCOPE", scopes });
const BOT: Permission = { type: "DISCORD_BOT" };
const BAN = scope({ "/guilds/:guild_id/bans/:user_id": ["PUT"] });

describe("nexusの画面からの更新", () => {
  test.each([{ paused: true }, { delay_hours: 20 }])("自動更新の設定が%oでも更新する", async (settings) => {
    await prepare();
    await env.KV.put("updater:settings", JSON.stringify(settings));
    expect(await requestUpdate()).toMatchObject({ ok: true, updated: true, version: "0.2.0" });
  });

  test("権限が増えるなら、更新せずに同意を待つ", async () => {
    const { cloudflare } = await prepare([], [BAN]);
    expect(await requestUpdate()).toMatchObject({ updated: false, pending: { version: "0.2.0", permissions: [BAN] } });
    expect(cloudflare.writes).toEqual([]);
  });

  test("連打しても、1回だけ更新する", async () => {
    const { cloudflare } = await prepare();
    await runWorkflow(env.UPDATE as Workflow, async () => {
      const ids = [
        await updater.update(SERVICE, []),
        await updater.update(SERVICE, []),
        await updater.update(SERVICE, []),
      ];
      expect(ids).toEqual([expect.any(String), null, null]);
    });
    expect(cloudflare.workers.get(SERVICE)?.versions).toHaveLength(2);
    expect(await requestUpdate()).toMatchObject({ updated: false, reason: "最新です" });
  });

  test("更新中に同意したら、その更新が終わってから処理する", async () => {
    await prepare([], [BAN]);
    await runWorkflow(env.UPDATE as Workflow, async () => {
      expect(await updater.update(SERVICE, [])).not.toBeNull();
      expect(await updater.update(SERVICE, [BAN])).not.toBeNull();
    });
    expect(await readResult(`status:${SERVICE}`)).toMatchObject({ updated: true, version: "0.2.0" });
  });
});

describe("更新の履歴", () => {
  const readLogs = async () => {
    const { keys } = await env.KV.list({ prefix: `updater:log:${SERVICE}:` });
    expect(keys.every((it) => it.expiration)).toBe(true);
    return Promise.all(keys.map((it) => env.KV.get(it.name, "json")));
  };

  test("更新したら、更新前後のバージョンを残す。変更がなければ残さない", async () => {
    await prepare();
    await updateService();
    await updateService();
    expect(await readLogs()).toEqual([{ at: expect.any(Number), ok: true, from: "0.1.0", to: "0.2.0" }]);
  });

  test("失敗したら、エラーを残す", async () => {
    await prepare([], [], { health: () => new Response(null, { status: 503 }) });
    await updateService();
    expect(await readLogs()).toEqual([
      { at: expect.any(Number), ok: false, from: "0.1.0", to: "0.2.0", error: expect.stringContaining("503") },
    ]);
  });

  test("同意を待っている間は残さない", async () => {
    await prepare([], [BAN]);
    await updateService();
    expect(await readLogs()).toEqual([]);
  });
});

describe("権限が増える更新", () => {
  test.each([
    ["権限が加わる", [], [BAN], [BAN]],
    ["全許可に変わる", [BAN], [BOT], [BOT]],
    [
      "メソッドが増える",
      [scope({ "/a": ["GET"], "/b": ["GET"] })],
      [scope({ "/a": ["GET", "POST"], "/b": ["GET"] })],
      [scope({ "/a": ["POST"] })],
    ],
  ])("%sなら、更新せずに同意を待つ", async (_name, granted, requested, permissions) => {
    const { cloudflare } = await prepare(granted, requested);
    expect(await updateService()).toMatchObject({
      ok: true,
      updated: false,
      version: "0.1.0",
      pending: { version: "0.2.0", permissions },
    });
    expect(cloudflare.writes).toEqual([]);
  });

  test.each([
    ["変わらない", [BAN], [BAN]],
    ["減る", [BAN, scope({ "/a": ["GET"] })], [BAN]],
    ["全許可から絞られる", [BOT], [BAN]],
    ["書き方だけが変わる", [scope({ "/a": ["GET", "POST"] })], [scope({ "/a": ["POST"] }), scope({ "/a": ["GET"] })]],
  ])("権限が%sなら、同意なしで更新する", async (_name, granted, requested) => {
    await prepare(granted, requested);
    expect(await updateService()).toMatchObject({ ok: true, updated: true, version: "0.2.0" });
  });

  test("同意したら、自動更新を停止中でも更新する", async () => {
    await prepare([], [BAN]);
    await env.KV.put("updater:settings", JSON.stringify({ paused: true }));
    expect(await requestUpdate([BAN])).toMatchObject({ ok: true, updated: true, version: "0.2.0" });
  });

  test("同意した後にさらに権限が増えていたら、もう一度同意を待つ", async () => {
    const { cloudflare } = await prepare([], [BAN, BOT]);
    expect(await requestUpdate([BAN])).toMatchObject({ updated: false, pending: { permissions: [BOT] } });
    expect(cloudflare.writes).toEqual([]);
  });
});
