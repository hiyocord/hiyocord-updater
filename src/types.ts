import type { WorkflowSleepDuration, WorkflowStepConfig } from "cloudflare:workers";

/** 更新対象 */
export interface Target extends Source {
  /** Workerの名前 */
  name: string;
  /** workers.devなどのURL。updater loaderが配置するupdaterにはない */
  url?: string;
  /** 成果物には書かれていないが、引き継ぐ設定 */
  inherit?: string[];
}

/** URLを持つ更新対象 */
export type PublicTarget = Target & { url: string };

/** サービス。servicePublicKeyは、nexusがサービスを確かめる鍵 */
export type ServiceTarget = PublicTarget & { servicePublicKey: string };

/** 成果物の取得元 */
export interface Source {
  /** 成果物のID */
  id: string;
  /** GitHubのリポジトリ。「所有者/名前」。「<ID>@<版>」というタグのReleaseを使う */
  repository: string;
}

/** 成果物に付けるrelease.json */
export interface Release {
  schema_version: 1;
  id: string;
  version: string;
  /** 動作を確かめるURL。200と、応答した版のID(version_id)を返す */
  health_path?: string;
  worker: {
    main_module: string;
    compatibility_date: string;
    compatibility_flags?: string[];
    bindings: { type: string; name: string }[];
    assets?: Record<string, unknown>;
  };
  bundle: { sha256: string };
  /** nexusに登録するコマンドや権限 */
  manifest?: Record<string, unknown>;
  /** 利用者に入力してもらう値 */
  inputs?: { name: string; label?: string; required?: boolean }[];
}

/** updater loaderとupdaterに共通する設定 */
export interface BaseEnv {
  ACCOUNT_ID: string;
  UPDATE_TOKEN: string;
  /** nexusと共有する */
  KV?: KVNamespace;
}

export interface LoaderEnv extends BaseEnv {
  TARGET: string;
}

export interface UpdaterEnv extends BaseEnv {
  TARGETS: string;
  UPDATE: Workflow<UpdateParams>;
  SELF?: string;
  CAN_INSTALL?: string;
}

/** どれもなければ、定期実行として対象ごとの実行を始める */
export interface UpdateParams {
  target?: string;
  service?: string;
  install?: { key: string; name: string };
}

export type UpdateResult =
  | { updated: false; version?: string; reason: string }
  | { updated: true; version: string; versionId: string; manifest?: Release["manifest"] };

/** サービスを追加する依頼。nexusがKVに書く */
export interface InstallRequest {
  source?: Partial<Source>;
  values?: Record<string, string>;
}

/** 使うものだけに絞った、Workflowのステップ */
export interface Step {
  do<T>(name: string, config: WorkflowStepConfig, callback: () => Promise<T>): Promise<T>;
  sleep(name: string, duration: WorkflowSleepDuration): Promise<void>;
}

/** Cloudflare APIが返す版。検証せずに使うので、必要な項目だけを書く */
export interface WorkerVersion {
  id: string;
  annotations?: { "workers/tag"?: string };
  bindings: { type: string; name: string; text?: string; service?: string; namespace_id?: string }[];
}

export interface Deployments {
  deployments: { versions: { version_id: string; percentage: number }[] }[];
}
