/** テスト用に、CloudflareとGitHub Releasesの代わりをする */
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { gzipSync } from "node:zlib";
import type { Api, ApiResult, Binding } from "../install/types.ts";
import { LaunchWorkflow } from "../src/launcher.ts";
import type { Step, UpdateParams, UpdaterEnv } from "../src/types.ts";
import { Requests, UpdateWorkflow } from "../src/updater.ts";

const CLASSES: Record<string, new (ctx: ExecutionContext, env: any) => { run(event: any, step: any): Promise<unknown> }> = { LaunchWorkflow, UpdateWorkflow };

export type Files = Record<"release.json" | "release.json.sig" | "bundle.tar.gz", string | Buffer>;
export type FakeRelease = ReturnType<typeof createRelease>;
export type Cloudflare = ReturnType<typeof createCloudflare>;
type Deployment = { version_id: string; percentage: number }[];
type Asset = { type: string; text: string };

interface Version {
  code: string;
  bindings: Binding[];
  tag?: string;
  files?: Map<string, Asset>;
}

export interface FakeWorker {
  id: string;
  name: string;
  tags: string[];
  versions: Map<string, Version>;
  deployments: Deployment[];
}

interface FakeWorkflow {
  script: string;
  className: string;
  schedules?: { cron: string }[];
  results: unknown[];
  ids: Set<string>;
}

/** 無ければテストの誤りなので、その場で失敗させる */
export function must<T>(value: T | null | undefined): T {
  if (value == null) throw new Error("テストで使う値がありません");
  return value;
}

/** 応答の値。テストなので、形は使う側が決める */
export const resultOf = async <T = any>(res: Promise<ApiResult<T>>): Promise<T> => must((await res).result);

export const ctx = {} as ExecutionContext;

export const INDEX = '<html><script src="/assets/a.js"></script></html>';

export function tar(files: Record<string, string>) {
  const blocks = Object.entries(files).flatMap(([path, content]) => {
    const body = Buffer.from(content);
    const header = Buffer.alloc(512);
    header.write(path, 0);
    header.write(body.length.toString(8).padStart(11, "0"), 124);
    header.write(path.endsWith("/") ? "5" : "0", 156);
    return [header, body, Buffer.alloc((512 - (body.length % 512)) % 512)];
  });
  return Buffer.concat([...blocks, Buffer.alloc(1024)]);
}

/** 署名付きの成果物。editで、署名した後のファイルを書き換える */
export function createRelease({ files, edit = (it) => it, version = "0.1.0", ...fields }: {
  files?: Record<string, string>;
  edit?: (files: Files) => Files;
  version?: string;
  [field: string]: unknown;
} = {}) {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const bundle = gzipSync(tar(files ?? { "assets/": "", "assets/index.html": INDEX, "assets/assets/a.js": "1", "worker/": "", "worker/index.js": "nexus" }));
  const release = Buffer.from(JSON.stringify({
    schema_version: 1,
    id: "hiyocord-nexus",
    version,
    health_path: "/.well-known/nexus-health",
    ...fields,
    worker: {
      main_module: "index.js",
      compatibility_date: "2025-10-08",
      compatibility_flags: ["nodejs_compat"],
      bindings: [{ type: "kv_namespace", name: "KV" }],
      assets: { not_found_handling: "single-page-application" },
    },
    bundle: { sha256: createHash("sha256").update(bundle).digest("hex") },
  }));
  return {
    files: edit({ "release.json": release, "release.json.sig": sign(null, release, privateKey).toString("base64"), "bundle.tar.gz": bundle }),
    source: {
      id: "hiyocord-nexus",
      base: "https://github.com/someone/service/releases/download",
      channel: "stable",
      publicKey: publicKey.export({ format: "der", type: "spki" }).toString("base64"),
    },
  };
}

/** ステップの結果を保存するときと同じように、JSONにできる値だけを渡す */
export const fakeStep = (names: string[] = []): Step => ({
  do: async (name, { retries }, callback) => {
    names.push(name);
    for (let i = 0; ; i++) {
      try {
        return JSON.parse(JSON.stringify((await callback()) ?? null));
      } catch (e) {
        const error = e as Error;
        if (error.constructor.name === "NonRetryableError" || i >= (retries?.limit ?? 0)) throw new Error(error.message);
      }
    }
  },
  sleep: async () => {},
});

/** KVの代わり */
export function fakeKv(data = new Map<string, string>()) {
  return {
    get: async (key: string) => JSON.parse(data.get(key) ?? "null"),
    put: async (key: string, value: string) => void data.set(key, value),
    delete: async (key: string) => void data.delete(key),
    list: async ({ prefix = "" } = {}) => ({ keys: [...data.keys()].filter((key) => key.startsWith(prefix)).map((name) => ({ name })) }),
  } as unknown as KVNamespace;
}

export function createCloudflare(release: FakeRelease, { limitsAllowed = true } = {}) {
  const workers = new Map<string, FakeWorker>();
  const tokens = new Map<string, string>();
  const workflows = new Map<string, FakeWorkflow>();
  const namespaces = new Map<string, Map<string, string>>();
  const calls: string[] = [];
  const manifests: unknown[] = [];
  let assets: { manifest: Record<string, { hash: string }>; hashes: string[]; uploaded: Map<string, Asset> } | undefined;
  let seq = 0;
  const byName = (name?: string) => must([...workers.values()].find((it) => it.name === name));
  const active = (worker: FakeWorker) => must(worker.deployments[0]?.find((it) => it.percentage === 100)).version_id;
  const lastVersion = (worker: FakeWorker) => must([...worker.versions.values()].at(-1));
  const addVersion = (worker: FakeWorker, version: Version) => {
    const id = `v${++seq}`;
    worker.versions.set(id, version);
    return id;
  };
  const urlOf = ({ name }: FakeWorker) => `https://${name}.example.workers.dev`;
  const secretsOf = (bindings: Binding[]) => bindings.filter((it) => it.type === "secret_text");

  async function startWorkflow(name: string, payload?: UpdateParams, requestedId?: string) {
    const { script, className, results, ids } = must(workflows.get(name));
    if (requestedId) {
      if (ids.has(requestedId)) throw new Error("instance.already_exists");
      ids.add(requestedId);
    }
    const index = results.push(undefined) - 1;
    results[index] = await new (must(CLASSES[className]))(ctx, envOf(script)).run({ payload }, fakeStep()).then(
      (output) => ({ status: "complete", output, step_count: 1 }),
      (error: Error) => ({ status: "errored", step_count: 1, error: { name: "Error", message: error.message } }),
    );
    return String(index);
  }

  /** Workerに付いた設定から、コードに渡すenvを作る */
  function envOf(script: string) {
    const worker = byName(script);
    const { bindings } = must(worker.versions.get(active(worker)));
    return Object.fromEntries(bindings.map((it) => {
      if (it.type === "workflow") return [it.name, { create: async ({ id, params }: WorkflowInstanceCreateOptions<UpdateParams>) => ({ id: await startWorkflow(must(it.workflow_name), params, id) }) }];
      if (it.type === "kv_namespace") {
        return [it.name, fakeKv(namespaces.get(must(it.namespace_id)))];
      }
      return [it.name, it.text];
    })) as unknown as UpdaterEnv;
  }

  /** Cloudflare API。tokenがupdaterのものなら、対象のWorkerの更新だけを許す */
  async function handle(token: string, method: string, path: string, body?: any): Promise<ApiResult<any>> {
    calls.push(`${method} ${path}`);
    const ok = (result: unknown) => ({ ok: true as const, status: 200, result, errors: "" });
    const ng = (status: number, errors = "") => ({ ok: false as const, status, errors });
    const parts = path.replace(/\?.*$/, "").split("/");
    const [, , , area, kind = "", id = "", action = ""] = parts;
    if (token === "upload-session") {
      const { uploaded, hashes } = must(assets);
      for (const [hash, file] of body) uploaded.set(hash, { type: file.type, text: atob(await file.text()) });
      return ok(uploaded.size === hashes.length ? { jwt: "completed" } : {});
    }
    const target = (kind === "scripts" || method === "GET") && !/-(updater|launcher)$/.test(id);
    if (token === "updater-token" && !target) return ng(403);

    if (area === "workflows") {
      if (method === "PUT") return ok(workflows.set(kind, { script: body.script_name, className: body.class_name, schedules: body.schedules, results: [], ids: new Set() }));
      if (method === "DELETE") return ok(workflows.delete(kind));
      if (method === "GET") return ok(workflows.get(kind)?.results[Number(action)]);
      return ok({ id: await startWorkflow(kind), status: "queued" });
    }

    if (area === "storage") {
      const [key = "", , entry] = parts.slice(6);
      if (entry) return ok(must(namespaces.get(key)).set(decodeURIComponent(entry), JSON.stringify(body)));
      if (method === "DELETE") return ok(namespaces.delete(key));
      namespaces.set(`kv${++seq}`, new Map());
      return ok({ id: `kv${seq}` });
    }
    if (area === "tokens") {
      if (kind === "permission_groups") return ok(["Individual Workers Editor", "Workers Admin", "Workers KV Storage Write"].map((name) => ({ id: name, name })));
      if (method === "DELETE") return ok(tokens.delete(kind));
      if (method === "GET") return ok([...tokens].map(([id, name]) => ({ id, name })));
      const token = `t${++seq}`;
      tokens.set(token, body.name);
      return ok({ id: token, value: Object.values(body.policies[0].resources)[0] === "*" ? "updater-token-admin" : "updater-token" });
    }
    if (kind === "workers") {
      if (method === "DELETE") return ok(workers.delete(id));
      if (method === "GET" && !id) return ok([...workers.values()].map(({ name, tags }) => ({ name, tags })));
      if (method === "PATCH") {
        const worker = byName(id);
        const latest = lastVersion(worker);
        const added = Object.entries<Omit<Binding, "name">>(body.env).map(([name, it]) => ({ name, ...it }));
        const version = addVersion(worker, { ...latest, bindings: [...latest.bindings, ...added], tag: body.annotations["workers/tag"] });
        worker.deployments.unshift([{ version_id: version, percentage: 100 }]);
        return ok({ id: version });
      }
      if (method === "GET") {
        const worker = workers.get(id) ?? [...workers.values()].find((it) => it.name === id);
        if (!worker) return ng(404);
        const requested = must(path.split("/").at(-1));
        const versionId = requested === "latest" ? must([...worker.versions.keys()].at(-1)) : requested;
        const version = worker.versions.get(versionId);
        return ok(version
          ? { id: versionId, annotations: { "workers/tag": version.tag }, bindings: version.bindings }
          : { id: worker.id, tags: worker.tags, subdomain: { url: urlOf(worker) } });
      }
      if (!action) {
        const worker: FakeWorker = { id: `w${++seq}`, name: body.name, tags: body.tags ?? [], versions: new Map(), deployments: [] };
        workers.set(worker.id, worker);
        return ok({ id: worker.id, subdomain: { url: urlOf(worker) } });
      }
      if (body.limits && !limitsAllowed) return ng(400, "100328: CPU limits are not supported for the Free plan");
      const worker = must(workers.get(id));
      const code = Buffer.from(body.modules[0].content_base64, "base64").toString();
      const version = addVersion(worker, { code, bindings: body.bindings, tag: body.annotations?.["workers/tag"] });
      worker.deployments.unshift([{ version_id: version, percentage: 100 }]);
      return ok({ id: version });
    }
    const worker = byName(id);
    if (action === "deployments") {
      if (method === "POST") worker.deployments.unshift(body.versions);
      return ok({ deployments: worker.deployments.map((versions) => ({ versions })) });
    }
    if (action === "assets-upload-session") {
      const hashes = Object.values<{ hash: string }>(body.manifest).map((it) => it.hash);
      assets = { manifest: body.manifest, hashes, uploaded: new Map() };
      return ok({ jwt: "upload-session", buckets: hashes.map((it) => [it]) });
    }
    if (action === "versions") {
      const metadata = JSON.parse(await body.get("metadata").text());
      const latest = lastVersion(worker);
      const bindings: Binding[] = metadata.bindings.map((it: Binding) => (it.type === "inherit" ? latest.bindings.find(({ name }) => name === it.name) : it));
      if ((metadata.assets && metadata.assets.jwt !== "completed") || bindings.some((it) => !it)) return ng(400);
      if (metadata.keep_bindings.includes("secret_text")) bindings.push(...secretsOf(latest.bindings), ...latest.bindings.filter((it) => it.type === "service" && metadata.keep_bindings.includes("service")));
      const { manifest, uploaded } = assets ?? { manifest: {}, uploaded: new Map<string, Asset>() };
      const files = metadata.assets && new Map(Object.entries(manifest).map(([name, { hash }]) => [name, uploaded.get(hash)]));
      return ok({ id: addVersion(worker, { code: await body.get(metadata.main_module).text(), bindings, files, tag: metadata.annotations["workers/tag"] }) });
    }
    throw new Error(`想定していない呼び出し: ${method} ${path}`);
  }

  const api: Api = handle;

  /** workers.devへのリクエスト */
  async function request(input: string | URL, init: RequestInit = {}): Promise<Response> {
    const url = new URL(input);
    const worker = byName(url.hostname.split(".")[0]);
    const override = new Headers(init.headers).get("Cloudflare-Workers-Version-Overrides")?.match(/^([a-z0-9-]+)="(.+)"$/);
    const pinned = override?.[1] === worker.name && worker.deployments[0]?.find((it) => it.version_id === override[2]);
    const versionId = pinned ? pinned.version_id : active(worker);
    const { files, bindings, code } = must(worker.versions.get(versionId));
    if (!files && url.pathname === "/.well-known/nexus-public-key") return Response.json({ public_key: "nexus-key" });
    if (url.pathname === "/notify") return Response.json(await new Requests(ctx, envOf(must(bindings.find((it) => it.name === "UPDATER")?.service))).notify(url.searchParams.get("key") ?? undefined));
    if (!files) return new Response(code.includes("installing") ? "installing" : "before");
    if (url.pathname === "/") return new Response(files.get("/index.html")?.text);
    if (url.pathname === "/.well-known/nexus-health") {
      const ok = bindings.some((it) => it.name === "JWT_SECRET");
      return Response.json({ version_id: versionId }, { status: ok ? 200 : 503 });
    }
    if (url.pathname === "/api/manifests") return manifests.push(JSON.parse(String(init.body))), Response.json({});
    const key = bindings.find((it) => it.name === "NEXUS_PUBLIC_KEY")?.text;
    return Response.json({ public_key: key }, { status: key ? 200 : 500 });
  }

  /** updaterが使うfetch */
  async function fetch(input: string | URL | Request, init: RequestInit = {}): Promise<Response> {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.hostname === "github.com") {
      const file = release.files[url.pathname.split("/").at(-1) as keyof Files];
      return new Response(file as BodyInit | undefined, { status: file ? 200 : 404 });
    }
    if (url.hostname !== "api.cloudflare.com") return request(url, init);
    const token = must(new Headers(init.headers).get("Authorization")).slice("Bearer ".length);
    const body = typeof init.body === "string" ? JSON.parse(init.body) : init.body;
    const res = await handle(token, must(init.method), url.pathname.replace("/client/v4", "") + url.search, body);
    return Response.json({ success: res.ok, result: res.result, errors: res.ok ? [] : [{ code: 1, message: res.errors }] }, { status: res.status });
  }
  return { manifests, api, request, fetch, envOf, workers, tokens, workflows, namespaces, calls, assets: () => assets };
}
