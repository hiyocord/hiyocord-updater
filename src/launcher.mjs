/**
 * 最新のupdaterを配置するWorkflow(起動役)。
 * 自分自身は自動更新できないので、ここには署名の確認と配置だけを置き、ほかの機能はupdaterに入れる。
 * updaterが壊れていても動くので、直した版が公開されれば自動で復旧する
 */
import { WorkflowEntrypoint } from "cloudflare:workers";
import { deploy, findUpdate, record, RETRY, uploadCode } from "./release.mjs";

export class LaunchWorkflow extends WorkflowEntrypoint {
  async run(_event, step) {
    const target = JSON.parse(this.env.TARGET);
    try {
      const result = await launch(this.env, target, step);
      await step.do("record", RETRY, () => record(this.env, target, { ok: true, ...result }));
      return result;
    } catch (e) {
      await step.do("record-error", RETRY, () => record(this.env, target, { ok: false, error: e.message }));
      throw e;
    }
  }
}

// 外から呼び出す機能は持たない
export default { fetch: () => new Response(null, { status: 404 }) };

async function launch(env, target, step) {
  const { release, installed, skipped } = await step.do("check", RETRY, () => findUpdate(env, target));
  if (skipped) return { updated: false, version: installed, reason: skipped };
  const version = await step.do("code", RETRY, () => uploadCode(env, target, release));
  await step.do("promote", RETRY, () => deploy(env, target, [[version, 100]]));
  return { updated: true, version: release.version, versionId: version };
}
