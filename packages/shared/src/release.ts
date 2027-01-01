/** 成果物のrelease.jsonを検証する */
import { NonRetryableError } from "cloudflare:workflows";
import type { Release, Source } from "./types.ts";

// 「//」や「/\」で始まると、別のサイトのURLになる
const LOCAL_PATH = /^\/(?![/\\])[\x21-\x7e]*$/;
const VARIABLE_NAME = /^[A-Za-z_]\w*$/;
const SHA256 = /^[0-9a-f]{64}$/;

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const isString = (value: unknown) => typeof value === "string";
const isOptional = (value: unknown, check: (value: unknown) => boolean) => value === undefined || check(value);
const isArrayOf = (value: unknown, check: (item: unknown) => boolean) => Array.isArray(value) && value.every(check);

const isBinding = (value: unknown) =>
  isObject(value) && isString(value.type) && isString(value.name) && VARIABLE_NAME.test(String(value.name));
const isInput = (value: unknown) =>
  isObject(value) &&
  isString(value.name) &&
  VARIABLE_NAME.test(String(value.name)) &&
  isOptional(value.label, isString) &&
  isOptional(value.required, (it) => typeof it === "boolean");

const WORKER_CHECKS: Record<string, (value: unknown) => boolean> = {
  main_module: isString,
  compatibility_date: isString,
  compatibility_flags: (value) => isOptional(value, (it) => isArrayOf(it, isString)),
  bindings: (value) => isArrayOf(value, isBinding),
  assets: (value) => isOptional(value, isObject),
  exports: (value) => isOptional(value, isObject),
};

export function parseRelease(text: string, source: Source, version: string): Release {
  const release = parseJson(text);
  if (release.schema_version !== 1 || release.id !== source.id || release.version !== version) {
    throw new NonRetryableError("対象と異なる成果物です");
  }

  const { health_path, worker, bundle, manifest, inputs } = release;
  const problems: string[] = [];
  if (!isOptional(health_path, (it) => typeof it === "string" && LOCAL_PATH.test(it))) {
    problems.push("health_path");
  }
  if (isObject(worker)) {
    const invalid = Object.entries(WORKER_CHECKS).filter(([name, check]) => !check(worker[name]));
    problems.push(...invalid.map(([name]) => `worker.${name}`));
  } else {
    problems.push("worker");
  }
  if (!isObject(bundle) || !SHA256.test(String(bundle.sha256))) {
    problems.push("bundle");
  }
  if (!isOptional(manifest, isObject)) {
    problems.push("manifest");
  }
  if (!isOptional(inputs, (it) => isArrayOf(it, isInput))) {
    problems.push("inputs");
  }
  if (problems.length > 0) {
    throw invalid(problems.join("、"));
  }

  const checked = release as unknown as Release;
  const names = [...checked.worker.bindings, ...(checked.inputs ?? [])].map((it) => it.name);
  const duplicated = names.find((name, i) => names.indexOf(name) !== i);
  if (duplicated) {
    throw invalid(`${duplicated}が重複しています`);
  }
  return checked;
}

function parseJson(text: string) {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw invalid("JSONではありません");
  }
  if (!isObject(json)) {
    throw invalid("オブジェクトではありません");
  }
  return json;
}

const invalid = (reason: string) => new NonRetryableError(`release.jsonの内容が正しくありません: ${reason}`);
