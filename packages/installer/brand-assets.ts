import type { Plugin } from "vite";

const COMMIT = "294918f26597da6592a7c3e19a2ed406baa66180";
const LOGO_URL = `https://raw.githubusercontent.com/hiyocord/brand-assets/${COMMIT}/logos/hiyocord-logo-1.png`;

/** ビルドのときにhiyocord/brand-assetsからロゴを取得し、/logo.pngとして使えるようにする */
export function brandAssets(): Plugin {
  return {
    name: "brand-assets",
    applyToEnvironment: (environment) => environment.name === "client",
    async generateBundle() {
      this.emitFile({ type: "asset", fileName: "logo.png", source: await downloadLogo() });
    },
    configureServer(server) {
      server.middlewares.use("/logo.png", async (_request, response) => {
        response.setHeader("Content-Type", "image/png");
        response.end(await downloadLogo());
      });
    },
  };
}

async function downloadLogo() {
  const response = await fetch(LOGO_URL);
  if (!response.ok) {
    throw new Error(`ロゴを取得できません (${response.status})`);
  }
  return new Uint8Array(await response.arrayBuffer());
}
