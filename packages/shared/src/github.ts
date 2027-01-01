/** GitHub Releasesから成果物を取得する */
import { NonRetryableError } from "cloudflare:workflows";
import { parseRelease } from "./release.ts";
import type { Release, Source } from "./types.ts";

const TAR_BLOCK = 512;
const MB = 1024 * 1024;
// Workerのメモリ(128MB)に収める
const MAX_TEXT_SIZE = 1 * MB;
const MAX_BUNDLE_SIZE = 20 * MB;
const MAX_UNPACKED_SIZE = 50 * MB;

export type Files = Map<string, Uint8Array<ArrayBuffer>>;

/** @param installed 取得するバージョン。省略すると、最も新しい安定版を取得する */
export async function downloadRelease(source: Source, installed?: string): Promise<Release> {
  const version = installed ?? (await findLatestVersion(source));
  const json = await get(assetPath(source, version, "release.json"), MAX_TEXT_SIZE);
  return parseRelease(new TextDecoder().decode(json), source, version);
}

export async function downloadFiles(source: Source, release: Release): Promise<Files> {
  const bundle = await get(assetPath(source, release.version, "bundle.tar.gz"), MAX_BUNDLE_SIZE);
  if ((await sha256(bundle)) !== release.bundle.sha256) {
    throw new NonRetryableError("成果物のハッシュが一致しません");
  }
  const tar = new Blob([bundle]).stream().pipeThrough(new DecompressionStream("gzip"));
  return readTar(await readAll(tar, MAX_UNPACKED_SIZE));
}

export interface Migration {
  name: string;
  sql: string;
}

/** 成果物の「migrations/<bindingの名前>/」にあるSQLを、適用する順に返す */
export function listMigrations(files: Files, binding: string): Migration[] {
  const prefix = `migrations/${binding}/`;
  return [...files]
    .filter(([path]) => path.startsWith(prefix))
    .map(([path, content]) => ({ name: path.slice(prefix.length), sql: new TextDecoder().decode(content) }))
    .map((migration) => {
      if (!/^[\w.-]+\.sql$/.test(migration.name)) {
        throw new NonRetryableError(`SQLのファイル名が正しくありません: ${migration.name}`);
      }
      return migration;
    })
    .sort((a, b) => (a.name < b.name ? -1 : 1));
}

/**
 * 「<ID>@<バージョン>」というタグから、最も新しい安定版を選ぶ。
 * GitHubのAPIは、同じIPアドレスを使うほかのWorkerとレート制限を共有するため、Gitのプロトコルを使う
 * @see https://git-scm.com/docs/protocol-v2#_ls_refs
 */
async function findLatestVersion({ id, repository }: Source) {
  const refs = await get(`${repository}.git/git-upload-pack`, MAX_TEXT_SIZE, {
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

async function get(path: string, maxSize: number, init?: RequestInit) {
  const response = await fetch(`https://github.com/${path}`, { ...init, signal: AbortSignal.timeout(30_000) });
  if (!response.ok) {
    throw new Error(`${path.split("/").at(-1)}を取得できません (${response.status})`);
  }
  return response.body ? readAll(response.body, maxSize) : new Uint8Array();
}

/** 上限を超えるデータは、途中で読み込みを中止する */
async function readAll(stream: ReadableStream<Uint8Array<ArrayBuffer>>, maxSize: number) {
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  let size = 0;
  const reader = stream.getReader();
  for (let it = await reader.read(); !it.done; it = await reader.read()) {
    size += it.value.length;
    if (size > maxSize) {
      await reader.cancel();
      throw new NonRetryableError(`成果物が大きすぎます(上限は${maxSize / MB}MB)`);
    }
    chunks.push(it.value);
  }
  return new Uint8Array(await new Blob(chunks).arrayBuffer());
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
    if (!(size >= 0) || start + size > tar.length) {
      throw new NonRetryableError(`成果物が破損しています: ${path}`);
    }
    if (!isDirectory) {
      if (files.has(path) || path.split("/").some((it) => it === "" || it === "." || it === "..")) {
        throw new NonRetryableError(`成果物のファイル名が正しくありません: ${path}`);
      }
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
