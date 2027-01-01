// wrangler.jsoncのrulesにより、コードではなく文字列として読み込まれる
import loader from "../../updater/dist/loader.js";
import updater from "../../updater/dist/updater.js";
import { version } from "../../updater/package.json";
import { createWorker } from "./index.ts";

export default createWorker({ updater: updater as unknown as string, loader: loader as unknown as string, version });
