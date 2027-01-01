/** Cloudflareへのログイン(Authorization Code + PKCE) */
import { createHash, randomBytes } from "node:crypto";

const OAUTH = "https://dash.cloudflare.com/oauth2";
const SCOPES = ["workers-scripts.admin", "account-api-tokens.write", "workers-kv-storage.write"];

export interface Login {
  state: string;
  verifier: string;
}

const randomToken = () => randomBytes(32).toString("base64url");
export const createLogin = (): Login => ({ state: randomToken(), verifier: randomToken() });

export function authorizeUrl(clientId: string, redirectUri: string, { state, verifier }: Login) {
  const params = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: redirectUri,
    scope: SCOPES.join(" "),
    state,
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    code_challenge_method: "S256",
  });
  return `${OAUTH}/auth?${params}`;
}

const post = (path: string, params: Record<string, string>) =>
  fetch(`${OAUTH}/${path}`, { method: "POST", body: new URLSearchParams(params), signal: AbortSignal.timeout(30_000) });

/** 認可コードをアクセストークンに交換する */
export async function exchangeCode(clientId: string, redirectUri: string, code: string, { verifier }: Login) {
  const res = await post("token", { grant_type: "authorization_code", client_id: clientId, redirect_uri: redirectUri, code, code_verifier: verifier });
  const json = (await res.json().catch(() => ({}))) as { access_token?: string; error?: string; error_description?: string };
  if (!res.ok || !json.access_token) {
    throw new Error(`ログインできませんでした (${res.status} ${json.error ?? ""} ${json.error_description ?? ""})`);
  }
  return json.access_token;
}

export async function revoke(clientId: string, token: string) {
  const res = await post("revoke", { token, client_id: clientId, token_type_hint: "access_token" });
  if (!res.ok) throw new Error(`権限を失効できませんでした (${res.status})`);
}
