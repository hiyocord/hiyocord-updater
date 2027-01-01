/**
 * ビルド済みのupdaterを、updater loaderが配置する成果物(bundle.tar.gzとrelease.json)にまとめる。
 * updater loaderは自動で入れ替えないので、成果物には含めない
 *
 * Usage: node scripts/pack.ts <出力先>
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import releases from "../releases.json" with { type: "json" };

const [outDir] = process.argv.slice(2);
if (!outDir) throw new Error("Usage: pack.ts <outDir>");

const { version } = JSON.parse(readFileSync("package.json", "utf8"));
const MAIN_MODULE = "updater.js";

const staging = mkdtempSync(join(tmpdir(), "release-"));
try {
  cpSync(join("dist", MAIN_MODULE), join(staging, "worker", MAIN_MODULE));
  // 同じ入力から同じファイルができるように、順序と属性を固定する
  const tar = execFileSync("tar", [
    "--sort=name", "--mtime=@0", "--owner=0", "--group=0", "--numeric-owner", "--mode=u=rwX,go=rX", "--format=ustar",
    "-cf", "-", "-C", staging, "worker",
  ]);
  const bundle = gzipSync(tar, { level: 9 });
  const release = {
    schema_version: 1,
    id: releases.updater.id,
    version,
    commit: execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
    worker: {
      main_module: MAIN_MODULE,
      compatibility_date: "2026-08-20",
      compatibility_flags: ["nodejs_compat", "global_fetch_strictly_public"],
      // 配置したときの設定を引き継ぐ。ここに足すと、配置済みの利用者には自動で入らなくなる
      bindings: ["ACCOUNT_ID", "TARGETS", "SELF", "CAN_INSTALL", "UPDATE", "KV"].map((name) => ({ type: "inherit", name })),
    },
    bundle: { file: "bundle.tar.gz", size: bundle.length, sha256: createHash("sha256").update(bundle).digest("hex") },
  };
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, "bundle.tar.gz"), bundle);
  writeFileSync(join(outDir, "release.json"), `${JSON.stringify(release, null, 2)}\n`);
  console.log(JSON.stringify(release, null, 2));
} finally {
  rmSync(staging, { recursive: true });
}
