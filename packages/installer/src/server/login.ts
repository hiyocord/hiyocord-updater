/** ログインが完了するまで、入力をブラウザのCookieに保存する。サーバーには保存しない */
import type { Context } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import type { SetupKind } from "../shared/forms.ts";

const COOKIE = "login";
const MAX_AGE_SECONDS = 10 * 60;
const OPTIONS = { prefix: "host", path: "/", secure: true, httpOnly: true, sameSite: "Lax" } as const;

export interface PendingLogin {
  kind: SetupKind;
  values: Record<string, string>;
  state: string;
  verifier: string;
}

export function saveLogin(c: Context, login: PendingLogin) {
  const value = Buffer.from(JSON.stringify(login)).toString("base64url");
  setCookie(c, COOKIE, value, { ...OPTIONS, maxAge: MAX_AGE_SECONDS });
}

/** 保存した入力を取得し、Cookieを削除する */
export function takeLogin(c: Context): PendingLogin | undefined {
  const value = getCookie(c, COOKIE, "host");
  deleteCookie(c, COOKIE, OPTIONS);
  if (!value) {
    return undefined;
  }
  return JSON.parse(Buffer.from(value, "base64url").toString());
}
