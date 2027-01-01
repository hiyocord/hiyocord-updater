/**
 * updater loader。最新のupdaterをデプロイするWorkflow。
 * 自分自身は自動更新できないので、機能を増やさない。updaterが壊れても、直したバージョンが公開されれば復旧する
 */
import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import type { LoaderEnv, Step, Target, UpdateResult } from "hiyocord-shared/types";
import { deploy, findUpdate, RETRY, recorded, uploadVersion } from "hiyocord-shared/update";

export class LoaderWorkflow extends WorkflowEntrypoint<LoaderEnv> {
  override async run(_event: WorkflowEvent<unknown>, step: WorkflowStep) {
    const updater: Target = JSON.parse(this.env.UPDATER);
    return recorded(this.env, step, updater.name, "status", () => load(this.env, updater, step));
  }
}

async function load(env: LoaderEnv, updater: Target, step: Step): Promise<UpdateResult> {
  const found = await step.do("check", RETRY, () => findUpdate(env, updater));
  if (found.skipped !== undefined) {
    return { updated: false, version: found.installed, reason: found.skipped };
  }
  const { release } = found;
  const version = await step.do("code", RETRY, () => uploadVersion(env, updater, release));
  await step.do("promote", RETRY, () => deploy(env, updater, { [version]: 100 }));
  return { updated: true, version: release.version };
}

export default {
  fetch: () => new Response(null, { status: 404 }),
};
