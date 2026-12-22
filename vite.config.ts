import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { bundledDataLicensesPlugin, LICENSE_FILE } from "./web/licenses/vite.ts";
import { policyDocumentsPlugin } from "./web/policies/vite.ts";

export default defineConfig(({ isSsrBuild }) => ({
  root: "web",
  plugins: [react(), policyDocumentsPlugin(), bundledDataLicensesPlugin()],
  build: {
    outDir: isSsrBuild ? "worker-dist" : "dist",
    ...(isSsrBuild ? { ssr: "src/public/worker.ts", rolldownOptions: { output: { entryFileNames: "worker.mjs" } } } : {}),
    emptyOutDir: true,
    copyPublicDir: !isSsrBuild,
    sourcemap: false,
    license: isSsrBuild ? false : { fileName: LICENSE_FILE },
    target: "es2022",
  },
  ssr: { target: "webworker", noExternal: true, resolve: { conditions: ["workerd", "module", "production"] } },
  // The dev server serves the API from the same origin, as the deployed Worker does. The
  // local API runs without a trusted-ingress secret, so the proxy adds no ingress headers.
  server: { host: "127.0.0.1", port: 5173, strictPort: true, proxy: { "/api/v1": { target: "http://127.0.0.1:8787" } } },
}));
