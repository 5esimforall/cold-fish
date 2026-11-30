// @ts-check

import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { syncShared } from "./sync-shared.mjs";
import { files, readModules, root } from "./workspace.mjs";

await syncShared({ check: true });
const modules = await readModules();

for (const { directory, manifest } of modules) {
  /** @type {Map<string, Set<string>>} */
  const langKeySets = new Map();
  for (const langEntry of manifest.languages ?? []) {
    const raw = JSON.parse(await readFile(join(directory, langEntry.path), "utf8"));
    const keys = new Set(Object.keys(raw));
    for (const [key, value] of Object.entries(raw)) {
      if (typeof value !== "string" || !value.trim()) {
        throw new Error(`Empty i18n value for "${key}" in ${langEntry.path}`);
      }
    }
    langKeySets.set(langEntry.path, keys);
  }

  const [firstPath, firstKeys] = [...langKeySets.entries()][0] ?? [];
  if (firstPath && firstKeys) {
    for (const [otherPath, otherKeys] of langKeySets.entries()) {
      const missing = [...firstKeys].filter(k => !otherKeys.has(k));
      const extra = [...otherKeys].filter(k => !firstKeys.has(k));
      if (missing.length || extra.length) {
        throw new Error(
          `i18n key mismatch between ${firstPath} and ${otherPath}: missing=[${missing.join(", ")}], extra=[${extra.join(", ")}]`,
        );
      }
    }
  }
}

for (const directory of ["module", "tools", "tests"]) {
  for await (const path of files(join(root, directory))) {
    if (path.endsWith(".mjs")) {
      execFileSync(process.execPath, ["--check", path], { stdio: "inherit" });
    }
  }
}

console.log(`Checked manifests, i18n, and JavaScript for ${modules.map(m => m.manifest.id).join(", ")}`);
