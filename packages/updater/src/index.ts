/** nexusとサービスを更新し、サービスを追加するWorkflow */
import { WorkerEntrypoint, WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import { messageOf } from "hiyocord-shared/cloudflare";
import { attachDomain, detachDomain, listHostnames } from "hiyocord-shared/domains";
import { isHostname } from "hiyocord-shared/hostname";
import type { Permission, PublicTarget, UpdateParams, UpdateResult, UpdaterEnv } from "hiyocord-shared/types";
import { RETRY, recorded, stepErrorOf } from "hiyocord-shared/update";
import { lock } from "./lock.ts";
import { logged } from "./log.ts";
import { bindServices, findServices, resolveNexus } from "./nexus.ts";
import { findRequests, type InstallRequestKey, parseKey } from "./requests.ts";
import { installService, readService, updateService } from "./services.ts";
import { checkValuesKey, configureService, readSettings } from "./settings.ts";
import { update } from "./update.ts";

export { NexusLock } from "./lock.ts";
export { SetupResults } from "./setup.ts";

type ConfigureParams = Extract<UpdateParams, { type: "configure" }>;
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
   * 定期実行を待たずに、サービスを更新する
   * @param consented 利用者が画面で確認し、同意した権限。なければ空にする
   * @returns WorkflowインスタンスのID。同じサービスを更新中で、新しく開始しなかった場合はnull
   */
  async update(name: string, consented: Permission[]) {
    const id = crypto.randomUUID();
    // 更新ボタンを連打しても、インスタンスを増やさない。同意は、失われないように、更新中でも必ず処理する
    const isAvailable = await this.env.LOCK.getByName(name).acquire(id);
    if (!isAvailable && consented.length === 0) {
      return null;
    }
    return start(this.env, { type: "service", name, consented }, id);
  }

  /** サービスの、利用者が入力する値の一覧と、設定済みかどうか */
  async getSettings(name: string) {
    return readSettings(this.env, await readService(this.env, JSON.parse(this.env.NEXUS), name));
  }

  /**
   * サービスに、利用者が入力した値を設定する
   * @param key 値を書き込んだKVのキー。Workflowのパラメータは保存されるため、値は直接渡さない
   * @param consented 値を設定した後に、保留中の更新を再開する場合は、利用者が同意した権限。なければ空にする
   * @returns WorkflowインスタンスのID
   */
  async configure(name: string, key: string, consented?: Permission[]) {
    checkValuesKey(name, key);
    return start(this.env, { type: "configure", name, key, consented });
  }

  /** サービスに割り当てた独自ドメインの一覧 */
  async getDomains(name: string) {
    await this.checkService(name);
    return listHostnames(this.env, name);
  }

  /**
   * サービスに独自ドメインを割り当てる。サービスのバージョンは変わらないため、すぐに終わる
   * @returns 割り当てられなかった場合は、画面に表示する理由
   */
  async addDomain(name: string, hostname: string) {
    if (!isHostname(hostname)) {
      return { error: "独自ドメインが正しくありません" };
    }
    await this.checkService(name);
    return withError(() => attachDomain(this.env, name, hostname));
  }

  async removeDomain(name: string, hostname: string) {
    await this.checkService(name);
    return withError(() => detachDomain(this.env, name, hostname));
  }

  /** サービス以外のWorkerは操作させない */
  private async checkService(name: string) {
    await readService(this.env, JSON.parse(this.env.NEXUS), name);
  }
}

export class UpdateWorkflow extends WorkflowEntrypoint<UpdaterEnv, UpdateParams> {
  /** 無料プランの外部通信の上限はインスタンスごとに適用されるため、Workerごとにインスタンスを分ける */
  override async run({ payload, instanceId, timestamp }: WorkflowEvent<UpdateParams>, step: WorkflowStep) {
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
        return recorded(this.env, step, payload.name, "status", () =>
          this.updateService(nexus, payload, instanceId, timestamp, step),
        );
      case "install":
        return recorded(this.env, step, payload.name, "install", () =>
          this.install(nexus, payload.key, instanceId, step),
        );
      case "configure":
        return recorded(this.env, step, payload.name, "configure", () =>
          this.configure(nexus, payload, instanceId, step),
        );
    }
  }

  private async updateNexus(nexus: PublicTarget, id: string, step: WorkflowStep): Promise<UpdateResult> {
    await lock(this.env, step, "nexus", id);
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

  private async updateService(
    nexus: PublicTarget,
    { name, consented }: ServiceParams,
    id: string,
    startedAt: Date,
    step: WorkflowStep,
  ) {
    return logged(this.env, step, name, startedAt, async (onStart) => {
      await lock(this.env, step, name, id);
      const service = await step.do("service", RETRY, () => readService(this.env, nexus, name));
      return updateService(this.env, nexus, service, step, { consented, onStart });
    });
  }

  private async install(nexus: PublicTarget, key: string, id: string, step: WorkflowStep) {
    try {
      await lock(this.env, step, "nexus", id);
      return await installService(this.env, nexus, key, step);
    } finally {
      // 依頼には、利用者が入力したシークレットが含まれることがある
      await step.do("forget", RETRY, () => this.env.KV.delete(key));
    }
  }

  private async configure(
    nexus: PublicTarget,
    { name, key, consented }: ConfigureParams,
    id: string,
    step: WorkflowStep,
  ) {
    try {
      await lock(this.env, step, name, id);
      const service = await step.do("service", RETRY, () => readService(this.env, nexus, name));
      await configureService(this.env, service, key, step);
    } finally {
      await step.do("forget", RETRY, () => this.env.KV.delete(key));
    }
    if (consented) {
      // 外部通信の上限を超えないように、別のインスタンスで更新する。このインスタンスが終了するまで、更新は開始されない
      await step.do("start-update", RETRY, () => start(this.env, { type: "service", name, consented }));
    }
    return {};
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

async function withError(callback: () => Promise<void>): Promise<{ error?: string }> {
  try {
    await callback();
    return {};
  } catch (e) {
    return { error: messageOf(e) };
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
