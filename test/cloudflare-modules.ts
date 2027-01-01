/** Node.jsでのテスト用に、Workersだけにあるモジュールの代わりを登録する */
import { registerHooks } from "node:module";

const MODULES: Record<string, string> = {
  "cloudflare:workers": `class Entrypoint { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }
    export { Entrypoint as WorkerEntrypoint, Entrypoint as WorkflowEntrypoint };`,
  "cloudflare:workflows": "export class NonRetryableError extends Error {}",
};

registerHooks({
  resolve: (specifier, context, next) => {
    const code = MODULES[specifier];
    return code ? { url: `data:text/javascript,${encodeURIComponent(code)}`, shortCircuit: true } : next(specifier, context);
  },
});
