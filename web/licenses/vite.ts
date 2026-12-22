// Licence notices of everything the client build contains, served as /licenses.txt.
import { readFileSync } from "node:fs";
import { appendFile } from "node:fs/promises";
import { join } from "node:path";
import type { Plugin } from "vite";

/** The client build's licence file: Vite writes the bundled npm packages, the plugin adds bundled-data.txt. */
export const LICENSE_FILE = "licenses.txt";
export function bundledDataLicensesPlugin(): Plugin {
  let publicDirectory: string | undefined;
  return {
    name: "justup-bundled-data-licenses",
    apply: "build",
    configResolved(config) { publicDirectory = config.build.ssr ? undefined : join(config.root, config.build.outDir); },
    async writeBundle() {
      // Runs after Vite has written its list, whatever the plugin order.
      if (publicDirectory) await appendFile(join(publicDirectory, LICENSE_FILE), readFileSync(new URL("./bundled-data.txt", import.meta.url)));
    },
  };
}
