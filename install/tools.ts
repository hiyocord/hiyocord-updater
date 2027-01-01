import { messageOf } from "../src/release.ts";
import type { Deployments, UpdateResult } from "../src/types.ts";
import type { Binding, CreatedWorker, RunResult, Sources, ToolOptions } from "./types.ts";

/** 利用者のCloudflareにupdater loaderやupdaterを配置して動かすための操作 */
export const PERMISSION_GROUP = "Individual Workers Editor";
// サービスのWorkerとKVを作るために、updaterに必要な権限
const INSTALL_PERMISSIONS = [["Workers Admin", "Workers Scripts Write"], ["Workers KV Storage Write"]];

interface IssuedToken {
  id: string;
  value: string;
}

/** Workflowの実行 */
interface Instance<T> {
  status: string;
  output: T;
  error?: { message: string } | null;
  step_count: number;
}

export type Tools = ReturnType<typeof createTools>;

export function createTools({ client, oauth, accountId, sources, log, retryDelayMs = 2000, pollMs = 10_000 }: ToolOptions) {
  const account = `/accounts/${accountId}`;
  const state = { passed: true };

  const report = (ok: boolean, name: string, detail?: string) => {
    state.passed &&= ok;
    log(`${ok ? "OK" : "NG"}  ${name}${detail ? ` [${detail}]` : ""}`);
    return ok;
  };
  const call = async <T = unknown>(name: string, method: string, path: string, body?: object) => {
    const res = await client.api<T>(oauth, method, path, body);
    if (!res.ok) throw new Error(`${name}に失敗しました (${res.status} ${res.errors})`);
    return res.result;
  };
  const wait = (ms = retryDelayMs) => new Promise((resolve) => setTimeout(resolve, ms));
  // 配置が行き渡るまで時間がかかることがある
  const until = async (tries: number, check: () => Promise<boolean>) => {
    for (let i = 0; i < tries; i++) {
      if (i) await wait();
      if (await check().catch(() => false)) return true;
    }
    return false;
  };
  const createWorker = async (name: string, enabled: boolean, extra?: object): Promise<CreatedWorker> => {
    const worker = await call<{ id: string; subdomain?: { url?: string } }>(`${name}の作成`, "POST", `${account}/workers/workers`, {
      name,
      logpush: false,
      observability: { enabled: false },
      subdomain: { enabled, previews_enabled: false },
      ...extra,
    });
    return { id: worker.id, name, url: worker.subdomain?.url };
  };
  const upload = (worker: { id: string }, code: string, bindings: Binding[], extra?: object) =>
    client.api<{ id: string }>(oauth, "POST", `${account}/workers/workers/${worker.id}/versions?deploy=true`, {
      compatibility_date: "2026-08-20",
      compatibility_flags: ["nodejs_compat", "global_fetch_strictly_public"],
      main_module: "index.js",
      modules: [{ name: "index.js", content_type: "application/javascript+module", content_base64: Buffer.from(code).toString("base64") }],
      bindings,
      ...extra,
    });
  const findPermissions = async (names: string[][]) => {
    const groups = await call<{ id: string; name: string }[]>("権限の一覧の取得", "GET", `${account}/tokens/permission_groups`);
    return names.map((candidates) => {
      const group = candidates.map((name) => groups.find((it) => it.name === name)).find(Boolean);
      if (!group) throw new Error(`権限「${candidates[0]}」がありません`);
      return { id: group.id };
    });
  };
  /** サービスのWorkerとKVを作れるトークンを発行する。アカウント内のすべてのWorkerとKVを操作できる */
  const issueInstallToken = async (name: string, extra?: object) =>
    call<IssuedToken>("updaterのトークンの発行", "POST", `${account}/tokens`, {
      name,
      policies: [{
        effect: "allow",
        permission_groups: await findPermissions(INSTALL_PERMISSIONS),
        resources: { [`com.cloudflare.api.account.${accountId}`]: "*" },
      }],
      ...extra,
    });
  /** 指定したWorkerだけを更新できるトークンを発行する */
  const issueToken = async (name: string, worker: { id: string }, extra?: object) => {
    const permission_groups = await findPermissions([[PERMISSION_GROUP]]);
    return call<IssuedToken>("更新専用トークンの発行", "POST", `${account}/tokens`, {
      name,
      policies: [{
        effect: "allow",
        permission_groups,
        resources: {
          [`com.cloudflare.api.account.${accountId}`]: { [`com.cloudflare.edge.worker.script.${worker.id}`]: "*" },
        },
      }],
      ...extra,
    });
  };
  /** updater loaderかupdaterのコードをアップロードする。Workflowの登録は別に行う */
  const uploadWorkflow = async (
    worker: { id: string },
    file: keyof Sources,
    { token, ...text }: { token: string } & Record<string, string>,
    bindings: Binding[] = [],
    extra?: object,
  ) => {
    const code = sources[file];
    if (code === undefined) throw new Error(`${file}がありません`);
    return upload(worker, code, [
      ...Object.entries({ ACCOUNT_ID: accountId, ...text }).map(([name, value]) => ({ type: "plain_text", name, text: value })),
      { type: "secret_text", name: "UPDATE_TOKEN", text: token },
      ...bindings,
    ], extra);
  };
  const register = (worker: { name: string }, className: string, extra?: object) =>
    call("Workflowの登録", "PUT", `${account}/workflows/${worker.name}`, { class_name: className, script_name: worker.name, ...extra });
  const selfBinding = (worker: { name: string }): Binding => ({ type: "workflow", name: "UPDATE", workflow_name: worker.name, class_name: "UpdateWorkflow" });
  const waitFor = async <T = UpdateResult>(worker: { name: string }, id: string, ms: number): Promise<RunResult<T>> => {
    for (let i = 0; i < 12; i++) {
      await wait(ms);
      const path = `${account}/workflows/${worker.name}/instances/${id}?simple=true`;
      const { status, output, error, step_count: steps } = await call<Instance<T>>("実行結果の取得", "GET", path);
      if (status === "complete") return { ok: true, steps, ...output };
      if (status === "errored" || status === "terminated") return { ok: false, steps, error: error?.message ?? status };
    }
    return { ok: false, error: "時間内に終わらなかった" };
  };
  /** 起動して終わるのを待つ。作った直後のWorkerは見つからないことがあるので、やり直す */
  const run = async <T = UpdateResult>(worker: { name: string }, ms = pollMs): Promise<RunResult<T>> => {
    for (let i = 0; ; i++) {
      const { id } = await call<{ id: string }>("起動", "POST", `${account}/workflows/${worker.name}/instances`, {});
      const result = await waitFor<T>(worker, id, ms);
      if (result.ok || i >= 3 || !/Worker not found/i.test(result.error)) return result;
      await wait(pollMs);
    }
  };
  /** 定期実行と同じようにupdaterを起動し、そこから始まった対象ごとの実行を待つ */
  const runUpdater = async (updater: { name: string }, target: { name: string }): Promise<RunResult> => {
    const started = await run<{ instances?: Record<string, string> }>(updater);
    const id = started.ok ? started.instances?.[target.name] : undefined;
    if (id) return waitFor(updater, id, pollMs);
    return { ok: false, error: `更新を始められない: ${started.ok ? "サービスの追加を優先した" : started.error}` };
  };
  const isActive = async (worker: { name: string }, id: string) => {
    const { deployments } = await call<Deployments>("配置の取得", "GET", `${account}/workers/scripts/${worker.name}/deployments`);
    const [active, ...others] = deployments[0]?.versions ?? [];
    return !others.length && active?.version_id === id && active.percentage === 100;
  };
  /** 途中で失敗しても、それまでの結果を返す */
  const guard = async (checks: () => Promise<void>) => {
    try {
      await checks();
    } catch (e) {
      state.passed = false;
      log(`NG  ${messageOf(e)}`);
    }
    return state.passed;
  };
  return {
    account, pollMs, report, call, wait, until, createWorker, upload, issueToken, issueInstallToken, uploadWorkflow, register, selfBinding, run, waitFor, runUpdater, isActive, guard,
  };
}
