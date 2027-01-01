export interface Field {
  name: string;
  label: string;
  help: string;
  /** 入力全体に一致する必要がある */
  pattern: RegExp;
  secret?: boolean;
  value?: string;
}

export interface Form {
  kind: "install" | "repair";
  label: string;
  fields: Field[];
}

const name: Field = {
  name: "name",
  label: "配置する名前",
  help: "自由に変えられます。nexusのWorker、URL、KVがこの名前になり、updaterは「名前-updater」と「名前-updater-loader」になります。同じ名前のWorkerが既にあれば、何も変更せずに中断します。小文字の英数字とハイフンが使えます。",
  // updaterの名前やWorkflowの名前が長さの上限を超えないようにする
  pattern: /[a-z0-9]([a-z0-9\-]{0,38}[a-z0-9])?/,
  value: "hiyocord-nexus",
};

export const INSTALL: Form = {
  kind: "install",
  label: "Cloudflareにログインして配置する",
  fields: [
    name,
    { name: "DISCORD_APPLICATION_ID", label: "Application ID", help: "Discord Developer Portalの General Information にあります。", pattern: /\d{17,20}/ },
    { name: "DISCORD_PUBLIC_KEY", label: "Public Key", help: "General Information にあります。", pattern: /[0-9a-f]{64}/ },
    { name: "DISCORD_CLIENT_SECRET", label: "Client Secret", help: "OAuth2 にあります。", pattern: /[\x21-\x7e]{16,128}/, secret: true },
    { name: "DISCORD_BOT_TOKEN", label: "Botのトークン", help: "Bot の Reset Token で発行します。", pattern: /[\x21-\x7e]{50,128}/, secret: true },
    {
      name: "LOGIN_ALLOW_USER",
      label: "管理画面に入れる人のユーザーID",
      help: "Discordのユーザー名ではなく数字のIDです。複数のときはカンマで区切ります。",
      pattern: /\d{17,20}(,\d{17,20})*/,
    },
  ],
};

export const REPAIR: Form = {
  kind: "repair",
  label: "Cloudflareにログインして直す",
  fields: [{ ...name, label: "nexusの名前", help: "配置済みのnexusのWorkerの名前です。" }],
};

/** 入力を取り出す。形式が正しくない項目があれば、その名前を返す */
export function parseForm({ fields }: Form, params: URLSearchParams) {
  const values: Record<string, string> = {};
  const invalid: string[] = [];
  for (const field of fields) {
    const value = (params.get(field.name) ?? "").trim();
    if (new RegExp(`^(?:${field.pattern.source})$`).test(value)) values[field.name] = value;
    else invalid.push(field.label);
  }
  return { values, invalid };
}
