/** updaterとupdater loaderに渡す設定。手動のデプロイと、installerで共有する */
import type { PublicTarget, Source, Target } from "./types.ts";

const NEXUS: Source = { id: "hiyocord-nexus", repository: "hiyocord/hiyocord-nexus" };
const UPDATER: Source = { id: "hiyocord-updater", repository: "hiyocord/hiyocord-updater" };

export const updaterName = (nexus: string) => `${nexus}-updater`;
export const loaderName = (nexus: string) => `${nexus}-updater-loader`;

export const updaterSettings = (accountId: string, nexus: { name: string; url: string }) => ({
  ACCOUNT_ID: accountId,
  SELF: updaterName(nexus.name),
  CAN_INSTALL: "1",
  TARGETS: JSON.stringify([{ name: nexus.name, url: nexus.url, ...NEXUS }] satisfies PublicTarget[]),
});

export const loaderSettings = (accountId: string, nexus: string) => ({
  ACCOUNT_ID: accountId,
  TARGET: JSON.stringify({ name: updaterName(nexus), ...UPDATER } satisfies Target),
});

/** 手動でデプロイするときの値。配布用のビルドでは使わないので、仮の値にする */
export function readEnv(mode: string | undefined) {
  const read = (name: string) => {
    const value = mode === "release" ? "release" : process.env[name];
    if (!value) throw new Error(`環境変数 ${name} を設定してください`);
    return value;
  };
  return { accountId: read("CLOUDFLARE_ACCOUNT_ID"), kv: read("NEXUS_KV_ID"), nexus: { name: read("NEXUS_NAME"), url: read("NEXUS_URL") } };
}
