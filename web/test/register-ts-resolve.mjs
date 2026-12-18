import { existsSync } from "node:fs";
import { registerHooks } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, resolve } from "node:path";

registerHooks({
  resolve(specifier, context, nextResolve) {
    if ((specifier.startsWith("./") || specifier.startsWith("../")) && context.parentURL) {
      const parentDir = dirname(fileURLToPath(context.parentURL));
      const base = resolve(parentDir, specifier);
      if (!/\.(?:[cm]?js|tsx?|json)$/.test(specifier)) {
        for (const ext of [".ts", ".tsx", ".js", ".mjs"]) {
          const candidate = `${base}${ext}`;
          if (existsSync(candidate)) {
            return { url: pathToFileURL(candidate).href, shortCircuit: true };
          }
        }
      }
    }
    return nextResolve(specifier, context);
  },
});
