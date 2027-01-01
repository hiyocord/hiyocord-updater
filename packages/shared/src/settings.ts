/** updaterとupdater loaderに渡す設定 */
import type { PublicTarget, Source, Target } from "./types.ts";

const NEXUS: Source = { id: "hiyocord-nexus", repository: "hiyocord/hiyocord-nexus" };
export const UPDATER: Source = { id: "hiyocord-updater", repository: "hiyocord/hiyocord-updater" };

export const updaterName = (nexusName: string) => `${nexusName}-updater`;
export const loaderName = (nexusName: string) => `${nexusName}-updater-loader`;

/** updaterとupdater loaderのWorkerに付けるタグ */
export const updaterTag = (nexusName: string) => `hiyocord-updater:${nexusName}`;

/** サービスのWorkerに付けるタグ */
export const serviceTag = (nexusName: string) => `hiyocord-service:${nexusName}`;

export function updaterSettings(accountId: string, nexus: { name: string; url: string }) {
  const target: PublicTarget = { ...NEXUS, name: nexus.name, url: nexus.url };
  return { ACCOUNT_ID: accountId, SELF: updaterName(nexus.name), NEXUS: JSON.stringify(target) };
}

export function loaderSettings(accountId: string, nexusName: string) {
  const target: Target = { ...UPDATER, name: updaterName(nexusName) };
  return { ACCOUNT_ID: accountId, UPDATER: JSON.stringify(target) };
}

/** 手動デプロイに使う値を、環境変数から読み取る。配布用のビルド(mode: release)では仮の値にする */
export function readDeployEnv(mode: string | undefined) {
  const read = (name: string) => {
    const value = mode === "release" ? "release" : process.env[name];
    if (!value) {
      throw new Error(`環境変数 ${name} を設定してください`);
    }
    return value;
  };
  return {
    accountId: read("CLOUDFLARE_ACCOUNT_ID"),
    kvId: read("NEXUS_KV_ID"),
    nexus: { name: read("NEXUS_NAME"), url: read("NEXUS_URL") },
  };
}
