import type { Release } from "hiyocord-shared/types";
import { beforeEach, describe, expect, test } from "vitest";
import { clearKv, env, fakeInternet, installService, packFiles, readResult, runUpdater } from "./fake.ts";

const SERVICE = "nexus-app";
const SUFFIX = "-[0-9a-f]{8}$";

const worker = (bindings: Release["worker"]["bindings"], rest: Partial<Release["worker"]> = {}): Partial<Release> => ({
  worker: { main_module: "index.js", compatibility_date: "2026-08-20", bindings, ...rest },
});

/** 追加済みのサービスを用意する */
const addService = (cloudflare: Awaited<ReturnType<typeof fakeInternet>>["cloudflare"], bindings: object[] = []) => {
  cloudflare.addWorker(SERVICE, "0.1.0", [
    { type: "plain_text", name: "HIYOCORD_SOURCE", text: JSON.stringify(env.SOURCE) },
    { type: "plain_text", name: "HIYOCORD_PUBLIC_KEY", text: "key" },
    ...(bindings as []),
  ]).tags = ["hiyocord-service:nexus"];
};

const updateService = async () => {
  await runUpdater({ type: "service", name: SERVICE });
  return readResult(`status:${SERVICE}`);
};

beforeEach(clearKv);

describe("サービスの追加", () => {
  test("必要なリソースを作成して接続する", async () => {
    const { cloudflare } = await fakeInternet({
      release: worker(
        [
          { type: "d1", name: "DB" },
          { type: "queue", name: "JOBS" },
          { type: "queue", name: "FAILED_JOBS" },
          { type: "r2_bucket", name: "FILES" },
          { type: "workflow", name: "FLOW", class_name: "Flow", schedules: ["0 * * * *"] },
          { type: "ai", name: "AI" },
        ],
        {
          queue_consumers: [{ binding: "JOBS", dead_letter_queue: "FAILED_JOBS", settings: { batch_size: 5 } }],
          crons: ["0 0 * * *"],
        },
      ),
    });
    expect(await installService()).toMatchObject({ ok: true });

    const [jobs = "", failed = ""] = [...cloudflare.queues.keys()];
    expect(jobs).toMatch(new RegExp(`^nexus-app-jobs${SUFFIX}`));
    expect(failed).toMatch(new RegExp(`^nexus-app-failed-jobs${SUFFIX}`));
    expect([...cloudflare.buckets]).toEqual([expect.stringMatching(new RegExp(`^nexus-app-files${SUFFIX}`))]);
    expect(cloudflare.latestVersion(SERVICE).bindings).toEqual(
      expect.arrayContaining([
        { type: "d1", name: "DB", database_id: [...cloudflare.databases.keys()][0] },
        { type: "queue", name: "JOBS", queue_name: jobs },
        { type: "r2_bucket", name: "FILES", bucket_name: [...cloudflare.buckets][0] },
        { type: "workflow", name: "FLOW", workflow_name: "nexus-app-flow", class_name: "Flow" },
        { type: "ai", name: "AI" },
      ]),
    );

    expect(cloudflare.queues.get(jobs)).toMatchObject([
      { type: "worker", script_name: SERVICE, dead_letter_queue: failed, settings: { batch_size: 5 } },
    ]);
    expect(cloudflare.workflows.get("nexus-app-flow")).toEqual({
      class_name: "Flow",
      script_name: SERVICE,
      schedules: [{ cron: "0 * * * *" }],
    });
    expect(cloudflare.schedules.get(SERVICE)).toEqual([{ cron: "0 0 * * *" }]);
  });

  test("Durable Objectのクラスは、仮のWorkerのときに作成する", async () => {
    const exports = { Room: { type: "durable-object", storage: "sqlite" } };
    const binding = { type: "durable_object_namespace", name: "ROOM", class_name: "Room" };
    const { cloudflare } = await fakeInternet({ release: worker([binding], { exports }) });
    expect(await installService()).toMatchObject({ ok: true });
    const [placeholder, installed] = cloudflare.workers.get(SERVICE)?.versions ?? [];
    expect(placeholder?.upload).toMatchObject({ exports, bindings: expect.arrayContaining([binding]) });
    expect(atob(placeholder?.upload.modules[0].content_base64)).toContain("export class Room extends DurableObject");
    expect(installed?.upload).toMatchObject({
      exports,
      bindings: expect.arrayContaining([{ type: "inherit", name: "ROOM" }]),
    });
  });

  test("失敗したら、作成したリソースをすべて削除する", async () => {
    const { cloudflare } = await fakeInternet({
      release: worker(
        [
          { type: "kv_namespace", name: "KV" },
          { type: "d1", name: "DB" },
          { type: "queue", name: "JOBS" },
          { type: "r2_bucket", name: "FILES" },
          { type: "workflow", name: "FLOW", class_name: "Flow" },
        ],
        { queue_consumers: [{ binding: "JOBS" }], crons: ["0 0 * * *"] },
      ),
    });
    cloudflare.failAlways(`PUT /workers/scripts/${SERVICE}/schedules`);
    expect((await installService())?.error).toMatch(/schedules/);
    const { workers, namespaces, databases, queues, buckets, workflows } = cloudflare;
    expect(workers.has(SERVICE)).toBe(false);
    expect([namespaces, databases, queues, buckets, workflows].map((it) => it.size)).toEqual([0, 0, 0, 0, 0]);
  });

  test("権限がなければ、復旧の方法を知らせる", async () => {
    const { cloudflare, fetch } = await fakeInternet({ release: worker([{ type: "d1", name: "DB" }]) });
    const respond = fetch.getMockImplementation();
    fetch.mockImplementation(async (input, init) =>
      String(input).endsWith("/d1/database")
        ? Response.json({ success: false }, { status: 403 })
        : (respond?.(input, init) ?? new Response()),
    );
    expect((await installService())?.error).toMatch(/自動更新を復旧する/);
    expect(cloudflare.workers.has(SERVICE)).toBe(false);
  });

  test.each([
    ["対応していないbinding", worker([{ type: "hyperdrive", name: "PG" }]), /hyperdrive\(PG\)には対応していません/],
    ["存在しないQueueの受信", worker([], { queue_consumers: [{ binding: "JOBS" }] }), /JOBSというQueue/],
    ["クラスのないWorkflow", worker([{ type: "workflow", name: "FLOW" }]), /worker\.bindings/],
    [
      "exportsにないDurable Object",
      worker([{ type: "durable_object_namespace", name: "ROOM", class_name: "Room" }]),
      /Roomがexportsにありません/,
    ],
  ])("%sがある成果物は使わない", async (_name, release, message) => {
    const { cloudflare } = await fakeInternet({ release });
    expect((await installService())?.error).toMatch(message);
    expect(cloudflare.workers.has(SERVICE)).toBe(false);
  });
});

describe("サービスの更新", () => {
  test("増えたリソースだけを作成し、既存のものは引き継ぐ", async () => {
    const release = worker([
      { type: "kv_namespace", name: "KV" },
      { type: "d1", name: "DB" },
    ]);
    const { cloudflare } = await fakeInternet({ release });
    addService(cloudflare, [{ type: "kv_namespace", name: "KV", namespace_id: "existing" }]);
    expect(await updateService()).toMatchObject({ ok: true, version: "0.2.0" });
    expect(cloudflare.namespaces.size).toBe(0);
    expect(cloudflare.settings(SERVICE).KV).toBe("existing");
    expect(cloudflare.databases.size).toBe(1);
  });

  test("失敗したら、増やしたリソースだけを削除する", async () => {
    const { cloudflare } = await fakeInternet({
      release: worker([
        { type: "d1", name: "DB" },
        { type: "r2_bucket", name: "FILES" },
      ]),
      health: () => new Response(null, { status: 503 }),
    });
    cloudflare.databases.set("existing", []);
    addService(cloudflare, [{ type: "d1", name: "DB", database_id: "existing" }]);
    expect((await updateService())?.error).toMatch(/503.*前のバージョンに戻しました/);
    expect([...cloudflare.databases.keys()]).toEqual(["existing"]);
    expect(cloudflare.buckets.size).toBe(0);
  });

  test("Durable Objectが増える更新は行わない", async () => {
    const exports = { Room: { type: "durable-object", storage: "sqlite" } };
    const binding = { type: "durable_object_namespace", name: "ROOM", class_name: "Room" };
    const { cloudflare } = await fakeInternet({ release: worker([binding], { exports }) });
    addService(cloudflare);
    expect((await updateService())?.error).toMatch(/Durable Object\(ROOM\)が追加された/);
    expect(cloudflare.workers.get(SERVICE)?.versions).toHaveLength(1);
  });

  test("Queueの受信の設定は、重複させずに更新する", async () => {
    const { cloudflare } = await fakeInternet({
      release: worker([{ type: "queue", name: "JOBS" }], {
        queue_consumers: [{ binding: "JOBS", settings: { batch_size: 9 } }],
      }),
    });
    addService(cloudflare, [{ type: "queue", name: "JOBS", queue_name: "jobs" }]);
    cloudflare.queues.set("jobs", [{ consumer_id: "1", type: "worker", script_name: SERVICE }]);
    await updateService();
    expect(cloudflare.queues.get("jobs")).toMatchObject([{ consumer_id: "1", settings: { batch_size: 9 } }]);
  });
});

describe("D1のテーブルの更新", () => {
  const release = worker([{ type: "d1", name: "DB" }]);
  const files = (sql: Record<string, string>) =>
    packFiles({
      "worker/index.js": "export default {}",
      ...Object.fromEntries(Object.entries(sql).map(([name, content]) => [`migrations/DB/${name}`, content])),
    });
  const addDatabase = (cloudflare: Parameters<typeof addService>[0], queries: string[]) => {
    cloudflare.databases.set("db", queries);
    addService(cloudflare, [{ type: "d1", name: "DB", database_id: "db" }]);
  };

  test("適用していないSQLだけを、名前の順に切り替える前に適用する", async () => {
    const bundle = await files({ "0002_b.sql": "B;", "0003_c.sql": "C", "0001_a.sql": "A;" });
    const { cloudflare } = await fakeInternet({ release, bundle });
    addDatabase(cloudflare, ["INSERT INTO d1_migrations (name) VALUES ('0001_a.sql');"]);
    expect(await updateService()).toMatchObject({ ok: true });
    expect(cloudflare.databases.get("db")?.slice(2)).toEqual([
      "B;\nINSERT INTO d1_migrations (name) VALUES ('0002_b.sql');",
      "C\n;INSERT INTO d1_migrations (name) VALUES ('0003_c.sql');",
    ]);
    const writes = cloudflare.writes.join("\n");
    expect(writes.lastIndexOf("/query")).toBeLessThan(writes.indexOf(`POST /workers/scripts/${SERVICE}/deployments`));
  });

  test("失敗したら、切り替えない", async () => {
    const { cloudflare } = await fakeInternet({ release, bundle: await files({ "0001_a.sql": "A;" }) });
    addDatabase(cloudflare, []);
    cloudflare.failAlways("POST /d1/database/db/query");
    expect((await updateService())?.error).toMatch(/query に失敗/);
    expect(cloudflare.workers.get(SERVICE)?.deployments[0]).toEqual([{ version_id: "v1", percentage: 100 }]);
  });

  test("ファイル名が正しくなければ使わない", async () => {
    const { cloudflare } = await fakeInternet({ release, bundle: await files({ "a'b.sql": "A;" }) });
    addDatabase(cloudflare, []);
    expect((await updateService())?.error).toMatch(/SQLのファイル名が正しくありません/);
    expect(cloudflare.databases.get("db")).toEqual([]);
  });
});
