import type { WorkflowSleepDuration, WorkflowStepConfig } from "cloudflare:workers";

/** 成果物の取得元 */
export interface Source {
  id: string;
  /** GitHubのリポジトリ。「所有者/名前」 */
  repository: string;
}

/** 更新するWorker */
export interface Target extends Source {
  name: string;
  /** 成果物には書かれていないが、今のバージョンから引き継ぐ設定の名前 */
  inherit?: string[];
}

/** URLを持つWorker。切り替える前に動作を確かめられる */
export interface PublicTarget extends Target {
  url: string;
}

export interface ServiceTarget extends PublicTarget {
  /** nexusがサービスを確かめる鍵 */
  publicKey: string;
}

/** 成果物に付けるrelease.json */
export interface Release {
  schema_version: 1;
  id: string;
  version: string;
  /** 200と、応答したバージョンのID(version_id)を返すパス */
  health_path?: string;
  worker: {
    main_module: string;
    compatibility_date: string;
    compatibility_flags?: string[];
    bindings: { type: string; name: string }[];
    assets?: Record<string, unknown>;
    /** Durable Objectのクラス */
    exports?: Record<string, unknown>;
  };
  bundle: { sha256: string };
  /** nexusに登録するコマンドや権限 */
  manifest?: Record<string, unknown>;
  /** 利用者に入力してもらう値 */
  inputs?: { name: string; label?: string; required?: boolean }[];
}

/** Cloudflareを操作するための設定 */
export interface Account {
  ACCOUNT_ID: string;
  UPDATE_TOKEN: string;
}

interface WorkflowEnv extends Account {
  /** nexusと共有する */
  KV: KVNamespace;
}

export interface LoaderEnv extends WorkflowEnv {
  /** Target */
  UPDATER: string;
}

export interface UpdaterEnv extends WorkflowEnv {
  /** PublicTarget */
  NEXUS: string;
  /** updater自身の名前 */
  SELF: string;
  UPDATE: Workflow<UpdateParams>;
  LOCK: DurableObjectNamespace<Rpc.DurableObjectBranded & { acquire(id: string): Promise<boolean> }>;
}

/** 省略すると、定期実行としてほかの実行を始める */
export type UpdateParams =
  { type: "nexus" } | { type: "service"; name: string } | { type: "install"; name: string; key: string };

export type UpdateResult = (
  | { updated: false; version?: string; reason: string }
  | { updated: true; version: string }
) & {
  /** 更新は終わったが、利用者に知らせたいこと */
  warning?: string;
};

/** nexusがKVに書く、サービスを追加する依頼 */
export interface InstallRequest {
  source?: Partial<Source>;
  values?: Record<string, string>;
}

/** Workflowのステップのうち、使うもの */
export interface Step {
  do<T>(name: string, config: WorkflowStepConfig, callback: () => Promise<T>): Promise<T>;
  sleep(name: string, duration: WorkflowSleepDuration): Promise<void>;
}
