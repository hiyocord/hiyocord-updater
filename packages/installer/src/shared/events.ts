/** デプロイの進み具合。1行に1つのJSONとして送る */
export type SetupEvent =
  | { type: "progress"; message: string }
  | { type: "done"; kind: "install" | "repair"; nexusUrl: string; warning?: string }
  | { type: "failed"; message: string };
