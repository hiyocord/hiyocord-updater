/** サービスの成果物で宣言された、利用者が入力する値 */
import { NonRetryableError } from "cloudflare:workflows";
import type { Input, Release } from "hiyocord-shared/types";

// updaterが設定する値の名前
export const RESERVED = /^(HIYOCORD_.*|NEXUS_URL|NEXUS_PUBLIC_KEY)$/;

export function checkReserved({ inputs = [], worker }: Release) {
  const reserved = [...worker.bindings, ...inputs].find((it) => RESERVED.test(it.name));
  if (reserved) {
    throw new NonRetryableError(`${reserved.name}という名前は使えません`);
  }
}

/** @returns 必須の入力のうち、設定されていないもの */
export const findMissing = ({ inputs = [] }: Release, isConfigured: (name: string) => boolean) =>
  inputs.filter((it) => it.required !== false && !isConfigured(it.name));

export const toLabels = (inputs: Input[]) => inputs.map((it) => it.label ?? it.name).join("、");
