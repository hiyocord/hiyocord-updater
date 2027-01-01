/** サービスの成果物で宣言された値 */
import type { Input } from "hiyocord-shared/types";

/** 利用者が設定または変更できる値か。サービスが作る値は、許可された場合に限る */
export const isEditable = ({ setup = false, editable = !setup }: Input) => editable;

/** 利用者の入力が必要な値か */
export const needsInput = ({ required = true, setup = false }: Input) => required && !setup;
