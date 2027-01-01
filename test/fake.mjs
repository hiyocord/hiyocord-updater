/** テスト用に、CloudflareとGitHub Releasesの代わりをする */
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { gzipSync } from "node:zlib";
import { LaunchWorkflow } from "../src/launcher.mjs";
import { Requests, UpdateWorkflow } from "../src/updater.mjs";

const CLASSES = { LaunchWorkflow, UpdateWorkflow };

export const INDEX = '<html><script src="/assets/a.js"></script></html>';

export function tar(files) {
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
export function createRelease({ files, edit = (it) => it, version = "0.1.0", ...fields } = {}) {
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
export const fakeStep = (names = []) => ({
  do: async (name, { retries }, callback) => {
    names.push(name);
    for (let i = 0; ; i++) {
      try {
        return JSON.parse(JSON.stringify((await callback()) ?? null));
      } catch (e) {
        if (e.constructor.name === "NonRetryableError" || i >= retries.limit) throw new Error(e.message);
      }
    }
  },
  sleep: async () => {},
});

export function createCloudflare(release, { limitsAllowed = true } = {}) {
  const workers = new Map();
  const tokens = new Map();
  const workflows = new Map();
  const namespaces = new Map();
  const calls = [];
  const manifests = [];
  let assets;
  let seq = 0;
  const byName = (name) => [...workers.values()].find((it) => it.name === name);
  const active = (worker) => worker.deployments[0].find((it) => it.percentage === 100).version_id;
  const addVersion = (worker, version) => {
    const id = `v${++seq}`;
    worker.versions.set(id, version);
    return id;
  };
  const urlOf = ({ name }) => `https://${name}.example.workers.dev`;
  const secretsOf = (bindings) => bindings.filter((it) => it.type === "secret_text");

  async function startWorkflow(name, payload, requestedId) {
    const { script, className, results, ids = new Set() } = workflows.get(name);
    if (ids.has(requestedId)) throw new Error("instance.already_exists");
    if (requestedId) workflows.get(name).ids = ids.add(requestedId);
    const id = String(results.push(undefined) - 1);
    results[id] = await new CLASSES[className]({}, envOf(script)).run({ payload }, fakeStep()).then(
      (output) => ({ status: "complete", output, step_count: 1 }),
      (error) => ({ status: "errored", step_count: 1, error: { name: "Error", message: error.message } }),
    );
    return id;
  }

  /** Workerに付いた設定から、コードに渡すenvを作る */
  function envOf(script) {
    const worker = byName(script);
    const { bindings } = worker.versions.get(active(worker));
    return Object.fromEntries(bindings.map((it) => {
      if (it.type === "workflow") return [it.name, { create: async ({ id, params }) => ({ id: await startWorkflow(it.workflow_name, params, id) }) }];
      if (it.type === "kv_namespace") {
        const data = namespaces.get(it.namespace_id);
        return [it.name, { get: async (key) => JSON.parse(data.get(key) ?? "null"), put: async (key, value) => void data.set(key, value),
          delete: async (key) => void data.delete(key),
          list: async ({ prefix }) => ({ keys: [...data.keys()].filter((key) => key.startsWith(prefix)).map((name) => ({ name })) }) }];
      }
      return [it.name, it.text];
    }));
  }

  /** Cloudflare API。tokenがupdaterのものなら、対象のWorkerの更新だけを許す */
  async function api(token, method, path, body) {
    calls.push(`${method} ${path}`);
    const ok = (result) => ({ ok: true, status: 200, result, errors: "" });
    const ng = (status, errors = "") => ({ ok: false, status, errors });
    const [, , , area, kind, id, action] = path.split("?")[0].split("/");
    if (token === "upload-session") {
      for (const [hash, file] of body) assets.uploaded.set(hash, { type: file.type, text: atob(await file.text()) });
      return ok(assets.uploaded.size === assets.hashes.length ? { jwt: "completed" } : {});
    }
    const target = (kind === "scripts" || method === "GET") && !/-(updater|launcher)$/.test(id);
    if (token === "updater-token" && !target) return ng(403);

    if (area === "workflows") {
      if (method === "PUT") return ok(workflows.set(kind, { script: body.script_name, className: body.class_name, schedules: body.schedules, results: [] }));
      if (method === "DELETE") return ok(workflows.delete(kind));
      if (method === "GET") return ok(workflows.get(kind).results[action]);
      return ok({ id: await startWorkflow(kind), status: "queued" });
    }

    if (area === "storage") {
      const [key, , entry] = path.split("?")[0].split("/").slice(6);
      if (entry) return ok(namespaces.get(key).set(decodeURIComponent(entry), JSON.stringify(body)));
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
        const latest = [...worker.versions.values()].at(-1);
        const added = Object.entries(body.env).map(([name, it]) => ({ name, ...it }));
        const version = addVersion(worker, { ...latest, bindings: [...latest.bindings, ...added], tag: body.annotations["workers/tag"] });
        worker.deployments.unshift([{ version_id: version, percentage: 100 }]);
        return ok({ id: version });
      }
      if (method === "GET") {
        const worker = workers.get(id) ?? byName(id);
        if (!worker) return ng(404);
        const requested = path.split("/").at(-1);
        const versionId = requested === "latest" ? [...worker.versions.keys()].at(-1) : requested;
        const version = worker.versions.get(versionId);
        return ok(version
          ? { id: versionId, annotations: { "workers/tag": version.tag }, bindings: version.bindings }
          : { id: worker.id, tags: worker.tags, subdomain: { url: urlOf(worker) } });
      }
      if (!action) {
        const worker = { id: `w${++seq}`, name: body.name, tags: body.tags ?? [], versions: new Map(), deployments: [] };
        workers.set(worker.id, worker);
        return ok({ id: worker.id, subdomain: { url: urlOf(worker) } });
      }
      if (body.limits && !limitsAllowed) return ng(400, "100328: CPU limits are not supported for the Free plan");
      const worker = workers.get(id);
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
      const hashes = Object.values(body.manifest).map((it) => it.hash);
      assets = { manifest: body.manifest, hashes, uploaded: new Map() };
      return ok({ jwt: "upload-session", buckets: hashes.map((it) => [it]) });
    }
    if (action === "versions") {
      const metadata = JSON.parse(await body.get("metadata").text());
      const latest = [...worker.versions.values()].at(-1);
      const bindings = metadata.bindings.map((it) => (it.type === "inherit" ? latest.bindings.find(({ name }) => name === it.name) : it));
      if ((metadata.assets && metadata.assets.jwt !== "completed") || bindings.includes(undefined)) return ng(400);
      if (metadata.keep_bindings.includes("secret_text")) bindings.push(...secretsOf(latest.bindings), ...latest.bindings.filter((it) => it.type === "service" && metadata.keep_bindings.includes("service")));
      const files = metadata.assets && new Map(Object.entries(assets.manifest).map(([name, { hash }]) => [name, assets.uploaded.get(hash)]));
      return ok({ id: addVersion(worker, { code: await body.get(metadata.main_module).text(), bindings, files, tag: metadata.annotations["workers/tag"] }) });
    }
    throw new Error(`想定していない呼び出し: ${method} ${path}`);
  }

  /** workers.devへのリクエスト */
  async function request(input, init = {}) {
    const url = new URL(input);
    const worker = byName(url.hostname.split(".")[0]);
    const override = new Headers(init.headers).get("Cloudflare-Workers-Version-Overrides")?.match(/^([a-z0-9-]+)="(.+)"$/);
    const pinned = override?.[1] === worker.name && worker.deployments[0].find((it) => it.version_id === override[2]);
    const { files, bindings, code } = worker.versions.get(pinned ? override[2] : active(worker));
    if (!files && url.pathname === "/.well-known/nexus-public-key") return Response.json({ public_key: "nexus-key" });
    if (url.pathname === "/notify") return Response.json(await new Requests({}, envOf(bindings.find((it) => it.name === "UPDATER").service)).notify(url.searchParams.get("key") ?? undefined));
    if (!files) return new Response(code.includes("installing") ? "installing" : "before");
    if (url.pathname === "/") return new Response(files.get("/index.html").text);
    if (url.pathname === "/.well-known/nexus-health") {
      const ok = bindings.some((it) => it.name === "JWT_SECRET");
      return Response.json({ version_id: pinned ? override[2] : active(worker) }, { status: ok ? 200 : 503 });
    }
    if (url.pathname === "/api/manifests") return manifests.push(JSON.parse(init.body)), Response.json({});
    const key = bindings.find((it) => it.name === "NEXUS_PUBLIC_KEY")?.text;
    return Response.json({ public_key: key }, { status: key ? 200 : 500 });
  }

  /** updaterが使うfetch */
  async function fetch(input, init = {}) {
    const url = new URL(input);
    if (url.hostname === "github.com") {
      const file = release.files[url.pathname.split("/").at(-1)];
      return new Response(file, { status: file ? 200 : 404 });
    }
    if (url.hostname !== "api.cloudflare.com") return request(input, init);
    const token = new Headers(init.headers).get("Authorization").slice("Bearer ".length);
    const body = typeof init.body === "string" ? JSON.parse(init.body) : init.body;
    const res = await api(token, init.method, url.pathname.replace("/client/v4", "") + url.search, body);
    return Response.json({ success: res.ok, result: res.result, errors: res.ok ? [] : [{ code: 1, message: res.errors }] }, { status: res.status });
  }
  return { manifests, api, request, fetch, envOf, workers, tokens, workflows, namespaces, calls, assets: () => assets };
}
