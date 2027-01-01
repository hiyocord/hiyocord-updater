/** ログインが完了するまで、入力をブラウザのCookieに保存する。サーバーには保存しない */
import type { Context } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import type { SetupKind } from "../shared/forms.ts";

const LOGIN = "login";
/** 確認を待つ間だけ保存する、ログインで取得した権限 */
const SESSION = "session";
const MAX_AGE_SECONDS = 10 * 60;
const OPTIONS = { prefix: "host", path: "/", secure: true, httpOnly: true, sameSite: "Lax" } as const;

export interface PendingLogin {
  kind: SetupKind;
  values: Record<string, string>;
  state: string;
  verifier: string;
}

export interface Session {
  name: string;
  accountId: string;
  token: string;
}

export const saveLogin = (c: Context, login: PendingLogin) => save(c, LOGIN, login);
export const takeLogin = (c: Context) => take<PendingLogin>(c, LOGIN);
export const saveSession = (c: Context, session: Session) => save(c, SESSION, session);
export const takeSession = (c: Context) => take<Session>(c, SESSION);

function save(c: Context, name: string, content: object) {
  const value = Buffer.from(JSON.stringify(content)).toString("base64url");
  setCookie(c, name, value, { ...OPTIONS, maxAge: MAX_AGE_SECONDS });
}

/** 保存した内容を取得し、Cookieを削除する */
function take<T>(c: Context, name: string): T | undefined {
  const value = getCookie(c, name, "host");
  deleteCookie(c, name, OPTIONS);
  if (!value) {
    return undefined;
  }
  return JSON.parse(Buffer.from(value, "base64url").toString());
}
