import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { cleanup } from "../install/cleanup.ts";
import { createCloudflare, createRelease, type FakeWorker, type Files, must } from "./fake.ts";
import { install, repair, setSchedule } from "../install/install.ts";

const realFetch = globalThis.fetch;
afterEach(() => void (globalThis.fetch = realFetch));

const secrets = { DISCORD_BOT_TOKEN: "bot-secret" };

function setup(release = createRelease()) {
  const cf = createCloudflare(release);
  globalThis.fetch = cf.fetch;
  const lines: string[] = [];
  const client = { api: cf.api, request: cf.request, revoke: async () => {} };
  const options = {
    client, oauth: "oauth", accountId: "acc", log: (it: string) => void lines.push(it), name: "nexus", secrets, release: release.source,
    sources: { "updater.js": "" }, retryDelayMs: 0, pollMs: 0,
  };
  const byName = (name: string) => must([...cf.workers.values()].find((it) => it.name === name));
  return { cf, options, byName, output: () => lines.join("\n") };
}
const latest = (worker: FakeWorker) => must(worker.versions.get(must(worker.deployments[0]?.[0]).version_id));

test("nexusとupdaterを配置し、設定を引き継いで本体を取り込む", async () => {
  const { cf, options, byName, output } = setup();
  const { passed, url, created } = await install(options);
  assert.equal(passed, true, output());
  assert.equal(url, "https://nexus.example.workers.dev");
  assert.deepEqual(created, { workers: [] });

  const { code, tag, bindings } = latest(byName("nexus"));
  assert.deepEqual([code, tag], ["nexus", "0.1.0"]);
  const values = Object.fromEntries(bindings.map((it) => [it.name, it.text]));
  assert.equal(values.DISCORD_BOT_TOKEN, "bot-secret");
  assert.equal(Buffer.from(must(values.JWT_SECRET), "base64").length, 32);
  await crypto.subtle.importKey("pkcs8", Buffer.from(must(values.NEXUS_PRIVATE_KEY), "base64"), "Ed25519", false, ["sign"]);

  // updaterにはDiscordの値も鍵も渡さない
  const updater = latest(byName("nexus-updater")).bindings;
  assert.deepEqual(updater.filter((it) => it.type === "secret_text").map((it) => it.name), ["UPDATE_TOKEN"]);
  const [data] = cf.namespaces.values();
  assert.equal(JSON.parse(must(data?.get("updater:status:nexus"))).ok, true);
  assert.doesNotMatch(output(), /bot-secret|updater-token/);
});

test("同じ名前のWorkerがあれば、何も作らず変更もしない", async () => {
  const { cf, options, output } = setup();
  await cf.api("oauth", "POST", "/accounts/acc/workers/workers", { name: "nexus-updater" });
  const { passed, created } = await install(options);
  assert.equal(passed, false);
  assert.match(output(), /既にあります/);
  await cleanup({ ...options, created });
  assert.deepEqual([cf.workers.size, cf.tokens.size, cf.namespaces.size], [1, 0, 0]);
});

test("取り込みに失敗したら、作ったものをすべて消せる", async () => {
  const edit = (it: Files) => ({ ...it, "release.json.sig": createRelease().files["release.json.sig"] });
  const { cf, options, output } = setup(createRelease({ edit }));
  const { passed, created } = await install(options);
  assert.equal(passed, false);
  assert.match(output(), /署名が正しくありません/);
  await cleanup({ ...options, created });
  assert.deepEqual([cf.workers.size, cf.tokens.size, cf.workflows.size, cf.namespaces.size], [0, 0, 0, 0]);
});

test("直すと、updaterとトークンだけを作り直す", async () => {
  const { cf, options, byName, output } = setup();
  await install(options);
  const nexus = latest(byName("nexus"));
  const oldToken = must([...cf.tokens.keys()][0]);
  cf.tokens.set("unrelated", "other");
  cf.workers.delete(byName("nexus-updater").id);

  const { passed, created } = await repair(options);
  assert.equal(passed, true, output());
  assert.deepEqual(created, { workers: [] });
  assert.equal(latest(byName("nexus")), nexus);
  assert.ok(byName("nexus-updater"));
  assert.equal(cf.tokens.has(oldToken), false);
  assert.deepEqual([...cf.tokens.values()], ["other", "nexus-updater"]);
});

test("managerで配置していないWorkerは直さない", async () => {
  const { cf, options, output } = setup();
  await cf.api("oauth", "POST", "/accounts/acc/workers/workers", { name: "nexus" });
  assert.equal((await repair(options)).passed, false);
  assert.match(output(), /managerで配置したものではない/);
  assert.deepEqual([cf.workers.size, cf.tokens.size], [1, 0]);
});

test("定期実行の間隔だけを変え、managerで配置していないものは変えない", async () => {
  const { cf, options, byName, output } = setup();
  await install(options);
  const before = latest(byName("nexus-updater"));
  const schedule = () => cf.calls.filter((it) => it.startsWith("PUT ")).length;
  const cron = () => must(cf.workflows.get("nexus-updater")?.schedules?.[0]).cron;
  const count = schedule();
  assert.equal((await setSchedule({ ...options, frequent: true })).passed, true, output());
  assert.equal(cron(), "*/5 * * * *");
  await setSchedule({ ...options, frequent: false });
  assert.match(cron(), /^\d+ \d+ \* \* \*$/);
  assert.equal(schedule(), count + 2);
  assert.equal(latest(byName("nexus-updater")), before);

  await cf.api("oauth", "POST", "/accounts/acc/workers/workers", { name: "other-updater" });
  assert.equal((await setSchedule({ ...options, name: "other", frequent: true })).passed, false);
  assert.equal(schedule(), count + 2);
});
