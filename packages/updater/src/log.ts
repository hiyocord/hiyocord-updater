/** サービスの更新の履歴。nexusの画面に表示する */

import type { Step, UpdateResult, UpdaterEnv } from "hiyocord-shared/types";
import { RETRY, stepErrorOf } from "hiyocord-shared/update";

const EXPIRATION_DAYS = 90;

export interface Versions {
  /** 更新前のバージョン */
  from?: string;
  to: string;
}

/**
 * 更新したときと失敗したときに、結果を履歴に追加する。「最新です」などの、何も変更しなかった結果は残さない。
 * 1件ごとに別のキーに書き込むので、KVの古い内容を読んで履歴を失うことはない
 * @param startedAt Workflowインスタンスの開始日時。ステップを再試行しても、同じキーになる
 */
export async function logged(
  env: UpdaterEnv,
  step: Step,
  name: string,
  startedAt: Date,
  run: (onStart: (versions: Versions) => void) => Promise<UpdateResult>,
) {
  let versions: Versions | undefined;
  const write = (result: { ok: true } | { ok: false; error: string }) =>
    step
      .do("log", RETRY, () =>
        env.KV.put(
          `updater:log:${name}:${startedAt.getTime()}`,
          JSON.stringify({ at: Date.now(), ...versions, ...result }),
          { expirationTtl: EXPIRATION_DAYS * 24 * 60 * 60 },
        ),
      )
      // 履歴を残せなくても、更新の結果は変えない
      .catch(() => {});

  try {
    const result = await run((it) => {
      versions = it;
    });
    if (result.updated) {
      await write({ ok: true });
    }
    return result;
  } catch (e) {
    await write({ ok: false, error: stepErrorOf(e) });
    throw e;
  }
}
