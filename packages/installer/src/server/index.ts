import { messageOf } from "hiyocord-shared/cloudflare";
import { type Context, Hono } from "hono";
import { createMiddleware } from "hono/factory";
import type { SetupEvent } from "../shared/events.ts";
import { FORMS, type SetupKind } from "../shared/forms.ts";
import { type PendingLogin, saveLogin, saveSession, takeLogin, takeSession } from "./login.ts";
import { authorizeUrl, exchangeCode, type OAuthClient, randomToken, revokeToken } from "./oauth.ts";
import { findAccountId, install, repair } from "./setup.ts";
import { planUninstall, uninstall } from "./uninstall.ts";

const EXPIRED = "ログインの有効期限が切れたか、処理済みです。最初からやり直してください";

interface Env {
  OAUTH_CLIENT_ID: string;
}

const getOAuthClient = (url: string, env: Env): OAuthClient => ({
  clientId: env.OAUTH_CLIENT_ID,
  redirectUri: new URL("/callback", url).href,
});

/** 他のサイトからのリクエストを拒否する */
const requireSameOrigin = createMiddleware(async (c, next) => {
  if (c.req.header("Origin") !== new URL(c.req.url).origin) {
    return c.json({ error: "この操作はできません" }, 403);
  }
  await next();
});

const app = new Hono<{ Bindings: Env }>();
app.use("/api/*", requireSameOrigin);

/** 入力をCookieに保存し、ログイン画面のURLを返す */
app.post("/api/login", async (c) => {
  const client = getOAuthClient(c.req.url, c.env);
  if (!client.clientId) {
    return c.json({ error: `準備中です。OAuthアプリのRedirect URLは ${client.redirectUri} です` }, 503);
  }

  const body = await c.req.json<{ kind: SetupKind; values: Record<string, string> }>();
  const fields = Object.hasOwn(FORMS, body.kind) ? FORMS[body.kind] : [];
  const values: Record<string, string> = {};
  for (const { name, label, pattern, isOptional } of fields) {
    const value = String(body.values?.[name] ?? "").trim();
    if (!value && isOptional) {
      continue;
    }
    if (!new RegExp(`^(?:${pattern})$`).test(value)) {
      return c.json({ error: `「${label}」の形式が正しくありません` }, 400);
    }
    values[name] = value;
  }
  if (!values.name) {
    return c.json({ error: "入力が足りません" }, 400);
  }

  const login: PendingLogin = { kind: body.kind, values, state: randomToken(), verifier: randomToken() };
  saveLogin(c, login);
  return c.json({ url: authorizeUrl(client, login.state, login.verifier) });
});

type Send = (event: SetupEvent) => void;

/** 処理の進捗を、1行ずつ送信する */
function stream(c: Context, work: (send: Send) => Promise<void>) {
  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
  const writer = writable.getWriter();
  const encoder = new TextEncoder();
  // ブラウザが閉じられると書き込めなくなるが、クリーンアップは続行する
  const send: Send = (event) => void writer.write(encoder.encode(`${JSON.stringify(event)}\n`)).catch(() => {});
  c.executionCtx.waitUntil(work(send).finally(() => writer.close().catch(() => {})));
  return c.body(readable, 200, { "Content-Type": "application/x-ndjson", "Cache-Control": "no-store" });
}

/** ログイン後にデプロイを実行し、進捗を送信する。アンインストールでは、削除するものの一覧だけを返す */
app.post("/api/setup", async (c) => {
  const { code, state } = await c.req.json<{ code: string; state: string }>();
  const login = takeLogin(c);
  if (!login || login.state !== state) {
    return c.json({ error: EXPIRED }, 400);
  }
  const client = getOAuthClient(c.req.url, c.env);
  const { signal } = c.req.raw;
  if (login.kind !== "uninstall") {
    return stream(c, (send) => runSetup(client, code, login, send, signal));
  }

  let token: string | undefined;
  let result: SetupEvent;
  try {
    token = await exchangeCode(client, code, login.verifier);
    const accountId = await findAccountId(token);
    const { name = "" } = login.values;
    const account = { ACCOUNT_ID: accountId, UPDATE_TOKEN: token };
    result = { type: "confirm", plan: await planUninstall({ account, name, log: () => {}, signal }) };
    saveSession(c, { name, accountId, token });
  } catch (e) {
    result = { type: "failed", message: messageOf(e) };
    if (token) {
      await revokeToken(client, token).catch(() => {});
    }
  }
  return stream(c, async (send) => send(result));
});

/** 利用者が一覧を確認した後に、削除を実行する */
app.post("/api/uninstall", async (c) => {
  const body = await c.req.json<{ services?: unknown; deletesData?: unknown }>();
  const session = takeSession(c);
  if (!session) {
    return c.json({ error: EXPIRED }, 400);
  }
  const { name, accountId, token } = session;
  const account = { ACCOUNT_ID: accountId, UPDATE_TOKEN: token };
  const confirmed = {
    services: Array.isArray(body.services) ? body.services.map(String) : [],
    deletesData: body.deletesData === true,
  };
  return stream(c, (send) =>
    runWithToken(getOAuthClient(c.req.url, c.env), token, send, async (log) => ({
      type: "done",
      kind: "uninstall",
      ...(await uninstall({ account, name, log, signal: c.req.raw.signal }, confirmed)),
    })),
  );
});

/** 確認の画面を閉じたら、何も削除せずに、ログインで取得した権限を失効させる */
app.post("/api/cancel", async (c) => {
  const session = takeSession(c);
  if (session) {
    await revokeToken(getOAuthClient(c.req.url, c.env), session.token);
  }
  return c.body(null, 204);
});

async function runSetup(
  client: OAuthClient,
  code: string,
  { kind, values, verifier }: PendingLogin,
  send: Send,
  signal: AbortSignal,
) {
  let token: string;
  try {
    token = await exchangeCode(client, code, verifier);
  } catch (e) {
    send({ type: "failed", message: messageOf(e) });
    return;
  }
  await runWithToken(client, token, send, async (log) => {
    const { name = "", domain, ...secrets } = values;
    const account = { ACCOUNT_ID: await findAccountId(token), UPDATE_TOKEN: token };
    const options = { account, name, log, signal };
    return kind === "install"
      ? { type: "done", kind, ...(await install(options, secrets, domain)) }
      : { type: "done", kind: "repair", ...(await repair(options)) };
  });
}

/** 処理の結果にかかわらず、ログインで取得した権限を失効させてから、結果を送信する */
async function runWithToken(
  client: OAuthClient,
  token: string,
  send: Send,
  work: (log: (message: string) => void) => Promise<SetupEvent>,
) {
  const log = (message: string) => send({ type: "progress", message });
  const result = await work(log).catch((e): SetupEvent => ({ type: "failed", message: messageOf(e) }));
  await revokeToken(client, token).catch((e) => log(messageOf(e)));
  send(result);
}

export default app;
