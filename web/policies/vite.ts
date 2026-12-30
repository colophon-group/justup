// Emit public, no-JavaScript notices with their stylesheet, wordmark and icon from the same source served during development.
import { readFileSync } from "node:fs";
import type { Plugin } from "vite";
import { policyDocuments } from "./render.ts";

const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");
/** The notices load one stylesheet: the display face shared with the app, then their own rules. */
export function policyStylesheet(): string {
  return read("../src/styles/display-face.css") + read("./policies.css");
}
/** Every public file of the notices by path, with the content type it is served with. The app's own wordmark and icon get a fixed path here, because the notices are written without the bundler's file names. */
function policyFiles(): ReadonlyMap<string, { source: string; type: string }> {
  return new Map<string, { source: string; type: string }>([
    ...[...policyDocuments()].map(([path, source]) => [path, { source, type: "text/html; charset=utf-8" }] as const),
    ["/policies.css", { source: policyStylesheet(), type: "text/css; charset=utf-8" }] as const,
    ...["justup-wordmark.svg", "justup-icon.svg"].map(name => [`/${name}`, { source: read(`../src/app/${name}`), type: "image/svg+xml" }] as const),
  ]);
}
export function policyDocumentsPlugin(): Plugin {
  let publicBuild = true;
  return {
    name: "justup-policy-documents",
    configResolved(config) { publicBuild = !config.build.ssr; },
    configureServer(server) {
      const files = policyFiles();
      server.middlewares.use((request, response, next) => {
        const path = request.url?.split("?")[0];
        const file = path && files.get(path);
        if (!file || (request.method !== "GET" && request.method !== "HEAD")) return next();
        response.statusCode = 200;
        response.setHeader("Content-Type", file.type);
        response.setHeader("Cache-Control", "no-cache");
        response.end(request.method === "HEAD" ? undefined : file.source);
      });
    },
    generateBundle() {
      // Server bundles are private; notices belong only to the public client artifact.
      if (!publicBuild) return;
      for (const [path, { source }] of policyFiles()) this.emitFile({ type: "asset", fileName: path.slice(1), source });
    },
  };
}
