/** nexusのWorkerを変更する処理を、同時に1つだけ実行する */
import { DurableObject, type WorkflowStepConfig } from "cloudflare:workers";
import { messageOf } from "hiyocord-shared/cloudflare";
import type { Step, UpdaterEnv } from "hiyocord-shared/types";

const HOLDER = "holder";
const FINISHED = ["complete", "errored", "terminated"];

// 先に始まった更新や追加が終わるまで、約20分待つ
const WAIT: WorkflowStepConfig = {
  retries: { limit: 120, delay: "10 seconds", backoff: "constant" },
  timeout: "1 minute",
};

/** Workflowの実行が終わると自動で外れるロック。異常終了しても残らない */
export class NexusLock extends DurableObject<UpdaterEnv> {
  /**
   * @param id Workflowの実行のID
   * @returns ロックを取れたらtrue
   */
  async acquire(id: string) {
    const { kv } = this.ctx.storage;
    const holder = kv.get<string>(HOLDER);
    if (holder && holder !== id && (await this.isRunning(holder))) {
      return false;
    }
    // 状態を調べている間に、ほかの実行が取ったかもしれない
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
      // 保存期間を過ぎた実行は見つからない
      if (messageOf(e).includes("not_found")) {
        return false;
      }
      throw e;
    }
  }
}

/** この実行が終わるまで、ほかの実行にnexusを変更させない */
export const lockNexus = (env: UpdaterEnv, step: Step, id: string) =>
  step.do("lock", WAIT, async () => {
    if (!(await env.LOCK.getByName("nexus").acquire(id))) {
      throw new Error("ほかの更新かサービスの追加が終わりませんでした");
    }
  });
