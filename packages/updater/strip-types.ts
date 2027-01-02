import { readFile } from "node:fs/promises";
import { type Plugin, transformWithOxc } from "vite";

const QUERY = "?stripped";

/**
 * 「?stripped」を付けてインポートしたTypeScriptのファイルを、型を取り除いたJavaScriptの文字列として読み込む。
 * そのままWorkerとしてデプロイするコードに使う
 */
export const stripTypes = (): Plugin => ({
  name: "strip-types",
  enforce: "pre",
  async load(id) {
    if (!id.endsWith(QUERY)) {
      return;
    }
    const path = id.slice(0, -QUERY.length);
    this.addWatchFile(path);
    const { code } = await transformWithOxc(await readFile(path, "utf8"), path, { sourcemap: false });
    return `export default ${JSON.stringify(code)};`;
  },
});
