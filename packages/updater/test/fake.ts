import { introspectWorkflow } from "cloudflare:test";
import { env as workerEnv } from "cloudflare:workers";
import type { LoaderEnv, Release, Source, UpdateParams, UpdaterEnv } from "hiyocord-shared/types";
import { vi } from "vitest";
import { FakeCloudflare } from "../../shared/test/fake-cloudflare.ts";
import { createFakeGitHub } from "../../shared/test/fake-github.ts";

interface TestEnv extends UpdaterEnv, LoaderEnv {
  LOAD: Workflow;
  SOURCE: Source;
  BUNDLE: string;
}

export const env = workerEnv as unknown as TestEnv;

interface Options {
  /** tar.gz形式の成果物(base64) */
  bundle?: string;
  /** 配布中の成果物で、既定値から変更する項目 */
  release?: Partial<Release>;
  /** デプロイ済みのnexusとupdaterのバージョン */
  installed?: string;
  /** 新しいバージョンの動作確認への応答 */
  health?: (version: string) => Response;
}

/** updaterから外部への通信を、すべてモックに置き換える */
export async function fakeInternet(options: Options = {}) {
  const {
    bundle = env.BUNDLE,
    release,
    installed = "0.1.0",
    health = (version) => Response.json({ version_id: version }),
  } = options;
  const cloudflare = new FakeCloudflare();
  cloudflare.addWorker("nexus", installed);
  cloudflare.addWorker("nexus-updater", installed);
  const github = await createFakeGitHub(env.SOURCE, { bundle, release });
  const manifests: any[] = [];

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
      return pathname === "/" ? new Response("<html></html>\n") : health(version);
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
