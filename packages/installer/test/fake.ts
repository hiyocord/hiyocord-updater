import { createExecutionContext } from "cloudflare:test";
import { env as workerEnv } from "cloudflare:workers";
import * as cloudflareApi from "hiyocord-shared/cloudflare";
import { UPDATER } from "hiyocord-shared/settings";
import { vi } from "vitest";
import { FakeCloudflare } from "../../shared/test/fake-cloudflare.ts";
import { createFakeGitHub } from "../../shared/test/fake-github.ts";
import app from "../src/server/index.ts";
import type { SetupEvent } from "../src/shared/events.ts";

const env = workerEnv as unknown as { OAUTH_CLIENT_ID: string; BUNDLE: string };

export const ORIGIN = "https://installer.example";

/** installerから外部への通信を、すべてモックに置き換える */
interface Options {
  accounts?: string[];
  /** nexusのURLが応答するまでの確認回数 */
  readyAfter?: number;
  /** 待機処理を完了させない */
  isWaitingForever?: boolean;
}

export async function fakeInternet({ accounts = ["account"], readyAfter = 1, isWaitingForever }: Options = {}) {
  let readyChecks = 0;
  const cloudflare = new FakeCloudflare();
  cloudflare.instances = [{ status: "complete", output: { updated: true, version: "0.4.1" } }];
  const github = await createFakeGitHub(UPDATER, { bundle: env.BUNDLE });
  const login = { isActive: false };

  const respondAsOAuth = (pathname: string) => {
    login.isActive = pathname === "/oauth2/token";
    return Response.json({ access_token: "oauth-secret" });
  };

  const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    switch (url.hostname) {
      case "github.com":
        return github(url);
      case "dash.cloudflare.com":
        return respondAsOAuth(url.pathname);
      case "api.cloudflare.com":
        if (url.pathname === "/client/v4/accounts") {
          return Response.json({ success: true, result: accounts.map((id) => ({ id })) });
        }
        return cloudflare.fetch(request);
      default:
        readyChecks++;
        return new Response(readyChecks >= readyAfter ? "installing" : "not found");
    }
  });
  vi.spyOn(cloudflareApi, "sleep").mockImplementation(() =>
    isWaitingForever ? new Promise(() => {}) : Promise.resolve(),
  );
  return { cloudflare, login, fetch };
}

interface PostOptions {
  cookie?: string;
  origin?: string;
  signal?: AbortSignal;
}

export async function post(path: string, body: object, { cookie = "", origin = ORIGIN, signal }: PostOptions = {}) {
  const request = new Request(`${ORIGIN}${path}`, {
    method: "POST",
    headers: { Origin: origin, Cookie: cookie, "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal,
  });
  const response = await app.fetch(request, env, createExecutionContext());
  // デプロイが終わると、応答も終わる
  const text = new TextDecoder().decode(await response.arrayBuffer());
  return { response, text };
}

/** フォームを送信し、ログインが完了したところまで進める */
export async function login(body: object) {
  const { response, text } = await post("/api/login", body);
  const cookie = response.headers.get("Set-Cookie")?.split(";")[0];
  const state = new URL(JSON.parse(text).url).searchParams.get("state");
  return { cookie, body: { code: "code", state } };
}

/** フォームを送信してログインし、デプロイが終わるまで進める */
export async function setup(kind: string, values: object, signal?: AbortSignal) {
  const { cookie, body } = await login({ kind, values });
  const { response, text } = await post("/api/setup", body, { cookie, signal });
  const events: SetupEvent[] = text
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  return { response, text, result: events.at(-1) };
}
