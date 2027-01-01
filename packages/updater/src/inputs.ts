/** サービスの成果物で宣言された値 */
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

/** 利用者が設定または変更できる値か。サービスが作る値は、許可された場合に限る */
export const isEditable = ({ setup = false, editable = !setup }: Input) => editable;

/** 利用者の入力が必要な値か */
export const needsInput = ({ required = true, setup = false }: Input) => required && !setup;

/** @returns 利用者の入力が必要な値のうち、設定されていないもの */
export const findMissing = ({ inputs = [] }: Release, isConfigured: (name: string) => boolean) =>
  inputs.filter((it) => needsInput(it) && !isConfigured(it.name));

export const toLabels = (inputs: Input[]) => inputs.map((it) => it.label ?? it.name).join("、");
