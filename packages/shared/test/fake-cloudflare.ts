/** テスト用の、Cloudflare APIと、デプロイされたWorkerのモック */
import type { DeployedVersion, WorkerVersion } from "../src/cloudflare.ts";

type Binding = WorkerVersion["bindings"][number] & Record<string, unknown>;

interface Version {
  id: string;
  tag?: string;
  bindings: Binding[];
  /** アップロードされた内容 */
  upload?: any;
}

interface FakeWorker {
  tags: string[];
  /** 作成したバージョンの数。削除しても、同じIDは使わない */
  created: number;
  versions: Version[];
  /** 新しい順 */
  deployments: DeployedVersion[][];
}

interface Token {
  id: string;
  name: string;
  policies?: any[];
}

const NOT_FOUND = Symbol("404");
const CONFLICT = Symbol("409");
const KV_TITLE_EXISTS = Symbol("10014");

export class FakeCloudflare {
  readonly workers = new Map<string, FakeWorker>();
  readonly namespaces = new Set<string>();
  readonly workflows = new Map<string, any>();
  readonly buckets = new Set<string>();
  /** 中にファイルがあるR2と、空にする処理が完了するまでの確認回数 */
  readonly files = new Map<string, number>();
  /** 名前ごとの、受信するWorkerの設定 */
  readonly queues = new Map<string, any[]>();
  /** IDごとの、実行したSQL */
  readonly databases = new Map<string, string[]>();
  /** 独自ドメインと、割り当てたWorker */
  readonly domains = new Map<string, string>();
  /** Workerごとの定期実行 */
  readonly schedules = new Map<string, unknown>();
  readonly assets: { type: string; text: string }[] = [];
  /** 最後に送信された、静的ファイルの一覧 */
  manifest: Record<string, { hash: string; size: number }> = {};
  tokens: Token[] = [];
  /** リソースを変更する呼び出し */
  readonly writes: string[] = [];
  /** Workflowの実行の結果。取得するたびに次の結果に進み、最後の結果は繰り返し返す */
  instances: object[] = [];
  /** Workflowを開始したときの処理。取得する結果を返す */
  startInstance?: (name: string, params: any) => Promise<object>;
  /** 呼び出しの先頭と、失敗させる残りの回数 */
  private readonly failures = new Map<string, number>();

  failOnce(call: string) {
    this.failures.set(call, 1);
  }

  failAlways(call: string) {
    this.failures.set(call, Number.POSITIVE_INFINITY);
  }

  addWorker(name: string, tag?: string, bindings: Binding[] = []) {
    const worker: FakeWorker = { tags: [], created: 0, versions: [], deployments: [] };
    this.workers.set(name, worker);
    if (tag) {
      this.deploy(worker, this.addVersion(worker, { tag, bindings }));
    }
    return worker;
  }

  addVersion(worker: FakeWorker, version: Omit<Version, "id">) {
    worker.created++;
    const id = `v${worker.created}`;
    worker.versions.push({ id, ...version });
    return id;
  }

  private deploy(worker: FakeWorker, id: string) {
    worker.deployments.unshift([{ version_id: id, percentage: 100 }]);
  }

  latestVersion(name: string) {
    const version = this.workers.get(name)?.versions.at(-1);
    if (!version) {
      throw new Error(`${name}がありません`);
    }
    return version;
  }

  /** 最新のバージョンの設定値 */
  settings(name: string): Record<string, any> {
    const { bindings } = this.latestVersion(name);
    return Object.fromEntries(
      bindings.map((it) => [it.name, it.text ?? it.namespace_id ?? it.service ?? it.workflow_name ?? it.class_name]),
    );
  }

  async fetch(request: Request) {
    const { pathname, searchParams } = new URL(request.url);
    const path = pathname.replace(/^\/client\/v4\/accounts\/[^/]+/, "");
    const isJson = request.headers.get("Content-Type")?.includes("json");
    let body: any;
    if (isJson) {
      body = await request.json();
    } else if (request.method === "POST") {
      body = await request.formData();
    }
    if (request.method !== "GET") {
      this.writes.push(`${request.method} ${path}`);
    }

    for (const [call, remaining] of this.failures) {
      if (remaining > 0 && `${request.method} ${path}`.startsWith(call)) {
        this.failures.set(call, remaining - 1);
        return Response.json({ success: false, errors: [] }, { status: 500 });
      }
    }
    const result = await this.handle(request.method, path, body, searchParams.get("deploy") === "true");
    if (result === CONFLICT) {
      return Response.json({ success: false, errors: [] }, { status: 409 });
    }
    if (result === NOT_FOUND) {
      return Response.json({ success: false, errors: [] }, { status: 404 });
    }
    if (result === KV_TITLE_EXISTS) {
      const errors = [{ code: 10014, message: "a namespace with this account ID and title already exists" }];
      return Response.json({ success: false, errors }, { status: 400 });
    }
    return Response.json({ success: true, result });
  }

  private async handle(method: string, path: string, body: any, isDeployed: boolean): Promise<unknown> {
    const [, area = "", kind = "", ...rest] = path.split("/");
    switch (`${area}/${kind}`) {
      case "storage/kv":
        return this.handleKv(method, rest[1], body);
      case "r2/buckets":
        return this.handleBucket(method, rest, body);
      case "d1/database":
        return this.handleD1(method, rest, body);
      case "workers/assets":
        return this.uploadAssets(body);
      case "workers/workers":
        return this.handleWorker(method, rest, body, isDeployed);
      case "workers/domains":
        return this.handleDomain(method, rest[0], body);
      case "workers/scripts":
        return this.handleScript(method, rest, body);
      default:
        if (area === "queues") {
          return this.handleQueue(method, kind, rest, body);
        }
        return area === "tokens" ? this.handleToken(method, kind, body) : this.handleWorkflow(method, kind, rest, body);
    }
  }

  private handleDomain(method: string, id: string | undefined, body: any) {
    if (method === "DELETE") {
      return this.domains.delete(id?.replace("id-of-", "") ?? "") ? {} : NOT_FOUND;
    }
    if (method === "PUT") {
      if ((this.domains.get(body.hostname) ?? body.service) !== body.service) {
        return CONFLICT;
      }
      this.domains.set(body.hostname, body.service);
    }
    return Array.from(this.domains, ([hostname, service]) => ({ id: `id-of-${hostname}`, hostname, service }));
  }

  private handleBucket(method: string, [name = "", action]: string[], body: any) {
    if (action === "jobs") {
      const checks = (this.files.get(name) ?? 0) - (method === "GET" ? 1 : 0);
      if (checks > 0) {
        this.files.set(name, checks);
        return { id: "job", status: "RUNNING" };
      }
      this.files.delete(name);
      return { id: "job", status: "COMPLETED" };
    }
    if (method === "POST") {
      this.buckets.add(body.name);
      return {};
    }
    return this.files.has(name) ? CONFLICT : this.buckets.delete(name) && {};
  }

  private handleD1(method: string, [id, action]: string[], body: any) {
    if (!id) {
      this.databases.set(`id-of-${body.name}`, []);
      return { uuid: `id-of-${body.name}` };
    }
    if (!action) {
      return method === "DELETE" && this.databases.delete(id);
    }
    const queries = this.databases.get(id);
    const applied = queries?.flatMap((sql) => /VALUES \('(.+)'\)/.exec(sql)?.[1] ?? []) ?? [];
    queries?.push(body.sql);
    return [{ results: [] }, { results: applied.map((name) => ({ name })) }];
  }

  private handleQueue(method: string, id: string, [, consumerId]: string[], body: any) {
    if (!id) {
      if (method === "POST") {
        this.queues.set(body.queue_name, []);
      }
      return [...this.queues.keys()].map((name) => ({ queue_id: `id-of-${name}`, queue_name: name }));
    }
    const name = id.replace("id-of-", "");
    const consumers = this.queues.get(name) ?? [];
    if (method === "POST") {
      consumers.push({ consumer_id: `${consumers.length + 1}`, ...body });
    } else if (method === "PUT") {
      const index = consumers.findIndex((it) => it.consumer_id === consumerId);
      consumers[index] = { consumer_id: consumerId, ...body };
    } else if (method === "DELETE") {
      return consumerId ? consumers.pop() : this.queues.delete(name);
    }
    return consumers;
  }

  private handleKv(method: string, id: string | undefined, body: any) {
    if (method === "DELETE" && id) {
      return this.namespaces.delete(id);
    }
    if (this.namespaces.has(body.title)) {
      return KV_TITLE_EXISTS;
    }
    this.namespaces.add(body.title);
    return { id: body.title };
  }

  private async uploadAssets(form: FormData) {
    for (const file of form.values() as Iterable<unknown> as Iterable<File>) {
      this.assets.push({ type: file.type, text: atob(await file.text()) });
    }
    return { jwt: "completed" };
  }

  private handleWorker(method: string, [name, , versionId]: string[], body: any, isDeployed: boolean) {
    if (!name) {
      this.addWorker(body.name).tags = body.tags ?? [];
      return { id: body.name, subdomain: { url: `https://${body.name}.example` } };
    }
    const worker = this.workers.get(name);
    if (!worker) {
      return NOT_FOUND;
    }
    if (method === "DELETE") {
      worker.versions = worker.versions.filter((it) => it.id !== versionId);
      return versionId ? {} : this.workers.delete(name);
    }
    if (method === "GET" && !versionId) {
      return { id: name, tags: worker.tags, subdomain: { url: `https://${name}.example` } };
    }

    const latest = worker.versions.at(-1);
    if (method === "GET") {
      const version = versionId === "latest" ? latest : worker.versions.find((it) => it.id === versionId);
      return { id: version?.id, annotations: { "workers/tag": version?.tag }, bindings: version?.bindings };
    }
    // POSTは設定をすべて置き換え、PATCHは最新のバージョンに追加する
    const added = Object.entries<object>(body.env ?? {}).map(([key, value]) => ({ name: key, ...value }) as Binding);
    const bindings =
      method === "PATCH" ? [...(latest?.bindings ?? []).filter((it) => !body.env?.[it.name]), ...added] : body.bindings;
    const id = this.addVersion(worker, { tag: body.annotations?.["workers/tag"], bindings, upload: body });
    if (isDeployed) {
      this.deploy(worker, id);
    }
    return { id };
  }

  private async handleScript(method: string, [name = "", action]: string[], body: any) {
    const worker = this.workers.get(name);
    if (!worker) {
      return NOT_FOUND;
    }
    if (action === "assets-upload-session") {
      this.manifest = body.manifest;
      return { jwt: "session", buckets: [Object.values(this.manifest).map((it) => it.hash)] };
    }
    if (action === "versions") {
      const metadata = JSON.parse(await (body.get("metadata") as File).text());
      const current = worker.versions.at(-1)?.bindings ?? [];
      const uploaded = metadata.bindings.flatMap((it: Binding) =>
        it.type === "inherit" ? current.filter(({ name }) => name === it.name) : [it],
      );
      const kept = current.filter(({ type }) => metadata.keep_bindings.includes(type));
      const bindings = [...uploaded, ...kept];
      return { id: this.addVersion(worker, { tag: metadata.annotations["workers/tag"], bindings, upload: metadata }) };
    }
    if (action === "schedules") {
      this.schedules.set(name, body);
      return {};
    }
    if (method === "POST") {
      worker.deployments.unshift(body.versions);
    }
    return { deployments: worker.deployments.map((versions) => ({ versions })) };
  }

  private handleToken(method: string, id: string, body: any) {
    if (id === "permission_groups") {
      const names = [
        "Workers Admin",
        "Workers KV Storage Write",
        "D1 Write",
        "Workers R2 Storage Write",
        "Individual Workers Editor",
      ];
      return names.map((name) => ({ id: name, name }));
    }
    if (method === "GET") {
      return this.tokens;
    }
    if (method === "DELETE") {
      this.tokens = this.tokens.filter((it) => it.id !== id);
      return {};
    }
    const token = { id: `token-${body.name}`, ...body };
    this.tokens.push(token);
    return { id: token.id, value: `secret-of-${body.name}` };
  }

  private async handleWorkflow(method: string, name: string, [, instance]: string[], body: any) {
    if (method === "PUT") {
      this.workflows.set(name, body);
      return {};
    }
    if (method === "DELETE") {
      return this.workflows.delete(name);
    }
    if (!instance) {
      if (this.startInstance) {
        this.instances = [await this.startInstance(name, body.params)];
      }
      return { id: "instance" };
    }
    return this.instances.length > 1 ? this.instances.shift() : this.instances[0];
  }
}
