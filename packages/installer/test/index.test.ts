import { expect, test, vi } from "vitest";
import { createApp, type Env } from "../src/index.ts";

const ORIGIN = "https://installer.example";
const app = createApp({ updater: "// updater", loader: "// loader", version: "0.1.0" }, async () => {});
const call = (path: string, init?: RequestInit, env: Env = { OAUTH_CLIENT_ID: "client" }) => app.fetch(new Request(`${ORIGIN}${path}`, init), env);
const login = (values: object, origin = ORIGIN) => call("/login", { method: "POST", headers: { Origin: origin }, body: new URLSearchParams({ ...values }) });

const INPUT = {
  kind: "install",
  name: "nexus",
  DISCORD_APPLICATION_ID: "1".repeat(18),
  DISCORD_PUBLIC_KEY: "a".repeat(64),
  DISCORD_CLIENT_SECRET: "client-secret-value",
  DISCORD_BOT_TOKEN: "b".repeat(60),
  LOGIN_ALLOW_USER: "2".repeat(18),
};

/** ログインから戻るまでを、ブラウザの代わりに行う */
async function submit(values: object) {
  const start = await login(values);
  const state = new URL(start.headers.get("Location")!).searchParams.get("state");
  const res = await call(`/callback?code=c&state=${state}`, { headers: { Cookie: start.headers.get("Set-Cookie")!.split(";")[0]! } });
  expect(res.headers.get("Set-Cookie")).toMatch(/^__Host-login=; .*Max-Age=0/);
  return { status: res.status, html: await res.text() };
}

/** Cloudflareの代わり。作られたものを覚える */
function fakeCloudflare(instances: object[] = [{ status: "complete", output: { updated: true, version: "0.4.1" } }], accounts = ["acc"]) {
  const existing = new Map<string, any>();
  const uploads = new Map<string, any>();
  const tokens = new Map<string, any>([["t-old", { name: "nexus-updater" }], ["t-other", { name: "other" }]]);
  let loggedIn = false;
  let seq = 0;
  const handle = (method: string, path: string, body: any): unknown => {
    const key = path.split("/").slice(0, 4).join("/");
    if (path === "/tokens/permission_groups") return ["Workers Admin", "Workers KV Storage Write", "Individual Workers Editor"].map((name) => ({ id: name, name }));
    if (path.startsWith("/tokens")) {
      if (method === "GET") return [...tokens].map(([id, it]) => ({ id, ...it }));
      if (method === "DELETE") return tokens.delete(path.split("/")[2]!);
      tokens.set(`t${++seq}`, body);
      return { id: `t${seq}`, value: `token-secret-${body.name}` };
    }
    if (path.endsWith("/instances")) return { id: "i" };
    if (path.includes("/instances/")) return instances.length > 1 ? instances.shift() : instances[0];
    if (path.endsWith("/deployments")) return { deployments: [{ versions: [{ version_id: "v1", percentage: 100 }] }] };
    if (path.includes("/versions")) return method === "POST" ? uploads.set(path.split("/")[3]!, body) && {} : uploads.get(path.split("/")[3]!);
    if (method === "DELETE") return existing.delete(key);
    if (method === "GET") return existing.get(key);
    const id = body.name ?? body.title;
    const created = { id, subdomain: { url: `https://${id}.example` } };
    existing.set(method === "PUT" ? key : path === "/workers/workers" ? `/workers/workers/${id}` : `/storage/kv/namespaces`, method === "PUT" ? body : created);
    return created;
  };
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = new URL(String(input));
    if (url.hostname === "dash.cloudflare.com") {
      loggedIn = url.pathname.endsWith("/token");
      return Response.json({ access_token: "oauth-secret" });
    }
    if (url.hostname !== "api.cloudflare.com") return new Response("installing");
    if (url.pathname === "/client/v4/accounts") return Response.json({ success: true, result: accounts.map((id) => ({ id })) });
    const result = handle(init!.method!, url.pathname.replace("/client/v4/accounts/acc", ""), init?.body && JSON.parse(String(init.body)));
    return Response.json({ success: result !== undefined, result }, { status: result === undefined ? 404 : 200 });
  });
  const values = (name: string) => Object.fromEntries(uploads.get(name).bindings.map((it: any) => [it.name, it.text ?? it.namespace_id ?? it.class_name]));
  return { existing, uploads, tokens, values, loggedIn: () => loggedIn };
}

test("nexus、updater、updater loaderを配置し、必要な権限だけを渡す", async () => {
  const cf = fakeCloudflare();
  const { status, html } = await submit(INPUT);
  expect(html).toMatch(/nexus 0\.4\.1 を配置し.*https:\/\/nexus\.example\/interactions/s);
  expect(status).toBe(200);

  expect(cf.values("nexus")).toMatchObject({ KV: "nexus", DISCORD_BOT_TOKEN: INPUT.DISCORD_BOT_TOKEN, NEXUS_SIGNATURE_ALGORITHM: "ed25519" });
  const updater = cf.values("nexus-updater");
  expect(updater).toMatchObject({ KV: "nexus", UPDATE: "UpdateWorkflow", SELF: "nexus-updater", CAN_INSTALL: "1", UPDATE_TOKEN: "token-secret-nexus-updater" });
  expect(JSON.parse(updater.TARGETS)).toEqual([{ name: "nexus", url: "https://nexus.example", id: "hiyocord-nexus", repository: "hiyocord/hiyocord-nexus" }]);
  const loader = cf.values("nexus-updater-loader");
  expect(loader).toMatchObject({ KV: "nexus", UPDATE_TOKEN: "token-secret-nexus-updater-loader" });
  expect(JSON.parse(loader.TARGET)).toEqual({ name: "nexus-updater", id: "hiyocord-updater", repository: "hiyocord/hiyocord-updater" });
  // updater loaderが新しい版かどうかを判断できるように、版を付ける
  expect(cf.uploads.get("nexus-updater").annotations).toEqual({ "workers/tag": "0.1.0" });

  const policies = Object.fromEntries([...cf.tokens.values()].map((it) => [it.name, it.policies?.[0]]));
  expect(policies["nexus-updater-loader"]).toMatchObject({
    permission_groups: [{ id: "Individual Workers Editor" }],
    resources: { "com.cloudflare.api.account.acc": { "com.cloudflare.edge.worker.script.nexus-updater": "*" } },
  });
  // Discordの値とトークンを、画面にもupdaterにも渡さない
  expect(html + JSON.stringify([updater, loader])).not.toMatch(/client-secret-value|b{60}|oauth-secret/);
  expect(html).not.toMatch(/token-secret/);
  expect(cf.loggedIn()).toBe(false);
});

test("作った直後のWorkerが見つからなければ、やり直す", async () => {
  fakeCloudflare([{ status: "errored", error: { message: "Worker not found." } }, { status: "complete", output: { updated: true, version: "0.4.1" } }]);
  expect((await submit(INPUT)).status).toBe(200);
});

test("失敗したら、作ったものをすべて消す", async () => {
  const cf = fakeCloudflare([{ status: "errored", error: { message: "動作を確認できません" } }]);
  const { status, html } = await submit(INPUT);
  expect(status).toBe(502);
  expect(html).toMatch(/作りかけのものを片付けた\n失敗: 動作を確認できません/);
  expect(cf.existing.size).toBe(0);
  expect([...cf.tokens.keys()]).toEqual(["t-old", "t-other"]);
  expect(cf.loggedIn()).toBe(false);
});

test("同じ名前のWorkerがあれば、何も変えない", async () => {
  const cf = fakeCloudflare();
  cf.existing.set("/workers/workers/nexus-updater", { id: "x", subdomain: {} });
  expect((await submit(INPUT)).html).toMatch(/既にあります/);
  expect([cf.existing.size, cf.uploads.size]).toEqual([1, 0]);
});

test("直すと、updaterだけを入れ直し、古いトークンを消す", async () => {
  const cf = fakeCloudflare([{ status: "complete", output: { updated: false, version: "0.4.1", reason: "最新です" } }]);
  expect((await submit({ kind: "repair", name: "nexus" })).html).toMatch(/nexusが見つかりません/);

  const nexus = { bindings: [{ type: "kv_namespace", name: "KV", namespace_id: "kv" }, { type: "secret_text", name: "NEXUS_PUBLIC_KEY" }] };
  for (const name of ["nexus", "nexus-updater"]) cf.existing.set(`/workers/workers/${name}`, { id: name, subdomain: { url: `https://${name}.example` } });
  cf.uploads.set("nexus", nexus);
  const { status, html } = await submit({ kind: "repair", name: "nexus" });
  expect(html).toMatch(/updaterが動いた: nexus 0\.4\.1/);
  expect(status).toBe(200);
  expect(cf.uploads.get("nexus")).toBe(nexus);
  expect(cf.values("nexus-updater").KV).toBe("kv");
  expect([...cf.tokens.values()].map((it) => it.name)).toEqual(["other", "nexus-updater", "nexus-updater-loader"]);
});

test("直している途中で失敗しても、配置済みのものは消さない", async () => {
  const cf = fakeCloudflare([{ status: "errored", error: { message: "失敗した" } }]);
  for (const name of ["nexus", "nexus-updater", "nexus-updater-loader"]) cf.existing.set(`/workers/workers/${name}`, { id: name, subdomain: { url: "" } });
  cf.uploads.set("nexus", { bindings: [{ type: "kv_namespace", name: "KV", namespace_id: "kv" }, { type: "secret_text", name: "NEXUS_PUBLIC_KEY" }] });
  expect((await submit({ kind: "repair", name: "nexus" })).html).toMatch(/失敗した/);
  expect(cf.existing.size).toBe(5);
});

test.each([[[], /使えるアカウントがありません/], [["a", "b"], /1つだけ選んで/]])("許可されたアカウントが1つでなければ、何も作らない", async (accounts, message) => {
  const cf = fakeCloudflare(undefined, accounts);
  expect((await submit(INPUT)).html).toMatch(message);
  expect([cf.existing.size, cf.loggedIn()]).toEqual([0, false]);
});

test("他のサイトからのログインや、途中からの呼び出しは断る", async () => {
  expect((await login(INPUT, "https://evil.example")).status).toBe(403);
  expect((await call("/callback?code=c&state=s")).status).toBe(400);
});

test("入力の形式が正しくなければ、値を出さずにやり直しを求める", async () => {
  const res = await login({ ...INPUT, name: "Bad/Name", DISCORD_BOT_TOKEN: "short-token" });
  expect(res.status).toBe(400);
  const html = await res.text();
  expect(html).toMatch(/配置する名前、Botのトークン/);
  expect(html).not.toMatch(/short-token|client-secret-value/);
});

test("エラーの内容を、HTMLとして解釈させない", async () => {
  const start = await login(INPUT);
  const state = new URL(start.headers.get("Location")!).searchParams.get("state");
  const res = await call(`/callback?state=${state}&error=%3Cscript%3E`, { headers: { Cookie: start.headers.get("Set-Cookie")!.split(";")[0]! } });
  expect(await res.text()).not.toContain("<script>");
});
