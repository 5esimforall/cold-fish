import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (path) => readFileSync(new URL(`../module/${path}`, import.meta.url), "utf8");
const css = read("styles/cold-fish.css");

test("windows and dialogs consume the synced Bifrost theme", () => {
  assert.deepEqual(JSON.parse(read("module.json")).styles, ["styles/shared/theme.css", "styles/cold-fish.css"]);
  assert.match(read("styles/shared/theme.css"), /^\/\* Generated from bifrost\/src\/theme\.css\. /);
  assert.match(read("scripts/runtime/preview-app.mjs"), /classes: \["cold-fish-app", "cold-fish-preview", "bifrost-theme"\]/);
  assert.match(read("scripts/runtime/browser-app.mjs"), /classes: \["cold-fish-app", "cold-fish-browser", "bifrost-theme"\]/);
  for (const file of ["scripts/main.mjs", "scripts/runtime/browser-app.mjs"]) {
    assert.match(read(file), /DialogV2\.confirm\(\{[^}]*classes: \["cold-fish-dialog", "bifrost-theme"\]/, file);
  }
});

test("component colors come only from shared tokens", () => {
  const withoutComments = css.replace(/\/\*[\s\S]*?\*\//g, "");
  assert.doesNotMatch(withoutComments, /#[0-9a-f]{3,8}\b|rgba?\(|hsla?\(/i, "no literal colors");
  assert.doesNotMatch(withoutComments, /--bf-[\w-]+\s*:/, "tokens are defined only by the shared theme");
  assert.doesNotMatch(withoutComments, /--color-(?!scheme)/, "no direct Foundry palette variables");
  for (const status of ["success", "danger", "warning"]) {
    assert.ok(withoutComments.includes(`var(--bf-${status})`), status);
  }
});

test("controls expose keyboard focus and pressed state", () => {
  assert.match(css, /\.cold-fish-app :is\(button, a, input, select, textarea, summary\):focus-visible \{\s*outline: 2px solid var\(--bf-focus\);/);
  assert.match(css, /\.cf-tab-btn\[aria-pressed="true"\] \{[^}]*background: var\(--bf-selected\);/);
  assert.doesNotMatch(css, /\.cf-tab-btn[^{]*is-active/);
  assert.doesNotMatch(read("scripts/runtime/preview-app.mjs"), /cf-tab-btn[^\n]*is-active|classList\.toggle\("is-active"/);
  assert.doesNotMatch(read("scripts/runtime/browser-app.mjs"), /classList\.toggle\("is-active"/);
});

test("type scale stays on the shared steps", () => {
  const sizes = new Set([...css.matchAll(/font-size: ([^;]+);/g)].map((match) => match[1]));
  assert.deepEqual([...sizes].sort(), ["11px", "12px", "13px", "14px", "16px"]);
  assert.doesNotMatch(css, /opacity: 0\.(?:7|8)\d?;\s*\}/, "muted text uses the muted token, not opacity");
});
