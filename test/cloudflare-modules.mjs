/** Node.jsでのテスト用に、Workersだけにあるモジュールの代わりを登録する */
import { registerHooks } from "node:module";

const MODULES = {
  "cloudflare:workers": `class Entrypoint { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }
    export { Entrypoint as WorkerEntrypoint, Entrypoint as WorkflowEntrypoint };`,
  "cloudflare:workflows": "export class NonRetryableError extends Error {}",
};

registerHooks({
  resolve: (specifier, context, next) =>
    specifier in MODULES ? { url: `data:text/javascript,${encodeURIComponent(MODULES[specifier])}`, shortCircuit: true } : next(specifier, context),
});
