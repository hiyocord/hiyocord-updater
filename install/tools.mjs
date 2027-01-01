/** managerが、利用者のCloudflareに起動役やupdaterを配置して動かすための操作 */
export const PERMISSION_GROUP = "Individual Workers Editor";
// サービスのWorkerとKVを作るために、updaterに必要な権限
const INSTALL_PERMISSIONS = [["Workers Admin", "Workers Scripts Write"], ["Workers KV Storage Write"]];

/** @param client api / request(workers.devへのfetch)。テストで差し替える */
export function createTools({ client, oauth, accountId, sources, log, retryDelayMs = 2000, pollMs = 10_000 }) {
  const account = `/accounts/${accountId}`;
  const state = { passed: true };

  const report = (ok, name, detail) => {
    state.passed &&= ok;
    log(`${ok ? "OK" : "NG"}  ${name}${detail ? ` [${detail}]` : ""}`);
    return ok;
  };
  const call = async (name, method, path, body) => {
    const res = await client.api(oauth, method, path, body);
    if (!res.ok) throw new Error(`${name}に失敗しました (${res.status} ${res.errors})`);
    return res.result;
  };
  const wait = (ms = retryDelayMs) => new Promise((resolve) => setTimeout(resolve, ms));
  // 配置が行き渡るまで時間がかかることがある
  const until = async (tries, check) => {
    for (let i = 0; i < tries; i++) {
      if (i) await wait();
      if (await check().catch(() => false)) return true;
    }
    return false;
  };
  const createWorker = async (name, enabled, extra) => {
    const worker = await call(`${name}の作成`, "POST", `${account}/workers/workers`, {
      name,
      logpush: false,
      observability: { enabled: false },
      subdomain: { enabled, previews_enabled: false },
      ...extra,
    });
    return { id: worker.id, name, url: worker.subdomain?.url };
  };
  const upload = (worker, modules, bindings, extra) =>
    client.api(oauth, "POST", `${account}/workers/workers/${worker.id}/versions?deploy=true`, {
      compatibility_date: "2026-08-20",
      compatibility_flags: ["nodejs_compat", "global_fetch_strictly_public"],
      main_module: Object.keys(modules)[0],
      modules: Object.entries(modules).map(([name, code]) => ({
        name,
        content_type: "application/javascript+module",
        content_base64: Buffer.from(code).toString("base64"),
      })),
      bindings,
      ...extra,
    });
  const findPermissions = async (names) => {
    const groups = await call("権限の一覧の取得", "GET", `${account}/tokens/permission_groups`);
    return names.map((candidates) => {
      const group = candidates.map((name) => groups.find((it) => it.name === name)).find(Boolean);
      if (!group) throw new Error(`権限「${candidates[0]}」がありません`);
      return { id: group.id };
    });
  };
  /** サービスのWorkerとKVを作れるトークンを発行する。アカウント内のすべてのWorkerとKVを操作できる */
  const issueInstallToken = async (name, extra) =>
    call("updaterのトークンの発行", "POST", `${account}/tokens`, {
      name,
      policies: [{
        effect: "allow",
        permission_groups: await findPermissions(INSTALL_PERMISSIONS),
        resources: { [`com.cloudflare.api.account.${accountId}`]: "*" },
      }],
      ...extra,
    });
  /** 指定したWorkerだけを更新できるトークンを発行する */
  const issueToken = async (name, worker, extra) => {
    const permission_groups = await findPermissions([[PERMISSION_GROUP]]);
    return call("更新専用トークンの発行", "POST", `${account}/tokens`, {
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
  /** 起動役かupdaterのコードをアップロードする。Workflowの登録は別に行う */
  const uploadWorkflow = (worker, file, { token, ...text }, bindings = [], extra) =>
    upload(worker, {
      [file]: sources[file],
      "release.mjs": sources["release.mjs"],
      ...(file === "updater.mjs" && { "services.mjs": sources["services.mjs"] }),
    }, [
      ...Object.entries({ ACCOUNT_ID: accountId, ...text }).map(([name, value]) => ({ type: "plain_text", name, text: value })),
      { type: "secret_text", name: "UPDATE_TOKEN", text: token },
      ...bindings,
    ], extra);
  const register = (worker, className, extra) =>
    call("Workflowの登録", "PUT", `${account}/workflows/${worker.name}`, { class_name: className, script_name: worker.name, ...extra });
  const selfBinding = (worker) => ({ type: "workflow", name: "UPDATE", workflow_name: worker.name, class_name: "UpdateWorkflow" });
  const waitFor = async (worker, id, ms) => {
    for (let i = 0; i < 12; i++) {
      await wait(ms);
      const path = `${account}/workflows/${worker.name}/instances/${id}?simple=true`;
      const { status, output, error, step_count: steps } = await call("実行結果の取得", "GET", path);
      if (status === "complete") return { ok: true, steps, ...output };
      if (status === "errored" || status === "terminated") return { ok: false, steps, error: error?.message ?? status };
    }
    return { ok: false, error: "時間内に終わらなかった" };
  };
  /** 起動して終わるのを待つ。作った直後のWorkerは見つからないことがあるので、やり直す */
  const run = async (worker, ms = pollMs) => {
    for (let i = 0; ; i++) {
      const { id } = await call("起動", "POST", `${account}/workflows/${worker.name}/instances`, {});
      const result = await waitFor(worker, id, ms);
      if (result.ok || i >= 3 || !/Worker not found/i.test(result.error)) return result;
      await wait(pollMs);
    }
  };
  /** 定期実行と同じようにupdaterを起動し、そこから始まった対象ごとの実行を待つ */
  const runUpdater = async (updater, target) => {
    const { instances, error } = await run(updater);
    return instances ? waitFor(updater, instances[target.name], pollMs) : { ok: false, error: `更新を始められない: ${error}` };
  };
  const isActive = async (worker, id) => {
    const { deployments } = await call("配置の取得", "GET", `${account}/workers/scripts/${worker.name}/deployments`);
    const [{ versions }] = deployments;
    return versions.length === 1 && versions[0].version_id === id && versions[0].percentage === 100;
  };
  /** 途中で失敗しても、それまでの結果を返す */
  const guard = async (checks) => {
    try {
      await checks();
    } catch (e) {
      state.passed = false;
      log(`NG  ${e.message}`);
    }
    return state.passed;
  };
  return {
    account, pollMs, report, call, wait, until, createWorker, upload, issueToken, issueInstallToken, uploadWorkflow, register, selfBinding, run, waitFor, runUpdater, isActive, guard,
  };
}
