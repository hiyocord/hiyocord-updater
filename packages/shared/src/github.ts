/** GitHub Releasesから成果物を取得する */
import { NonRetryableError } from "cloudflare:workflows";
import type { Release, Source } from "./types.ts";

const TAR_BLOCK = 512;

type Files = Map<string, Uint8Array<ArrayBuffer>>;

export async function downloadRelease(source: Source): Promise<Release> {
  const version = await findLatestVersion(source);
  const json = await get(assetPath(source, version, "release.json"));
  const release: Release = JSON.parse(new TextDecoder().decode(json));
  if (release.schema_version !== 1 || release.id !== source.id || release.version !== version) {
    throw new NonRetryableError("対象と違う成果物です");
  }
  return release;
}

export async function downloadFiles(source: Source, release: Release): Promise<Files> {
  const bundle = await get(assetPath(source, release.version, "bundle.tar.gz"));
  if ((await sha256(bundle)) !== release.bundle.sha256) {
    throw new NonRetryableError("成果物のハッシュが一致しません");
  }
  const tar = new Blob([bundle]).stream().pipeThrough(new DecompressionStream("gzip"));
  return readTar(new Uint8Array(await new Response(tar).arrayBuffer()));
}

/**
 * 「<ID>@<版>」というタグから、最も大きい正式版を選ぶ。
 * GitHubのAPIは、同じIPアドレスを使うほかのWorkerと回数の制限を分け合うので、Gitのプロトコルを使う
 * @see https://git-scm.com/docs/protocol-v2#_ls_refs
 */
async function findLatestVersion({ id, repository }: Source) {
  const refs = await get(`${repository}.git/git-upload-pack`, {
    method: "POST",
    headers: { "Content-Type": "application/x-git-upload-pack-request", "Git-Protocol": "version=2" },
    body: `${pktLine("command=ls-refs\n")}0001${pktLine(`ref-prefix refs/tags/${id}@\n`)}0000`,
  });
  const tags = new TextDecoder().decode(refs).matchAll(/ refs\/tags\/[^\n@]+@(\d+\.\d+\.\d+)$/gm);
  const latest = Array.from(tags, ([, version = ""]) => version)
    .sort(compareVersions)
    .at(-1);
  if (!latest) {
    throw new NonRetryableError(`${repository}に${id}のReleaseがありません`);
  }
  return latest;
}

const pktLine = (text: string) => (text.length + 4).toString(16).padStart(4, "0") + text;

export function parseVersion(version: string) {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(version);
  if (!match) {
    throw new NonRetryableError(`バージョンを読み取れません: ${version}`);
  }
  return { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]) };
}

/** aが古ければ負、新しければ正の数を返す */
export function compareVersions(a: string, b: string) {
  const left = parseVersion(a);
  const right = parseVersion(b);
  return left.major - right.major || left.minor - right.minor || left.patch - right.patch;
}

const assetPath = ({ id, repository }: Source, version: string, file: string) =>
  `${repository}/releases/download/${id}@${version}/${file}`;

async function get(path: string, init?: RequestInit) {
  const response = await fetch(`https://github.com/${path}`, { ...init, signal: AbortSignal.timeout(30_000) });
  if (!response.ok) {
    throw new Error(`${path.split("/").at(-1)}を取得できません (${response.status})`);
  }
  return new Uint8Array(await response.arrayBuffer());
}

/** ustar形式のファイルを読む */
function readTar(tar: Uint8Array<ArrayBuffer>): Files {
  const readText = (offset: number, length: number) =>
    new TextDecoder().decode(tar.subarray(offset, offset + length)).replace(/\0.*$/s, "");

  const files: Files = new Map();
  let offset = 0;
  while (offset + TAR_BLOCK <= tar.length && tar[offset] !== 0) {
    const name = readText(offset, 100);
    const size = Number.parseInt(readText(offset + 124, 12), 8);
    const type = readText(offset + 156, 1) || "0";
    const prefix = readText(offset + 345, 155);
    const path = prefix ? `${prefix}/${name}` : name;
    const isDirectory = type === "5";
    if (type !== "0" && !isDirectory) {
      throw new NonRetryableError(`対応していない種類のファイルです: ${path}`);
    }

    const start = offset + TAR_BLOCK;
    if (!isDirectory) {
      files.set(path, tar.subarray(start, start + size));
    }
    offset = start + Math.ceil(size / TAR_BLOCK) * TAR_BLOCK;
  }
  return files;
}

export async function sha256(data: Blob | Uint8Array<ArrayBuffer>) {
  const bytes = data instanceof Blob ? await data.arrayBuffer() : data;
  return Buffer.from(await crypto.subtle.digest("SHA-256", bytes)).toString("hex");
}
