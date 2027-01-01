import { introspectWorkflow } from "cloudflare:test";
import { exports, env as workerEnv } from "cloudflare:workers";
import type { LoaderEnv, Release, Source, UpdateParams, UpdaterEnv } from "hiyocord-shared/types";
import { expect, vi } from "vitest";
import { FakeCloudflare } from "../../shared/test/fake-cloudflare.ts";
import { createFakeGitHub } from "../../shared/test/fake-github.ts";
import type { Requests, SetupResults } from "../src/index.ts";
import { runSetup } from "../src/setup-runner.js";

interface TestEnv extends UpdaterEnv, LoaderEnv {
  LOAD: Workflow;
  SOURCE: Source;
  BUNDLE: string;
}

export const env = workerEnv as unknown as TestEnv;

export interface Options {
  /** tar.gz形式の成果物(base64) */
  bundle?: string;
  /** 配布中の成果物で、既定値から変更する項目 */
  release?: Partial<Release>;
  /** デプロイ済みのnexusとupdaterのバージョン */
  installed?: string;
  /** 新しいバージョンの動作確認への応答 */
  health?: (version: string, worker: string) => Response;
  /** サービスのSetupの応答 */
  setup?: (version: string, names: string[]) => Response;
}

/** updaterから外部への通信を、すべてモックに置き換える */
export async function fakeInternet(options: Options = {}) {
  const {
    bundle = env.BUNDLE,
    release,
    installed = "0.1.0",
    health = (version) => Response.json({ version_id: version }),
    setup = () => new Response(null, { status: 500 }),
  } = options;
  const cloudflare = new FakeCloudflare();
  cloudflare.addWorker("nexus", installed, [{ type: "kv_namespace", name: "KV", namespace_id: "nexus-kv" }]);
  cloudflare.addWorker("nexus-updater", installed);
  const github = await createFakeGitHub(env.SOURCE, { bundle, release });
  const manifests: any[] = [];
  // 一時的なWorkerの代わりに、同じコードを実行する
  cloudflare.startInstance = async (_name, params) => {
    const SERVICE = {
      fetch: async (url: string, init: RequestInit) => {
        const request = new Request(url, init);
        const version = /"(.+)"/.exec(request.headers.get("Cloudflare-Workers-Version-Overrides") ?? "")?.[1] ?? "";
        const { names } = await request.json<{ names: string[] }>();
        return setup(version, names);
      },
    };
    try {
      return { status: "complete", output: await runSetup({ SERVICE, UPDATER: setupResults }, params) };
    } catch (e) {
      return { status: "errored", error: { message: String(e) } };
    }
  };

  const discardManifest = async (id: string) => {
    if (!(await env.KV.get(`updater:discard:${id}`))) {
      return new Response(null, { status: 403 });
    }
    manifests.splice(0, manifests.length, ...manifests.filter((it) => it.id !== id));
    return new Response();
  };

  const respondAsWorker = async (request: Request, { pathname }: URL) => {
    const override = request.headers.get("Cloudflare-Workers-Version-Overrides");
    const version = /"(.+)"/.exec(override ?? "")?.[1];
    if (version) {
      return pathname === "/"
        ? new Response("<html></html>\n")
        : health(version, /^(.+)=/.exec(override ?? "")?.[1] ?? "");
    }
    const registered = /^\/api\/manifests\/(.+)\/register$/.exec(pathname)?.[1];
    if (registered) {
      const content = await env.KV.get(
        `updater:manifest:${registered}:${new URL(request.url).searchParams.get("sha256")}`,
      );
      if (!content) {
        return new Response(null, { status: 403 });
      }
      manifests.push(JSON.parse(content));
      return new Response();
    }
    const discarded = /^\/api\/manifests\/(.+)\/discard$/.exec(pathname)?.[1];
    if (discarded) {
      return discardManifest(discarded);
    }
    switch (pathname) {
      case "/.well-known/nexus-public-key":
        return Response.json({ public_key: "nexus-key" });
      default:
        return new Response("installing");
    }
  };

  const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    switch (url.hostname) {
      case "github.com":
        return github(url);
      case "api.cloudflare.com":
        return cloudflare.fetch(request);
      default:
        return respondAsWorker(request, url);
    }
  });
  return { cloudflare, manifests, fetch };
}

/** Workflowを実行し、そこから開始されたインスタンスも含めて、終了するまで待つ。成否はKVの記録で確認する */
export async function runWorkflow<T>(workflow: Workflow, start: () => Promise<T>) {
  await using introspector = await introspectWorkflow(workflow);
  await introspector.modifyAll(async (modifier) => {
    await modifier.disableSleeps();
    await modifier.disableRetryDelays();
  });
  const result = await start();

  let finished = 0;
  let instances = await introspector.get();
  while (finished < instances.length) {
    await instances[finished]?.waitForStatus("complete").catch(() => {});
    finished++;
    instances = await introspector.get();
  }
  return result;
}

const updateWorkflow = env.UPDATE as Workflow;

export const runUpdater = (params?: UpdateParams) => runWorkflow(updateWorkflow, () => env.UPDATE.create({ params }));

export const runLoader = () => runWorkflow(env.LOAD, () => env.LOAD.create());

interface Result {
  ok: boolean;
  updated?: boolean;
  pending?: object;
  version?: string;
  reason?: string;
  warning?: string;
  error?: string;
}

export const readResult = (key: string) => env.KV.get<Result>(`updater:${key}`, "json");

export async function clearKv() {
  const { keys } = await env.KV.list();
  for (const { name } of keys) {
    await env.KV.delete(name);
  }
}

const { SetupResults: setupResults } = exports as unknown as { SetupResults: Service<SetupResults> };

export const updater = (exports as unknown as { Requests: Service<Requests> }).Requests;

const runNotify = (key?: string) => runWorkflow(env.UPDATE as Workflow, async () => await updater.notify(key));

/** nexusと同じ手順で、依頼を書き込んで通知する */
export async function installService(request: object = {}) {
  const key = `updater:request:svc:${crypto.randomUUID()}`;
  await env.KV.put(key, JSON.stringify({ source: env.SOURCE, values: { API_KEY: "user-secret" }, ...request }));
  await runNotify(key);
  expect(await env.KV.get(key)).toBeNull();
  return readResult("install:svc");
}

interface TarEntry {
  name: string;
  content: string;
  /** ヘッダーに書く大きさ */
  size?: number;
}

/** ustar形式の成果物を作る */
export async function packTar(entries: TarEntry[]) {
  const encoder = new TextEncoder();
  const blocks = entries.flatMap(({ name, content, size }) => {
    const header = new Uint8Array(512);
    const body = new Uint8Array(Math.ceil(content.length / 512) * 512);
    header.set(encoder.encode(name));
    header.set(encoder.encode((size ?? content.length).toString(8).padStart(11, "0")), 124);
    header.set(encoder.encode("0"), 156);
    body.set(encoder.encode(content));
    return [header, body];
  });
  const gzip = new Blob(blocks).stream().pipeThrough(new CompressionStream("gzip"));
  return Buffer.from(await new Response(gzip).arrayBuffer()).toString("base64");
}

export const packFiles = (files: Record<string, string>) =>
  packTar(Object.entries(files).map(([name, content]) => ({ name, content })));
