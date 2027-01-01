/** 独自ドメインの形式。installerの画面でも使うため、ほかの処理に依存させない */
const LABEL = "[a-z0-9]([a-z0-9\\-]{0,61}[a-z0-9])?";

/** 入力欄のpatternにも使う。値の全体が一致する必要がある */
export const HOSTNAME_PATTERN = `(${LABEL}\\.)+[a-z][a-z0-9\\-]{0,61}[a-z0-9]`;

const MAX_HOSTNAME = 253;

export const isHostname = (value: unknown): value is string =>
  typeof value === "string" && value.length <= MAX_HOSTNAME && new RegExp(`^(?:${HOSTNAME_PATTERN})$`).test(value);
