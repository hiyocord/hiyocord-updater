import type { Source } from "../src/types.ts";

/** 利用者のCloudflareに入れる成果物の取得元と、署名を確かめる公開鍵 */
export const NEXUS_RELEASE: Source = {
  id: "hiyocord-nexus",
  base: "https://github.com/hiyocord/hiyocord-nexus/releases/download",
  channel: "hiyocord-nexus-stable",
  publicKey: "MCowBQYDK2VwAyEAcqrWI92Yaxiy4b2lpJeCZQVpFT0fcq4VmDn1l0wUZQs=",
};

/** updater loaderが配置するupdater。releaseワークフローは、署名鍵がこの公開鍵と対になっていなければ失敗する */
export const UPDATER_RELEASE: Source = {
  id: "hiyocord-updater",
  base: "https://github.com/hiyocord/hiyocord-updater/releases/download",
  channel: "hiyocord-updater-stable",
  publicKey: "",
};
