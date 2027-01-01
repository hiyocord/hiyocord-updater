import { isHostname } from "hiyocord-shared/hostname";
import { beforeEach, describe, expect, test } from "vitest";
import { clearKv, env, fakeInternet, installService, updater } from "./fake.ts";

const SERVICE = "nexus-app";
const DOMAIN = "app.example.com";

beforeEach(clearKv);

test.each([
  ["example.com", true],
  ["a-b.example.co.jp", true],
  ["xn--wgv71a119e.jp", true],
  ["example", false],
  ["https://example.com", false],
  ["example.com/path", false],
  ["*.example.com", false],
  ["-a.example.com", false],
  ["a..example.com", false],
  ["Example.com", false],
  [`${"a.".repeat(130)}com`, false],
  ["example.com\n", false],
  [undefined, false],
])("独自ドメインの形式を確認する: %j", (value, expected) => {
  expect(isHostname(value)).toBe(expected);
});

describe("サービスの追加", () => {
  test("nexusに接続した後に、独自ドメインを割り当てる", async () => {
    const { cloudflare } = await fakeInternet();
    expect(await installService({ domain: DOMAIN })).toMatchObject({ ok: true, name: SERVICE, domain: DOMAIN });
    expect([...cloudflare.domains]).toEqual([[DOMAIN, SERVICE]]);
    expect(cloudflare.writes.at(-1)).toBe("PUT /workers/domains");
  });

  test("指定しなければ、独自ドメインを変更しない", async () => {
    const { cloudflare } = await fakeInternet();
    const result = await installService();
    expect(result).not.toHaveProperty("domain");
    expect(result).not.toHaveProperty("warning");
    expect(cloudflare.writes).not.toContain("PUT /workers/domains");
  });

  test("ほかのWorkerが使っているドメインは奪わず、サービスの追加は取り消さない", async () => {
    const { cloudflare } = await fakeInternet();
    cloudflare.domains.set(DOMAIN, "other");
    const result = await installService({ domain: DOMAIN });
    expect(result).toMatchObject({ ok: true, name: SERVICE });
    expect(result).toHaveProperty(
      "warning",
      `独自ドメインを割り当てられませんでした: ${DOMAIN}は、ほかのWorkerかDNSレコードで使われています`,
    );
    expect(cloudflare.domains.get(DOMAIN)).toBe("other");
    expect(cloudflare.writes.filter((it) => it === "PUT /workers/domains")).toHaveLength(1);
    expect(cloudflare.workers.has(SERVICE)).toBe(true);
  });

  test("形式が正しくなければ、何も作成しない", async () => {
    const { cloudflare } = await fakeInternet();
    expect(await installService({ domain: "https://app.example.com" })).toMatchObject({
      ok: false,
      error: expect.stringContaining("独自ドメインが正しくありません"),
    });
    expect(cloudflare.writes).toEqual([]);
  });
});

describe("追加した後の変更", () => {
  const prepare = async () => {
    const { cloudflare } = await fakeInternet();
    cloudflare.addWorker(SERVICE, "0.1.0", [
      { type: "plain_text", name: "HIYOCORD_SOURCE", text: JSON.stringify(env.SOURCE) },
      { type: "plain_text", name: "HIYOCORD_PUBLIC_KEY", text: "key" },
    ]).tags = ["hiyocord-service:nexus"];
    cloudflare.domains.set("nexus.example.com", "nexus");
    return cloudflare;
  };

  test("独自ドメインを追加し、指定したものだけを解除する", async () => {
    const cloudflare = await prepare();
    expect(await updater.addDomain(SERVICE, DOMAIN)).toEqual({});
    expect(await updater.addDomain(SERVICE, "a.example.com")).toEqual({});
    expect(await updater.getDomains(SERVICE)).toEqual(["a.example.com", DOMAIN]);
    expect(await updater.removeDomain(SERVICE, DOMAIN)).toEqual({});
    expect([...cloudflare.domains.keys()]).toEqual(["nexus.example.com", "a.example.com"]);
  });

  test("nexusなど、ほかのWorkerの独自ドメインは割り当ても解除もしない", async () => {
    const cloudflare = await prepare();
    expect((await updater.addDomain(SERVICE, "nexus.example.com")).error).toContain("使われています");
    expect(await updater.removeDomain(SERVICE, "nexus.example.com")).toEqual({});
    expect([...cloudflare.domains]).toEqual([["nexus.example.com", "nexus"]]);
  });

  test("サービス以外のWorkerと、正しくない形式は受け付けない", async () => {
    const cloudflare = await prepare();
    const message = /サービスのWorkerではありません/;
    await expect(async () => await updater.getDomains("nexus")).rejects.toThrow(message);
    await expect(async () => await updater.addDomain("nexus", DOMAIN)).rejects.toThrow(message);
    await expect(async () => await updater.removeDomain("nexus", "nexus.example.com")).rejects.toThrow(message);
    expect((await updater.addDomain(SERVICE, "*.example.com")).error).toContain("正しくありません");
    expect(cloudflare.writes).toEqual([]);
  });
});
