/** Cloudflareへのログイン(Authorization Code + PKCE) */
import { createHash, randomBytes } from "node:crypto";

const ENDPOINT = "https://dash.cloudflare.com/oauth2";
const SCOPES = [
  "workers-scripts.admin",
  "account-api-tokens.write",
  "workers-kv-storage.write",
  "d1.write",
  "workers-r2.write",
];

export interface OAuthClient {
  clientId: string;
  redirectUri: string;
}

export const randomToken = () => randomBytes(32).toString("base64url");

export function authorizeUrl({ clientId, redirectUri }: OAuthClient, state: string, verifier: string) {
  const params = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: redirectUri,
    scope: SCOPES.join(" "),
    state,
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    code_challenge_method: "S256",
  });
  return `${ENDPOINT}/auth?${params}`;
}

/** @returns アクセストークン */
export async function exchangeCode({ clientId, redirectUri }: OAuthClient, code: string, verifier: string) {
  const response = await post("token", {
    grant_type: "authorization_code",
    client_id: clientId,
    redirect_uri: redirectUri,
    code,
    code_verifier: verifier,
  });
  const json = (await response.json().catch(() => ({}))) as { access_token?: string; error?: string };
  if (!response.ok || !json.access_token) {
    throw new Error(`ログインできませんでした (${response.status} ${json.error ?? ""})`);
  }
  return json.access_token;
}

export async function revokeToken({ clientId }: OAuthClient, token: string) {
  const response = await post("revoke", { token, client_id: clientId, token_type_hint: "access_token" });
  if (!response.ok) {
    throw new Error(`ログインで取得した権限を失効できませんでした (${response.status})`);
  }
}

const post = (path: string, params: Record<string, string>) =>
  fetch(`${ENDPOINT}/${path}`, {
    method: "POST",
    body: new URLSearchParams(params),
    signal: AbortSignal.timeout(30_000),
  });
