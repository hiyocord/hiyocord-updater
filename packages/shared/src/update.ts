/** Workerを新しいバージョンに更新する。updaterとupdater loaderが使う */
import type { WorkflowStepConfig } from "cloudflare:workers";
import { NonRetryableError } from "cloudflare:workflows";
import { api, getActiveVersion, messageOf, scriptPath } from "./cloudflare.ts";
import { compareVersions, downloadFiles, downloadRelease, type Files, parseVersion } from "./github.ts";
import type { Account, AssetsConfig, LoaderEnv, Release, ResourceBinding, Step, Target, UpdaterEnv } from "./types.ts";

type Env = UpdaterEnv | LoaderEnv;

export const RETRY: WorkflowStepConfig = {
  retries: { limit: 2, delay: "5 seconds", backoff: "constant" },
  timeout: "2 minutes",
};

/** リソースを作成しなくても使えるbinding */
export const BUILTIN_BINDINGS = new Set(["version_metadata", "ai", "browser", "images"]);

/** 静的ファイルとしては配信せず、内容を配信の設定として渡すファイル。ディレクトリの中にある同名のファイルは含めない */
export const ASSETS_CONFIG_FILES = ["_headers", "_redirects"] as const;

const HOUR = 60 * 60 * 1000;

/** 新しいバージョンがなければ、更新しない理由(skipped)を返す */
export type Found =
  | { skipped: string; installed?: string }
  | { skipped?: undefined; installed?: string; release: Release; current: string };

interface FindOptions {
  /** 利用者が更新を指示した場合は、自動更新の停止と延期の設定に従わない */
  isRequested?: boolean;
}

export async function findUpdate(env: Env, target: Target, { isRequested }: FindOptions = {}): Promise<Found> {
  const release = await downloadRelease(target);
  const current = await getActiveVersion(env, target.name);
  const installed = current.annotations?.["workers/tag"];
  let skipped = installed ? reasonToSkip(installed, release.version) : undefined;
  if (!isRequested) {
    skipped ??= await reasonToWait(env, target, release);
  }
  if (skipped) {
    return { installed, skipped };
  }
  return { installed, release, current: current.id };
}

function reasonToSkip(installed: string, next: string) {
  if (compareVersions(installed, next) >= 0) {
    return "最新です";
  }
  if (parseVersion(installed).major !== parseVersion(next).major) {
    return `${next}はメジャーアップデートなので、自動では更新しません`;
  }
  return undefined;
}

/** nexusの画面で、自動更新が停止または延期されている場合 */
async function reasonToWait(env: Env, target: Target, { version }: Release) {
  const { paused, delayHours } = await readSettings(env);
  if (paused) {
    return `自動更新を停止中です(${version}があります)`;
  }
  if (delayHours === 0) {
    return undefined;
  }

  const key = `updater:seen:${target.name}`;
  const seen = await env.KV.get<{ version: string; at: number }>(key, "json");
  if (seen?.version !== version) {
    await env.KV.put(key, JSON.stringify({ version, at: Date.now() }));
  } else if (Date.now() - seen.at >= delayHours * HOUR) {
    return undefined;
  }
  return `${version}を検出しました。検出から${delayHours}時間が経過した後に更新します`;
}

async function readSettings(env: Env) {
  const settings = await env.KV.get<{ paused?: unknown; delay_hours?: unknown }>("updater:settings", "json");
  const { paused = false, delay_hours: delayHours = 0 } = settings ?? {};
  if (typeof paused !== "boolean" || typeof delayHours !== "number" || !(delayHours >= 0)) {
    throw new NonRetryableError("自動更新の設定が正しくありません");
  }
  return { paused, delayHours };
}

/**
 * 新しいバージョンをアップロードする。デプロイはしない
 * @param options.assetsToken アップロード済みの静的ファイルを使うためのトークン
 * @param options.created 新しく作成したリソース
 * @returns バージョンのID
 */
export async function uploadVersion(
  account: Account,
  target: Target,
  release: Release,
  { assetsToken, created = [] }: { assetsToken?: string; created?: ResourceBinding[] } = {},
) {
  const { worker } = release;
  const files = await downloadFiles(target, release);
  const form = new FormData();
  for (const [path, content] of files) {
    if (path.startsWith("worker/")) {
      const name = path.slice("worker/".length);
      form.set(name, new Blob([content], { type: "application/javascript+module" }), name);
    }
  }
  if (!form.has(worker.main_module)) {
    throw new NonRetryableError("Workerのコードがありません");
  }

  const metadata = {
    main_module: worker.main_module,
    compatibility_date: worker.compatibility_date,
    compatibility_flags: worker.compatibility_flags,
    // KVのIDなど、利用者ごとに違う値は現在のバージョンから引き継ぐ
    bindings: [
      ...worker.bindings.map(
        ({ type, name }) =>
          created.find((it) => it.name === name) ?? { type: BUILTIN_BINDINGS.has(type) ? type : "inherit", name },
      ),
      ...(target.inherit ?? []).map((name) => ({ type: "inherit", name })),
    ],
    keep_bindings: ["secret_text", "secret_key", "service"],
    annotations: { "workers/tag": release.version },
    // 省略すると、既存のDurable Objectが不要になったとみなされる
    ...(worker.exports && { exports: worker.exports }),
    ...(assetsToken && { assets: { jwt: assetsToken, config: readAssetsConfig(worker.assets, files) } }),
  };
  form.set("metadata", new Blob([JSON.stringify(metadata)], { type: "application/json" }));

  const { id } = await api<{ id: string }>(account, "POST", `${scriptPath(account, target.name)}/versions`, form);
  return id;
}

/**
 * このAPIでは、_headersと_redirectsの内容を、モジュールではなくassets.configの文字列として渡す
 * @see https://developers.cloudflare.com/api/resources/workers/subresources/scripts/methods/update/
 */
function readAssetsConfig(config: Release["worker"]["assets"], files: Files): AssetsConfig {
  const result: AssetsConfig = { ...config };
  for (const name of ASSETS_CONFIG_FILES) {
    const content = files.get(`assets/${name}`);
    if (content) {
      result[name] = new TextDecoder().decode(content);
    }
  }
  return result;
}

/** @param versions バージョンのIDと、割り当てる割合 */
export async function deploy(account: Account, target: Target, versions: Record<string, number>) {
  await api(account, "POST", `${scriptPath(account, target.name)}/deployments`, {
    strategy: "percentage",
    versions: Object.entries(versions).map(([version_id, percentage]) => ({ version_id, percentage })),
  });
}

/** ステップの外に伝わったエラーのメッセージには、Workflowsがエラーの種類を付ける */
export const stepErrorOf = (error: unknown) => messageOf(error).replace(/^(\w*Error: )+/, "");

/** 実行結果を、nexusの画面で表示できるようにKVに記録する */
export async function recorded<T extends object>(
  env: Env,
  step: Step,
  name: string,
  kind: "status" | "install" | "configure",
  run: () => Promise<T>,
) {
  const write = (result: object) =>
    env.KV.put(`updater:${kind}:${name}`, JSON.stringify({ at: Date.now(), ...result }));

  try {
    const result = await run();
    await step.do("record", RETRY, () => write({ ok: true, ...result }));
    return result;
  } catch (e) {
    const error = stepErrorOf(e);
    await step.do("record-error", RETRY, () => write({ ok: false, error }));
    throw e;
  }
}
