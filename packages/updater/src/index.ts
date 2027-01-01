/** nexusとサービスを更新し、サービスを追加するWorkflow */
import { WorkerEntrypoint, WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import { messageOf } from "hiyocord-shared/cloudflare";
import type { Permission, PublicTarget, UpdateParams, UpdateResult, UpdaterEnv } from "hiyocord-shared/types";
import { RETRY, recorded, stepErrorOf } from "hiyocord-shared/update";
import { lockNexus } from "./lock.ts";
import { bindServices, findServices, resolveNexus } from "./nexus.ts";
import { findRequests, type InstallRequestKey, parseKey } from "./requests.ts";
import { installService, readService, updateService } from "./services.ts";
import { update } from "./update.ts";

export { NexusLock } from "./lock.ts";
export { SetupResults } from "./setup.ts";

type ServiceParams = Extract<UpdateParams, { type: "service" }>;

/** nexusがservice bindingで呼び出す */
export class Requests extends WorkerEntrypoint<UpdaterEnv> {
  /**
   * KVに書き込まれた依頼の処理を開始する
   * @param key 依頼のキー。省略すると、KVにあるすべての依頼を処理する
   * @returns 依頼の名前ごとの、WorkflowインスタンスのID。開始済みの場合はnull
   */
  async notify(key?: string) {
    const requests = key ? [parseKey(key)] : await findRequests(this.env);
    return startInstalls(this.env, requests);
  }

  /**
   * 権限が増えるため保留しているサービスを更新する
   * @param consented 利用者が画面で確認し、同意した権限
   * @returns WorkflowインスタンスのID
   */
  async update(name: string, consented: Permission[]) {
    return start(this.env, { type: "service", name, consented });
  }
}

export class UpdateWorkflow extends WorkflowEntrypoint<UpdaterEnv, UpdateParams> {
  /** 無料プランの外部通信の上限はインスタンスごとに適用されるため、Workerごとにインスタンスを分ける */
  override async run({ payload, instanceId }: WorkflowEvent<UpdateParams>, step: WorkflowStep) {
    const configured: PublicTarget = JSON.parse(this.env.NEXUS);
    if (!payload?.type) {
      return this.startAll(configured, step);
    }
    // 取得できない場合も、設定されたURLで動作することがある
    const nexus = await step.do("nexus", RETRY, () => resolveNexus(this.env, configured)).catch(() => configured);
    switch (payload.type) {
      case "nexus":
        return recorded(this.env, step, nexus.name, "status", () => this.updateNexus(nexus, instanceId, step));
      case "service":
        return recorded(this.env, step, payload.name, "status", () => this.updateService(nexus, payload, step));
      case "install":
        return recorded(this.env, step, payload.name, "install", () =>
          this.install(nexus, payload.key, instanceId, step),
        );
    }
  }

  private async updateNexus(nexus: PublicTarget, id: string, step: WorkflowStep): Promise<UpdateResult> {
    await lockNexus(this.env, step, id);
    const result = await update(this.env, nexus, step);
    try {
      await step.do("bind", RETRY, () => bindServices(this.env, nexus));
    } catch (e) {
      // nexusの更新は完了しているため、失敗として扱わない。次回の実行で再試行する
      return {
        ...result,
        warning: `updaterをnexusに接続できなかったため、サービスを追加できません: ${stepErrorOf(e)}`,
      };
    }
    return result;
  }

  private async updateService(nexus: PublicTarget, { name, consented }: ServiceParams, step: WorkflowStep) {
    const service = await step.do("service", RETRY, () => readService(this.env, nexus, name));
    return updateService(this.env, nexus, service, step, consented);
  }

  private async install(nexus: PublicTarget, key: string, id: string, step: WorkflowStep) {
    try {
      await lockNexus(this.env, step, id);
      return await installService(this.env, nexus, key, step);
    } finally {
      // 依頼には、利用者が入力したシークレットが含まれることがある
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
      // 同じIDのインスタンスは作成できないため、同じ依頼を二重に処理することはない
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
