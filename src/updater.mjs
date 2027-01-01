/**
 * nexusと各サービスを更新するWorkflow。起動役(launcher.mjs)が最新の版を配置する。
 *
 * 無料プランの上限は、CPU時間(10ms)がステップごと、外部通信(50回)が実行ごとなので、
 * 重い処理は別々のステップに、更新対象は別々の実行に分けている
 */
import { WorkerEntrypoint, WorkflowEntrypoint } from "cloudflare:workers";
import { NonRetryableError } from "cloudflare:workflows";
import { api, deploy, downloadFiles, findUpdate, record, RETRY, scriptPath, sha256, uploadCode } from "./release.mjs";
import { bindServices, findRequests, findServices, installService, parseKey, readService, registerManifest } from "./services.mjs";

const HEALTH_CHECKS = 5;
// 更新は終わっているので、次の定期実行では登録し直さない。一時的な失敗で諦めないように長めに試す
const REGISTER_RETRY = { retries: { limit: 10, delay: "20 seconds", backoff: "constant" }, timeout: "1 minute" };
const CONTENT_TYPES = {
  html: "text/html; charset=utf-8",
  css: "text/css; charset=utf-8",
  js: "text/javascript; charset=utf-8",
  json: "application/json",
  svg: "image/svg+xml",
  png: "image/png",
  ico: "image/x-icon",
  webp: "image/webp",
  woff2: "font/woff2",
};

/**
 * nexusがservice bindingで呼び出す。できるのは、KVに置いた依頼を始めさせることだけ。
 * URLはないので、bindingを持つnexusだけが呼び出せる
 */
export class Requests extends WorkerEntrypoint {
  /**
   * @param key 依頼を置いたキー。省略すると、KVにある依頼をすべて始める
   * @returns 進み具合を見分けるための、依頼ごとの実行のID
   */
  notify(key) {
    return startRequests(this.env, key && [parseKey(key)]);
  }
}

const start = async (env, params, id) => (await env.UPDATE.create({ ...(id && { id }), params })).id;

async function startRequests(env, requests) {
  const installs = {};
  for (const { key, id, name } of requests ?? (await findRequests(env))) {
    // 既に始めた依頼は、同じIDの実行があるので始められない
    installs[name] = await start(env, { install: { key, name } }, id).catch(() => null);
  }
  return installs;
}

export class UpdateWorkflow extends WorkflowEntrypoint {
  async run(event, step) {
    const targets = JSON.parse(this.env.TARGETS);
    const { target, service, install } = event.payload ?? {};
    if (install) {
      return this.record(install.name, step, "install", async () => {
        try {
          return await installService(this.env, targets[0], install.key, step, (it) => this.updateService(targets[0], it, step));
        } finally {
          // 依頼には利用者が入力した秘密の値が含まれることがあるので、成否によらず消す
          await step.do("forget", RETRY, () => this.env.KV.delete(install.key));
        }
      });
    }
    if (service) {
      return this.record(service, step, "status", async () =>
        this.updateService(targets[0], await step.do("service", RETRY, () => readService(this.env, targets[0], service)), step));
    }
    if (target) {
      const found = targets.find((it) => it.name === target);
      if (!found) throw new NonRetryableError(`更新対象ではありません: ${target}`);
      return this.record(target, step, "status", async () => {
        const result = await update(this.env, found, step);
        // 配置した直後は、nexusからupdaterを呼び出せるようにつなぐ
        if (this.env.CAN_INSTALL && found === targets[0]) await step.do("bind", RETRY, () => bindServices(this.env, found)).catch(() => {});
        return result;
      });
    }
    return this.dispatch(targets, step);
  }

  /** 定期実行。依頼や更新対象ごとの実行を始めて終わる */
  async dispatch(targets, step) {
    // 知らせが届かなかった依頼があれば、ここで始める
    const installs = await startRequests(this.env);
    // サービスの追加はnexusの設定も変えるので、nexusの更新と同時に行わない
    if (Object.values(installs).some(Boolean)) return { installs };

    const instances = {};
    for (const { name } of targets) instances[name] = await step.do(`start-${name}`, RETRY, () => start(this.env, { target: name }));
    const services = this.env.CAN_INSTALL ? await step.do("services", RETRY, () => findServices(this.env, targets[0])) : [];
    for (const name of services) instances[name] = await step.do(`start-${name}`, RETRY, () => start(this.env, { service: name }));
    return { installs, instances };
  }

  /** サービスを更新し、新しい版のコマンドや権限をnexusに登録する */
  async updateService(nexus, service, step) {
    const { manifest, ...result } = await update(this.env, service, step);
    if (result.updated) await step.do("register", REGISTER_RETRY, () => registerManifest(nexus, service, { manifest }));
    return result;
  }

  /** 結果を残す。失敗も残してから、失敗として終わる */
  async record(name, step, kind, run) {
    try {
      const result = await run();
      await step.do("record", RETRY, () => record(this.env, { name }, { ok: true, ...result }, kind));
      return result;
    } catch (e) {
      await step.do("record-error", RETRY, () => record(this.env, { name }, { ok: false, error: e.message }, kind));
      throw e;
    }
  }
}

// 外から呼び出す機能は持たない
export default { fetch: () => new Response(null, { status: 404 }) };

/** 新しい版を0%で配置し、動作を確認できてから100%に切り替える */
export async function update(env, target, step) {
  const { release, current, installed, skipped } = await step.do("check", RETRY, () => findUpdate(env, target));
  if (skipped) return { updated: false, version: installed, reason: skipped };
  if (!release.health_path) throw new NonRetryableError("動作を確かめる方法がない成果物です");

  const assets = release.worker.assets && (await step.do("assets", RETRY, () => uploadAssets(env, target, release)));
  const version = await step.do("code", RETRY, () => uploadCode(env, target, release, assets?.jwt));
  try {
    await step.do("stage", RETRY, () => deploy(env, target, [[current, 100], [version, 0]]));
    let problem;
    for (let i = 1; i <= HEALTH_CHECKS; i++) {
      // 配置が行き渡るまでは、前の版が応答することがある
      await step.sleep(`wait-${i}`, "3 seconds");
      problem = await step.do(`health-${i}`, RETRY, () => findProblem(target, release, version, assets?.index));
      if (!problem) break;
    }
    if (problem) throw new NonRetryableError(`新しい版の動作を確認できません: ${problem}`);
    await step.do("promote", RETRY, () => deploy(env, target, [[version, 100]]));
  } catch (e) {
    await step.do("restore", RETRY, () => deploy(env, target, [[current, 100]]));
    throw new NonRetryableError(`${e.message}(前の版に戻しました)`);
  }
  return { updated: true, version: release.version, versionId: version, ...(release.manifest && { manifest: release.manifest }) };
}

/** 変わっていないファイルはCloudflareが再利用するので、送るのは新しいファイルだけになる */
async function uploadAssets(env, target, release) {
  const files = await downloadFiles(target, release);
  const manifest = {};
  const byHash = new Map();
  for (const [path, content] of files) {
    if (!path.startsWith("assets/")) continue;
    const name = path.slice("assets".length);
    if (name === "/_headers" || name === "/_redirects") throw new NonRetryableError(`${name}には対応していません`);
    const extension = name.split("/").at(-1).split(".").slice(1).at(-1) ?? "";
    // Content-Typeもファイルと一緒に保存されるので、拡張子ごとに区別する
    const hash = (await sha256(new Blob([content, extension]))).slice(0, 32);
    manifest[name] = { hash, size: content.length };
    byHash.set(hash, { content, type: CONTENT_TYPES[extension] ?? "application/octet-stream" });
  }
  let { jwt, buckets } = await api(env, "POST", `${scriptPath(env, target)}/assets-upload-session`, { manifest });
  const session = jwt;
  for (const bucket of buckets ?? []) {
    const form = new FormData();
    for (const hash of bucket) {
      const { content, type } = byHash.get(hash);
      const base64 = Buffer.from(content.buffer, content.byteOffset, content.length).toString("base64");
      form.set(hash, new File([base64], hash, { type }));
    }
    jwt = (await api(env, "POST", `/accounts/${env.ACCOUNT_ID}/workers/assets/upload?base64=true`, form, session))?.jwt ?? jwt;
  }
  return { jwt, index: await sha256(files.get("assets/index.html")) };
}

/** 0%で配置した版だけにリクエストを送り、動いていなければ理由を返す */
async function findProblem(target, release, version, index) {
  const headers = { "Cloudflare-Workers-Version-Overrides": `${target.name}="${version}"` };
  const request = (path) => fetch(new URL(path, target.url), { headers, redirect: "manual", signal: AbortSignal.timeout(10_000) });
  try {
    if (index) {
      const page = await request("/");
      const body = new Uint8Array(await page.arrayBuffer());
      if (page.status !== 200 || (await sha256(body)) !== index) return `/ が新しい版の画面ではない (${page.status})`;
    }
    const res = await request(release.health_path);
    const body = await res.json().catch(() => ({}));
    if (res.status !== 200) return `${release.health_path} が ${res.status} を返した`;
    if (body.version_id !== version) return `${release.health_path} に前の版が応答した`;
    return null;
  } catch (e) {
    return e.message;
  }
}
