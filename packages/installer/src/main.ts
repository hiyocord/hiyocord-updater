// updaterとupdater loaderは実行せず、利用者のCloudflareに置くコードとして読み込む
import loader from "../../loader/.cloudflare/output/v1/workers/default/bundle/index.js?raw";
import updater from "../../updater/.cloudflare/output/v1/workers/default/bundle/index.js?raw";
import { version } from "../../updater/package.json";
import { createApp } from "./index.ts";

export default createApp({ updater, loader, version });
