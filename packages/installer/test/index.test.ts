import { describe, expect, test, vi } from "vitest";
import { fakeInternet, login, post, setup } from "./fake.ts";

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

describe("配置する", () => {
  test("nexus、updater、updater loaderを作る", async () => {
    const { cloudflare } = await fakeInternet();
    const { result } = await setup("install", VALUES);
    expect(result).toEqual({ type: "done", kind: "install", nexusUrl: "https://nexus.example" });

    expect(cloudflare.settings("nexus")).toMatchObject({ KV: "nexus", DISCORD_BOT_TOKEN: VALUES.DISCORD_BOT_TOKEN });
    const updater = cloudflare.settings("nexus-updater");
    expect(updater).toMatchObject({ KV: "nexus", UPDATE: "UpdateWorkflow", SELF: "nexus-updater" });
    expect(JSON.parse(updater.NEXUS)).toMatchObject({ name: "nexus", url: "https://nexus.example" });
    const loader = cloudflare.settings("nexus-updater-loader");
    expect(JSON.parse(loader.UPDATER)).toMatchObject({ name: "nexus-updater", id: "hiyocord-updater" });
    expect([...cloudflare.workflows.keys()]).toEqual(["nexus-updater", "nexus-updater-loader"]);
  });

  test("配布中のupdaterを使い、更新の判断に使う版を付ける", async () => {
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

  test("秘密の値を画面に出さず、ログインで得た権限を失効させる", async () => {
    const { cloudflare, login } = await fakeInternet();
    const { text } = await setup("install", VALUES);
    expect(text).not.toMatch(/client-secret-value|b{60}|oauth-secret|secret-of-/);
    expect(JSON.stringify(cloudflare.settings("nexus-updater"))).not.toMatch(/client-secret-value|b{60}|oauth-secret/);
    expect(login.isActive).toBe(false);
  });

  test("updaterの警告を伝える", async () => {
    const { cloudflare } = await fakeInternet();
    cloudflare.instances = [{ status: "complete", output: { updated: true, version: "0.4.1", warning: "注意" } }];
    expect((await setup("install", VALUES)).result).toMatchObject({ type: "done", warning: "注意" });
  });

  test("作った直後のWorkerが見つからなければ、やり直す", async () => {
    const { cloudflare } = await fakeInternet();
    cloudflare.instances.unshift({ status: "errored", error: { message: "Worker not found." } });
    expect((await setup("install", VALUES)).result?.type).toBe("done");
  });

  test("失敗したら、作ったものをすべて消す", async () => {
    const { cloudflare, login } = await fakeInternet();
    cloudflare.instances = [{ status: "errored", error: { message: "動作を確認できません" } }];
    const { result } = await setup("install", VALUES);
    expect(result).toEqual({ type: "failed", message: "動作を確認できません" });
    expect(cloudflare.workers.size + cloudflare.namespaces.size + cloudflare.workflows.size).toBe(0);
    expect(cloudflare.tokens).toEqual([]);
    expect(login.isActive).toBe(false);
  });

  test("利用者が画面を閉じたら、作ったものを消して、ログインで得た権限を失効させる", async () => {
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

  test("nexusの更新を待っている間に画面を閉じても、すぐに片付ける", async () => {
    const { cloudflare, login } = await fakeInternet({ isWaitingForever: true });
    const controller = new AbortController();
    const running = setup("install", VALUES, controller.signal);
    await vi.waitFor(() => expect(cloudflare.writes).toContain("POST /workflows/nexus-updater/instances"));
    controller.abort();
    await running;
    expect(cloudflare.workers.size + cloudflare.namespaces.size).toBe(0);
    expect(login.isActive).toBe(false);
  });

  test("消せなかったものがあれば、片付いたことにしない", async () => {
    const { cloudflare } = await fakeInternet();
    cloudflare.instances = [{ status: "errored", error: { message: "失敗" } }];
    cloudflare.failAlways("DELETE /tokens/");
    const { text } = await setup("install", VALUES);
    expect(text).toContain("消せませんでした");
    expect(text).not.toContain("削除しました");
  });

  test("時間内に終わらなくても、外部通信の回数は無料プランの上限に収まる", async () => {
    const { cloudflare, fetch, login } = await fakeInternet({ readyAfter: 4 });
    cloudflare.instances = [{ status: "running" }];
    const { result } = await setup("install", VALUES);
    expect(result).toMatchObject({ message: expect.stringContaining("時間内に終わりませんでした") });
    // release.jsonとbundle.tar.gzは、GitHubが1回ずつ転送する
    const redirects = 2;
    expect(fetch.mock.calls.length + redirects).toBeLessThanOrEqual(50);
    expect(login.isActive).toBe(false);
  });

  test("同じ名前のWorkerがあれば、何も変えない", async () => {
    const { cloudflare } = await fakeInternet();
    cloudflare.addWorker("nexus-updater");
    expect((await setup("install", VALUES)).result).toMatchObject({ message: expect.stringContaining("既にあります") });
    expect(cloudflare.writes).toEqual([]);
  });

  test.each([
    [[], "使えるアカウントがありません"],
    [["a", "b"], "1つだけ選んで"],
  ])("許可されたアカウントが1つでなければ、何も作らない", async (accounts, message) => {
    const { cloudflare } = await fakeInternet({ accounts });
    expect((await setup("install", VALUES)).result).toMatchObject({ message: expect.stringContaining(message) });
    expect(cloudflare.writes).toEqual([]);
  });
});

describe("自動更新を直す", () => {
  test("updaterだけをデプロイし直し、古いトークンを消す", async () => {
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
    expect(text).toContain("権限の違うトークンは残しました");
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

  test("失敗しても、配置済みのものは消さない", async () => {
    const { cloudflare } = await fakeInternet();
    cloudflare.addWorker("nexus", "0.4.1", NEXUS_BINDINGS);
    cloudflare.instances = [{ status: "errored", error: { message: "失敗" } }];
    expect((await setup("repair", { name: "nexus" })).result?.type).toBe("failed");
    expect([...cloudflare.workers.keys()]).toEqual(["nexus", "nexus-updater", "nexus-updater-loader"]);
  });

  test.each(["nexus-updater", "nexus-updater-loader"])("%sが別の用途のWorkerなら、何も変えない", async (name) => {
    const { cloudflare } = await fakeInternet();
    cloudflare.addWorker("nexus", "0.4.1", NEXUS_BINDINGS);
    cloudflare.addWorker(name, "1.0.0");
    const { result } = await setup("repair", { name: "nexus" });
    expect(result).toMatchObject({ message: expect.stringContaining("hiyocordのものではないWorker") });
    expect(cloudflare.writes).toEqual([]);
  });

  test("コードをアップロードする前に失敗したWorkerも、タグで見分けてデプロイし直す", async () => {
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

describe("ログイン", () => {
  test("他のサイトからは始められない", async () => {
    const options = { origin: "https://evil.example" };
    expect((await post("/api/login", { kind: "install", values: VALUES }, options)).response.status).toBe(403);
    expect((await post("/api/setup", {}, options)).response.status).toBe(403);
  });

  test("入力の形式が正しくなければ、値を出さずに断る", async () => {
    const values = { ...VALUES, DISCORD_BOT_TOKEN: "short-token" };
    const { response, text } = await post("/api/login", { kind: "install", values });
    expect(response.status).toBe(400);
    expect(text).toContain("Botのトークン");
    expect(text).not.toContain("short-token");
  });

  test("知らない種類の操作は断る", async () => {
    expect((await post("/api/login", { kind: "toString", values: {} })).response.status).toBe(400);
  });

  test("stateが違えば断る", async () => {
    await fakeInternet();
    const { cookie } = await login({ kind: "install", values: VALUES });
    const { response } = await post("/api/setup", { code: "code", state: "wrong" }, { cookie });
    expect(response.status).toBe(400);
  });

  test("預けた入力は、一度使ったらブラウザから消す", async () => {
    await fakeInternet();
    const { response } = await setup("install", VALUES);
    expect(response.headers.get("Set-Cookie")).toMatch(/^__Host-login=;.*Max-Age=0/);
  });
});
