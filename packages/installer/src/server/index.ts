import { messageOf } from "hiyocord-shared/cloudflare";
import { Hono } from "hono";
import { createMiddleware } from "hono/factory";
import type { SetupEvent } from "../shared/events.ts";
import { FORMS, type SetupKind } from "../shared/forms.ts";
import { type PendingLogin, saveLogin, takeLogin } from "./login.ts";
import { authorizeUrl, exchangeCode, type OAuthClient, randomToken, revokeToken } from "./oauth.ts";
import { findAccountId, install, repair } from "./setup.ts";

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

/** ログイン後にデプロイを実行し、進捗を送信する */
app.post("/api/setup", async (c) => {
  const { code, state } = await c.req.json<{ code: string; state: string }>();
  const login = takeLogin(c);
  if (!login || login.state !== state) {
    return c.json({ error: "ログインの有効期限が切れたか、処理済みです。最初からやり直してください" }, 400);
  }

  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
  const writer = writable.getWriter();
  const encoder = new TextEncoder();
  // ブラウザが閉じられると書き込めなくなるが、クリーンアップは続行する
  const send = (event: SetupEvent) => void writer.write(encoder.encode(`${JSON.stringify(event)}\n`)).catch(() => {});

  const client = getOAuthClient(c.req.url, c.env);
  const work = runSetup(client, code, login, send, c.req.raw.signal).finally(() => writer.close().catch(() => {}));
  c.executionCtx.waitUntil(work);
  return c.body(readable, 200, { "Content-Type": "application/x-ndjson", "Cache-Control": "no-store" });
});

async function runSetup(
  client: OAuthClient,
  code: string,
  { kind, values, verifier }: PendingLogin,
  send: (event: SetupEvent) => void,
  signal: AbortSignal,
) {
  let token: string | undefined;
  let result: SetupEvent;
  try {
    token = await exchangeCode(client, code, verifier);
    const { name = "", domain, ...secrets } = values;
    const account = { ACCOUNT_ID: await findAccountId(token), UPDATE_TOKEN: token };
    const log = (message: string) => send({ type: "progress", message });
    const options = { account, name, log, signal };
    const setup = kind === "install" ? await install(options, secrets, domain) : await repair(options);
    result = { type: "done", kind, ...setup };
  } catch (e) {
    result = { type: "failed", message: messageOf(e) };
  }

  if (token) {
    await revokeToken(client, token).catch((e) => send({ type: "progress", message: messageOf(e) }));
  }
  send(result);
}

export default app;
