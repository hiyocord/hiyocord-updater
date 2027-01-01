/**
 * ビルド済みのupdaterを、配布する成果物(bundle.tar.gzとrelease.json)にまとめる。
 * installerが使うので、updater loaderも含める
 *
 * Usage: node scripts/pack.ts <出力先>
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";

const [outDir] = process.argv.slice(2);
if (!outDir) {
  throw new Error("Usage: pack.ts <outDir>");
}

const { name, version } = JSON.parse(readFileSync("package.json", "utf8"));
// デプロイしたときの設定を引き継ぐ。ここに含まれる設定を増やすと、デプロイ済みの環境では自動更新に失敗する
const OUTPUT = ".cloudflare/output/v1/workers/default";
const config: {
  compatibilityDate: string;
  compatibilityFlags: string[];
  env: Record<string, { type: string }>;
  exports: Record<string, { type: string }>;
} = JSON.parse(readFileSync(join(OUTPUT, "worker.config.json"), "utf8"));
const bindings = Object.entries(config.env)
  .filter(([, { type }]) => type !== "secret")
  .map(([name]) => ({ type: "inherit", name }));
// Workflowは、デプロイするときに別のAPIで登録する
const exports = Object.fromEntries(Object.entries(config.exports).filter(([, { type }]) => type === "durable-object"));

const staging = mkdtempSync(join(tmpdir(), "release-"));
try {
  cpSync(join(OUTPUT, "bundle"), join(staging, "worker"), { recursive: true });
  cpSync(join("../loader", OUTPUT, "bundle"), join(staging, "loader"), { recursive: true });
  // 同じ入力から常に同じファイルが生成されるように、順序と属性を固定する
  const tar = execFileSync("tar", [
    "--sort=name",
    "--mtime=@0",
    "--owner=0",
    "--group=0",
    "--numeric-owner",
    "--mode=u=rwX,go=rX",
    "--format=ustar",
    "-cf",
    "-",
    "-C",
    staging,
    "loader",
    "worker",
  ]);
  const bundle = gzipSync(tar, { level: 9 });
  const release = {
    schema_version: 1,
    id: name,
    version,
    commit: execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
    worker: {
      main_module: "index.js",
      compatibility_date: config.compatibilityDate,
      compatibility_flags: config.compatibilityFlags,
      bindings,
      exports,
    },
    bundle: { size: bundle.length, sha256: createHash("sha256").update(bundle).digest("hex") },
  };
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, "bundle.tar.gz"), bundle);
  writeFileSync(join(outDir, "release.json"), `${JSON.stringify(release, null, 2)}\n`);
  console.log(JSON.stringify(release, null, 2));
} finally {
  rmSync(staging, { recursive: true });
}
