/** CloudflareのAPIと、GitHub Releasesと、配置されたWorkerの代わり */
import { introspectWorkflow } from "cloudflare:test";
import { env as workerEnv } from "cloudflare:workers";
import { vi } from "vitest";
import type { LoaderEnv, Release, Source, UpdateParams, UpdaterEnv, WorkerVersion } from "../src/types.ts";

export const env = workerEnv as unknown as Required<UpdaterEnv & LoaderEnv> & { LOAD: Workflow; SOURCE: Source; SIGNING_KEY: string; BUNDLE: string };
const bytes = (base64: string) => Buffer.from(base64, "base64");

interface Options {
  /** 配布中の成果物で、変えたい項目 */
  release?: Partial<Release>;
  signature?: string;
  bundle?: string;
  /** 配置済みのnexusとupdaterの版 */
  installed?: string;
  /** 新しい版の動作確認への応答 */
  health?: (version: string) => Response;
}

interface Worker {
  tags: string[];
  versions: (WorkerVersion & { uploaded?: any })[];
  deployments: { version_id: string; percentage: number }[][];
}

export async function fakeCloudflare({ release = {}, signature, bundle = env.BUNDLE, installed = "0.1.0", health = (version_id) => Response.json({ version_id }) }: Options = {}) {
  const payload = JSON.stringify({
    schema_version: 1,
    id: "app",
    version: "0.2.0",
    health_path: "/health",
    worker: { main_module: "index.js", compatibility_date: "2026-08-15", bindings: [{ type: "kv_namespace", name: "KV" }], assets: {} },
    bundle: { sha256: Buffer.from(await crypto.subtle.digest("SHA-256", bytes(env.BUNDLE))).toString("hex") },
    ...release,
  });
  const key = await crypto.subtle.importKey("pkcs8", bytes(env.SIGNING_KEY), "Ed25519", false, ["sign"]);
  const files: Record<string, BodyInit> = {
    "release.json": payload,
    "release.json.sig": signature ?? Buffer.from(await crypto.subtle.sign("Ed25519", key, Buffer.from(payload))).toString("base64"),
    "bundle.tar.gz": bytes(bundle),
  };

  const workers = new Map<string, Worker>();
  const namespaces = new Set<string>();
  const manifests: unknown[] = [];
  const assets: { type: string; text: string }[] = [];
  /** 変更を伴う呼び出し */
  const writes: string[] = [];
  const addVersion = (worker: Worker, tag: string | undefined, bindings: WorkerVersion["bindings"], uploaded?: unknown) => {
    const id = `v${worker.versions.length + 1}`;
    worker.versions.push({ id, annotations: { "workers/tag": tag }, bindings, uploaded });
    return id;
  };
  const addWorker = (name: string, tags: string[] = []) => {
    const worker: Worker = { tags, versions: [], deployments: [] };
    workers.set(name, worker);
    return worker;
  };
  for (const name of ["nexus", "nexus-updater"]) {
    const worker = addWorker(name);
    worker.deployments.push([{ version_id: addVersion(worker, installed, []), percentage: 100 }]);
  }

  /** nullなら404を返す */
  async function api(method: string, path: string, body: any) {
    if (method !== "GET") writes.push(`${method} ${path}`);
    const [, kind, name = "", action, id] = path.split("/");
    if (kind === "namespaces") {
      if (method === "DELETE") return namespaces.delete(name);
      namespaces.add(body.title);
      return { id: body.title };
    }
    if (kind === "assets") {
      for (const file of body.values()) assets.push({ type: file.type, text: atob(await file.text()) });
      return { jwt: "completed" };
    }
    if (kind === "workers" && !name) {
      addWorker(body.name, body.tags);
      return { id: body.name, subdomain: { url: `https://${body.name}.example` } };
    }
    const worker = workers.get(name);
    if (!worker) return null;
    if (method === "DELETE") return workers.delete(name);
    if (action === "assets-upload-session") return { jwt: "session", buckets: [Object.values<{ hash: string }>(body.manifest).map((it) => it.hash)] };
    if (action === "deployments") {
      if (method === "POST") worker.deployments.unshift(body.versions);
      return { deployments: worker.deployments.map((versions) => ({ versions })) };
    }
    if (!action) return { id: name, tags: worker.tags, subdomain: { url: `https://${name}.example` } };

    const latest = worker.versions.at(-1);
    if (method === "GET") return id === "latest" ? latest : worker.versions.find((it) => it.id === id);
    if (body instanceof FormData) {
      const metadata = JSON.parse(await (body.get("metadata") as unknown as Blob).text());
      return { id: addVersion(worker, metadata.annotations["workers/tag"], latest?.bindings ?? [], metadata) };
    }
    const added = Object.entries<object>(body.env ?? {}).map(([name, it]) => ({ name, ...it }) as WorkerVersion["bindings"][number]);
    const version = addVersion(worker, body.annotations?.["workers/tag"], [...(latest?.bindings ?? []), ...(body.bindings ?? []), ...added]);
    worker.deployments.unshift([{ version_id: version, percentage: 100 }]);
    return { id: version };
  }

  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const request = new Request(input, init);
    const { hostname, pathname } = new URL(request.url);
    if (hostname === "github.com") return new Response(files[pathname.split("/").at(-1)!]);
    if (hostname === "api.cloudflare.com") {
      const json = request.headers.get("Content-Type")?.includes("json");
      const body = json ? await request.json() : request.method === "POST" ? await request.formData() : undefined;
      const result = await api(request.method, pathname.replace(/^\/client\/v4\/accounts\/acc\/(workers|storage\/kv)/, ""), body);
      return Response.json({ success: result !== null, result }, { status: result === null ? 404 : 200 });
    }
    if (pathname === "/api/manifests") return manifests.push(await request.json()), new Response();
    if (pathname === "/.well-known/nexus-public-key") return Response.json({ public_key: "nexus-key" });
    const version = /"(.+)"/.exec(request.headers.get("Cloudflare-Workers-Version-Overrides") ?? "")?.[1];
    if (!version) return new Response("installing");
    return pathname === "/" ? new Response("<html></html>\n") : health(version);
  });
  return { workers, namespaces, manifests, assets, writes };
}

/** Workflowを実行し、そこから始まった実行も含めて、終わるまで待つ */
export async function run(workflow: Workflow, start: () => Promise<unknown>) {
  await using introspector = await introspectWorkflow(workflow);
  await introspector.modifyAll(async (it) => {
    await it.disableSleeps();
    await it.disableRetryDelays();
  });
  const result = await start();
  for (let done = 0; ; ) {
    const instances = await introspector.get();
    if (done === instances.length) return result;
    // 失敗するはずの実行もあるので、成否はテストがKVの記録で確かめる
    for (; done < instances.length; done++) await instances[done]!.waitForStatus("complete").catch(() => {});
  }
}

export const update = (params: UpdateParams = { target: "nexus" }) => run(env.UPDATE as Workflow, () => env.UPDATE.create({ params }));

export const record = (key: string) => env.KV.get<{ ok: boolean; version?: string; reason?: string; error?: string }>(`updater:${key}`, "json");
