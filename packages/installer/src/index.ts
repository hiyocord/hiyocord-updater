import { messageOf } from "../../updater/src/cloudflare.ts";
import { type Form, INSTALL, parseForm, REPAIR } from "./forms.ts";
import { install, type Options, repair, type Sources } from "./install.ts";
import { authorizeUrl, createLogin, exchangeCode, type Login, revoke } from "./oauth.ts";
import { renderPage } from "./page.ts";

export interface Env {
  CLOUDFLARE_ACCOUNT_ID?: string;
  OAUTH_CLIENT_ID?: string;
}

/** Cloudflare Accessが認証したリクエストにだけ `access` が付く */
export interface Context {
  access?: object;
}

const FORMS: Record<Form["kind"], Form> = { install: INSTALL, repair: REPAIR };

/** ログインから戻るまで、入力をブラウザに預ける。アクセストークンは保存しない */
const COOKIE = "__Host-login";
interface Pending {
  kind: Form["kind"];
  login: Login;
  values: Record<string, string>;
}

/** @param sources 利用者のCloudflareに置くコード */
export const createWorker = (sources: Sources, wait?: Options["wait"]) => ({
  async fetch(request: Request, env: Env, ctx: Context): Promise<Response> {
    if (!ctx.access) return new Response("Cloudflare Accessでの認証が必要です", { status: 403 });

    const url = new URL(request.url);
    const redirectUri = `${url.origin}/callback`;
    const { OAUTH_CLIENT_ID: clientId, CLOUDFLARE_ACCOUNT_ID: accountId } = env;
    if (!clientId || !accountId) {
      return page({ message: "OAUTH_CLIENT_IDとCLOUDFLARE_ACCOUNT_IDを設定してください。", details: `OAuthアプリのRedirect URLs: ${redirectUri}` });
    }

    switch (`${request.method} ${url.pathname}`) {
      case "GET /":
        return page({ message: "hiyocordを、あなたのCloudflareで動かします。", links: [
          { href: "/install", label: "配置する" },
          { href: "/repair", label: "自動更新を直す" },
        ] });
      case "GET /install":
        return page({ message: "先にDiscord Developer Portalでアプリを作り、値を入力してください。入力した値は、あなたのWorkerにだけ保存します。", form: INSTALL });
      case "GET /repair":
        return page({ message: "配置済みのnexusに、updaterを入れ直します。nexusの設定とデータは変わりません。", form: REPAIR });
      case "POST /login":
        // 他のサイトから操作を始めさせない
        if (request.headers.get("Origin") !== url.origin) return new Response(null, { status: 403 });
        return startLogin(new URLSearchParams(await request.text()), clientId, redirectUri);
      case "GET /callback":
        return callback(request, url.searchParams);
      default:
        return new Response(null, { status: 404 });
    }

    async function callback(request: Request, params: URLSearchParams) {
      const pending = readCookie(request);
      if (!pending || params.get("state") !== pending.login.state) {
        return page({ message: "ログインの有効期限が切れたか、処理済みです。最初からやり直してください。", status: 400 });
      }
      const code = params.get("code");
      if (!code) {
        return page({ message: "許可されませんでした。", details: `${params.get("error") ?? ""} ${params.get("error_description") ?? ""}`, status: 400 });
      }

      const lines: string[] = [];
      const log = (line: string) => void lines.push(line);
      let token: string | undefined;
      let nexus: string | undefined;
      try {
        token = await exchangeCode(clientId!, redirectUri, code, pending.login);
        const { name = "", ...secrets } = pending.values;
        const options: Options = { accountId: accountId!, token, name, sources, log, wait };
        nexus = pending.kind === "install" ? await install(options, secrets) : await repair(options);
        if (pending.kind === "install") {
          log(`\nDiscord Developer Portalで、次の2つを設定してください。\nInteractions Endpoint URL: ${nexus}/interactions\nOAuth2のRedirects: ${nexus}/callback`);
        }
      } catch (e) {
        log(`失敗: ${messageOf(e)}`);
      }
      if (token) await revoke(clientId!, token).catch((e: unknown) => log(messageOf(e)));
      return page({
        message: nexus ? "完了しました。" : "失敗しました。",
        details: lines.join("\n"),
        links: nexus ? [{ href: nexus, label: "nexusの管理画面を開く" }] : undefined,
        status: nexus ? 200 : 502,
      });
    }
  },
});

function startLogin(params: URLSearchParams, clientId: string, redirectUri: string) {
  const form = params.get("kind") === "repair" ? FORMS.repair : FORMS.install;
  const { values, invalid } = parseForm(form, params);
  if (invalid.length) return page({ message: `入力の形式が正しくありません: ${invalid.join("、")}`, form, status: 400 });

  const pending: Pending = { kind: form.kind, login: createLogin(), values };
  return new Response(null, {
    status: 303,
    headers: {
      Location: authorizeUrl(clientId, redirectUri, pending.login),
      "Cache-Control": "no-store",
      "Set-Cookie": setCookie(Buffer.from(JSON.stringify(pending)).toString("base64url"), 600),
    },
  });
}

/** ログインに進むとき以外は、預けた入力を消す */
function page({ status = 200, ...content }: Parameters<typeof renderPage>[0] & { status?: number }) {
  return new Response(renderPage(content), {
    status,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'",
      // no-referrerにすると、フォーム送信のOriginがnullになる
      "Referrer-Policy": "same-origin",
      "Set-Cookie": setCookie("", 0),
    },
  });
}

const setCookie = (value: string, maxAge: number) => `${COOKIE}=${value}; Path=/; Max-Age=${maxAge}; Secure; HttpOnly; SameSite=Lax`;

function readCookie(request: Request): Pending | undefined {
  const value = request.headers.get("Cookie")?.split(/;\s*/).find((it) => it.startsWith(`${COOKIE}=`))?.slice(COOKIE.length + 1);
  try {
    return value ? JSON.parse(Buffer.from(value, "base64url").toString()) : undefined;
  } catch {
    return undefined;
  }
}
