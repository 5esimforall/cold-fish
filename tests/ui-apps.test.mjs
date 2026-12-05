import test from "node:test";
import assert from "node:assert/strict";

import { createColdVaultBrowserAppClass } from "../module/scripts/runtime/browser-app.mjs";
import { createColdPreviewAppClass, resolveColdTargetUuid } from "../module/scripts/runtime/preview-app.mjs";

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/**
 * Lightweight mock HTML parser + DOM element tree supporting nested tags, attributes,
 * innerHTML get/set, querySelector/querySelectorAll, and event dispatch for UI unit tests.
 */
function createMockDomEnv() {
  class MockElement {
    constructor(tagName) {
      this.tagName = String(tagName).toUpperCase();
      this.children = [];
      this.parentNode = null;
      this._attrs = new Map();
      this._classes = new Set();
      this._listeners = new Map();
      this._textContent = "";
      this.style = {};
      this.hidden = false;
      this.disabled = false;
      this.type = "";
      this.value = "";
      this.title = "";
      this.placeholder = "";
      this.src = "";
      this.alt = "";
      this.loading = "";
      this.focused = false;
      const self = this;
      this.classList = {
        add(...names) {
          for (const n of names) self._classes.add(n);
        },
        remove(...names) {
          for (const n of names) self._classes.delete(n);
        },
        toggle(name, force) {
          const next = force === undefined ? !self._classes.has(name) : Boolean(force);
          if (next) self._classes.add(name);
          else self._classes.delete(name);
          return next;
        },
        contains(name) {
          return self._classes.has(name);
        },
      };
    }

    get className() {
      return [...this._classes].join(" ");
    }

    set className(val) {
      this._classes.clear();
      for (const cls of String(val ?? "").split(/\s+/).filter(Boolean)) {
        this._classes.add(cls);
      }
    }

    get firstElementChild() {
      return this.children[0] ?? null;
    }

    get attributes() {
      return [...this._attrs.entries()].map(([name, value]) => ({ name, value }));
    }

    get textContent() {
      if (this.children.length === 0) return this._textContent;
      return this._textContent + this.children.map(c => c.textContent).join("");
    }

    set textContent(val) {
      this.children.length = 0;
      this._textContent = String(val ?? "");
    }

    get innerHTML() {
      if (this.children.length === 0) return this._textContent;
      return this._textContent + this.children.map(c => c.outerHTML).join("");
    }

    set innerHTML(html) {
      const parsed = parseHtmlFragment(String(html ?? ""));
      this.children.length = 0;
      this._textContent = parsed.text;
      for (const child of parsed.children) {
        child.parentNode = this;
        this.children.push(child);
      }
    }

    get outerHTML() {
      const tag = this.tagName.toLowerCase();
      const attrs = [];
      if (this._classes.size > 0 && !this._attrs.has("class")) {
        attrs.push(`class="${[...this._classes].join(" ")}"`);
      }
      for (const [k, v] of this._attrs.entries()) {
        attrs.push(`${k}="${String(v).replace(/"/g, "&quot;")}"`);
      }
      const attrStr = attrs.length ? ` ${attrs.join(" ")}` : "";
      const voidTags = new Set(["img", "br", "hr", "input", "meta", "base", "link", "embed"]);
      if (voidTags.has(tag)) {
        return `<${tag}${attrStr}>`;
      }
      return `<${tag}${attrStr}>${this.innerHTML}</${tag}>`;
    }

    setAttribute(name, value) {
      const key = String(name);
      const val = String(value);
      this._attrs.set(key, val);
      if (key === "class") this.className = val;
      if (key === "src") this.src = val;
    }

    getAttribute(name) {
      const key = String(name);
      if (key === "class" && !this._attrs.has("class") && this._classes.size > 0) {
        return this.className;
      }
      return this._attrs.has(key) ? this._attrs.get(key) : null;
    }

    removeAttribute(name) {
      const key = String(name);
      this._attrs.delete(key);
      if (key === "src") this.src = "";
    }

    append(...nodes) {
      for (const n of nodes) {
        if (typeof n === "string") {
          this._textContent += n;
        } else if (n) {
          if (n.parentNode) n.remove();
          n.parentNode = this;
          this.children.push(n);
        }
      }
    }

    replaceChildren(...nodes) {
      for (const old of this.children) old.parentNode = null;
      this.children.length = 0;
      this._textContent = "";
      this.append(...nodes);
    }

    remove() {
      if (!this.parentNode) return;
      const idx = this.parentNode.children.indexOf(this);
      if (idx >= 0) this.parentNode.children.splice(idx, 1);
      this.parentNode = null;
    }

    addEventListener(type, handler) {
      const list = this._listeners.get(type) ?? [];
      list.push(handler);
      this._listeners.set(type, list);
    }

    async trigger(type, eventOverrides = {}) {
      const list = this._listeners.get(type) ?? [];
      const evt = {
        preventDefault() {},
        stopPropagation() {},
        ...eventOverrides,
      };
      for (const handler of list) {
        await handler(evt);
      }
    }

    focus() {
      this.focused = true;
    }

    matchesSimpleSelector(sel) {
      const s = sel.trim();
      if (!s) return false;
      if (s === "*") return true;
      let rest = s;
      const tagMatch = rest.match(/^[a-zA-Z0-9_-]+/);
      if (tagMatch) {
        if (this.tagName.toLowerCase() !== tagMatch[0].toLowerCase()) return false;
        rest = rest.slice(tagMatch[0].length);
      }
      while (rest.length > 0) {
        if (rest.startsWith(".")) {
          const clsMatch = rest.match(/^\.([a-zA-Z0-9_-]+)/);
          if (!clsMatch) return false;
          if (!this._classes.has(clsMatch[1])) return false;
          rest = rest.slice(clsMatch[0].length);
        } else if (rest.startsWith("[")) {
          const attrMatch = rest.match(/^\[([a-zA-Z0-9_:-]+)(?:=["']?([^"'\]]+)["']?)?\]/);
          if (!attrMatch) return false;
          const actual = this.getAttribute(attrMatch[1]);
          if (actual === null) return false;
          if (attrMatch[2] !== undefined && actual !== attrMatch[2]) return false;
          rest = rest.slice(attrMatch[0].length);
        } else {
          return false;
        }
      }
      return true;
    }

    querySelectorAll(selector) {
      const parts = selector.split(",").map(s => s.trim()).filter(Boolean);
      const out = [];
      const walk = node => {
        for (const child of node.children) {
          if (parts.some(p => child.matchesSimpleSelector(p))) {
            out.push(child);
          }
          walk(child);
        }
      };
      walk(this);
      return out;
    }

    querySelector(selector) {
      return this.querySelectorAll(selector)[0] ?? null;
    }
  }

  function parseHtmlFragment(html) {
    const root = { text: "", children: [] };
    const stack = [root];
    const voidTags = new Set(["img", "br", "hr", "input", "meta", "base", "link", "embed"]);
    let i = 0;

    while (i < html.length) {
      const lt = html.indexOf("<", i);
      const top = stack[stack.length - 1];
      if (lt < 0) {
        const tail = html.slice(i);
        if (top === root) root.text += tail;
        else top._textContent += tail;
        break;
      }
      if (lt > i) {
        const text = html.slice(i, lt);
        if (top === root) root.text += text;
        else top._textContent += text;
      }
      const gt = html.indexOf(">", lt + 1);
      if (gt < 0) break;
      const inner = html.slice(lt + 1, gt).trim();
      i = gt + 1;
      if (!inner || inner.startsWith("!")) continue;
      if (inner.startsWith("/")) {
        const closeTag = inner.slice(1).trim().toLowerCase();
        for (let idx = stack.length - 1; idx >= 1; idx -= 1) {
          if (stack[idx].tagName.toLowerCase() === closeTag) {
            stack.length = idx;
            break;
          }
        }
        continue;
      }
      const selfClosing = inner.endsWith("/");
      const cleanInner = selfClosing ? inner.slice(0, -1).trim() : inner;
      const tagMatch = cleanInner.match(/^([a-zA-Z][a-zA-Z0-9:-]*)/);
      if (!tagMatch) continue;
      const tagName = tagMatch[1].toLowerCase();
      const elem = new MockElement(tagName);
      const attrPart = cleanInner.slice(tagMatch[0].length);
      const attrRe = /([a-zA-Z_:@][a-zA-Z0-9_.:-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g;
      for (const m of attrPart.matchAll(attrRe)) {
        elem.setAttribute(m[1], m[2] ?? m[3] ?? m[4] ?? "");
      }
      if (top === root) {
        root.children.push(elem);
      } else {
        top.append(elem);
      }
      if (!selfClosing && !voidTags.has(tagName)) {
        stack.push(elem);
      }
    }
    return root;
  }

  class FakeApplicationV2 {
    constructor(options = {}) {
      this.options = options;
      this.rendered = false;
      this.element = new MockElement("div");
      this.renderCount = 0;
    }
    async render() {
      this.rendered = true;
      this.renderCount += 1;
      const html = await this._renderHTML?.();
      if (html && this.element) {
        this._replaceHTML?.(html, this.element);
      }
      this._onRender?.({}, { isFirstRender: this.renderCount === 1 });
      return this;
    }
    async close() {
      this.rendered = false;
      await this._onClose?.({});
      return this;
    }
    async _renderHTML() {
      return new MockElement("div");
    }
    _replaceHTML() {}
    _onRender() {}
    _onClose() {}
  }

  class FakeDOMParser {
    parseFromString(html) {
      const body = new MockElement("body");
      body.innerHTML = html;
      return { body };
    }
  }

  return { MockElement, FakeApplicationV2, FakeDOMParser };
}

function makeJournalModel(uuid = "Compendium.m1.journals.JournalEntry.j1") {
  return {
    uuid,
    collection: "m1.journals",
    moduleId: "m1",
    packLabel: "Journals",
    documentType: "JournalEntry",
    snapshotId: "snap-1",
    name: "Frost Journal",
    originalName: null,
    subtype: null,
    img: null,
    heroImg: null,
    sourceLabel: null,
    badges: [],
    deps: [],
    kind: "JournalEntry",
    journal: {
      pageCount: 3,
      pages: [
        { id: "p1", name: "Page 1", type: "text", level: 1, sort: 1, textHtml: "<p>First page</p>", imageSrc: null, caption: null, src: null },
        { id: "p2", name: "Page 2", type: "text", level: 1, sort: 2, textHtml: "<p>Second page</p>", imageSrc: null, caption: null, src: null },
        { id: "p3", name: "Page 3", type: "text", level: 1, sort: 3, textHtml: "<p>Third page</p>", imageSrc: null, caption: null, src: null },
      ],
    },
  };
}

function makeItemModel(uuid, name) {
  return {
    uuid,
    collection: "m1.items",
    moduleId: "m1",
    packLabel: "Items",
    documentType: "Item",
    snapshotId: "snap-1",
    name,
    originalName: null,
    subtype: "weapon",
    img: null,
    heroImg: null,
    sourceLabel: null,
    badges: [],
    deps: [],
    kind: "Item",
    item: {
      itemType: "weapon",
      identifier: null,
      rarity: null,
      price: null,
      weight: null,
      attunement: null,
      spellLevel: null,
      spellSchool: null,
      activation: null,
      range: null,
      duration: null,
      properties: [],
      descriptionHtml: `<p>${name}</p>`,
      activities: [],
      effects: [],
      advancementCount: 0,
    },
  };
}

const DEFAULT_CACHE_STATS = {
  entries: 0,
  bytes: 0,
  maxEntries: 8,
  maxBytes: 100_000,
  idleTtlMs: 600_000,
  hits: 0,
  misses: 0,
  evictions: 0,
  expired: 0,
  rejectedOversize: 0,
};

test("ColdPreviewApp guards journal page switches, close mid-showUuid, mid-thaw entry switch, and permissions", async () => {
  const { FakeApplicationV2, FakeDOMParser } = createMockDomEnv();
  const prevDoc = globalThis.document;
  const prevFoundry = globalThis.foundry;
  const prevDOMParser = globalThis.DOMParser;

  const page2Gate = createDeferred();
  const cleanHtmlCalls = [];
  let enrichCalls = 0;

  globalThis.document = {
    createElement: tag => new (new FakeApplicationV2().element.constructor)(tag),
  };
  globalThis.DOMParser = FakeDOMParser;
  globalThis.foundry = {
    applications: {
      api: { ApplicationV2: FakeApplicationV2 },
      ux: {
        TextEditor: {
          implementation: {
            async enrichHTML(content) {
              enrichCalls += 1;
              if (content.includes("Second page")) {
                await page2Gate.promise;
              }
              return `${content}<script>postEnrich()</script><img src="data:image/svg+xml,<svg onload=1>">`;
            },
          },
        },
      },
    },
    utils: {
      cleanHTML(html) {
        cleanHtmlCalls.push(html);
        return html;
      },
    },
  };

  try {
    // 1. Rapid journal page switching (no stacked bodies) + cleanHTML pre & post enrichHTML
    const PreviewApp = createColdPreviewAppClass({
      async loadPreview(uuid) {
        if (uuid.includes("JournalEntry")) {
          return {
            model: makeJournalModel(uuid),
            read: { fromCache: false, shardBytes: 120, cached: true },
          };
        }
        return {
          model: makeItemModel(uuid, uuid.endsWith("A") ? "Sword A" : "Shield B"),
          read: { fromCache: false, shardBytes: 100, cached: true },
        };
      },
      lookupCatalogEntry: async () => null,
      getCacheStats: () => DEFAULT_CACHE_STATS,
      canThawDocumentType: () => true,
      notify() {},
    });

    const app = new PreviewApp();
    await app.showUuid("Compendium.m1.journals.JournalEntry.j1");
    assert.equal(cleanHtmlCalls.length, 2); // pre + post enrichHTML on initial page 1
    assert.equal(enrichCalls, 1);

    const tabBtns = app.element.querySelectorAll(".cf-tab-btn");
    assert.equal(tabBtns.length, 3);
    assert.deepEqual(tabBtns.map(b => b.getAttribute("aria-pressed")), ["true", "false", "false"]);
    const bodyHost = app.element.querySelector(".cf-journal-page");

    // Click Page 2 (slow), then immediately click Page 3 (fast), then resolve Page 2
    void tabBtns[1].trigger("click");
    await tabBtns[2].trigger("click");
    page2Gate.resolve();
    await new Promise(resolve => setTimeout(resolve, 15));

    const titles = bodyHost.querySelectorAll(".cf-panel-title").map(n => n.textContent);
    const richBlocks = bodyHost.querySelectorAll(".cf-rich-html");
    assert.deepEqual(titles, ["Page 3"]);
    assert.deepEqual(tabBtns.map(b => b.getAttribute("aria-pressed")), ["false", "false", "true"]);
    assert.equal(richBlocks.length, 1);
    assert.ok(richBlocks[0].innerHTML.includes("Third page"));
    assert.ok(!richBlocks[0].innerHTML.includes("Second page"));
    assert.ok(!richBlocks[0].innerHTML.includes("<script"));
    assert.ok(!richBlocks[0].innerHTML.includes("data:image/svg+xml"));

    // 2. Close while showUuid is loading prevents zombie reopen
    const slowLoadGate = createDeferred();
    const SlowPreviewApp = createColdPreviewAppClass({
      async loadPreview() {
        await slowLoadGate.promise;
        return {
          model: makeItemModel("Compendium.m1.items.Item.itZ", "Zombie Item"),
          read: { fromCache: false, shardBytes: 50, cached: true },
        };
      },
      lookupCatalogEntry: async () => null,
      getCacheStats: () => DEFAULT_CACHE_STATS,
      notify() {},
    });
    const zombieApp = new SlowPreviewApp();
    const pendingShow = zombieApp.showUuid("Compendium.m1.items.Item.itZ");
    await zombieApp.close();
    slowLoadGate.resolve();
    await pendingShow;
    assert.equal(zombieApp.rendered, false);
    assert.equal(zombieApp.renderCount, 0);

    // 3. Mid-thaw entry switch does not leak notice onto new entry
    const thawGate = createDeferred();
    const SwitchThawApp = createColdPreviewAppClass({
      async loadPreview(uuid) {
        return {
          model: makeItemModel(uuid, uuid.endsWith("A") ? "Entry A" : "Entry B"),
          read: { fromCache: false, shardBytes: 50, cached: true },
        };
      },
      lookupCatalogEntry: async () => null,
      getCacheStats: () => DEFAULT_CACHE_STATS,
      async onThaw() {
        await thawGate.promise;
        return {
          snapshotId: "snap-1",
          rootSourceUuid: "Compendium.m1.items.Item.A",
          rootWorldUuid: "Item.wA",
          rootDocument: {},
          documents: [],
          createdCount: 1,
          reusedCount: 0,
          cyclePatchedCount: 0,
          externalUuids: [],
          missing: [],
          warnings: [],
        };
      },
      notify() {},
    });
    const thawApp = new SwitchThawApp();
    await thawApp.showUuid("Compendium.m1.items.Item.A");
    const thawBtnA = thawApp.element.querySelector("[data-action='thaw']");
    const thawingPromise = thawBtnA.trigger("click");
    await new Promise(resolve => setTimeout(resolve, 10));
    await thawApp.showUuid("Compendium.m1.items.Item.B");
    thawGate.resolve();
    await thawingPromise;
    assert.equal(thawApp._notice, null);
    assert.equal(thawApp.element.querySelectorAll(".cf-banner-success").length, 0);

    // 4. canThawDocumentType: () => false disables thaw button & sets permission tooltip
    let deniedThawCalled = false;
    const DeniedPreviewApp = createColdPreviewAppClass({
      async loadPreview(uuid) {
        return {
          model: makeItemModel(uuid, "Restricted Item"),
          read: { fromCache: false, shardBytes: 50, cached: true },
        };
      },
      lookupCatalogEntry: async () => null,
      getCacheStats: () => DEFAULT_CACHE_STATS,
      async onThaw() {
        deniedThawCalled = true;
        throw new Error("should not run");
      },
      canThawDocumentType: () => false,
      notify() {},
    });
    const deniedApp = new DeniedPreviewApp();
    await deniedApp.showUuid("Compendium.m1.items.Item.R");
    const deniedBtn = deniedApp.element.querySelector("[data-action='thaw']");
    assert.equal(deniedBtn.disabled, true);
    assert.equal(deniedBtn.title, "COLDFISH.Thaw.Error.PermissionDenied");
    await deniedBtn.trigger("click");
    assert.equal(deniedThawCalled, false);
  } finally {
    globalThis.document = prevDoc;
    globalThis.foundry = prevFoundry;
    globalThis.DOMParser = prevDOMParser;
  }
});

test("ColdVaultBrowserApp guards snapshot switch reload, busy thaw sibling disabling, TTL i18n, and _onClose disposal", async () => {
  const { FakeApplicationV2 } = createMockDomEnv();
  const prevDoc = globalThis.document;
  const prevFoundry = globalThis.foundry;
  const prevHooks = globalThis.Hooks;

  const hooks = new Map();
  globalThis.document = {
    createElement: tag => new (new FakeApplicationV2().element.constructor)(tag),
  };
  globalThis.foundry = {
    applications: { api: { ApplicationV2: FakeApplicationV2 } },
  };
  globalThis.Hooks = {
    on(name, fn) {
      const list = hooks.get(name) ?? [];
      list.push(fn);
      hooks.set(name, list);
      return { name, fn };
    },
    off(name, token) {
      const list = hooks.get(name) ?? [];
      hooks.set(name, list.filter(f => f !== token.fn));
    },
    callAll(name, ...args) {
      for (const fn of hooks.get(name) ?? []) fn(...args);
      return true;
    },
  };

  try {
    let activeSnap = "snap-1";
    let manifestCalls = 0;
    let failOnSnap2 = false;
    const notifications = [];
    const thawGate = createDeferred();
    const searchGate = createDeferred();
    let gateSearch = false;

    const entries = [
      {
        uuid: "Compendium.m1.items.Item.it1",
        collection: "m1.items",
        moduleId: "m1",
        packName: "items",
        documentType: "Item",
        id: "it1",
        name: "Frost Blade",
        originalName: null,
        img: null,
        shardPath: "shards/m1.items/00.json",
        deps: [],
      },
      {
        uuid: "Compendium.m1.items.Item.it2",
        collection: "m1.items",
        moduleId: "m1",
        packName: "items",
        documentType: "Item",
        id: "it2",
        name: "Ice Shield",
        originalName: null,
        img: null,
        shardPath: "shards/m1.items/00.json",
        deps: [],
      },
    ];

    const BrowserApp = createColdVaultBrowserAppClass({
      resolveActiveSnapshot: async () => ({ storePath: "cold-fish", snapshotId: activeSnap }),
      getSettings: () => ({
        vaultStorePath: "cold-fish",
        activeSnapshotId: activeSnap,
        cacheBudgetMb: 24,
        cacheIdleMinutes: 15,
        allowPlayerBrowse: true,
      }),
      listSnapshots: async () => ({
        ok: true,
        storePath: "cold-fish",
        registry: {
          schemaVersion: 1,
          activeSnapshotId: "snap-1",
          updatedAt: "2026-11-29T06:00:00.000Z",
          snapshots: [
            { snapshotId: "snap-1", builtAt: "2026-11-29T06:00:00.000Z", contentHash: "a".repeat(64), moduleCount: 1, packCount: 1, totalEntries: 2, translatedEntries: 0, shardCount: 1, tiers: ["tier1"] },
            { snapshotId: "snap-2", builtAt: "2026-11-29T07:00:00.000Z", contentHash: "b".repeat(64), moduleCount: 1, packCount: 1, totalEntries: 2, translatedEntries: 0, shardCount: 1, tiers: ["tier1"] },
          ],
        },
      }),
      activateSnapshot: async targetId => {
        activeSnap = targetId ?? "snap-1";
        globalThis.Hooks.callAll("coldFishSnapshotChanged", { snapshotId: activeSnap });
        return { snapshotId: activeSnap };
      },
      getManifest: async snapId => {
        manifestCalls += 1;
        if (failOnSnap2 && snapId === "snap-2") {
          throw new Error("Manifest load boom");
        }
        return {
          schemaVersion: 1,
          snapshotId: snapId,
          contentHash: "a".repeat(64),
          builtAt: "2026-11-29T06:00:00.000Z",
          createdAt: "2026-11-29T06:00:00.000Z",
          tiers: ["tier1"],
          includedModules: ["m1"],
          packs: [{ moduleId: "m1", packName: "items", collection: "m1.items", documentType: "Item", label: "Items", entryCount: 2, shardFiles: ["shards/m1.items/00.json"], sourceBytes: 100 }],
          totalEntries: 2,
          translatedEntries: 0,
          shardCount: 1,
          indexPath: "index/catalog.json",
          depsPath: "index/deps.json",
          auditPath: "index/audit.json",
          sourceDigests: {},
        };
      },
      getCatalogFacets: async () => ({
        modules: ["m1"],
        collections: ["m1.items"],
        documentTypes: ["Item"],
      }),
      searchCatalog: async () => {
        if (gateSearch) {
          await searchGate.promise;
        }
        return { total: entries.length, entries };
      },
      openPreview: async () => {},
      thawEntry: async uuid => {
        await thawGate.promise;
        return {
          snapshotId: activeSnap,
          rootSourceUuid: uuid,
          rootWorldUuid: "Item.w1",
          rootDocument: {},
          documents: [],
          createdCount: 1,
          reusedCount: 0,
          cyclePatchedCount: 0,
          externalUuids: [],
          missing: [],
          warnings: [],
        };
      },
      findExistingWorldDocument: () => null,
      collectThawedSourceUuids: () => new Set(),
      canThawDocumentType: () => true,
      getCacheStats: () => ({ ...DEFAULT_CACHE_STATS, expired: 3 }),
      pruneCache: () => 0,
      clearShardCache: () => {},
      getUser: () => ({ id: "gm", isGM: true }),
      localize: key => key,
      format: (key, data = {}) => `${key}:${JSON.stringify(data)}`,
      notify: (level, msg) => notifications.push({ level, msg }),
    });

    const browser = new BrowserApp();
    await browser.render(true);
    assert.equal(manifestCalls, 1);

    // Check localized TTL metric card uses COLDFISH.Browser.Cache.ExpiredValue
    const metricVals = browser.element.querySelectorAll(".cf-metric-val").map(n => n.textContent);
    assert.ok(metricVals.some(v => v.includes("COLDFISH.Browser.Cache.ExpiredValue") && v.includes('"count":3') && v.includes('"minutes":15')));

    // 1. Busy thaw disables ALL rows' thaw buttons
    const thawBtnsBefore = browser.element.querySelectorAll("[data-action='thaw']");
    assert.equal(thawBtnsBefore.length, 2);
    const thawInFlight = thawBtnsBefore[0].trigger("click");
    await new Promise(resolve => setTimeout(resolve, 10));
    const thawBtnsDuring = browser.element.querySelectorAll("[data-action='thaw']");
    assert.equal(thawBtnsDuring[0].disabled, true);
    assert.equal(thawBtnsDuring[1].disabled, true);
    thawGate.resolve();
    await thawInFlight;
    const thawBtnsAfter = browser.element.querySelectorAll("[data-action='thaw']");
    assert.equal(thawBtnsAfter[0].disabled, false);
    assert.equal(thawBtnsAfter[1].disabled, false);

    // 2. Single refresh on snapshot switch (coldFishSnapshotChanged hook does not trigger duplicate manifest fetch)
    manifestCalls = 0;
    const snap2Btn = browser.element
      .querySelectorAll("[data-action='activate-snapshot']")
      .find(b => b.getAttribute("data-snapshot-id") === "snap-2");
    await snap2Btn.trigger("click");
    assert.equal(manifestCalls, 1);
    assert.equal(browser.element.querySelectorAll(".cf-banner-success").length, 1);

    // 3. Failed snapshot reload shows error banner & error notification instead of green success
    activeSnap = "snap-1";
    await browser.setTab("manage");
    await browser._refreshSnapshotAndCatalogImpl();
    failOnSnap2 = true;
    notifications.length = 0;
    const snap2BtnAgain = browser.element
      .querySelectorAll("[data-action='activate-snapshot']")
      .find(b => b.getAttribute("data-snapshot-id") === "snap-2");
    await snap2BtnAgain.trigger("click");
    assert.equal(browser.element.querySelectorAll(".cf-banner-success").length, 0);
    const errBanners = browser.element.querySelectorAll(".cf-banner-error");
    assert.equal(errBanners.length, 1);
    assert.ok(errBanners[0].textContent.includes("Manifest load boom"));
    assert.equal(notifications.at(-1)?.level, "error");

    // 4. _onClose stops post-await renders
    failOnSnap2 = false;
    gateSearch = true;
    const listHostBeforeClose = browser.element.querySelector(".cf-catalog-list");
    const pendingRefresh = browser._refreshSnapshotAndCatalogImpl();
    await new Promise(resolve => setTimeout(resolve, 10));
    await browser.close();
    const rowCountAtClose = listHostBeforeClose.children.length;
    searchGate.resolve();
    await pendingRefresh;
    assert.equal(browser._disposed, true);
    assert.equal(listHostBeforeClose.children.length, rowCountAtClose);
  } finally {
    globalThis.document = prevDoc;
    globalThis.foundry = prevFoundry;
    globalThis.Hooks = prevHooks;
  }
});

test("resolveColdTargetUuid and ColdPreviewApp handle both 7-segment and 6-segment legacy JournalEntryPage links", async () => {
  assert.deepEqual(
    resolveColdTargetUuid("Compendium.atheron.journals.JournalEntry.C2Clfet0ApCc8kVe.JournalEntryPage.yAUVPscgGjjmYne3"),
    {
      primaryUuid: "Compendium.atheron.journals.JournalEntry.C2Clfet0ApCc8kVe",
      pageId: "yAUVPscgGjjmYne3",
    },
  );
  assert.deepEqual(
    resolveColdTargetUuid("Compendium.atheron.journals.C2Clfet0ApCc8kVe.JournalEntryPage.yAUVPscgGjjmYne3"),
    {
      primaryUuid: "Compendium.atheron.journals.C2Clfet0ApCc8kVe",
      pageId: "yAUVPscgGjjmYne3",
    },
  );
  assert.deepEqual(
    resolveColdTargetUuid("Compendium.milandos.actors.OJFlizokxFfeoeXD.Item.ZSAZlsJfZUHyFPSR"),
    {
      primaryUuid: "Compendium.milandos.actors.OJFlizokxFfeoeXD",
      pageId: null,
    },
  );

  const { FakeApplicationV2, FakeDOMParser } = createMockDomEnv();
  const prevDoc = globalThis.document;
  const prevFoundry = globalThis.foundry;
  const prevDOMParser = globalThis.DOMParser;

  globalThis.document = {
    createElement: tag => new (new FakeApplicationV2().element.constructor)(tag),
  };
  globalThis.DOMParser = FakeDOMParser;
  globalThis.foundry = {
    applications: {
      api: { ApplicationV2: FakeApplicationV2 },
    },
  };

  try {
    const journalUuid = "Compendium.atheron.journals.JournalEntry.C2Clfet0ApCc8kVe";
    const lookedUp = [];
    const PreviewApp = createColdPreviewAppClass({
      async loadPreview(uuid) {
        if (uuid === journalUuid) {
          return {
            model: {
              ...makeJournalModel(journalUuid),
              journal: {
                pageCount: 2,
                pages: [
                  { id: "p1", name: "Page 1", type: "text", level: 1, sort: 1, textHtml: "<p>First</p>", imageSrc: null, caption: null, src: null },
                  { id: "yAUVPscgGjjmYne3", name: "Target Page", type: "text", level: 1, sort: 2, textHtml: "<p>Target</p>", imageSrc: null, caption: null, src: null },
                ],
              },
            },
            read: { fromCache: false, shardBytes: 100, cached: true },
          };
        }
        const item = makeItemModel("Compendium.atheron.items.Item.it1", "Caller");
        item.item.descriptionHtml =
          '<p><a class="content-link" data-uuid="Compendium.atheron.journals.C2Clfet0ApCc8kVe.JournalEntryPage.yAUVPscgGjjmYne3">Page Link</a></p>';
        return {
          model: item,
          read: { fromCache: false, shardBytes: 80, cached: true },
        };
      },
      async lookupCatalogEntry(primaryUuid) {
        lookedUp.push(primaryUuid);
        if (primaryUuid === "Compendium.atheron.journals.C2Clfet0ApCc8kVe") {
          return {
            uuid: journalUuid,
            collection: "atheron.journals",
            moduleId: "atheron",
            packName: "journals",
            documentType: "JournalEntry",
            id: "C2Clfet0ApCc8kVe",
            name: "Atheron Journal",
            originalName: null,
            img: null,
            shardPath: "shards/atheron.journals/00.json",
            deps: [],
          };
        }
        return null;
      },
      getCacheStats: () => DEFAULT_CACHE_STATS,
      notify() {},
    });

    const app = new PreviewApp();
    await app.showUuid("Compendium.atheron.items.Item.it1");
    assert.deepEqual(lookedUp, ["Compendium.atheron.journals.C2Clfet0ApCc8kVe"]);

    const coldLink = app.element.querySelector("a.cf-cold-link");
    assert.ok(coldLink);
    assert.equal(coldLink.getAttribute("data-cf-page-id"), "yAUVPscgGjjmYne3");
    await coldLink.trigger("click");
    await new Promise(resolve => setTimeout(resolve, 15));

    assert.equal(app._model?.uuid, journalUuid);
    assert.equal(app._activePageId, "yAUVPscgGjjmYne3");
    assert.equal(
      app.element.querySelector(".cf-journal-page")?.querySelector(".cf-panel-title")?.textContent,
      "Target Page",
    );
  } finally {
    globalThis.document = prevDoc;
    globalThis.foundry = prevFoundry;
    globalThis.DOMParser = prevDOMParser;
  }
});

test("ColdVaultBrowserApp renders draggable Catalog rows and manages Global Search opt-in packs", async () => {
  const { FakeApplicationV2 } = createMockDomEnv();
  const prevDoc = globalThis.document;
  const prevFoundry = globalThis.foundry;
  const prevHooks = globalThis.Hooks;
  const prevGame = globalThis.game;
  const prevQuickInsert = globalThis.QuickInsert;

  globalThis.document = {
    createElement: tag => new (new FakeApplicationV2().element.constructor)(tag),
  };
  globalThis.foundry = {
    applications: {
      api: { ApplicationV2: FakeApplicationV2 },
    },
  };
  let nextHookId = 1;
  const hookListeners = new Map();
  globalThis.Hooks = {
    on(name, fn) {
      const id = nextHookId++;
      if (!hookListeners.has(name)) hookListeners.set(name, new Map());
      hookListeners.get(name).set(id, fn);
      return id;
    },
    off(name, id) {
      hookListeners.get(name)?.delete(id);
    },
    callAll(name, ...args) {
      for (const fn of hookListeners.get(name)?.values() ?? []) fn(...args);
    },
  };
  globalThis.QuickInsert = { hasIndex: true };
  globalThis.game = {
    modules: {
      get: id => (id === "truesight" ? { active: true } : undefined),
    },
  };

  let whitelist = [];
  const notifications = [];
  let userIsGM = true;

  try {
    const BrowserApp = createColdVaultBrowserAppClass({
      resolveActiveSnapshot: async () => ({ storePath: "cold-fish", snapshotId: "snap-1" }),
      getSettings: () => ({
        vaultStorePath: "cold-fish",
        activeSnapshotId: null,
        cacheBudgetMb: 24,
        cacheIdleMinutes: 10,
        allowPlayerBrowse: true,
      }),
      listSnapshots: async () => ({ ok: true, storePath: "cold-fish", registry: null }),
      activateSnapshot: async id => ({ snapshotId: id }),
      getManifest: async snapId => ({
        schemaVersion: 1,
        snapshotId: snapId,
        contentHash: "a".repeat(64),
        builtAt: "2026-11-29T06:00:00.000Z",
        createdAt: "2026-11-29T06:00:00.000Z",
        tiers: ["tier1"],
        includedModules: ["m1", "m2"],
        packs: [
          {
            moduleId: "m1",
            moduleTitle: "Module One",
            packName: "items",
            collection: "m1.items",
            documentType: "Item",
            label: "M1 Items",
            entryCount: 10,
            shardFiles: ["shards/m1.items/00.json"],
            sourceBytes: 100,
          },
          {
            moduleId: "m2",
            moduleTitle: "Module Two",
            packName: "actors",
            collection: "m2.actors",
            documentType: "Actor",
            label: "M2 Actors",
            entryCount: 5,
            shardFiles: ["shards/m2.actors/00.json"],
            sourceBytes: 100,
          },
        ],
        totalEntries: 15,
        translatedEntries: 0,
        shardCount: 2,
        indexPath: "index/catalog.json",
        depsPath: "index/deps.json",
        auditPath: "audit/admission.json",
        sourceDigests: {},
      }),
      getCatalogFacets: async () => ({
        modules: ["m1", "m2"],
        collections: ["m1.items", "m2.actors"],
        documentTypes: ["Item", "Actor"],
      }),
      searchCatalog: async () => ({
        total: 1,
        entries: [
          {
            uuid: "Compendium.m1.items.Item.it1",
            collection: "m1.items",
            moduleId: "m1",
            packName: "items",
            documentType: "Item",
            id: "it1",
            name: "Cold Sword",
            originalName: null,
            img: null,
            shardPath: "shards/m1.items/00.json",
            deps: [],
          },
        ],
      }),
      openPreview: async () => {},
      thawEntry: async () => ({
        snapshotId: "snap-1",
        rootSourceUuid: "Compendium.m1.items.Item.it1",
        rootWorldUuid: "Item.w1",
        rootDocument: {},
        documents: [],
        createdCount: 1,
        reusedCount: 0,
        cyclePatchedCount: 0,
        externalUuids: [],
        missing: [],
        warnings: [],
      }),
      findExistingWorldDocument: () => null,
      collectThawedSourceUuids: () => new Set(),
      getCacheStats: () => ({ ...DEFAULT_CACHE_STATS }),
      pruneCache: () => 0,
      clearShardCache: () => {},
      getGlobalSearchPacks: () => [...whitelist],
      setGlobalSearchPacks: async next => {
        whitelist = [...next];
        globalThis.Hooks.callAll("coldFishGlobalSearchChanged", { packs: [...whitelist] });
        return [...whitelist];
      },
      getUser: () => ({ id: "u1", isGM: userIsGM }),
      localize: key => key,
      format: (key, data = {}) => `${key}:${JSON.stringify(data)}`,
      notify: (level, msg) => notifications.push({ level, msg }),
    });

    const browser = new BrowserApp();
    await browser.render(true);

    // 1. Catalog row is draggable and emits coldFish dragData payload
    const row = browser.element.querySelector(".cf-catalog-row");
    assert.equal(row.getAttribute("draggable"), "true");
    let transferred = null;
    const dt = {
      effectAllowed: "",
      setData(type, payload) {
        if (type === "text/plain") transferred = JSON.parse(payload);
      },
    };
    await row.trigger("dragstart", { dataTransfer: dt });
    assert.deepEqual(transferred, {
      type: "Item",
      uuid: "Compendium.m1.items.Item.it1",
      coldFish: true,
      snapshotId: "snap-1",
    });

    // 2. Manage tab edits global-search opt-in packs and clears all cleanly
    await browser.setTab("manage");
    const checkboxes = browser.element.querySelectorAll('[data-role="global-pack-checkbox"]');
    assert.equal(checkboxes.length, 2);
    checkboxes[0].checked = true;
    await checkboxes[0].trigger("change");

    const applyBtn = browser.element.querySelector('[data-action="apply-global-search"]');
    await applyBtn.trigger("click");
    assert.deepEqual(whitelist, ["m1.items"]);
    assert.ok(notifications.at(-1)?.msg.includes("COLDFISH.Browser.GlobalSearch.UpdatedNotice"));

    // Filter whitelist packs by query
    const whitelistFilter = browser.element.querySelector('[data-role="whitelist-search"]');
    whitelistFilter.value = "Module Two";
    await whitelistFilter.trigger("input");
    assert.equal(browser.element.querySelectorAll('[data-role="global-pack-checkbox"]').length, 1);

    // Clear all empties saved setting
    const clearBtn = browser.element.querySelector('[data-action="clear-global-search"]');
    await clearBtn.trigger("click");
    assert.deepEqual(whitelist, []);

    await browser.close();

    // 3. Non-GM sees read-only global search view
    userIsGM = false;
    whitelist = ["m1.items"];
    const playerBrowser = new BrowserApp({ initialTab: "manage" });
    await playerBrowser.render(true);
    assert.equal(playerBrowser.element.querySelector('[data-action="apply-global-search"]'), null);
    assert.ok(playerBrowser.element.textContent.includes("COLDFISH.Browser.GlobalSearch.GmOnlyNotice"));
    await playerBrowser.close();
  } finally {
    globalThis.document = prevDoc;
    globalThis.foundry = prevFoundry;
    globalThis.Hooks = prevHooks;
    globalThis.game = prevGame;
    globalThis.QuickInsert = prevQuickInsert;
  }
});

test("ColdVaultBrowserApp renders offload strip/panel, delegates when Mod Manager active, and updates on moduleConfiguration changes", async () => {
  const { FakeApplicationV2 } = createMockDomEnv();
  const prevDoc = globalThis.document;
  const prevFoundry = globalThis.foundry;
  const prevHooks = globalThis.Hooks;
  const prevGame = globalThis.game;

  globalThis.document = {
    createElement: tag => new (new FakeApplicationV2().element.constructor)(tag),
  };
  globalThis.foundry = {
    applications: {
      api: { ApplicationV2: FakeApplicationV2 },
    },
  };
  let nextHookId = 1;
  const hookListeners = new Map();
  globalThis.Hooks = {
    on(name, fn) {
      const id = nextHookId++;
      if (!hookListeners.has(name)) hookListeners.set(name, new Map());
      hookListeners.get(name).set(id, fn);
      return id;
    },
    off(name, id) {
      hookListeners.get(name)?.delete(id);
    },
    callAll(name, ...args) {
      for (const fn of hookListeners.get(name)?.values() ?? []) fn(...args);
    },
  };
  globalThis.game = { modules: { get: () => undefined } };

  let userIsGM = true;
  let modManagerPresent = true;
  let offloadPlan = {
    snapshotId: "snap-1",
    totalSealed: 2,
    alreadyDisabledCount: 0,
    disableable: [
      { id: "m1", title: "Module One", packCount: 1, entryCount: 10 },
      { id: "m2", title: "Module Two", packCount: 1, entryCount: 5 },
    ],
    skipped: [],
    pendingReload: [],
    totalPacks: 2,
    totalEntries: 15,
  };
  const disableCalls = [];
  const reloadCalls = [];

  try {
    const BrowserApp = createColdVaultBrowserAppClass({
      resolveActiveSnapshot: async () => ({ storePath: "cold-fish", snapshotId: "snap-1" }),
      getSettings: () => ({
        vaultStorePath: "cold-fish",
        activeSnapshotId: null,
        cacheBudgetMb: 24,
        cacheIdleMinutes: 10,
        allowPlayerBrowse: true,
      }),
      listSnapshots: async () => ({ ok: true, storePath: "cold-fish", registry: null }),
      activateSnapshot: async id => ({ snapshotId: id }),
      getManifest: async snapId => ({
        schemaVersion: 1,
        snapshotId: snapId,
        contentHash: "a".repeat(64),
        builtAt: "2026-11-29T06:00:00.000Z",
        createdAt: "2026-11-29T06:00:00.000Z",
        tiers: ["tier1"],
        includedModules: ["m1", "m2"],
        packs: [
          {
            moduleId: "m1",
            moduleTitle: "Module One",
            packName: "items",
            collection: "m1.items",
            documentType: "Item",
            label: "M1 Items",
            entryCount: 10,
            shardFiles: ["shards/m1.items/00.json"],
            sourceBytes: 100,
          },
          {
            moduleId: "m2",
            moduleTitle: "Module Two",
            packName: "actors",
            collection: "m2.actors",
            documentType: "Actor",
            label: "M2 Actors",
            entryCount: 5,
            shardFiles: ["shards/m2.actors/00.json"],
            sourceBytes: 100,
          },
        ],
        totalEntries: 15,
        translatedEntries: 0,
        shardCount: 2,
        indexPath: "index/catalog.json",
        depsPath: "index/deps.json",
        auditPath: "audit/admission.json",
        sourceDigests: {},
      }),
      getCatalogFacets: async () => ({ modules: ["m1", "m2"], collections: ["m1.items", "m2.actors"], documentTypes: ["Item", "Actor"] }),
      searchCatalog: async () => ({ total: 0, entries: [] }),
      openPreview: async () => {},
      thawEntry: async () => ({
        snapshotId: "snap-1",
        rootSourceUuid: "Compendium.m1.items.Item.it1",
        rootWorldUuid: "Item.w1",
        rootDocument: {},
        documents: [],
        createdCount: 0,
        reusedCount: 0,
        cyclePatchedCount: 0,
        externalUuids: [],
        missing: [],
        warnings: [],
      }),
      findExistingWorldDocument: () => null,
      collectThawedSourceUuids: () => new Set(),
      getCacheStats: () => ({ ...DEFAULT_CACHE_STATS }),
      pruneCache: () => 0,
      clearShardCache: () => {},
      inspectSealedSourceModules: async () => offloadPlan,
      disableSealedSourceModules: async opts => {
        disableCalls.push(opts);
        return { ok: true, cancelled: false, delegated: modManagerPresent, via: modManagerPresent ? "mod-manager" : "cold-fish-fallback", plan: offloadPlan, disabledIds: [], reloaded: false };
      },
      hasModManagerApi: () => modManagerPresent,
      promptWorldReload: async count => {
        reloadCalls.push(count);
        return false;
      },
      getUser: () => ({ id: "u1", isGM: userIsGM }),
      localize: key => key,
      format: (key, data = {}) => `${key}:${JSON.stringify(data)}`,
      notify() {},
    });

    const browser = new BrowserApp();
    await browser.render(true);

    const strip = browser.element.querySelector(".cf-offload-strip");
    assert.equal(strip.hidden, false);
    const offloadBtn = strip.querySelector('[data-action="offload-sealed-modules"]');
    assert.ok(offloadBtn);
    assert.match(offloadBtn.textContent, /COLDFISH\.Browser\.Offload\.DisableInModManager/);

    await offloadBtn.trigger("click");
    assert.equal(disableCalls.length, 1);

    // Non-matching setting update does not hide strip; moduleConfiguration update transitions to pending reload
    offloadPlan = {
      snapshotId: "snap-1",
      totalSealed: 2,
      alreadyDisabledCount: 0,
      disableable: [],
      skipped: [],
      pendingReload: [
        { id: "m1", title: "Module One", packCount: 1, entryCount: 10 },
        { id: "m2", title: "Module Two", packCount: 1, entryCount: 5 },
      ],
      totalPacks: 0,
      totalEntries: 0,
    };
    Hooks.callAll("updateSetting", { key: "core.moduleConfiguration" });
    await new Promise(resolve => setTimeout(resolve, 10));

    const reloadBtn = strip.querySelector('[data-action="reload-world"]');
    assert.ok(reloadBtn);
    await reloadBtn.trigger("click");
    assert.deepEqual(reloadCalls, [2]);

    // After reload completes (all already disabled), strip hides and Manage panel shows completion badge
    offloadPlan = {
      snapshotId: "snap-1",
      totalSealed: 2,
      alreadyDisabledCount: 2,
      disableable: [],
      skipped: [],
      pendingReload: [],
      totalPacks: 0,
      totalEntries: 0,
    };
    Hooks.callAll("updateSetting", { key: "core.moduleConfiguration" });
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(strip.hidden, true);
    await browser.setTab("manage");
    const panel = browser.element.querySelector(".cf-offload-panel");
    assert.equal(panel.hidden, false);
    assert.match(panel.textContent, /COLDFISH\.Browser\.Offload\.AllDoneBadge/);

    // When Mod Manager is absent and disableable items exist, fallback button label is used
    modManagerPresent = false;
    offloadPlan = {
      snapshotId: "snap-1",
      totalSealed: 2,
      alreadyDisabledCount: 1,
      disableable: [{ id: "m1", title: "Module One", packCount: 1, entryCount: 10 }],
      skipped: [],
      pendingReload: [],
      totalPacks: 1,
      totalEntries: 10,
    };
    Hooks.callAll("updateSetting", { key: "core.moduleConfiguration" });
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.match(
      panel.querySelector('[data-action="offload-sealed-modules"]').textContent,
      /COLDFISH\.Browser\.Offload\.DisableFallback/,
    );
    await browser.close();

    // Non-GM user never sees offload controls
    userIsGM = false;
    const playerBrowser = new BrowserApp({ initialTab: "manage" });
    await playerBrowser.render(true);
    assert.equal(playerBrowser.element.querySelector(".cf-offload-strip").hidden, true);
    assert.equal(playerBrowser.element.querySelector(".cf-offload-panel").hidden, true);
    await playerBrowser.close();
  } finally {
    globalThis.document = prevDoc;
    globalThis.foundry = prevFoundry;
    globalThis.Hooks = prevHooks;
    globalThis.game = prevGame;
  }
});

test("ColdVaultBrowserApp and ColdPreviewApp preserve scroll positions on in-place actions and tab roundtrips", async () => {
  const { FakeApplicationV2, FakeDOMParser, MockElement } = createMockDomEnv();
  const prevDoc = globalThis.document;
  const prevFoundry = globalThis.foundry;
  const prevHooks = globalThis.Hooks;
  const prevGame = globalThis.game;
  const prevDOMParser = globalThis.DOMParser;

  const hooks = new Map();
  let nextHookId = 1;
  /** @param {string} tag */
  const createEl = tag => {
    const node = new MockElement(tag);
    /** @type {any} */ (node).scrollTop = 0;
    return node;
  };
  globalThis.document = { createElement: createEl };
  globalThis.DOMParser = FakeDOMParser;
  globalThis.foundry = {
    applications: { api: { ApplicationV2: FakeApplicationV2 } },
    utils: { cleanHTML: html => html },
  };
  globalThis.Hooks = {
    on(name, fn) {
      const id = nextHookId++;
      const list = hooks.get(name) ?? [];
      list.push({ id, fn });
      hooks.set(name, list);
      return id;
    },
    off(name, id) {
      const list = hooks.get(name) ?? [];
      hooks.set(name, list.filter(entry => entry.id !== id));
    },
    callAll(name, ...args) {
      for (const entry of hooks.get(name) ?? []) entry.fn(...args);
      return true;
    },
  };
  globalThis.game = {
    modules: new Map([["m1", { active: true }]]),
  };

  try {
    const entries = Array.from({ length: 65 }, (_, i) => ({
      uuid: `Compendium.m1.items.Item.it${i}`,
      collection: "m1.items",
      moduleId: "m1",
      packName: "items",
      documentType: "Item",
      id: `it${i}`,
      name: `Frost Item ${i}`,
      originalName: null,
      img: null,
      shardPath: "shards/m1.items/00.json",
      deps: [],
    }));
    const thawedSet = new Set();
    let globalPacks = [];

    const BrowserApp = createColdVaultBrowserAppClass({
      resolveActiveSnapshot: async () => ({ storePath: "cold-fish", snapshotId: "snap-1" }),
      getSettings: () => ({
        vaultStorePath: "cold-fish",
        activeSnapshotId: "snap-1",
        cacheBudgetMb: 24,
        cacheIdleMinutes: 15,
        allowPlayerBrowse: true,
      }),
      listSnapshots: async () => ({
        ok: true,
        storePath: "cold-fish",
        registry: {
          schemaVersion: 1,
          activeSnapshotId: "snap-1",
          updatedAt: "2026-11-29T06:00:00.000Z",
          snapshots: [
            {
              snapshotId: "snap-1",
              builtAt: "2026-11-29T06:00:00.000Z",
              contentHash: "a".repeat(64),
              moduleCount: 1,
              packCount: 1,
              totalEntries: entries.length,
              translatedEntries: 0,
              shardCount: 1,
              tiers: ["tier1"],
            },
          ],
        },
      }),
      activateSnapshot: async () => ({ snapshotId: "snap-1" }),
      getManifest: async () => ({
        schemaVersion: 1,
        snapshotId: "snap-1",
        contentHash: "a".repeat(64),
        builtAt: "2026-11-29T06:00:00.000Z",
        createdAt: "2026-11-29T06:00:00.000Z",
        tiers: ["tier1"],
        includedModules: ["m1"],
        packs: [
          {
            moduleId: "m1",
            packName: "items",
            collection: "m1.items",
            documentType: "Item",
            label: "Items",
            entryCount: entries.length,
            shardFiles: ["shards/m1.items/00.json"],
            sourceBytes: 100,
          },
        ],
        totalEntries: entries.length,
        translatedEntries: 0,
        shardCount: 1,
        indexPath: "index/catalog.json",
        depsPath: "index/deps.json",
        auditPath: "index/audit.json",
        sourceDigests: {},
      }),
      getCatalogFacets: async () => ({
        modules: ["m1"],
        collections: ["m1.items"],
        documentTypes: ["Item"],
      }),
      searchCatalog: async ({ offset = 0, limit = 50 }) => ({
        total: entries.length,
        entries: entries.slice(offset, offset + limit),
      }),
      openPreview: async () => {},
      thawEntry: async uuid => {
        thawedSet.add(uuid);
        return {
          snapshotId: "snap-1",
          rootSourceUuid: uuid,
          rootWorldUuid: `Item.w_${uuid}`,
          rootDocument: {},
          documents: [],
          createdCount: 1,
          reusedCount: 0,
          cyclePatchedCount: 0,
          externalUuids: [],
          missing: [],
          warnings: [],
        };
      },
      findExistingWorldDocument: () => null,
      collectThawedSourceUuids: () => new Set(thawedSet),
      canThawDocumentType: () => true,
      getCacheStats: () => ({ ...DEFAULT_CACHE_STATS }),
      pruneCache: () => 0,
      clearShardCache: () => {},
      getGlobalSearchPacks: () => globalPacks,
      setGlobalSearchPacks: async next => {
        globalPacks = [...next];
        return globalPacks;
      },
      getUser: () => ({ id: "gm", isGM: true }),
      localize: key => key,
      format: (key, data = {}) => `${key}:${JSON.stringify(data)}`,
      notify() {},
    });

    const browser = new BrowserApp();
    await browser.render(true);

    const listHost = browser.element.querySelector(".cf-catalog-list");
    const managePane = browser.element.querySelector(".cf-manage-pane");
    const origListReplace = listHost.replaceChildren.bind(listHost);
    listHost.replaceChildren = (...nodes) => {
      listHost.scrollTop = 0;
      return origListReplace(...nodes);
    };

    // Thaw click preserves catalog list scroll across both loading and completion rebuilds.
    listHost.scrollTop = 260;
    const firstThawBtn = listHost.querySelector("[data-action='thaw']");
    await firstThawBtn.trigger("click");
    assert.equal(listHost.scrollTop, 260);

    // Live world doc hook refresh preserves catalog scroll.
    globalThis.Hooks.callAll("createItem", {});
    await new Promise(resolve => setTimeout(resolve, 80));
    assert.equal(listHost.scrollTop, 260);

    // Switching Catalog -> Manage -> Catalog preserves both panes and nested whitelist list scroll.
    await browser.element.querySelector("[data-tab='manage']").trigger("click");
    managePane.scrollTop = 180;
    const whitelistBefore = managePane.querySelector(".cf-whitelist-list");
    whitelistBefore.scrollTop = 90;

    // Manage actions re-render manage sections without resetting managePane or whitelist scroll.
    await managePane.querySelector("[data-action='refresh-stats']").trigger("click");
    assert.equal(managePane.scrollTop, 180);
    await managePane.querySelector("[data-action='apply-global-search']").trigger("click");
    assert.equal(managePane.scrollTop, 180);
    assert.equal(managePane.querySelector(".cf-whitelist-list").scrollTop, 90);

    await browser.element.querySelector("[data-tab='catalog']").trigger("click");
    assert.equal(listHost.scrollTop, 260);
    await browser.element.querySelector("[data-tab='manage']").trigger("click");
    assert.equal(managePane.scrollTop, 180);
    assert.equal(managePane.querySelector(".cf-whitelist-list").scrollTop, 90);

    // Scrolling to the end of the catalog fetches the next batch and appends it without moving the list.
    await browser.element.querySelector("[data-tab='catalog']").trigger("click");
    assert.equal(listHost.scrollTop, 260);
    assert.equal(listHost.querySelectorAll(".cf-catalog-row").length, 50);
    const firstCatalogRow = listHost.querySelector(".cf-catalog-row");
    listHost.clientHeight = 400;
    listHost.scrollHeight = 660;
    await listHost.trigger("scroll");
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.equal(listHost.querySelectorAll(".cf-catalog-row").length, 65);
    assert.equal(listHost.querySelector(".cf-catalog-row"), firstCatalogRow, "appending keeps the rendered rows");
    assert.equal(listHost.scrollTop, 260);
    assert.match(browser.element.querySelector(".cf-catalog-meta").textContent, /"total":65/);

    // Changing a catalog filter renders from the first batch and resets list scroll to 0.
    listHost.scrollHeight = 2000;
    const typeFilter = browser.element.querySelector("[data-role='type-filter']");
    typeFilter.value = "Item";
    await typeFilter.trigger("change");
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.equal(listHost.scrollTop, 0);
    assert.equal(listHost.querySelectorAll(".cf-catalog-row").length, 50);
    await browser.close();

    // PreviewApp preserves scroll on same-item Thaw re-render, and resets when navigating to another UUID.
    const PreviewApp = createColdPreviewAppClass({
      loadPreview: async uuid => ({
        model: makeItemModel(uuid, uuid.endsWith("A") ? "Sword A" : "Shield B"),
        read: { fromCache: false, shardBytes: 50, cached: true },
      }),
      lookupCatalogEntry: async () => null,
      getCacheStats: () => DEFAULT_CACHE_STATS,
      canThawDocumentType: () => true,
      onThaw: async uuid => ({
        snapshotId: "snap-1",
        rootSourceUuid: uuid,
        rootWorldUuid: "Item.wA",
        rootDocument: {},
        documents: [],
        createdCount: 1,
        reusedCount: 0,
        cyclePatchedCount: 0,
        externalUuids: [],
        missing: [],
        warnings: [],
      }),
      notify() {},
    });
    const preview = new PreviewApp();
    await preview.showUuid("Compendium.m1.items.Item.A");
    const rootBeforeThaw = preview.element.querySelector(".cold-fish-preview-root");
    rootBeforeThaw.scrollTop = 190;
    await rootBeforeThaw.querySelector("[data-action='thaw']").trigger("click");
    assert.equal(preview.element.querySelector(".cold-fish-preview-root").scrollTop, 190);

    await preview.showUuid("Compendium.m1.items.Item.B");
    assert.equal(preview.element.querySelector(".cold-fish-preview-root").scrollTop, 0);
    await preview.close();
  } finally {
    globalThis.document = prevDoc;
    globalThis.foundry = prevFoundry;
    globalThis.Hooks = prevHooks;
    globalThis.game = prevGame;
    globalThis.DOMParser = prevDOMParser;
  }
});

test("ColdVaultBrowserApp renders GM-only Seal & Audit tab, progress, quick-select, archive, and _onClose abort", async () => {
  const { FakeApplicationV2, FakeDOMParser, MockElement } = createMockDomEnv();
  const prevDoc = globalThis.document;
  const prevFoundry = globalThis.foundry;
  const prevHooks = globalThis.Hooks;
  const prevGame = globalThis.game;
  const prevDOMParser = globalThis.DOMParser;

  const hooks = new Map();
  let nextHookId = 1;
  /** @param {string} tag */
  const createEl = tag => {
    const node = new MockElement(tag);
    /** @type {any} */ (node).scrollTop = 0;
    return node;
  };
  globalThis.document = { createElement: createEl };
  globalThis.DOMParser = FakeDOMParser;
  globalThis.Hooks = {
    on(name, fn) {
      const id = nextHookId++;
      const list = hooks.get(name) ?? [];
      list.push({ id, fn });
      hooks.set(name, list);
      return id;
    },
    off(name, id) {
      const list = hooks.get(name) ?? [];
      hooks.set(name, list.filter(entry => entry.id !== id));
    },
    callAll(name, ...args) {
      for (const entry of hooks.get(name) ?? []) entry.fn(...args);
      return true;
    },
  };
  const dialogWaitCalls = [];
  let dialogWaitResult = false;
  globalThis.foundry = {
    applications: {
      api: {
        ApplicationV2: FakeApplicationV2,
        DialogV2: {
          async wait(opts) {
            dialogWaitCalls.push(opts);
            return dialogWaitResult;
          },
          async confirm(opts) {
            return this.wait(opts);
          },
        },
      },
    },
    utils: { cleanHTML: html => html },
  };
  globalThis.game = { modules: new Map() };

  try {
    let activeSnap = null;
    let registryActiveSnap = null;
    const snapshots = [
      {
        snapshotId: "vault-old",
        builtAt: "2026-11-29T00:00:00.000Z",
        contentHash: "a".repeat(64),
        moduleCount: 1,
        packCount: 1,
        totalEntries: 2,
        translatedEntries: 0,
        shardCount: 1,
        tiers: ["tier1"],
      },
      {
        snapshotId: "vault-older",
        builtAt: "2026-11-28T00:00:00.000Z",
        contentHash: "d".repeat(64),
        moduleCount: 1,
        packCount: 1,
        totalEntries: 1,
        translatedEntries: 0,
        shardCount: 1,
        tiers: ["tier1"],
      },
    ];
    let sealCalls = [];
    let archiveCalls = [];
    let confirmResult = true;
    let isGM = true;
    let auditAborted = false;

    const makeApp = (overrides = {}) =>
      createColdVaultBrowserAppClass({
        resolveActiveSnapshot: async () => ({ storePath: "cold-fish", snapshotId: activeSnap }),
        getSettings: () => ({
          vaultStorePath: "cold-fish",
          activeSnapshotId: activeSnap && registryActiveSnap && activeSnap !== registryActiveSnap ? activeSnap : null,
          cacheBudgetMb: 24,
          cacheIdleMinutes: 10,
          allowPlayerBrowse: true,
        }),
        listSnapshots: async () => ({
          ok: true,
          storePath: "cold-fish",
          registry: {
            schemaVersion: 1,
            activeSnapshotId: registryActiveSnap,
            updatedAt: "2026-12-01T00:00:00.000Z",
            snapshots: [...snapshots],
          },
        }),
        activateSnapshot: async id => {
          activeSnap = id;
          return { snapshotId: id };
        },
        getManifest: async id => ({
          schemaVersion: 1,
          snapshotId: id,
          contentHash: "b".repeat(64),
          builtAt: "2026-12-01T00:00:00.000Z",
          createdAt: "2026-12-01T00:00:00.000Z",
          tiers: ["tier1"],
          includedModules: ["tier1-book"],
          packs: [],
          totalEntries: 5,
          translatedEntries: 2,
          shardCount: 1,
          indexPath: "index/catalog.json",
          depsPath: "index/deps.json",
          auditPath: "audit/admission.json",
          sourceDigests: {},
        }),
        getCatalogFacets: async () => ({ modules: ["tier1-book"], collections: [], documentTypes: ["Item"] }),
        searchCatalog: async () => ({ total: 0, entries: [] }),
        openPreview: async () => {},
        thawEntry: async () => ({}),
        findExistingWorldDocument: () => null,
        collectThawedSourceUuids: () => new Set(),
        getCacheStats: () => DEFAULT_CACHE_STATS,
        pruneCache: () => 0,
        clearShardCache: () => {},
        inspectSealedSourceModules: async () => ({
          snapshotId: activeSnap,
          totalSealed: 1,
          alreadyDisabledCount: 0,
          disableable: [{ id: "tier1-book", title: "Tier 1 Book", packCount: 1, entryCount: 5 }],
          skipped: [],
          pendingReload: [],
          totalPacks: 1,
          totalEntries: 5,
        }),
        disableSealedSourceModules: async () => ({
          ok: true,
          cancelled: false,
          delegated: false,
          via: "cold-fish-fallback",
          plan: null,
          disabledIds: ["tier1-book"],
          reloaded: false,
        }),
        confirmAction: async () => confirmResult,
        runLiveAudit: async ({ onProgress, signal }) => {
          signal?.addEventListener("abort", () => {
            auditAborted = true;
          });
          onProgress?.({ phase: "audit", completed: 1, total: 2, currentLabel: "Tier 1 Items" });
          return {
            report: {
              schemaVersion: 1,
              worldId: "arenae",
              summary: {
                worldId: "arenae",
                totalInstalledModules: 4,
                totalEnabledModules: 3,
                totalPackModules: 3,
                thirdPartyModules: 3,
                tier1Modules: 1,
                tier1Packs: 1,
                tier2Modules: 1,
                tier2Packs: 1,
                blockedThirdPartyModules: 1,
                blockedThirdPartyPacks: 1,
              },
              modules: [
                {
                  moduleId: "tier1-book",
                  dirName: "tier1-book",
                  title: "Tier 1 Book",
                  version: "1.0.0",
                  role: "third-party",
                  enabledInWorld: true,
                  packCount: 1,
                  primaryDocs: 5,
                  packsDirBytes: 0,
                  docsWithIntraLiveRefs: 0,
                  intraLiveRefCount: 0,
                  decision: { eligible: true, tier: "tier1", blockers: [], warnings: [], ignoredProvenanceCount: 0, ignoredCacheCount: 0 },
                },
                {
                  moduleId: "tier2-glue",
                  dirName: "tier2-glue",
                  title: "Tier 2 Glue",
                  version: "1.0.0",
                  role: "third-party",
                  enabledInWorld: true,
                  packCount: 1,
                  primaryDocs: 3,
                  packsDirBytes: 0,
                  docsWithIntraLiveRefs: 0,
                  intraLiveRefCount: 0,
                  decision: {
                    eligible: true,
                    tier: "tier2",
                    blockers: [],
                    warnings: [{ code: "lightweight-glue-script", detail: "Welcome popup only", items: [] }],
                    ignoredProvenanceCount: 0,
                    ignoredCacheCount: 0,
                  },
                },
                {
                  moduleId: "blocked-mod",
                  dirName: "blocked-mod",
                  title: "Blocked Mod",
                  version: "1.0.0",
                  role: "third-party",
                  enabledInWorld: true,
                  packCount: 1,
                  primaryDocs: 2,
                  packsDirBytes: 0,
                  docsWithIntraLiveRefs: 0,
                  intraLiveRefCount: 0,
                  decision: {
                    eligible: false,
                    tier: "blocked",
                    blockers: [{ code: "custom-document-types", detail: "Declares Item.boon", items: ["Item.boon"] }],
                    warnings: [],
                    ignoredProvenanceCount: 0,
                    ignoredCacheCount: 0,
                  },
                },
              ],
            },
            warnings: [],
            activeSnapshotId: activeSnap,
            carriedForwardModules: [
              { moduleId: "carried-mod", title: "Carried Mod", packCount: 1, entryCount: 4, inboundLiveRefSources: [] },
            ],
            suggestedSnapshotId: "vault-2026-12-01",
          };
        },
        sealColdSnapshot: async opts => {
          sealCalls.push(opts);
          opts.onProgress?.({ phase: "upload", completed: 2, total: 2, currentLabel: "manifest.json" });
          activeSnap = opts.snapshotId;
          registryActiveSnap = opts.snapshotId;
          const nextEntry = {
            snapshotId: opts.snapshotId,
            builtAt: "2026-12-01T00:00:00.000Z",
            contentHash: "c".repeat(64),
            moduleCount: opts.moduleIds.length,
            packCount: 1,
            totalEntries: 5,
            translatedEntries: 2,
            shardCount: 1,
            tiers: ["tier1"],
          };
          snapshots.unshift(nextEntry);
          return {
            snapshotId: opts.snapshotId,
            manifest: {
              schemaVersion: 1,
              snapshotId: opts.snapshotId,
              contentHash: "c".repeat(64),
              builtAt: "2026-12-01T00:00:00.000Z",
              createdAt: "2026-12-01T00:00:00.000Z",
              tiers: ["tier1"],
              includedModules: opts.moduleIds,
              packs: [],
              totalEntries: 5,
              translatedEntries: 2,
              shardCount: 1,
              indexPath: "index/catalog.json",
              depsPath: "index/deps.json",
              auditPath: "audit/admission.json",
              sourceDigests: {},
            },
            registry: { schemaVersion: 1, activeSnapshotId: opts.snapshotId, updatedAt: "2026-12-01T00:00:00.000Z", snapshots: [...snapshots] },
            uploadedFiles: 3,
            carriedForwardModules: opts.carryForwardModuleIds ?? [],
            warnings: [],
          };
        },
        archiveSnapshot: async (id, opts) => {
          archiveCalls.push({ id, opts: opts ?? null });
          const idx = snapshots.findIndex(s => s.snapshotId === id);
          if (idx >= 0) snapshots.splice(idx, 1);
          if (id === registryActiveSnap && opts?.promoteDefaultTo) {
            registryActiveSnap = opts.promoteDefaultTo;
          }
          return {
            schemaVersion: 1,
            activeSnapshotId: registryActiveSnap,
            updatedAt: "2026-12-01T00:00:00.000Z",
            snapshots: [...snapshots],
          };
        },
        getUser: () => ({ id: isGM ? "gm" : "player", isGM }),
        localize: key => key,
        format: (key, data = {}) => `${key}:${JSON.stringify(data)}`,
        notify() {},
        ...overrides,
      });

    // 1. Non-GM player sees 2 tabs and no Seal tab
    isGM = false;
    const PlayerApp = makeApp();
    const playerBrowser = new PlayerApp();
    await playerBrowser.render(true);
    assert.equal(playerBrowser.element.querySelectorAll(".cf-tab-btn").length, 2);
    assert.equal(playerBrowser.element.querySelector("[data-tab='seal']"), null);
    await playerBrowser.close();

    // 2. GM sees empty-catalog CTA jumping to Seal tab, runs audit, toggles quick-select, and seals
    isGM = true;
    const GmApp = makeApp();
    const gmBrowser = new GmApp();
    await gmBrowser.render(true);
    assert.equal(gmBrowser.element.querySelectorAll(".cf-tab-btn").length, 3);
    const openSealBtn = gmBrowser.element.querySelector("[data-action='open-seal-tab']");
    assert.ok(openSealBtn);
    await openSealBtn.trigger("click");
    assert.equal(gmBrowser.element.querySelector(".cf-seal-pane").hidden, false);

    await gmBrowser.element.querySelector("[data-action='run-live-audit']").trigger("click");
    const snapInput = gmBrowser.element.querySelector("[data-role='seal-snapshot-id']");
    assert.equal(snapInput.value, "vault-2026-12-01");
    assert.equal(gmBrowser.element.querySelectorAll("[data-role='seal-module-checkbox']").length, 3);
    assert.equal(
      gmBrowser.element.querySelector("[data-role='seal-module-checkbox'][data-module-id='blocked-mod']").disabled,
      true,
    );

    // Quick-select Tier 1 Only excludes tier2-glue
    await gmBrowser.element.querySelector("[data-action='select-tier1']").trigger("click");
    assert.equal(
      gmBrowser.element.querySelector("[data-role='seal-module-checkbox'][data-module-id='tier2-glue']").checked,
      false,
    );
    await gmBrowser.element.querySelector("[data-action='seal-selected-modules']").trigger("click");

    assert.equal(sealCalls.length, 1);
    assert.deepEqual(sealCalls[0].moduleIds, ["tier1-book"]);
    assert.deepEqual(sealCalls[0].carryForwardModuleIds, ["carried-mod"]);
    const postBanner = gmBrowser.element.querySelector(".cf-seal-post-banner");
    assert.ok(postBanner);
    assert.ok(postBanner.querySelector("[data-action='offload-sealed-modules']"));

    // 3. Manage tab shows Archive button only on non-active snapshot ("vault-old"), not active ("vault-2026-12-01")
    await gmBrowser.element.querySelector("[data-tab='manage']").trigger("click");
    assert.equal(gmBrowser.element.querySelector("[data-action='archive-snapshot'][data-snapshot-id='vault-2026-12-01']"), null);
    const archiveOldBtn = gmBrowser.element.querySelector("[data-action='archive-snapshot'][data-snapshot-id='vault-old']");
    assert.ok(archiveOldBtn);
    await archiveOldBtn.trigger("click");
    assert.deepEqual(archiveCalls, [{ id: "vault-old", opts: null }]);
    assert.equal(gmBrowser.element.querySelector("[data-snapshot-id='vault-old']"), null);
    await gmBrowser.close();

    // 3b. Fallback DialogV2.confirm preserves DialogV2 `this` binding, renders RegistryDefaultBadge, and passes promoteDefaultTo
    registryActiveSnap = "vault-older";
    const FallbackDialogApp = makeApp({ confirmAction: null });
    const dialogBrowser = new FallbackDialogApp({ initialTab: "manage" });
    await dialogBrowser.render(true);
    const olderCard = dialogBrowser.element.querySelector("[data-snapshot-id='vault-older']");
    assert.ok(olderCard);
    assert.ok(olderCard.textContent.includes("COLDFISH.Browser.Snapshots.RegistryDefaultBadge"));
    dialogWaitResult = false;
    await dialogBrowser.element
      .querySelector("[data-action='archive-snapshot'][data-snapshot-id='vault-older']")
      .trigger("click");
    assert.equal(dialogWaitCalls.length, 1);
    assert.equal(dialogWaitCalls[0].rejectClose, false);
    assert.deepEqual(archiveCalls, [{ id: "vault-old", opts: null }]);

    dialogWaitResult = true;
    await dialogBrowser.element
      .querySelector("[data-action='archive-snapshot'][data-snapshot-id='vault-older']")
      .trigger("click");
    assert.equal(dialogWaitCalls.length, 2);
    assert.deepEqual(archiveCalls, [
      { id: "vault-old", opts: null },
      { id: "vault-older", opts: { promoteDefaultTo: "vault-2026-12-01" } },
    ]);
    assert.equal(registryActiveSnap, "vault-2026-12-01");
    assert.equal(dialogBrowser.element.querySelector("[data-snapshot-id='vault-older']"), null);
    await dialogBrowser.close();

    // 4. Closing while audit is in flight aborts signal cleanly
    const deferredAudit = createDeferred();
    const SlowAuditApp = createColdVaultBrowserAppClass({
      resolveActiveSnapshot: async () => ({ storePath: "cold-fish", snapshotId: null }),
      getSettings: () => ({ vaultStorePath: "cold-fish", activeSnapshotId: null, cacheBudgetMb: 24, cacheIdleMinutes: 10, allowPlayerBrowse: true }),
      listSnapshots: async () => ({ ok: true, storePath: "cold-fish", registry: { schemaVersion: 1, activeSnapshotId: null, updatedAt: new Date(0).toISOString(), snapshots: [] } }),
      activateSnapshot: async () => ({ snapshotId: null }),
      getManifest: async () => ({}),
      getCatalogFacets: async () => ({ modules: [], collections: [], documentTypes: [] }),
      searchCatalog: async () => ({ total: 0, entries: [] }),
      openPreview: async () => {},
      thawEntry: async () => ({}),
      findExistingWorldDocument: () => null,
      collectThawedSourceUuids: () => new Set(),
      getCacheStats: () => DEFAULT_CACHE_STATS,
      pruneCache: () => 0,
      clearShardCache: () => {},
      runLiveAudit: async ({ signal }) => {
        signal?.addEventListener("abort", () => {
          auditAborted = true;
          const err = new Error("Aborted");
          err.name = "AbortError";
          deferredAudit.reject(err);
        });
        return deferredAudit.promise;
      },
      sealColdSnapshot: async () => ({}),
      getUser: () => ({ id: "gm", isGM: true }),
      localize: key => key,
      format: key => key,
      notify() {},
    });
    auditAborted = false;
    const slowBrowser = new SlowAuditApp({ initialTab: "seal" });
    await slowBrowser.render(true);
    const pendingClick = slowBrowser.element.querySelector("[data-action='run-live-audit']").trigger("click");
    await slowBrowser.close();
    await pendingClick;
    assert.equal(auditAborted, true);
  } finally {
    globalThis.document = prevDoc;
    globalThis.foundry = prevFoundry;
    globalThis.Hooks = prevHooks;
    globalThis.game = prevGame;
    globalThis.DOMParser = prevDOMParser;
  }
});
