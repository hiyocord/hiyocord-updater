/**
 * 起動役とupdaterを実際のCloudflareに置き、更新専用トークンだけで更新できるか検証する。
 * 使い方はREADME.mdを参照
 */
import { randomBytes } from "node:crypto";

import { NEXUS_RELEASE } from "./releases.mjs";
import { createTools } from "./tools.mjs";

const CPU_LIMIT_MS = 10;
const PUBLIC_KEY_PATH = "/.well-known/nexus-public-key";
// nexusが動くために必要な設定。検証なので中身はダミーでよい
const SECRETS = ["DISCORD_APPLICATION_ID", "DISCORD_BOT_TOKEN", "DISCORD_CLIENT_SECRET", "DISCORD_PUBLIC_KEY", "NEXUS_PRIVATE_KEY", "JWT_SECRET"];

// 更新される前のnexusの代わり。サービスを追加するときに公開鍵を読まれる
const PLACEHOLDER = `export default { async fetch(request, env) {
  const { pathname } = new URL(request.url);
  if (pathname === "${PUBLIC_KEY_PATH}") return Response.json({ public_key: "dummy" });
  if (pathname === "/notify") return Response.json(await env.UPDATER.notify(new URL(request.url).searchParams.get("key") ?? undefined));
  return new Response("before");
} };`;

/** 検証用のWorkerに名前を付け、後片付けが必要なものを覚えておく */
function createProbe(options) {
  const tools = createTools(options);
  const { log } = options;
  const prefix = `hiyocord-probe-${randomBytes(4).toString("hex")}`;
  const created = { workers: [], tokenId: undefined, workflow: undefined, kv: [] };
  // 後片付けに失敗しても残り続けないように、短い期限を付ける
  const expiresSoon = () => new Date(Date.now() + 60 * 60 * 1000).toISOString().replace(/\.\d+Z$/, "Z");
  return {
    ...tools,
    created,
    createWorker: async (suffix, enabled) => {
      const worker = await tools.createWorker(`${prefix}-${suffix}`, enabled);
      created.workers.push({ id: worker.id, name: worker.name });
      return worker;
    },
    /** 更新される側。0.1.0が入っていることにする */
    deployTarget: async (worker, secrets = {}, kv = { type: "plain_text", text: "dummy" }, bindings = []) => {
      const res = await tools.upload(
        worker,
        { "index.mjs": PLACEHOLDER },
        // nexusはKVを使うが、ここではデータを読み書きしないのでダミーを引き継がせる
        [{ name: "KV", ...kv }, ...Object.entries(secrets).map(([name, text]) => ({ type: "secret_text", name, text })), ...bindings],
        { annotations: { "workers/tag": "0.1.0" } },
      );
      if (!res.ok) throw new Error(`更新対象の配置に失敗しました (${res.status} ${res.errors})`);
      return res.result.id;
    },
    createKv: async () => {
      const { id } = await tools.call("KVの作成", "POST", `${tools.account}/storage/kv/namespaces`, { title: prefix });
      created.kv.push(id);
      return id;
    },
    issueInstallToken: async () => {
      const token = await tools.issueInstallToken(prefix, { expires_on: expiresSoon() });
      created.tokenId = token.id;
      return token.value;
    },
    issueToken: async (worker) => {
      const token = await tools.issueToken(prefix, worker, { expires_on: expiresSoon() });
      created.tokenId = token.id;
      return token.value;
    },
    deployWorkflow: async (worker, file, className, settings, bindings) => {
      // 有料プランでも無料プランと同じ条件にする。無料プランでは指定できないことがある
      let deployed = await tools.uploadWorkflow(worker, file, settings, bindings, { limits: { cpu_ms: CPU_LIMIT_MS } });
      if (!deployed.ok) {
        log(`--  CPUの上限を指定できないため、プランの上限のまま配置する [${deployed.status} ${deployed.errors}]`);
        deployed = await tools.uploadWorkflow(worker, file, settings, bindings);
      }
      if (!deployed.ok) throw new Error(`${file}の配置に失敗しました (${deployed.status} ${deployed.errors})`);
      created.workflow = worker.name;
      await tools.register(worker, className);
      tools.report(true, "配置できる");
    },
    /** @returns 更新専用トークンの検証(runChecks)と同じ形 */
    finish: async (checks) => ({ passed: await tools.guard(checks), created, oauth: options.oauth }),
  };
}

/**
 * updaterがnexusを更新できるか検証する
 * @param client api / request(検証用Workerへのfetch) / openTail。テストで差し替える
 * @param sources 配置するファイル名と内容
 */
export function runUpdaterChecks(options) {
  const { client, oauth, log, release = NEXUS_RELEASE } = options;
  const tools = createProbe(options);
  const { account, pollMs, report, wait, until, isActive } = tools;
  const publicKey = randomBytes(32).toString("base64");

  return tools.finish(async () => {
    log("1. 検証用のWorkerとupdaterを配置する");
    const target = await tools.createWorker("target", true);
    if (!target.url) throw new Error("更新対象のURLを取得できません");
    const updater = await tools.createWorker("updater", false);
    const first = await tools.deployTarget(target);
    await tools.deployWorkflow(updater, "updater.mjs", "UpdateWorkflow", {
      token: await tools.issueToken(target),
      TARGETS: JSON.stringify([{ name: target.name, url: target.url, ...release }]),
    }, [tools.selfBinding(updater)]);
    const tail = await client.openTail(oauth, `${account}/workers/scripts/${updater.name}/tails`).catch((e) => {
      log(`--  CPU時間を取得できない [${e.message}]`);
    });

    const steps = [];
    const run = async () => {
      const result = await tools.runUpdater(updater, target);
      steps.push(result.steps);
      return result;
    };
    const page = async (path) => (await client.request(new URL(path, target.url))).text();

    try {
      // 作った直後のWorkerは、応答するまで時間がかかることがある
      if (!(await until(8, async () => (await page("/")) === "before"))) throw new Error("更新対象が応答しません");

      log("\n2. 新しい版が動かないときは、前の版に戻す");
      // 必要な設定がないので、nexusは動作確認に503を返す
      const failed = await run();
      report(!failed.ok && / が 503 を返した/.test(failed.error), "壊れた版を検出する", failed.error);
      report(await isActive(target, first), "前の版だけが配置されている");
      report(await until(3, async () => (await page("/")) === "before"), "前の版が応答する");

      log("\n3. nexusと管理画面を、更新専用トークンで更新する");
      await tools.deployTarget(target, { ...Object.fromEntries(SECRETS.map((name) => [name, "dummy"])), NEXUS_PUBLIC_KEY: publicKey });
      const updated = await run();
      if (report(updated.ok && updated.updated, "更新できる", updated.error ?? updated.version)) {
        report(await isActive(target, updated.versionId), "新しい版だけが配置されている");
        report(await until(4, async () => (await page("/")).includes("<html")), "管理画面が表示される");
        report(await until(4, async () => (await page(PUBLIC_KEY_PATH)).includes(publicKey)), "nexusが応答し、Secretも残っている");
      }

      log("\n4. 新しい版がないときは、何もしない");
      const again = await run();
      report(again.ok && again.updated === false, "更新しない", again.error ?? again.reason);

      log("\n5. CPU時間(参考)");
      if (tail) await wait(pollMs);
      const times = tail?.cpuTimes() ?? [];
      // 実行ログには1回の実行の合計だけが載る。上限はステップごとなので、合否は判定できない
      log(times.length
        ? `--  1回の実行の合計 [${times.join(", ")}] 更新のステップ数 [${steps.join(", ")}]`
        : `--  取得できなかった: ${tail?.problem() ?? "実行ログに接続できない"}`);
    } finally {
      tail?.close();
    }
  });
}

/**
 * 起動役が、壊れたWorkerを最新の版に入れ替えられるか検証する。
 * updaterの成果物はまだ公開していないので、代わりにnexusの成果物を配置する
 */
export function runLauncherChecks(options) {
  const { log, release = NEXUS_RELEASE } = options;
  const tools = createProbe(options);
  const { report } = tools;

  return tools.finish(async () => {
    log("1. 検証用のWorkerと起動役を配置する");
    const target = await tools.createWorker("target", false);
    const launcher = await tools.createWorker("launcher", false);
    await tools.deployTarget(target);
    await tools.deployWorkflow(launcher, "launcher.mjs", "LaunchWorkflow", {
      token: await tools.issueToken(target),
      TARGET: JSON.stringify({ name: target.name, ...release }),
    });
    const run = () => tools.run(launcher);

    log("\n2. 最新の版を配置する");
    const launched = await run();
    if (report(launched.ok && launched.updated, "配置できる", launched.error ?? launched.version)) {
      report(await tools.isActive(target, launched.versionId), "最新の版だけが配置されている");
    }

    log("\n3. 同じ版なら、何もしない");
    const again = await run();
    report(again.ok && again.updated === false, "配置しない", again.error ?? again.reason);
  });
}

/**
 * KVに置いた依頼から、updaterがサービスのWorkerを作れるか検証する。
 * 公開済みのサービスはまだないので、代わりにnexusの成果物をサービスとして追加する
 */
export function runServiceChecks(options) {
  const { client, accountId, log, release = NEXUS_RELEASE } = options;
  const tools = createProbe(options);
  const { account, call, report, pollMs, created } = tools;

  return tools.finish(async () => {
    log("1. 検証用のnexusとupdaterを配置する");
    const nexus = await tools.createWorker("target", true);
    const updater = await tools.createWorker("updater", false);
    const kv = await tools.createKv();
    const kvBinding = { type: "kv_namespace", namespace_id: kv };
    const secrets = Object.fromEntries([...SECRETS, "NEXUS_PUBLIC_KEY"].map((name) => [name, "dummy"]));
    if (!nexus.url) throw new Error("nexusのURLを取得できません");
    await tools.deployTarget(nexus, secrets, kvBinding);
    await tools.deployWorkflow(updater, "updater.mjs", "UpdateWorkflow", {
      token: await tools.issueInstallToken(),
      CAN_INSTALL: "1",
      SELF: updater.name,
      TARGETS: JSON.stringify([{ name: nexus.name, url: nexus.url, ...release }]),
    }, [tools.selfBinding(updater), { name: "KV", ...kvBinding }]);
    // 実際の配置では、updaterが自分でnexusにつなぐ
    await tools.deployTarget(nexus, secrets, kvBinding, [{ type: "service", name: "UPDATER", service: updater.name, entrypoint: "Requests" }]);
    const notify = async (query = "") => (await client.request(new URL(`/notify${query}`, nexus.url))).json();
    let problem;
    const connected = await tools.until(10, () => notify().then(() => true, (e) => ((problem = e.message), false)));
    if (!report(connected, "nexusからupdaterを呼び出せる", connected ? "" : problem)) return;

    log("\n2. KVに置いた依頼から、サービスを追加する");
    const key = `updater:request:${release.id}:${Date.now()}`;
    const entry = `${account}/storage/kv/namespaces/${kv}/values/${encodeURIComponent(key)}`;
    await call("依頼の書き込み", "PUT", entry, { source: release, values: secrets });
    let started;
    const requestedAt = Date.now();
    await tools.until(5, async () => Boolean((started = (await notify(`?key=${encodeURIComponent(key)}`))[release.id])));
    if (!report(Boolean(started), "知らせを受けて、すぐに始める", `${Math.round((Date.now() - requestedAt) / 1000)}秒`)) return;
    const installed = await tools.waitFor(updater, started, pollMs);
    if (!report(installed.ok, "サービスを追加できる", installed.error ?? installed.version)) return;
    created.workers.push({ id: installed.workerId, name: installed.name });
    created.kv.push(...installed.namespaces);

    log("\n3. nexusを更新しても、service bindingが残る");
    const updated = await tools.runUpdater(updater, nexus);
    if (report(updated.ok && updated.updated, "nexusを更新できる", updated.error ?? updated.version ?? updated.reason)) {
      const { bindings } = await call("設定の取得", "GET", `/accounts/${accountId}/workers/workers/${nexus.id}/versions/${updated.versionId}`);
      const services = bindings.filter((it) => it.type === "service").map((it) => it.service);
      report([installed.name, updater.name].every((it) => services.includes(it)), "サービスとupdaterへのservice bindingが残っている");
      report(bindings.some((it) => it.type === "kv_namespace" && it.namespace_id === kv), "KVも残っている");
    }
  });
}

/** Workerの実行ログを受け取り、CPU時間を集める */
export async function openTail(api, oauth, path) {
  const res = await api(oauth, "POST", path, {});
  if (!res.ok) throw new Error(`${res.status} ${res.errors}`);
  const { webSocket } = await fetch(res.result.url.replace(/^ws/, "http"), {
    headers: { Upgrade: "websocket", "Sec-WebSocket-Protocol": "trace-v1" },
  });
  if (!webSocket) throw new Error("実行ログに接続できない");
  const times = [];
  let problem = "実行ログが届かない";
  // 既定ではBlobで届き、同期的に読めない
  webSocket.binaryType = "arraybuffer";
  webSocket.accept();
  webSocket.addEventListener("message", ({ data }) => {
    try {
      const event = JSON.parse(typeof data === "string" ? data : new TextDecoder().decode(data));
      const name = event.event?.rpcMethod ?? event.entrypoint ?? "";
      if (typeof event.cpuTime === "number") times.push({ ms: event.cpuTime, toString: () => `${name} ${event.cpuTime}ms`.trim() });
      else problem = `実行ログにcpuTimeがない (${Object.keys(event).join(", ")})`;
    } catch (e) {
      problem = `実行ログを読めない (${e.message})`;
    }
  });
  webSocket.send(JSON.stringify({ debug: false }));
  return { cpuTimes: () => times, problem: () => problem, close: () => webSocket.close() };
}
