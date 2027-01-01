/**
 * 配布用の成果物を実際のWorkflowsで動かし、nexusからの知らせで始まり、結果をKVに残すことを確かめる。
 * Cloudflare APIには接続しない
 *
 * Usage: node scripts/smoke.mjs <成果物のディレクトリ>
 */
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const [dir] = process.argv.slice(2);
if (!dir) throw new Error("Usage: smoke.mjs <dir>");
const { worker } = JSON.parse(readFileSync(join(dir, "release.json"), "utf8"));
const root = mkdtempSync(join(tmpdir(), "smoke-"));
const PORT = 8798;
const kv_namespaces = [{ binding: "KV", id: "smoke" }];

// nexusの代わり。形式の正しくない依頼を置いて知らせ、updaterが残した結果を返す
const NEXUS = `export default { async fetch(request, env) {
  if (new URL(request.url).pathname === "/request") {
    const key = "updater:request:smoke:1";
    await env.KV.put(key, JSON.stringify({ source: { id: "smoke", base: "https://example.com" } }));
    return Response.json(await env.UPDATER.notify(key));
  }
  const { keys } = await env.KV.list();
  return Response.json({ keys: keys.map((it) => it.name), result: await env.KV.get("updater:install:smoke", "json") });
} };`;

let dev;
let output = "";
try {
  execFileSync("tar", ["-xzf", join(dir, "bundle.tar.gz"), "-C", root]);
  mkdirSync(join(root, "nexus"));
  writeFileSync(join(root, "nexus/index.mjs"), NEXUS);
  writeFileSync(join(root, "nexus/wrangler.json"), JSON.stringify({
    name: "nexus", main: "index.mjs", compatibility_date: worker.compatibility_date, kv_namespaces,
    services: [{ binding: "UPDATER", service: "updater", entrypoint: "Requests" }],
  }));
  writeFileSync(join(root, "worker/wrangler.json"), JSON.stringify({
    name: "updater", main: worker.main_module, compatibility_date: worker.compatibility_date, compatibility_flags: worker.compatibility_flags, kv_namespaces,
    workflows: [{ name: "updater", binding: "UPDATE", class_name: "UpdateWorkflow" }],
    vars: { ACCOUNT_ID: "smoke", SELF: "updater", CAN_INSTALL: "1", TARGETS: JSON.stringify([{ name: "nexus", url: "https://nexus.example" }]) },
  }));
  dev = spawn("npx", ["wrangler", "dev", "-c", join(root, "nexus/wrangler.json"), "-c", join(root, "worker/wrangler.json"), "--ip", "127.0.0.1", "--port", String(PORT)], { detached: true });
  for (const stream of [dev.stdout, dev.stderr]) stream.on("data", (it) => (output += it));

  const get = async (path) => {
    const res = await fetch(`http://127.0.0.1:${PORT}${path}`, { signal: AbortSignal.timeout(10_000) });
    if (!res.ok) throw new Error(`${path} が ${res.status} を返した`);
    return res.json();
  };
  const until = async (tries, call) => {
    for (let i = 0; ; i++) {
      const result = await call().catch(() => undefined);
      if (result) return result;
      if (i >= tries || dev.exitCode !== null) throw new Error("時間内に終わらない");
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
  };
  const started = await until(30, () => get("/request"));
  assert.equal(typeof started.smoke, "string", "知らせを受けて始まらない");
  const { keys, result } = await until(30, async () => {
    const it = await get("/");
    return it.result && it;
  });
  assert.deepEqual([result.ok, result.error], [false, "取得元が正しくありません"]);
  assert.ok(!keys.some((it) => it.startsWith("updater:request:")), "依頼が残っている");
  console.log("OK");
} catch (e) {
  console.error(output);
  throw e;
} finally {
  // npxが起動したプロセスもまとめて止める
  if (dev?.pid && dev.exitCode === null) process.kill(-dev.pid);
  rmSync(root, { recursive: true, force: true });
}
