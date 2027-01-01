/** テスト用の、GitHub Releasesのモック */
import type { Release, Source } from "../src/types.ts";

interface Options {
  /** tar.gz形式の成果物(base64) */
  bundle: string;
  /** 既定値から変更する項目 */
  release?: Partial<Release>;
}

const pktLine = (text: string) => (text.length + 4).toString(16).padStart(4, "0") + text;

export async function createFakeGitHub({ id, repository }: Source, { bundle, release = {} }: Options) {
  const content = Buffer.from(bundle, "base64");
  const version = release.version ?? "0.2.0";
  const json: Release = {
    schema_version: 1,
    id,
    version,
    health_path: "/health",
    worker: {
      main_module: "index.js",
      compatibility_date: "2026-08-20",
      bindings: [{ type: "kv_namespace", name: "KV" }],
      assets: {},
    },
    bundle: { sha256: Buffer.from(await crypto.subtle.digest("SHA-256", content)).toString("hex") },
    ...release,
  };

  // 古いバージョンとプレリリースは、選ばれないはず
  const tags = ["0.0.9", version, "99.0.0-beta.1"].map((it) => pktLine(`${"0".repeat(40)} refs/tags/${id}@${it}\n`));
  const download = `/${repository}/releases/download/${id}@${version}`;
  const installed = { ...json, version: "0.1.0", inputs: [] };
  const files: Record<string, BodyInit> = {
    [`/${repository}/releases/download/${id}@0.1.0/release.json`]: JSON.stringify(installed),
    [`/${repository}/releases/download/${id}@0.1.0/bundle.tar.gz`]: content,
    [`/${repository}.git/git-upload-pack`]: `${tags.join("")}0000`,
    [`${download}/release.json`]: JSON.stringify(json),
    [`${download}/bundle.tar.gz`]: content,
  };

  return (url: URL) => {
    const file = files[url.pathname];
    return new Response(file, { status: file ? 200 : 404 });
  };
}
