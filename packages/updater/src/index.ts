/** nexusとサービスを更新し、サービスを追加するWorkflow */
import { WorkerEntrypoint, WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import { messageOf } from "hiyocord-shared/cloudflare";
import type { PublicTarget, UpdateParams, UpdateResult, UpdaterEnv } from "hiyocord-shared/types";
import { RETRY, recorded, stepErrorOf } from "hiyocord-shared/update";
import { lockNexus } from "./lock.ts";
import { bindServices, findServices } from "./nexus.ts";
import { findRequests, type InstallRequestKey, parseKey } from "./requests.ts";
import { installService, readService, updateService } from "./services.ts";
import { update } from "./update.ts";

export { NexusLock } from "./lock.ts";

/** nexusがservice bindingで呼び出す */
export class Requests extends WorkerEntrypoint<UpdaterEnv> {
  /**
   * KVに置いた依頼を始める
   * @param key 依頼のキー。省略すると、KVにあるすべての依頼を始める
   * @returns 依頼の名前ごとの、Workflowの実行のID。既に始めていればnull
   */
  async notify(key?: string) {
    const requests = key ? [parseKey(key)] : await findRequests(this.env);
    return startInstalls(this.env, requests);
  }
}

export class UpdateWorkflow extends WorkflowEntrypoint<UpdaterEnv, UpdateParams> {
  /** 無料プランの外部通信の上限は実行ごとなので、Workerごとに実行を分ける */
  override async run({ payload, instanceId }: WorkflowEvent<UpdateParams>, step: WorkflowStep) {
    const nexus: PublicTarget = JSON.parse(this.env.NEXUS);
    switch (payload?.type) {
      case "nexus":
        return recorded(this.env, step, nexus.name, "status", () => this.updateNexus(nexus, instanceId, step));
      case "service":
        return recorded(this.env, step, payload.name, "status", () => this.updateService(nexus, payload.name, step));
      case "install":
        return recorded(this.env, step, payload.name, "install", () =>
          this.install(nexus, payload.key, instanceId, step),
        );
      default:
        return this.startAll(nexus, step);
    }
  }

  private async updateNexus(nexus: PublicTarget, id: string, step: WorkflowStep): Promise<UpdateResult> {
    await lockNexus(this.env, step, id);
    const result = await update(this.env, nexus, step);
    try {
      await step.do("bind", RETRY, () => bindServices(this.env, nexus));
    } catch (e) {
      // nexusの更新は終わっているので、失敗にはしない。次の実行でまた試す
      return { ...result, warning: `updaterをnexusにつなげないため、まだサービスを追加できません: ${stepErrorOf(e)}` };
    }
    return result;
  }

  private async updateService(nexus: PublicTarget, name: string, step: WorkflowStep) {
    const service = await step.do("service", RETRY, () => readService(this.env, nexus, name));
    return updateService(this.env, nexus, service, step);
  }

  private async install(nexus: PublicTarget, key: string, id: string, step: WorkflowStep) {
    try {
      await lockNexus(this.env, step, id);
      return await installService(this.env, nexus, key, step);
    } finally {
      // 依頼には、利用者が入力した秘密の値が含まれることがある
      await step.do("forget", RETRY, () => this.env.KV.delete(key));
    }
  }

  private async startAll(nexus: PublicTarget, step: WorkflowStep) {
    const requests = await step.do("requests", RETRY, () => findRequests(this.env));
    await step.do("start-installs", RETRY, () => startInstalls(this.env, requests));
    await step.do("start-nexus", RETRY, () => start(this.env, { type: "nexus" }));
    const services = await step.do("services", RETRY, () => findServices(this.env, nexus));
    for (const name of services) {
      await step.do(`start-${name}`, RETRY, () => start(this.env, { type: "service", name }));
    }
  }
}

async function start(env: UpdaterEnv, params: UpdateParams, id?: string) {
  const instance = await env.UPDATE.create(id ? { id, params } : { params });
  return instance.id;
}

async function startInstalls(env: UpdaterEnv, requests: InstallRequestKey[]) {
  const started: Record<string, string | null> = {};
  for (const { key, name, id } of requests) {
    try {
      started[name] = await start(env, { type: "install", name, key }, id);
    } catch (e) {
      // 同じIDの実行は作れないので、同じ依頼を二重に始めることはない
      if (!messageOf(e).includes("already_exists")) {
        throw e;
      }
      started[name] = null;
    }
  }
  return started;
}

export default {
  fetch: () => new Response(null, { status: 404 }),
};
