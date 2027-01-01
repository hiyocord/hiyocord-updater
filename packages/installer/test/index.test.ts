import { describe, expect, test, vi } from "vitest";
import { fakeInternet, login, plan, post, setup, uninstall } from "./fake.ts";

const VALUES = {
  name: "nexus",
  DISCORD_APPLICATION_ID: "1".repeat(18),
  DISCORD_PUBLIC_KEY: "a".repeat(64),
  DISCORD_CLIENT_SECRET: "client-secret-value",
  DISCORD_BOT_TOKEN: "b".repeat(60),
  LOGIN_ALLOW_USER: "2".repeat(18),
};
const NEXUS_BINDINGS = [
  { type: "kv_namespace", name: "KV", namespace_id: "existing-kv" },
  { type: "secret_text", name: "NEXUS_PUBLIC_KEY" },
];

describe("新規セットアップ", () => {
  test("nexus、updater、updater loaderを作成する", async () => {
    const { cloudflare } = await fakeInternet();
    const { result } = await setup("install", VALUES);
    expect(result).toEqual({ type: "done", kind: "install", nexusUrl: "https://nexus.example" });

    expect(cloudflare.settings("nexus")).toMatchObject({ KV: "nexus", DISCORD_BOT_TOKEN: VALUES.DISCORD_BOT_TOKEN });
    const updater = cloudflare.settings("nexus-updater");
    expect(updater).toMatchObject({ KV: "nexus", UPDATE: "nexus-updater", SELF: "nexus-updater" });
    expect(JSON.parse(updater.NEXUS)).toMatchObject({ name: "nexus", url: "https://nexus.example" });
    const loader = cloudflare.settings("nexus-updater-loader");
    expect(JSON.parse(loader.UPDATER)).toMatchObject({ name: "nexus-updater", id: "hiyocord-updater" });
    expect([...cloudflare.workflows.keys()]).toEqual(["nexus-updater", "nexus-updater-loader"]);
  });

  test("配布中のupdaterを使い、更新の判定に使うバージョンを付ける", async () => {
    const { cloudflare } = await fakeInternet();
    await setup("install", VALUES);
    const readCode = (name: string) => atob(cloudflare.latestVersion(name).upload.modules[0].content_base64).trim();
    expect(readCode("nexus-updater")).toBe("// updater");
    expect(readCode("nexus-updater-loader")).toBe("// loader");
    expect(cloudflare.latestVersion("nexus-updater").tag).toBe("0.2.0");
  });

  test("updater loaderのトークンでは、updaterだけを変更できる", async () => {
    const { cloudflare } = await fakeInternet();
    await setup("install", VALUES);
    const token = cloudflare.tokens.find((it) => it.name === "nexus-updater-loader");
    expect(token?.policies).toMatchObject([
      {
        permission_groups: [{ id: "Individual Workers Editor" }],
        resources: { "com.cloudflare.api.account.account": { "com.cloudflare.edge.worker.script.nexus-updater": "*" } },
      },
    ]);
  });

  test("シークレットを画面に出力せず、ログインで取得した権限を失効させる", async () => {
    const { cloudflare, login } = await fakeInternet();
    const { text } = await setup("install", VALUES);
    expect(text).not.toMatch(/client-secret-value|b{60}|oauth-secret|secret-of-/);
    expect(JSON.stringify(cloudflare.settings("nexus-updater"))).not.toMatch(/client-secret-value|b{60}|oauth-secret/);
    expect(login.isActive).toBe(false);
  });

  test("デプロイが終わった後に、独自ドメインをnexusに割り当てる", async () => {
    const { cloudflare } = await fakeInternet();
    const { result } = await setup("install", { ...VALUES, domain: "bot.example.com" });
    expect(result).toEqual({
      type: "done",
      kind: "install",
      nexusUrl: "https://bot.example.com",
      fallbackUrl: "https://nexus.example",
    });
    expect([...cloudflare.domains]).toEqual([["bot.example.com", "nexus"]]);
    expect(cloudflare.settings("nexus")).not.toHaveProperty("domain");
    expect((await setup("install", { ...VALUES, name: "another", domain: "" })).result).toMatchObject({
      nexusUrl: "https://another.example",
    });
    expect(cloudflare.domains.size).toBe(1);
  });

  test("独自ドメインを割り当てられなくても、デプロイを取り消さない", async () => {
    const { cloudflare } = await fakeInternet();
    cloudflare.domains.set("bot.example.com", "other");
    const { result } = await setup("install", { ...VALUES, domain: "bot.example.com" });
    expect(result).toEqual({
      type: "done",
      kind: "install",
      nexusUrl: "https://nexus.example",
      domainError: expect.stringContaining("使われています"),
    });
    expect(cloudflare.workers.size).toBe(3);
    expect(cloudflare.domains.get("bot.example.com")).toBe("other");
  });

  test("updaterの警告を表示する", async () => {
    const { cloudflare } = await fakeInternet();
    cloudflare.instances = [{ status: "complete", output: { updated: true, version: "0.4.1", warning: "注意" } }];
    expect((await setup("install", VALUES)).result).toMatchObject({ type: "done", warning: "注意" });
  });

  test("作成直後のWorkerが見つからなければ、再試行する", async () => {
    const { cloudflare } = await fakeInternet();
    cloudflare.instances.unshift({ status: "errored", error: { message: "Worker not found." } });
    expect((await setup("install", VALUES)).result?.type).toBe("done");
  });

  test("失敗したら、作成したリソースをすべて削除する", async () => {
    const { cloudflare, login } = await fakeInternet();
    cloudflare.instances = [{ status: "errored", error: { message: "動作を確認できません" } }];
    const { result } = await setup("install", VALUES);
    expect(result).toEqual({ type: "failed", message: "動作を確認できません" });
    expect(cloudflare.workers.size + cloudflare.namespaces.size + cloudflare.workflows.size).toBe(0);
    expect(cloudflare.tokens).toEqual([]);
    expect(login.isActive).toBe(false);
  });

  test("利用者が画面を閉じたら、作成したリソースを削除し、ログインで取得した権限を失効させる", async () => {
    const { cloudflare, login } = await fakeInternet();
    const controller = new AbortController();
    const addWorker = cloudflare.addWorker.bind(cloudflare);
    cloudflare.addWorker = (...args) => {
      controller.abort();
      return addWorker(...args);
    };
    await setup("install", VALUES, controller.signal);
    expect(cloudflare.workers.size + cloudflare.namespaces.size).toBe(0);
    expect(login.isActive).toBe(false);
  });

  test("nexusの更新を待っている間に画面を閉じても、すぐにクリーンアップする", async () => {
    const { cloudflare, login } = await fakeInternet({ isWaitingForever: true });
    const controller = new AbortController();
    const running = setup("install", VALUES, controller.signal);
    await vi.waitFor(() => expect(cloudflare.writes).toContain("POST /workflows/nexus-updater/instances"));
    controller.abort();
    await running;
    expect(cloudflare.workers.size + cloudflare.namespaces.size).toBe(0);
    expect(login.isActive).toBe(false);
  });

  test("削除できなかったリソースがあれば、完了したと表示しない", async () => {
    const { cloudflare } = await fakeInternet();
    cloudflare.instances = [{ status: "errored", error: { message: "失敗" } }];
    cloudflare.failAlways("DELETE /tokens/");
    const { text } = await setup("install", VALUES);
    expect(text).toContain("削除できませんでした");
    expect(text).not.toContain("作成したリソースを削除しました");
  });

  test("タイムアウトしても、外部通信の回数は無料プランの上限に収まる", async () => {
    const { cloudflare, fetch, login } = await fakeInternet({ readyAfter: 4 });
    cloudflare.instances = [{ status: "running" }];
    const { result } = await setup("install", VALUES);
    expect(result).toMatchObject({ message: expect.stringContaining("タイムアウトしました") });
    // release.jsonとbundle.tar.gzは、GitHubが1回ずつ転送する
    const redirects = 2;
    expect(fetch.mock.calls.length + redirects).toBeLessThanOrEqual(50);
    expect(login.isActive).toBe(false);
  });

  test("同じ名前のKVがあれば、別の名前のKVを作成する", async () => {
    const { cloudflare } = await fakeInternet();
    cloudflare.namespaces.add("nexus");
    expect((await setup("install", VALUES)).result?.type).toBe("done");
    expect(cloudflare.settings("nexus").KV).toMatch(/^nexus-[0-9a-f]{8}$/);
  });

  test("セットアップに失敗しても、既存の同じ名前のKVは削除しない", async () => {
    const { cloudflare } = await fakeInternet();
    cloudflare.namespaces.add("nexus");
    cloudflare.instances = [{ status: "errored", error: { message: "失敗" } }];
    expect((await setup("install", VALUES)).result?.type).toBe("failed");
    expect([...cloudflare.namespaces]).toEqual(["nexus"]);
  });

  test("同じ名前のWorkerがあれば、何も変更しない", async () => {
    const { cloudflare } = await fakeInternet();
    cloudflare.addWorker("nexus-updater");
    expect((await setup("install", VALUES)).result).toMatchObject({ message: expect.stringContaining("既にあります") });
    expect(cloudflare.writes).toEqual([]);
  });

  test.each([
    [[], "利用できるアカウントがありません"],
    [["a", "b"], "1つだけ選んで"],
  ])("許可されたアカウントが1つでなければ、何も作成しない", async (accounts, message) => {
    const { cloudflare } = await fakeInternet({ accounts });
    expect((await setup("install", VALUES)).result).toMatchObject({ message: expect.stringContaining(message) });
    expect(cloudflare.writes).toEqual([]);
  });
});

describe("自動更新を復旧する", () => {
  test("updaterだけを再デプロイし、古いトークンを削除する", async () => {
    const { cloudflare } = await fakeInternet();
    cloudflare.addWorker("nexus", "0.4.1", NEXUS_BINDINGS);
    const grant = (...names: string[]) => [{ permission_groups: names.map((id) => ({ id })) }];
    cloudflare.tokens = [
      { id: "old", name: "nexus-updater", policies: grant("Workers Admin", "Workers KV Storage Write") },
      { id: "old-loader", name: "nexus-updater-loader", policies: grant("Individual Workers Editor") },
      { id: "same-name", name: "nexus-updater", policies: grant("DNS Write") },
      { id: "unrelated", name: "other", policies: grant("Workers Admin") },
    ];
    const { text, result } = await setup("repair", { name: "nexus" });
    expect(result?.type).toBe("done");
    expect(text).toContain("権限の異なるトークンは削除していません");
    expect(cloudflare.workers.get("nexus")?.versions).toHaveLength(1);
    expect(cloudflare.settings("nexus-updater").KV).toBe("existing-kv");
    expect(cloudflare.tokens.map((it) => it.id)).toEqual([
      "same-name",
      "unrelated",
      "token-nexus-updater",
      "token-nexus-updater-loader",
    ]);
  });

  test("nexusの独自ドメインを引き継ぐ", async () => {
    const { cloudflare } = await fakeInternet();
    const text = JSON.stringify({ name: "nexus", url: "https://bot.example" });
    const nexus = { type: "plain_text", name: "NEXUS", text };
    cloudflare.addWorker("nexus", "0.4.1", NEXUS_BINDINGS);
    cloudflare.addWorker("nexus-updater", "0.1.0", [nexus]);
    expect((await setup("repair", { name: "nexus" })).result).toMatchObject({ nexusUrl: "https://bot.example" });
    expect(JSON.parse(cloudflare.settings("nexus-updater").NEXUS).url).toBe("https://bot.example");
  });

  test("失敗しても、デプロイ済みのリソースは削除しない", async () => {
    const { cloudflare } = await fakeInternet();
    cloudflare.addWorker("nexus", "0.4.1", NEXUS_BINDINGS);
    cloudflare.instances = [{ status: "errored", error: { message: "失敗" } }];
    expect((await setup("repair", { name: "nexus" })).result?.type).toBe("failed");
    expect([...cloudflare.workers.keys()]).toEqual(["nexus", "nexus-updater", "nexus-updater-loader"]);
  });

  test.each(["nexus-updater", "nexus-updater-loader"])("%sが別の用途のWorkerなら、何も変更しない", async (name) => {
    const { cloudflare } = await fakeInternet();
    cloudflare.addWorker("nexus", "0.4.1", NEXUS_BINDINGS);
    cloudflare.addWorker(name, "1.0.0");
    const { result } = await setup("repair", { name: "nexus" });
    expect(result).toMatchObject({ message: expect.stringContaining("hiyocordのWorkerではありません") });
    expect(cloudflare.writes).toEqual([]);
  });

  test("コードをアップロードする前に失敗したWorkerも、タグで判別して再デプロイする", async () => {
    const { cloudflare } = await fakeInternet();
    cloudflare.addWorker("nexus", "0.4.1", NEXUS_BINDINGS);
    cloudflare.failOnce("POST /tokens");
    expect((await setup("repair", { name: "nexus" })).result?.type).toBe("failed");
    expect(cloudflare.workers.get("nexus-updater")?.versions).toEqual([]);
    expect((await setup("repair", { name: "nexus" })).result?.type).toBe("done");
  });

  test("nexusでないWorkerには、何もしない", async () => {
    const { cloudflare } = await fakeInternet();
    cloudflare.addWorker("nexus", "1.0.0");
    const { result } = await setup("repair", { name: "nexus" });
    expect(result).toMatchObject({ message: expect.stringContaining("見つかりません") });
    expect(cloudflare.writes).toEqual([]);
  });
});

describe("アンインストールする", () => {
  /** サービスを接続したnexusを用意する */
  async function installed(services: Record<string, object[]> = {}) {
    const internet = await fakeInternet();
    const { cloudflare } = internet;
    await setup("install", VALUES);
    const bindings = Object.keys(services).map((service) => ({ type: "service", name: service, service }));
    const nexus = cloudflare.latestVersion("nexus");
    nexus.bindings.push({ type: "service", name: "UPDATER", service: "nexus-updater" }, ...bindings);
    for (const [name, resources] of Object.entries(services)) {
      cloudflare.addWorker(name, "1.0.0", resources as typeof nexus.bindings).tags = ["hiyocord-service:nexus"];
    }
    cloudflare.writes.length = 0;
    internet.fetch.mockClear();
    return internet;
  }
  const DATA = [
    { type: "d1", name: "DB", database_id: "id-of-db" },
    { type: "kv_namespace", name: "DATA", namespace_id: "data" },
    { type: "r2_bucket", name: "FILES", bucket_name: "files" },
    { type: "queue", name: "JOBS", queue_name: "jobs" },
    { type: "workflow", name: "FLOW", workflow_name: "flow" },
    { type: "secret_text", name: "API_KEY" },
  ];
  function addData(cloudflare: Awaited<ReturnType<typeof fakeInternet>>["cloudflare"]) {
    cloudflare.databases.set("id-of-db", []);
    cloudflare.namespaces.add("data");
    cloudflare.buckets.add("files");
    cloudflare.queues.set("jobs", [{ consumer_id: "1" }]);
    cloudflare.workflows.set("flow", {});
  }

  test("作成したものをすべて削除し、無関係なものは残す", async () => {
    const { cloudflare, login } = await installed({ "nexus-auth": [] });
    cloudflare.addWorker("other", "1.0.0");
    cloudflare.namespaces.add("other");
    cloudflare.tokens.push({ id: "unrelated", name: "other" });
    cloudflare.domains
      .set("bot.example.com", "nexus")
      .set("auth.example.com", "nexus-auth")
      .set("example.com", "other");
    const { result } = await uninstall();
    expect(result).toEqual({ type: "done", kind: "uninstall", remaining: [], kept: [], failed: [] });
    expect([...cloudflare.workers.keys()]).toEqual(["other"]);
    expect([...cloudflare.namespaces]).toEqual(["other"]);
    expect([...cloudflare.domains.keys()]).toEqual(["example.com"]);
    expect(cloudflare.workflows.size).toBe(0);
    expect(cloudflare.tokens.map((it) => it.id)).toEqual(["unrelated"]);
    expect(login.isActive).toBe(false);
  });

  test("指定しなければ、サービスのデータを残して一覧を表示する", async () => {
    const { cloudflare } = await installed({ "nexus-vote": DATA });
    addData(cloudflare);
    const { result } = await uninstall();
    expect(result).toMatchObject({
      kept: ["D1(id-of-db)", "KV(data)", "R2(files)", "Queue(jobs)"].map((it) => `nexus-voteの${it}`),
      failed: [],
    });
    expect(cloudflare.databases.size + cloudflare.buckets.size + cloudflare.queues.size).toBe(3);
    expect([...cloudflare.namespaces]).toEqual(["data"]);
    expect(cloudflare.workflows.size).toBe(0);
  });

  test("指定すれば、サービスのデータも削除する", async () => {
    const { cloudflare } = await installed({ "nexus-vote": DATA });
    addData(cloudflare);
    const { result } = await uninstall(true);
    expect(result).toMatchObject({ kept: [], failed: [] });
    expect(cloudflare.databases.size + cloudflare.buckets.size + cloudflare.queues.size).toBe(0);
    expect(cloudflare.namespaces.size + cloudflare.workflows.size).toBe(0);
  });

  test.each([
    [2, [], 0],
    [100, ["nexus-voteのR2(files)"], 1],
  ])("R2は空にしてから削除し、待ちきれなければ知らせる(確認%i回)", async (checks, failed, buckets) => {
    const { cloudflare } = await installed({ "nexus-vote": DATA });
    addData(cloudflare);
    cloudflare.files.set("files", checks);
    const { result } = await uninstall(true);
    expect(result).toMatchObject({ failed });
    expect(cloudflare.buckets.size).toBe(buckets);
    expect(cloudflare.workers.size).toBe(0);
  });

  test("データを残す場合は、R2を空にしない", async () => {
    const { cloudflare } = await installed({ "nexus-vote": DATA });
    addData(cloudflare);
    cloudflare.files.set("files", 1);
    await uninstall();
    expect(cloudflare.files.has("files")).toBe(true);
    expect(cloudflare.writes.filter((it) => it.includes("/r2/"))).toEqual([]);
  });

  test("データを削除できなければ、残りを削除してから知らせる", async () => {
    const { cloudflare } = await installed({ "nexus-vote": DATA });
    addData(cloudflare);
    cloudflare.failAlways("DELETE /r2/buckets/files");
    const { result } = await uninstall(true);
    expect(result).toMatchObject({ failed: ["nexus-voteのR2(files)"] });
    expect(cloudflare.workers.size).toBe(0);
  });

  test("サービスが多ければ無料プランの上限に収まるように分け、繰り返すとすべて削除する", async () => {
    const services = Object.fromEntries(
      Array.from({ length: 12 }, (_, i) => [`nexus-s${i}`, [{ type: "d1", name: "DB", database_id: `id-of-${i}` }]]),
    );
    const { cloudflare, fetch } = await installed(services);
    let runs = 0;
    for (let isDone = false; !isDone; runs++) {
      expect(runs).toBeLessThan(6);
      fetch.mockClear();
      const { plan: confirmed, cookie } = await plan();
      expect(fetch.mock.calls.length).toBeLessThanOrEqual(50);
      fetch.mockClear();
      const services = confirmed.services.map((it) => it.name);
      const { text } = await post("/api/uninstall", { services, deletesData: true }, { cookie });
      const result = JSON.parse(text.trim().split("\n").at(-1) ?? "");
      expect(result).toMatchObject({ type: "done", failed: [] });
      expect(fetch.mock.calls.length).toBeLessThanOrEqual(50);
      isDone = result.remaining.length === 0;
      expect(cloudflare.workers.has("nexus")).toBe(!isDone);
    }
    expect(runs).toBeGreaterThan(1);
    expect(cloudflare.workers.size).toBe(0);
  });

  test("途中で失敗しても、もう一度実行すると続きから削除する", async () => {
    const { cloudflare } = await installed({ "nexus-a": [], "nexus-b": [] });
    cloudflare.failOnce("DELETE /workers/workers/nexus-b");
    expect((await uninstall()).result?.type).toBe("failed");
    expect([...cloudflare.workers.keys()]).toEqual(["nexus", "nexus-b"]);
    expect((await uninstall()).result?.type).toBe("done");
    expect(cloudflare.workers.size).toBe(0);
  });

  test("hiyocordのサービスでないWorkerは、nexusに接続していても削除しない", async () => {
    const { cloudflare } = await installed({ custom: [] });
    (cloudflare.workers.get("custom") as { tags: string[] }).tags = [];
    expect((await uninstall(true)).result?.type).toBe("done");
    expect([...cloudflare.workers.keys()]).toEqual(["custom"]);
  });

  test("nexusでないWorkerや、別の用途のupdaterがあれば、何も削除しない", async () => {
    const { cloudflare } = await fakeInternet();
    cloudflare.addWorker("nexus", "1.0.0");
    expect((await setup("uninstall", { name: "nexus" })).result).toMatchObject({
      message: expect.stringContaining("見つかりません"),
    });
    cloudflare.addWorker("nexus", "0.4.1", NEXUS_BINDINGS);
    cloudflare.addWorker("nexus-updater", "1.0.0");
    expect((await setup("uninstall", { name: "nexus" })).result).toMatchObject({
      message: expect.stringContaining("hiyocordのWorkerではありません"),
    });
    expect(cloudflare.writes).toEqual([]);
  });

  test("確認するまでは何も削除せず、削除するものの一覧を返す", async () => {
    const { cloudflare, login } = await installed({
      "nexus-vote": [...DATA, { type: "durable_object_namespace", name: "ROOM" }],
      custom: [],
    });
    (cloudflare.workers.get("custom") as { tags: string[] }).tags = [];
    cloudflare.domains.set("bot.example.com", "nexus").set("vote.example.com", "nexus-vote");
    const { plan: result, text } = await plan();
    expect(result).toEqual({
      workers: ["nexus", "nexus-updater", "nexus-updater-loader"],
      domains: ["bot.example.com"],
      kvId: "nexus",
      tokens: ["nexus-updater", "nexus-updater-loader"],
      services: [
        {
          name: "nexus-vote",
          domains: ["vote.example.com"],
          workflows: ["Workflow(flow)"],
          data: ["D1(id-of-db)", "KV(data)", "R2(files)", "Queue(jobs)"],
          hasDurableObjects: true,
        },
      ],
      rest: [],
      excluded: ["custom"],
    });
    expect(cloudflare.writes).toEqual([]);
    expect(login.isActive).toBe(true);
    expect(text).not.toContain("oauth-secret");
  });

  test("確認せずにやめたら、何も削除せずに権限を失効させる", async () => {
    const { cloudflare, login } = await installed();
    const { cookie } = await plan();
    const { response } = await post("/api/cancel", {}, { cookie });
    expect(response.headers.get("Set-Cookie")).toMatch(/^__Host-session=;.*Max-Age=0/);
    expect(login.isActive).toBe(false);
    expect(cloudflare.writes).toEqual([]);
  });

  test("一覧を作れなければ、権限を失効させる", async () => {
    const { login } = await fakeInternet();
    expect((await setup("uninstall", { name: "nexus" })).result?.type).toBe("failed");
    expect(login.isActive).toBe(false);
  });

  test("一覧を表示した後に追加されたサービスは、削除しない", async () => {
    const { cloudflare } = await installed({ "nexus-a": [], "nexus-new": [] });
    const { cookie } = await plan();
    const { text } = await post("/api/uninstall", { services: ["nexus-a"] }, { cookie });
    expect(text).toContain('"remaining":["nexus-new"]');
    expect([...cloudflare.workers.keys()]).toEqual(["nexus", "nexus-new"]);
  });

  test("ログインしていないか、他のサイトからなら削除できない", async () => {
    const { cloudflare } = await installed();
    const { cookie } = await plan();
    expect((await post("/api/uninstall", { services: [] })).response.status).toBe(400);
    const options = { cookie, origin: "https://evil.example" };
    expect((await post("/api/uninstall", { services: [] }, options)).response.status).toBe(403);
    expect((await post("/api/cancel", {}, options)).response.status).toBe(403);
    expect(cloudflare.writes).toEqual([]);
  });
});

describe("ログイン", () => {
  test("他のサイトからは開始できない", async () => {
    const options = { origin: "https://evil.example" };
    expect((await post("/api/login", { kind: "install", values: VALUES }, options)).response.status).toBe(403);
    expect((await post("/api/setup", {}, options)).response.status).toBe(403);
  });

  test("入力の形式が正しくなければ、値を出力せずに拒否する", async () => {
    const values = { ...VALUES, DISCORD_BOT_TOKEN: "short-token" };
    const { response, text } = await post("/api/login", { kind: "install", values });
    expect(response.status).toBe(400);
    expect(text).toContain("Botのトークン");
    expect(text).not.toContain("short-token");
  });

  test("未定義の操作は拒否する", async () => {
    expect((await post("/api/login", { kind: "toString", values: {} })).response.status).toBe(400);
  });

  test("stateが一致しなければ拒否する", async () => {
    await fakeInternet();
    const { cookie } = await login({ kind: "install", values: VALUES });
    const { response } = await post("/api/setup", { code: "code", state: "wrong" }, { cookie });
    expect(response.status).toBe(400);
  });

  test("保存した入力は、一度使ったらブラウザから削除する", async () => {
    await fakeInternet();
    const { response } = await setup("install", VALUES);
    expect(response.headers.get("Set-Cookie")).toMatch(/^__Host-login=;.*Max-Age=0/);
  });
});
