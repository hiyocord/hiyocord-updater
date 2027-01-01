/**
 * nexusと各サービスを更新するWorkflow。updater loader(loader.ts)が最新の版を配置する。
 *
 * 無料プランの上限は、CPU時間(10ms)がステップごと、外部通信(50回)が実行ごとなので、
 * 重い処理は別々のステップに、更新対象は別々の実行に分けている
 */
import { WorkerEntrypoint, WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep, type WorkflowStepConfig } from "cloudflare:workers";
import { NonRetryableError } from "cloudflare:workflows";
import { api, messageOf, scriptPath } from "./cloudflare.ts";
import { deploy, downloadFiles, findUpdate, record, RETRY, sha256, uploadCode } from "./release.ts";
import { bindServices, findRequests, findServices, installService, parseKey, readService, registerManifest, type ServiceRequest } from "./services.ts";
import type { PublicTarget, Release, ServiceTarget, Step, UpdateParams, UpdateResult, UpdaterEnv } from "./types.ts";

const HEALTH_CHECKS = 5;
// 更新は終わっているので、次の定期実行では登録し直さない。一時的な失敗で諦めないように長めに試す
const REGISTER_RETRY: WorkflowStepConfig = { retries: { limit: 10, delay: "20 seconds", backoff: "constant" }, timeout: "1 minute" };
const CONTENT_TYPES: Record<string, string> = {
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
export class Requests extends WorkerEntrypoint<UpdaterEnv> {
  /**
   * @param key 依頼を置いたキー。省略すると、KVにある依頼をすべて始める
   * @returns 進み具合を見分けるための、依頼ごとの実行のID
   */
  notify(key?: string) {
    return startRequests(this.env, key ? [parseKey(key)] : undefined);
  }
}

const start = async (env: UpdaterEnv, params: UpdateParams, id?: string) => (await env.UPDATE.create({ ...(id && { id }), params })).id;

async function startRequests(env: UpdaterEnv, requests?: ServiceRequest[]) {
  const installs: Record<string, string | null> = {};
  for (const { key, id, name } of requests ?? (await findRequests(env))) {
    // 既に始めた依頼は、同じIDの実行があるので始められない
    installs[name] = await start(env, { install: { key, name } }, id).catch(() => null);
  }
  return installs;
}

export class UpdateWorkflow extends WorkflowEntrypoint<UpdaterEnv, UpdateParams> {
  override async run(event: WorkflowEvent<UpdateParams>, step: WorkflowStep) {
    const targets: PublicTarget[] = JSON.parse(this.env.TARGETS);
    const [nexus] = targets;
    if (!nexus) throw new NonRetryableError("TARGETSにnexusがありません");
    const { target, service, install } = event.payload ?? {};
    if (install) {
      return this.record(install.name, step, "install", async () => {
        try {
          return await installService(this.env, nexus, install.key, step, (it) => this.updateService(nexus, it, step));
        } finally {
          // 依頼には利用者が入力した秘密の値が含まれることがあるので、成否によらず消す
          await step.do("forget", RETRY, async () => this.env.KV?.delete(install.key));
        }
      });
    }
    if (service) {
      return this.record(service, step, "status", async () =>
        this.updateService(nexus, await step.do("service", RETRY, () => readService(this.env, nexus, service)), step));
    }
    if (target) {
      const found = targets.find((it) => it.name === target);
      if (!found) throw new NonRetryableError(`更新対象ではありません: ${target}`);
      return this.record(target, step, "status", async () => {
        const result = await update(this.env, found, step);
        // 配置した直後は、nexusからupdaterを呼び出せるようにつなぐ
        if (this.env.CAN_INSTALL && found === nexus) await step.do("bind", RETRY, () => bindServices(this.env, found)).catch(() => {});
        return result;
      });
    }
    return this.dispatch(targets, nexus, step);
  }

  /** 定期実行。依頼や更新対象ごとの実行を始めて終わる */
  private async dispatch(targets: PublicTarget[], nexus: PublicTarget, step: Step) {
    // 知らせが届かなかった依頼があれば、ここで始める
    const installs = await startRequests(this.env);
    // サービスの追加はnexusの設定も変えるので、nexusの更新と同時に行わない
    if (Object.values(installs).some(Boolean)) return { installs };

    const instances: Record<string, string> = {};
    for (const { name } of targets) instances[name] = await step.do(`start-${name}`, RETRY, () => start(this.env, { target: name }));
    const services = this.env.CAN_INSTALL ? await step.do("services", RETRY, () => findServices(this.env, nexus)) : [];
    for (const name of services) instances[name] = await step.do(`start-${name}`, RETRY, () => start(this.env, { service: name }));
    return { installs, instances };
  }

  /** サービスを更新し、新しい版のコマンドや権限をnexusに登録する */
  private async updateService(nexus: PublicTarget, service: ServiceTarget, step: Step): Promise<UpdateResult> {
    const result = await update(this.env, service, step);
    if (!result.updated) return result;
    const { manifest, ...rest } = result;
    await step.do("register", REGISTER_RETRY, () => registerManifest(nexus, service, manifest));
    return rest;
  }

  /** 結果を残す。失敗も残してから、失敗として終わる */
  private async record<T>(name: string, step: Step, kind: "status" | "install", run: () => Promise<T>) {
    try {
      const result = await run();
      await step.do("record", RETRY, () => record(this.env, { name }, { ok: true, ...result }, kind));
      return result;
    } catch (e) {
      await step.do("record-error", RETRY, () => record(this.env, { name }, { ok: false, error: messageOf(e) }, kind));
      throw e;
    }
  }
}

// 外から呼び出す機能は持たない
export default { fetch: () => new Response(null, { status: 404 }) };

/** 新しい版を0%で配置し、動作を確認できてから100%に切り替える */
async function update(env: UpdaterEnv, target: PublicTarget, step: Step): Promise<UpdateResult> {
  const found = await step.do("check", RETRY, () => findUpdate(env, target));
  if (found.skipped !== undefined) return { updated: false, version: found.installed, reason: found.skipped };
  const { release, current } = found;
  const healthPath = release.health_path;
  if (!healthPath) throw new NonRetryableError("動作を確かめる方法がない成果物です");

  const assets = release.worker.assets && (await step.do("assets", RETRY, () => uploadAssets(env, target, release)));
  const version = await step.do("code", RETRY, () => uploadCode(env, target, release, assets?.jwt));
  try {
    await step.do("stage", RETRY, () => deploy(env, target, [[current, 100], [version, 0]]));
    let problem: string | null = null;
    for (let i = 1; i <= HEALTH_CHECKS; i++) {
      // 配置が行き渡るまでは、前の版が応答することがある
      await step.sleep(`wait-${i}`, "3 seconds");
      problem = await step.do(`health-${i}`, RETRY, () => findProblem(target, healthPath, version, assets?.index));
      if (!problem) break;
    }
    if (problem) throw new NonRetryableError(`新しい版の動作を確認できません: ${problem}`);
    await step.do("promote", RETRY, () => deploy(env, target, [[version, 100]]));
  } catch (e) {
    await step.do("restore", RETRY, () => deploy(env, target, [[current, 100]]));
    throw new NonRetryableError(`${messageOf(e)}(前の版に戻しました)`);
  }
  return { updated: true, version: release.version, versionId: version, ...(release.manifest && { manifest: release.manifest }) };
}

/** 変わっていないファイルはCloudflareが再利用するので、送るのは新しいファイルだけになる */
async function uploadAssets(env: UpdaterEnv, target: PublicTarget, release: Release) {
  const files = await downloadFiles(target, release);
  const index = files.get("assets/index.html");
  if (!index) throw new NonRetryableError("画面のindex.htmlがありません");
  const manifest: Record<string, { hash: string; size: number }> = {};
  const byHash = new Map<string, { content: Uint8Array<ArrayBuffer>; type: string }>();
  for (const [path, content] of files) {
    if (!path.startsWith("assets/")) continue;
    const name = path.slice("assets".length);
    if (name === "/_headers" || name === "/_redirects") throw new NonRetryableError(`${name}には対応していません`);
    const extension = /\.([^./]*)$/.exec(name)?.[1] ?? "";
    // Content-Typeもファイルと一緒に保存されるので、拡張子ごとに区別する
    const hash = (await sha256(new Blob([content, extension]))).slice(0, 32);
    manifest[name] = { hash, size: content.length };
    byHash.set(hash, { content, type: CONTENT_TYPES[extension] ?? "application/octet-stream" });
  }
  let { jwt, buckets } = await api<{ jwt: string; buckets?: string[][] }>(env, "POST", `${scriptPath(env, target)}/assets-upload-session`, { manifest });
  const session = jwt;
  for (const bucket of buckets ?? []) {
    const form = new FormData();
    for (const hash of bucket) {
      const file = byHash.get(hash);
      if (!file) throw new NonRetryableError("送っていないファイルを求められました");
      const { content, type } = file;
      const base64 = Buffer.from(content.buffer, content.byteOffset, content.length).toString("base64");
      form.set(hash, new File([base64], hash, { type }));
    }
    jwt = (await api<{ jwt?: string } | null>(env, "POST", `/accounts/${env.ACCOUNT_ID}/workers/assets/upload?base64=true`, form, session))?.jwt ?? jwt;
  }
  return { jwt, index: await sha256(index) };
}

/** 0%で配置した版だけにリクエストを送り、動いていなければ理由を返す */
async function findProblem(target: PublicTarget, healthPath: string, version: string, index?: string) {
  const headers = { "Cloudflare-Workers-Version-Overrides": `${target.name}="${version}"` };
  const request = (path: string) => fetch(new URL(path, target.url), { headers, redirect: "manual", signal: AbortSignal.timeout(10_000) });
  try {
    if (index) {
      const page = await request("/");
      const body = new Uint8Array(await page.arrayBuffer());
      if (page.status !== 200 || (await sha256(body)) !== index) return `/ が新しい版の画面ではない (${page.status})`;
    }
    const res = await request(healthPath);
    const body = (await res.json().catch(() => ({}))) as { version_id?: string };
    if (res.status !== 200) return `${healthPath} が ${res.status} を返した`;
    if (body.version_id !== version) return `${healthPath} に前の版が応答した`;
    return null;
  } catch (e) {
    return messageOf(e);
  }
}
