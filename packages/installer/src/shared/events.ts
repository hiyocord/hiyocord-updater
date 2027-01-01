/** デプロイの進捗。1行につき1つのJSONとして送信する */
export type SetupEvent =
  | { type: "progress"; message: string }
  | {
      type: "done";
      kind: "install" | "repair";
      nexusUrl: string;
      warning?: string;
      fallbackUrl?: string;
      domainError?: string;
    }
  | { type: "failed"; message: string };
