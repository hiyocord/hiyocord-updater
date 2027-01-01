import { HOSTNAME_PATTERN } from "hiyocord-shared/hostname";

/** 入力欄の定義。画面の入力欄とサーバーでの検証の両方に使う */
export type SetupKind = "install" | "repair" | "uninstall";

export interface Field {
  name: string;
  label: string;
  help: string;
  /** 値の全体が一致する必要がある */
  pattern: string;
  isSecret?: boolean;
  /** 空のまま送信できる */
  isOptional?: boolean;
  defaultValue?: string;
}

// updater loaderの名前が、Workerの名前の長さの上限を超えないようにする
const NAME_PATTERN = "[a-z0-9]([a-z0-9\\-]{0,38}[a-z0-9])?";

export const FORMS: Record<SetupKind, Field[]> = {
  install: [
    {
      name: "name",
      label: "nexusの名前",
      help: "Workerの名前になり、URLの一部にも使われます。小文字の英数字とハイフンが使えます。",
      pattern: NAME_PATTERN,
      defaultValue: "hiyocord-nexus",
    },
    {
      name: "DISCORD_APPLICATION_ID",
      label: "Application ID",
      help: "General Information にあります。",
      pattern: "\\d{17,20}",
    },
    {
      name: "DISCORD_PUBLIC_KEY",
      label: "Public Key",
      help: "General Information にあります。",
      pattern: "[0-9a-f]{64}",
    },
    {
      name: "DISCORD_CLIENT_SECRET",
      label: "Client Secret",
      help: "OAuth2 にあります。",
      pattern: "[\\x21-\\x7e]{16,128}",
      isSecret: true,
    },
    {
      name: "DISCORD_BOT_TOKEN",
      label: "Botのトークン",
      help: "Bot の Reset Token で発行します。",
      pattern: "[\\x21-\\x7e]{50,128}",
      isSecret: true,
    },
    {
      name: "LOGIN_ALLOW_USER",
      label: "管理画面へのログインを許可するユーザーID",
      help: "ユーザー名ではなく、数字のIDです。複数指定する場合はカンマで区切ります。",
      pattern: "\\d{17,20}(,\\d{17,20})*",
    },
    {
      name: "domain",
      label: "独自ドメイン",
      help: "例: bot.example.com。デプロイ先と同じCloudflareアカウントで管理しているドメインが必要です。空の場合はworkers.devのURLを使います。",
      pattern: HOSTNAME_PATTERN,
      isOptional: true,
    },
  ],
  repair: [
    {
      name: "name",
      label: "nexusの名前",
      help: "デプロイ済みのnexusのWorker名です。",
      pattern: NAME_PATTERN,
      defaultValue: "hiyocord-nexus",
    },
  ],
  uninstall: [
    {
      name: "name",
      label: "nexusの名前",
      help: "デプロイ済みのnexusのWorker名です。",
      pattern: NAME_PATTERN,
      defaultValue: "hiyocord-nexus",
    },
  ],
};
