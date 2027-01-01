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
  /** 成果物には書かれていないが、現在のバージョンから引き継ぐ設定の名前 */
  inherit?: string[];
}

/** URLを持つWorker。切り替える前に動作を確認できる */
export interface PublicTarget extends Target {
  url: string;
}

export interface ServiceTarget extends PublicTarget {
  /** nexusがサービスを認証するための公開鍵 */
  publicKey: string;
}

export interface ReleaseBinding {
  type: string;
  name: string;
  /** WorkflowかDurable Objectのクラス */
  class_name?: string;
  /** Workflowの定期実行 */
  schedules?: string[];
}

/** 静的ファイルの配信の設定。release.jsonに書かれた項目は、そのままCloudflare APIに渡す */
export type AssetsConfig = Record<string, unknown> & {
  /** 静的ファイルの_headersの内容 */
  _headers?: string;
  /** 静的ファイルの_redirectsの内容 */
  _redirects?: string;
};

/** bindingの名前と、作成したリソースを指定する値 */
export type ResourceBinding = { type: string; name: string } & Record<string, string>;

export interface QueueConsumer {
  /** Queueのbindingの名前 */
  binding: string;
  /** 受信に失敗したメッセージを送るQueueの、bindingの名前 */
  dead_letter_queue?: string;
  settings?: Record<string, unknown>;
}

/** nexusのAPI proxyで使える操作 */
export type Permission =
  | { type: "DISCORD_BOT" }
  // パスごとの、使えるHTTPメソッド
  | { type: "DISCORD_API_SCOPE"; scopes: Record<string, string[]> };

/** サービスが必要とする、利用者ごとに違う値 */
export interface Input {
  name: string;
  label?: string;
  help?: string;
  /** 入力中の値を画面に表示しない */
  secret?: boolean;
  /** 省略するとtrue */
  required?: boolean;
  /** サービスのSetupが作る。省略するとfalse */
  setup?: boolean;
  /** 利用者が設定または変更できる。省略すると、サービスが作る値だけ変更できない */
  editable?: boolean;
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
    bindings: ReleaseBinding[];
    /** このWorkerが受信するQueue */
    queue_consumers?: QueueConsumer[];
    /** 定期実行。省略すると変更しない */
    crons?: string[];
    assets?: Record<string, unknown>;
    /** Durable Objectのクラス */
    exports?: Record<string, unknown>;
  };
  bundle: { sha256: string };
  /** nexusに登録するコマンドや権限 */
  manifest?: { permissions?: Permission[] } & Record<string, unknown>;
  inputs?: Input[];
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

/** 省略すると定期実行とみなし、対象ごとの実行を開始する */
export type UpdateParams =
  | { type: "nexus" }
  | { type: "service"; name: string /** 利用者が追加で同意した権限 */; consented?: Permission[] }
  | { type: "install"; name: string; key: string }
  | {
      type: "configure";
      name: string;
      /** 値を書き込んだKVのキー */
      key: string;
      /** 値を設定した後に更新する場合は、利用者が追加で同意した権限。なければ空にする */
      consented?: Permission[];
    };

/** nexusの画面に表示する、サービスの設定 */
export interface ServiceSettings {
  inputs: (Required<Pick<Input, "name" | "label" | "help" | "secret">> & {
    /** 利用者の入力が必要か */
    required: boolean;
    configured: boolean;
  })[];
}

/** 利用者の同意か入力を待っている更新 */
export interface PendingUpdate {
  version: string;
  /** 増える権限 */
  permissions: Permission[];
  /** 入力が必要な値 */
  inputs?: { name: string; label: string }[];
}

export type UpdateResult = (
  | { updated: false; version?: string; reason: string; pending?: PendingUpdate }
  | { updated: true; version: string }
) & {
  /** 更新には成功したが、利用者に通知すべき問題 */
  warning?: string;
};

/** nexusがKVに書く、サービスを追加する依頼 */
export interface InstallRequest {
  source?: Partial<Source>;
  values?: Record<string, string>;
  /** サービスに割り当てる独自ドメイン */
  domain?: string;
  /** nexusが画面に表示し、利用者が同意したバージョン。導入時はこれを固定して使う。省略時は最新 */
  version?: string;
}

/** WorkflowStepのうち、使用するメソッド */
export interface Step {
  do<T>(name: string, config: WorkflowStepConfig, callback: () => Promise<T>): Promise<T>;
  sleep(name: string, duration: WorkflowSleepDuration): Promise<void>;
}
