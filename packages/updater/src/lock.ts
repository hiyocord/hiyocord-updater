/** 同じWorkerを変更する処理を、同時に1つだけ実行する */
import { DurableObject, type WorkflowStepConfig } from "cloudflare:workers";
import { messageOf } from "hiyocord-shared/cloudflare";
import type { Step, UpdaterEnv } from "hiyocord-shared/types";

const HOLDER = "holder";
const FINISHED = ["complete", "errored", "terminated"];

// 先行する更新や追加が完了するまで、最大で約20分待つ
const WAIT: WorkflowStepConfig = {
  retries: { limit: 120, delay: "10 seconds", backoff: "constant" },
  timeout: "1 minute",
};

/** Workflowインスタンスが終了すると自動で解放されるロック。異常終了した場合も解放される */
export class NexusLock extends DurableObject<UpdaterEnv> {
  /**
   * @param id WorkflowインスタンスのID
   * @returns ロックを取得できた場合はtrue
   */
  async acquire(id: string) {
    const { kv } = this.ctx.storage;
    const holder = kv.get<string>(HOLDER);
    if (holder && holder !== id && (await this.isRunning(holder))) {
      return false;
    }
    // 状態を確認している間に、ほかのインスタンスが取得した可能性がある
    if (kv.get<string>(HOLDER) !== holder) {
      return false;
    }
    kv.put(HOLDER, id);
    return true;
  }

  private async isRunning(id: string) {
    try {
      const instance = await this.env.UPDATE.get(id);
      const { status } = await instance.status();
      return !FINISHED.includes(status);
    } catch (e) {
      // 保存期間を過ぎたインスタンスは取得できない
      if (messageOf(e).includes("not_found")) {
        return false;
      }
      throw e;
    }
  }
}

/**
 * このインスタンスが終了するまで、ほかのインスタンスによる変更を防ぐ
 * @param target 変更する対象。サービスの場合はWorkerの名前、nexusの場合は「nexus」
 */
export const lock = (env: UpdaterEnv, step: Step, target: string, id: string) =>
  step.do("lock", WAIT, async () => {
    if (!(await env.LOCK.getByName(target).acquire(id))) {
      throw new Error("ほかの更新またはサービスの追加が完了しないため、中止しました");
    }
  });
