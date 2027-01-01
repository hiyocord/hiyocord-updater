import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { cleanup } from "../install/cleanup.ts";
import { createCloudflare, createRelease } from "./fake.ts";
import type { Api } from "../install/types.ts";
import { openTail, runLoaderChecks, runServiceChecks, runUpdaterChecks, type UpdaterProbeOptions } from "../install/probe.ts";

const realFetch = globalThis.fetch;
afterEach(() => void (globalThis.fetch = realFetch));

const sources = { "updater.js": "", "loader.js": "" };

async function run({ checks = runUpdaterChecks, cpuTimes = [3, 4], openTail, ...options }: {
  checks?: (options: UpdaterProbeOptions) => ReturnType<typeof runUpdaterChecks>;
  cpuTimes?: number[];
  openTail?: UpdaterProbeOptions["client"]["openTail"];
  limitsAllowed?: boolean;
} = {}) {
  const release = createRelease({ version: "0.2.0" });
  const cf = createCloudflare(release, options);
  globalThis.fetch = cf.fetch;
  const lines: string[] = [];
  const client = {
    api: cf.api,
    request: cf.request,
    revoke: async () => {},
    openTail: openTail ?? (async () => ({ cpuTimes: () => cpuTimes.map((ms) => ({ ms, toString: () => `${ms}ms` })), problem: () => "実行ログが届かない", close: () => {} })),
  };
  const log = (it: string) => void lines.push(it);
  const checked = await checks({ client, oauth: "oauth", accountId: "acc", sources, log, release: release.source, retryDelayMs: 0, pollMs: 0 });
  const output = lines.join("\n");
  await cleanup({ client, oauth: checked.oauth, accountId: "acc", created: checked.created, log });
  assert.deepEqual([cf.workers.size, cf.tokens.size, cf.workflows.size, cf.namespaces.size], [0, 0, 0, 0]);
  assert.doesNotMatch(output, /updater-token/);
  return { ...checked, output };
}

test("期待どおりなら、すべて成功する", async () => {
  const { passed, output } = await run();
  assert.equal(passed, true, output);
  assert.match(output, /合計 \[3ms, 4ms\]/);
});

test("updater loaderが、最新の版を1回だけ配置する", async () => {
  const { passed, output } = await run({ checks: runLoaderChecks });
  assert.equal(passed, true, output);
  assert.match(output, /配置できる \[0\.2\.0\]/);
  assert.match(output, /配置しない \[最新です\]/);
});

test("KVの依頼からサービスを追加し、nexusを更新してもservice bindingが残る", async () => {
  const { passed, output } = await run({ checks: runServiceChecks });
  assert.equal(passed, true, output);
  assert.match(output, /service bindingが残っている/);
});

test("CPUの上限を指定できないプランでも続ける", async () => {
  const { passed, output } = await run({ limitsAllowed: false });
  assert.equal(passed, true, output);
  assert.match(output, /100328/);
});

test("CPU時間を取得できなくても、ほかの結果で判定する", async () => {
  const { passed, output } = await run({ openTail: async () => Promise.reject(new Error("403")) });
  assert.equal(passed, true, output);
  assert.match(output, /取得できなかった/);
});

test("実行ログから、CPU時間を集める", async () => {
  let receive = (_event: { data: ArrayBuffer }) => {};
  const webSocket = { binaryType: "blob", accept() {}, send() {}, close() {}, addEventListener: (_type: string, listener: typeof receive) => void (receive = listener) };
  globalThis.fetch = async (url) => (assert.equal(url, "https://tail.example/x"), { webSocket }) as unknown as Response;
  const api = (async () => ({ ok: true, result: { url: "wss://tail.example/x" } })) as unknown as Api;
  const tail = await openTail(api, "oauth", "/tails");
  assert.equal(webSocket.binaryType, "arraybuffer");
  const send = (event: object) => receive({ data: new TextEncoder().encode(JSON.stringify(event)).buffer });
  send({ outcome: "ok", event: {} });
  assert.match(tail.problem(), /cpuTimeがない \(outcome, event\)/);
  send({ cpuTime: 3, entrypoint: "UpdateWorkflow", event: { rpcMethod: "run" } });
  assert.equal(tail.cpuTimes().join(), "run 3ms");
});
