/** アンインストールで削除するもの */
export interface UninstallPlan {
  /** nexus、updater、updater loaderのWorker */
  workers: string[];
  /** nexusの独自ドメイン */
  domains: string[];
  /** nexusの設定を保存しているKV */
  kvId: string;
  /** updaterとupdater loaderのAPIトークンの名前 */
  tokens: string[];
  services: {
    name: string;
    domains: string[];
    workflows: string[];
    /** 残すか削除するか、利用者が選べるデータ */
    data: string[];
    /** Workerと一緒に必ず削除されるデータ */
    hasDurableObjects: boolean;
  }[];
  /** 通信の回数の上限のため、内容を取得していないサービス。次の回に削除する */
  rest: string[];
  /** nexusに接続しているが、hiyocordが作成していないので削除しないWorker */
  excluded: string[];
}

/** デプロイの進捗。1行につき1つのJSONとして送信する */
export type SetupEvent =
  | { type: "progress"; message: string }
  /** 利用者の確認を待つ */
  | { type: "confirm"; plan: UninstallPlan }
  | {
      type: "done";
      kind: "install" | "repair";
      nexusUrl: string;
      warning?: string;
      fallbackUrl?: string;
      domainError?: string;
    }
  | {
      type: "done";
      kind: "uninstall";
      /** 通信の回数の上限に達し、まだ削除していないサービス。あれば、nexusも残っている */
      remaining: string[];
      /** 利用者の指定で残したデータ */
      kept: string[];
      /** 削除に失敗したリソース */
      failed: string[];
    }
  | { type: "failed"; message: string };
