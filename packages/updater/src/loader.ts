/**
 * updater loader。最新のupdaterを配置するWorkflow。
 * 自分自身は自動更新できないので、ここには取得と配置だけを置き、ほかの機能はupdaterに入れる。
 * updaterが壊れていても動くので、直した版が公開されれば自動で復旧する
 */
import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import { messageOf } from "./cloudflare.ts";
import { deploy, findUpdate, record, RETRY, uploadCode } from "./release.ts";
import type { LoaderEnv, Step, Target, UpdateResult } from "./types.ts";

export class LoaderWorkflow extends WorkflowEntrypoint<LoaderEnv> {
  override async run(_event: WorkflowEvent<unknown>, step: WorkflowStep) {
    const target: Target = JSON.parse(this.env.TARGET);
    try {
      const result = await load(this.env, target, step);
      await step.do("record", RETRY, () => record(this.env, target, { ok: true, ...result }));
      return result;
    } catch (e) {
      await step.do("record-error", RETRY, () => record(this.env, target, { ok: false, error: messageOf(e) }));
      throw e;
    }
  }
}

// 外から呼び出す機能は持たない
export default { fetch: () => new Response(null, { status: 404 }) };

async function load(env: LoaderEnv, target: Target, step: Step): Promise<UpdateResult> {
  const found = await step.do("check", RETRY, () => findUpdate(env, target));
  if (found.skipped !== undefined) return { updated: false, version: found.installed, reason: found.skipped };
  const { release } = found;
  const version = await step.do("code", RETRY, () => uploadCode(env, target, release));
  await step.do("promote", RETRY, () => deploy(env, target, [[version, 100]]));
  return { updated: true, version: release.version, versionId: version };
}
