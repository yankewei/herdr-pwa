import { bindings, defineConfig, exports } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

export default defineConfig({
  worker: {
    name: "herdr-pwa",
    entrypoint,
    compatibilityDate: "2026-12-01",
    workersDev: true,
    domains: ["herdr-pwa.yankewei.site"],
    assets: {
      notFoundHandling: "single-page-application",
      runWorkerFirst: ["/api/*", "/relay/*", "/install.sh"],
    },
    env: {
      ASSETS: bindings.assets(),
      BRIDGE_RELAY: bindings.durableObject({ worker: "herdr-pwa", exportName: "BridgeRelay" }),
      PAIR_INDEX: bindings.durableObject({ worker: "herdr-pwa", exportName: "PairIndex" }),
      GITHUB_REPO: bindings.text("yankewei/herdr-pwa"),
    },
    exports: {
      BridgeRelay: exports.durableObject({ storage: "sqlite" }),
      PairIndex: exports.durableObject({ storage: "sqlite" }),
    },
    observability: {
      enabled: true,
    },
  },
});
