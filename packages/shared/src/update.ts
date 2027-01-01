/** Workerを新しいバージョンに更新する。updaterとupdater loaderが使う */
import type { WorkflowStepConfig } from "cloudflare:workers";
import { NonRetryableError } from "cloudflare:workflows";
import { api, getActiveVersion, messageOf, scriptPath } from "./cloudflare.ts";
import { compareVersions, downloadFiles, downloadRelease, parseVersion } from "./github.ts";
import type { Account, LoaderEnv, Release, Step, Target, UpdaterEnv } from "./types.ts";

type Env = UpdaterEnv | LoaderEnv;

export const RETRY: WorkflowStepConfig = {
  retries: { limit: 2, delay: "5 seconds", backoff: "constant" },
  timeout: "2 minutes",
};

const HOUR = 60 * 60 * 1000;

/** 新しいバージョンがなければ、更新しない理由(skipped)を返す */
export type Found =
  { skipped: string; installed?: string } | { skipped?: undefined; release: Release; current: string };

export async function findUpdate(env: Env, target: Target): Promise<Found> {
  const release = await downloadRelease(target);
  const current = await getActiveVersion(env, target.name);
  const installed = current.annotations?.["workers/tag"];
  let skipped = installed ? reasonToSkip(installed, release.version) : undefined;
  skipped ??= await reasonToWait(env, target, release);
  if (skipped) {
    return { installed, skipped };
  }
  return { release, current: current.id };
}

function reasonToSkip(installed: string, next: string) {
  if (compareVersions(installed, next) >= 0) {
    return "最新です";
  }
  if (parseVersion(installed).major !== parseVersion(next).major) {
    return `${next}はメジャー更新なので、自動では更新しません`;
  }
  return undefined;
}

/** nexusの画面で、更新を止めるか遅らせているとき */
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
  return `${version}を見つけました。${delayHours}時間待ってから更新します`;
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
 * 新しいバージョンをアップロードする。デプロイはまだしない
 * @param assetsToken 先に送った静的ファイルを使うためのトークン
 * @returns バージョンのID
 */
export async function uploadVersion(account: Account, target: Target, release: Release, assetsToken?: string) {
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
    // KVのIDなど、利用者ごとに違う値は今のバージョンから引き継ぐ
    bindings: [
      ...worker.bindings.map(({ type, name }) => ({ type: type === "version_metadata" ? type : "inherit", name })),
      ...(target.inherit ?? []).map((name) => ({ type: "inherit", name })),
    ],
    keep_bindings: ["secret_text", "secret_key", "service"],
    annotations: { "workers/tag": release.version },
    // 省くと、今あるDurable Objectが要らなくなったとみなされる
    ...(worker.exports && { exports: worker.exports }),
    ...(assetsToken && { assets: { jwt: assetsToken, config: worker.assets } }),
  };
  form.set("metadata", new Blob([JSON.stringify(metadata)], { type: "application/json" }));

  const { id } = await api<{ id: string }>(account, "POST", `${scriptPath(account, target.name)}/versions`, form);
  return id;
}

/** @param versions バージョンのIDと、割り当てる割合 */
export async function deploy(account: Account, target: Target, versions: Record<string, number>) {
  await api(account, "POST", `${scriptPath(account, target.name)}/deployments`, {
    strategy: "percentage",
    versions: Object.entries(versions).map(([version_id, percentage]) => ({ version_id, percentage })),
  });
}

/** ステップの外に出たエラーの文には、Workflowsが種類の名前を付ける */
export const stepErrorOf = (error: unknown) => messageOf(error).replace(/^(\w*Error: )+/, "");

/** 実行した結果を、nexusの画面で見られるようにKVに残す */
export async function recorded<T extends object>(
  env: Env,
  step: Step,
  name: string,
  kind: "status" | "install",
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
