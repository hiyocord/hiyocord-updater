import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { RUNTIME } from "hiyocord-shared/provision";
import { defineConfig } from "vitest/config";
import { packFixture } from "../shared/test/fixture.ts";

export default defineConfig({
  test: { restoreMocks: true },
  plugins: [
    cloudflareTest({
      main: "./src/server/index.ts",
      miniflare: {
        compatibilityDate: RUNTIME.compatibilityDate,
        compatibilityFlags: [...RUNTIME.compatibilityFlags, "enable_request_signal"],
        bindings: { OAUTH_CLIENT_ID: "client", BUNDLE: packFixture() },
      },
    }),
  ],
});
