/** 新しいバージョンの動作を確認してから切り替える */
import { NonRetryableError } from "cloudflare:workflows";
import {
  api,
  getActiveVersion,
  getVersion,
  messageOf,
  scriptPath,
  type WorkerVersion,
  workersPath,
} from "hiyocord-shared/cloudflare";
import { downloadFiles, listMigrations, sha256 } from "hiyocord-shared/github";
import { deleteIfExists } from "hiyocord-shared/provision";
import { deleteResources } from "hiyocord-shared/resources";
import type {
  PendingUpdate,
  PublicTarget,
  Release,
  ResourceBinding,
  Step,
  UpdateResult,
  UpdaterEnv,
} from "hiyocord-shared/types";
import { ASSETS_CONFIG_FILES, deploy, type Found, findUpdate, RETRY, uploadVersion } from "hiyocord-shared/update";
import type { Versions } from "./log.ts";
import { createResources, migrate, registerTriggers } from "./resources.ts";
import { checkMissing, setUp } from "./setup.ts";

const MAX_HEALTH_CHECKS = 5;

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

/** アップロード済みの静的ファイル */
interface Assets {
  token: string;
  /** index.htmlのハッシュ */
  index: string;
}

interface Held {
  reason: string;
  pending: PendingUpdate;
}

interface UpdateOptions {
  /** 確認済みの成果物。省略すると、配布中の最新のものを探す */
  release?: Release;
  /** 利用者が更新を指示した */
  isRequested?: boolean;
  /** 更新を保留する場合は、その理由を返す。currentは、現在のバージョンのID */
  review?: (release: Release, current: string) => Promise<Held | undefined>;
  /** 更新を開始する直前に、更新前後のバージョンを伝える */
  onStart?: (versions: Versions) => void;
  /** 切り替えた直後の処理。失敗したら前のバージョンに戻す */
  afterPromote?: (release: Release) => Promise<void>;
}

/**
 * 無料プランのCPU時間の上限はステップごとに適用されるため、負荷の高い処理を別々のステップに分ける
 */
export async function update(
  env: UpdaterEnv,
  target: PublicTarget,
  step: Step,
  { release: requested, isRequested, review, onStart, afterPromote }: UpdateOptions = {},
): Promise<UpdateResult> {
  const found = await step.do("check", RETRY, async (): Promise<Found> => {
    if (requested) {
      return { release: requested, current: (await getActiveVersion(env, target.name)).id };
    }
    return findUpdate(env, target, { isRequested });
  });
  if (found.skipped !== undefined) {
    return { updated: false, version: found.installed, reason: found.skipped };
  }
  const { release, current } = found;
  const held = await review?.(release, current);
  if (held) {
    return { updated: false, version: found.installed, ...held };
  }
  onStart?.({ from: found.installed, to: release.version });
  if (!release.health_path) {
    throw new NonRetryableError("health_pathがないため、動作を確認できません");
  }

  let assets: Assets | undefined;
  if (release.worker.assets) {
    assets = await step.do("assets", RETRY, () => uploadAssets(env, target, release));
  }
  const { bindings } = await step.do("current", RETRY, () => getVersion(env, target.name, current));
  const created: ResourceBinding[] = [];
  const uploaded: string[] = [];
  let warning: string | undefined;
  try {
    await createResources(env, target.name, release, bindings, step, (it) => created.push(it));
    let version = await step.do("code", RETRY, () =>
      uploadVersion(env, target, release, { assetsToken: assets?.token, created }),
    );
    uploaded.push(version);
    await migrateDatabases(env, target, release, [...bindings, ...created], step);
    // 0%でデプロイすると、利用者には前のバージョンが応答したまま、新しいバージョンだけを指定して呼び出せる
    await step.do("stage", RETRY, () => deploy(env, target, { [current]: 100, [version]: 0 }));
    const check = { url: target.url, name: target.name, path: release.health_path, assets };
    const missing = await waitUntilHealthy(step, "health", { ...check, version });
    if (missing.length > 0) {
      checkMissing(release, bindings, missing);
      const result = await setUp(env, target, release, version, missing, step);
      version = result.version;
      uploaded.push(version);
      if (!result.isClean) {
        warning = "セットアップに使った一時的なWorkerを削除できませんでした";
      }
      await step.do("stage-setup", RETRY, () => deploy(env, target, { [current]: 100, [version]: 0 }));
      const remaining = await waitUntilHealthy(step, "health-setup", { ...check, version });
      if (remaining.length > 0) {
        throw new NonRetryableError(`値を設定しても、まだ足りないと応答しました: ${remaining.join("、")}`);
      }
    }
    await step.do("promote", RETRY, () => deploy(env, target, { [version]: 100 }));
    await step.do("triggers", RETRY, async () =>
      registerTriggers(env, target.name, release, [...bindings, ...created]),
    );
    await afterPromote?.(release);
  } catch (e) {
    await step.do("restore", RETRY, () => deploy(env, target, { [current]: 100 }));
    const notes = ["前のバージョンに戻しました"];
    try {
      // 残っていると、次の設定の変更や更新が、失敗したバージョンの設定を引き継ぐ
      await step.do("delete-versions", RETRY, () => deleteVersions(env, target.name, uploaded));
    } catch {
      notes.push("更新に失敗したバージョンを削除できませんでした");
    }
    try {
      await step.do("delete-resources", RETRY, () => deleteResources(env, created));
    } catch {
      notes.push(`作成途中のリソースを削除できませんでした: ${created.map((it) => it.name).join("、")}`);
    }
    throw new NonRetryableError(`${messageOf(e)}(${notes.join("。")})`);
  }
  return { updated: true, version: release.version, ...(warning && { warning }) };
}

async function deleteVersions(env: UpdaterEnv, name: string, versions: string[]) {
  for (const version of versions) {
    await deleteIfExists(env, `${workersPath(env)}/${name}/versions/${version}`);
  }
}

/** 切り替える前に行うので、前のバージョンも動き続けるSQLに限る。失敗しても元に戻せない */
async function migrateDatabases(
  env: UpdaterEnv,
  target: PublicTarget,
  release: Release,
  bindings: WorkerVersion["bindings"],
  step: Step,
) {
  for (const { name } of release.worker.bindings.filter((it) => it.type === "d1")) {
    await step.do(`migrate-${name}`, RETRY, async () => {
      const id = bindings.find((it) => it.name === name)?.database_id;
      const migrations = listMigrations(await downloadFiles(target, release), name);
      if (id && migrations.length > 0) {
        await migrate(env, id, migrations);
      }
    });
  }
}

interface HealthCheck {
  url: string;
  name: string;
  path: string;
  version: string;
  assets?: Assets;
}

/** @returns サービスが足りないと応答した値の名前。なければ、切り替えられる */
export async function waitUntilHealthy(step: Step, name: string, check: HealthCheck) {
  let problem: string | undefined;
  for (let i = 1; i <= MAX_HEALTH_CHECKS; i++) {
    // デプロイが反映されるまでは、前のバージョンが応答することがある
    await step.sleep(`${name}-wait-${i}`, "3 seconds");
    const health = await step.do(`${name}-${i}`, RETRY, () =>
      checkHealth(check).catch((e): Health => ({ problem: messageOf(e) })),
    );
    if (health.problem === undefined) {
      return health.missing;
    }
    problem = health.problem;
  }
  throw new NonRetryableError(`新しいバージョンの動作を確認できません: ${problem}`);
}

type Health = { problem: string } | { problem?: undefined; missing: string[] };

async function checkHealth({ url, name, path, version, assets }: HealthCheck): Promise<Health> {
  const request = (pathname: string) =>
    fetch(new URL(pathname, url), {
      headers: { "Cloudflare-Workers-Version-Overrides": `${name}="${version}"` },
      redirect: "manual",
      signal: AbortSignal.timeout(10_000),
    });

  if (assets) {
    const response = await request("/");
    const body = new Uint8Array(await response.arrayBuffer());
    if (response.status !== 200 || (await sha256(body)) !== assets.index) {
      return { problem: `/ の内容が新しいバージョンと一致しない (${response.status})` };
    }
  }

  const response = await request(path);
  const body = (await response.json().catch(() => null)) as { version_id?: string; missing?: unknown } | null;
  const missing = Array.isArray(body?.missing) ? body.missing.map(String) : [];
  // 値が足りない場合は、正常に動作しないので200以外を返す
  if (response.status !== 200 && missing.length === 0) {
    return { problem: `${path} が ${response.status} を返した` };
  }
  if (body?.version_id !== version) {
    return { problem: `${path} に前のバージョンが応答した` };
  }
  return { missing };
}

/** 静的ファイルをアップロードする。変更のないファイルは省略される */
async function uploadAssets(env: UpdaterEnv, target: PublicTarget, release: Release): Promise<Assets> {
  const files = await downloadFiles(target, release);
  const index = files.get("assets/index.html");
  if (!index) {
    throw new NonRetryableError("静的ファイルにindex.htmlがありません");
  }

  const manifest: Record<string, { hash: string; size: number }> = {};
  const uploads = new Map<string, File>();
  const excluded = new Set<string>(ASSETS_CONFIG_FILES.map((name) => `assets/${name}`));
  for (const [path, content] of files) {
    if (path.startsWith("assets/") && !excluded.has(path)) {
      const name = path.slice("assets".length);
      const extension = /\.([^./]*)$/.exec(name)?.[1] ?? "";
      // 種類(Content-Type)もハッシュごとに保存されるので、拡張子も含めて計算する
      const hash = (await sha256(new Blob([content, extension]))).slice(0, 32);
      const type = CONTENT_TYPES[extension] ?? "application/octet-stream";
      manifest[name] = { hash, size: content.length };
      uploads.set(hash, new File([toBase64(content)], hash, { type }));
    }
  }

  const session = await api<{ jwt: string; buckets?: string[][] }>(
    env,
    "POST",
    `${scriptPath(env, target.name)}/assets-upload-session`,
    { manifest },
  );
  let token = session.jwt;
  for (const hashes of session.buckets ?? []) {
    const form = new FormData();
    for (const hash of hashes) {
      const file = uploads.get(hash);
      if (!file) {
        throw new NonRetryableError("成果物に含まれないファイルを要求されました");
      }
      form.set(hash, file);
    }
    const path = `/accounts/${env.ACCOUNT_ID}/workers/assets/upload?base64=true`;
    const uploaded = await api<{ jwt?: string } | null>(env, "POST", path, form, session.jwt);
    // 最後のファイルをアップロードすると、デプロイに使うトークンが返る
    token = uploaded?.jwt ?? token;
  }
  return { token, index: await sha256(index) };
}

const toBase64 = ({ buffer, byteOffset, length }: Uint8Array<ArrayBuffer>) =>
  Buffer.from(buffer, byteOffset, length).toString("base64");
