/** ログインから戻るまで、入力をブラウザのCookieに預ける。サーバーには保存しない */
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

/** 預けた入力を取り出し、ブラウザから消す */
export function takeLogin(c: Context): PendingLogin | undefined {
  const value = getCookie(c, COOKIE, "host");
  deleteCookie(c, COOKIE, OPTIONS);
  if (!value) {
    return undefined;
  }
  return JSON.parse(Buffer.from(value, "base64url").toString());
}
