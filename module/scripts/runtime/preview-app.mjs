// @ts-check

import { parseCompendiumUuid } from "../domain/closure.mjs";
import {
  isSafeHtmlAttributeUrl,
  isSafeRasterDataUri,
  sanitizeHtmlFallback,
  sanitizeMediaPath,
} from "../domain/preview-model.mjs";
import { isSupportedThawDocumentType } from "../domain/thaw-prepare.mjs";
import { resolveDataRoute } from "./vault-loader.mjs";

/**
 * @typedef {import('../../../types/vault.d.ts').ColdIndexEntry} ColdIndexEntry
 * @typedef {import('../../../types/vault.d.ts').ColdPreviewActorSection} ColdPreviewActorSection
 * @typedef {import('../../../types/vault.d.ts').ColdPreviewItemSection} ColdPreviewItemSection
 * @typedef {import('../../../types/vault.d.ts').ColdPreviewJournalSection} ColdPreviewJournalSection
 * @typedef {import('../../../types/vault.d.ts').ColdPreviewModel} ColdPreviewModel
 * @typedef {import('../../../types/vault.d.ts').ColdPreviewRollTableSection} ColdPreviewRollTableSection
 * @typedef {import('../../../types/vault.d.ts').ColdPreviewSceneSection} ColdPreviewSceneSection
 * @typedef {import('../../../types/vault.d.ts').LruCacheStats} LruCacheStats
 * @typedef {import('../../../types/vault.d.ts').ThawOptions} ThawOptions
 * @typedef {import('../../../types/vault.d.ts').ThawResult} ThawResult
 */

const MAX_HISTORY_ENTRIES = 20;

const RUNTIME_FORBIDDEN_SELECTOR =
  "script, style, iframe, object, embed, form, svg, math, template, meta, base, link, applet, frame, frameset";
const RUNTIME_BLOCKED_ATTRS = new Set([
  "srcdoc",
  "formaction",
  "background",
  "dynsrc",
  "lowsrc",
]);
const RUNTIME_URL_ATTRS = new Set([
  "href",
  "src",
  "xlink:href",
  "action",
  "poster",
  "cite",
]);

/**
 * Sanitize rich HTML using Foundry `cleanHTML`, `DOMParser` DOM stripping when available,
 * and the pure-JS fallback sanitizer.
 * @param {string} html
 * @returns {string}
 */
function sanitizeRuntimeHtml(html) {
  if (typeof html !== "string" || !html) return "";
  let current = html;
  const cleanHTML = typeof foundry !== "undefined" ? foundry?.utils?.cleanHTML : undefined;
  if (typeof cleanHTML === "function") {
    current = String(cleanHTML(current) ?? "");
  }
  if (typeof DOMParser === "function") {
    const doc = new DOMParser().parseFromString(current, "text/html");
    if (doc?.body) {
      for (const bad of doc.body.querySelectorAll(RUNTIME_FORBIDDEN_SELECTOR)) {
        bad.remove();
      }
      for (const node of doc.body.querySelectorAll("*")) {
        for (const attr of [...node.attributes]) {
          const name = attr.name.toLowerCase();
          if (name.startsWith("on") || RUNTIME_BLOCKED_ATTRS.has(name)) {
            node.removeAttribute(attr.name);
            continue;
          }
          if (RUNTIME_URL_ATTRS.has(name) && !isSafeHtmlAttributeUrl(attr.value)) {
            node.removeAttribute(attr.name);
          }
        }
      }
      return doc.body.innerHTML;
    }
  }
  return sanitizeHtmlFallback(current);
}

/**
 * @param {string} tag
 * @param {string | null} [text]
 * @param {string | null} [cls]
 * @returns {HTMLElement}
 */
function el(tag, text = null, cls = null) {
  const node = document.createElement(tag);
  if (text !== null && text !== undefined) node.textContent = String(text);
  if (cls) node.className = cls;
  return node;
}

/**
 * Parse a cold Compendium UUID (4/5-segment primary or 6/7-segment embedded JournalEntryPage)
 * into its primary lookup UUID and optional page ID.
 * @param {unknown} rawUuid
 * @returns {{ primaryUuid: string, pageId: string | null } | null}
 */
export function resolveColdTargetUuid(rawUuid) {
  if (typeof rawUuid !== "string" || !rawUuid.trim()) return null;
  const trimmed = rawUuid.trim();
  const parsed = parseCompendiumUuid(trimmed);
  if (!parsed) return null;
  const primaryUuid = parsed.docType
    ? `Compendium.${parsed.moduleId}.${parsed.packName}.${parsed.docType}.${parsed.docId}`
    : `Compendium.${parsed.moduleId}.${parsed.packName}.${parsed.docId}`;
  const segments = trimmed.split(".");
  const pageId =
    segments.length >= 7 && segments[5] === "JournalEntryPage" && segments[6]
      ? segments[6]
      : parsed.docType === null &&
          segments.length >= 6 &&
          segments[4] === "JournalEntryPage" &&
          segments[5]
        ? segments[5]
        : null;
  return { primaryUuid, pageId };
}

/**
 * @returns {typeof foundry.applications.api.ApplicationV2}
 */
function getApplicationV2Base() {
  return /** @type {typeof foundry.applications.api.ApplicationV2} */ (
    typeof foundry !== "undefined" && foundry?.applications?.api?.ApplicationV2
      ? foundry.applications.api.ApplicationV2
      : class {}
  );
}

/**
 * @param {number} bytes
 * @returns {string}
 */
function formatByteSize(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

/**
 * Build the read-only Foundry V13 ApplicationV2 class for inspecting cold vault entries
 * without writing documents to the world database or holding raw shard references.
 * @param {{
 *   loadPreview: (uuid: string, options?: { snapshotId?: string | null }) => Promise<{
 *     model: ColdPreviewModel,
 *     read: { fromCache: boolean, shardBytes: number, cached: boolean },
 *   }>,
 *   lookupCatalogEntry: (uuid: string, options?: { snapshotId?: string | null }) => Promise<ColdIndexEntry | null>,
 *   getCacheStats: () => LruCacheStats,
 *   onThaw?: (uuid: string, options?: ThawOptions) => Promise<ThawResult>,
 *   findExistingWorldDocument?: (sourceUuid: string, documentType: string) => { uuid: string, id: string, document: unknown } | null,
 *   canThawDocumentType?: (docType: string) => boolean,
 *   notify?: (level: "info" | "warn" | "error", msg: string) => void,
 *   getUser?: () => { isGM?: boolean } | null | undefined,
 *   getRoute?: (relPath: string) => string,
 *   localize?: (key: string) => string,
 *   format?: (key: string, data?: Record<string, unknown>) => string,
 * }} deps
 */
export function createColdPreviewAppClass(deps) {
  const {
    loadPreview,
    lookupCatalogEntry,
    getCacheStats,
    onThaw = null,
    findExistingWorldDocument = null,
    canThawDocumentType = () => true,
    notify = (level, msg) => (typeof ui !== "undefined" ? ui?.notifications?.[level]?.(msg) : undefined),
    getUser = () => (typeof game !== "undefined" ? game?.user : undefined),
    getRoute,
    localize = key => (typeof game !== "undefined" ? game?.i18n?.localize?.(key) ?? key : key),
    format = (key, data = {}) => {
      const i18n = typeof game !== "undefined" ? game?.i18n : undefined;
      if (typeof i18n?.format === "function") {
        /** @type {Record<string, string>} */
        const formatted = {};
        for (const [k, v] of Object.entries(data)) {
          if (v !== undefined) formatted[k] = String(v);
        }
        return i18n.format(key, formatted);
      }
      return localize(key);
    },
  } = deps;

  const t = (/** @type {string} */ key) => localize(key);
  const tf = (/** @type {string} */ key, /** @type {Record<string, unknown>} */ data) => format(key, data);

  /**
   * @param {string | null | undefined} src
   * @returns {string | null}
   */
  function mediaUrl(src) {
    const safe = sanitizeMediaPath(src);
    if (!safe) return null;
    if (/^(https?:)?\//i.test(safe)) return safe;
    return resolveDataRoute(safe, getRoute);
  }

  /**
   * Enrich Foundry HTML with TextEditor when running inside Foundry V13, then sanitize safely.
   * @param {string} rawHtml
   * @returns {Promise<string>}
   */
  async function enrichRichHtml(rawHtml) {
    const preSanitized = sanitizeRuntimeHtml(rawHtml);
    if (!preSanitized) return "";
    const v13Enrich =
      typeof foundry !== "undefined" ? foundry?.applications?.ux?.TextEditor?.implementation?.enrichHTML : undefined;
    const legacyEnrich = (
      /** @type {{ TextEditor?: { enrichHTML?: (content: string, options?: Record<string, unknown>) => Promise<string> } }} */ (
        globalThis
      )
    ).TextEditor?.enrichHTML;
    const enrichFn = typeof v13Enrich === "function" ? v13Enrich : typeof legacyEnrich === "function" ? legacyEnrich : null;
    if (!enrichFn) {
      return preSanitized;
    }
    try {
      const enriched = await enrichFn(preSanitized, {
        secrets: Boolean(getUser()?.isGM),
        rolls: false,
      });
      return sanitizeRuntimeHtml(enriched);
    } catch {
      return preSanitized;
    }
  }

  const BaseApp = getApplicationV2Base();

  return class ColdPreviewApp extends BaseApp {
    static DEFAULT_OPTIONS = {
      id: "cold-fish-preview",
      classes: ["cold-fish-app", "cold-fish-preview"],
      window: {
        title: "COLDFISH.Preview.Title",
        icon: "fa-solid fa-snowflake",
        resizable: true,
        minimizable: true,
      },
      position: {
        width: 680,
        height: 640,
      },
    };

    /**
     * @param {foundry.applications.api.ApplicationV2.DefaultOptions} [options]
     */
    constructor(options = {}) {
      super(options);
      /** @type {ColdPreviewModel | null} */
      this._model = null;
      /** @type {string | null} */
      this._renderedKey = null;
      /** @type {{ fromCache: boolean, shardBytes: number, cached: boolean, snapshotId: string | null } | null} */
      this._meta = null;
      /** @type {string | null} */
      this._activePageId = null;
      /** @type {"hero" | "thumb"} */
      this._sceneView = "hero";
      /** @type {Array<{ uuid: string, snapshotId: string | null }>} */
      this._history = [];
      /** @type {string | null} */
      this._error = null;
      /** @type {{ level: "info" | "warn" | "error", text: string } | null} */
      this._notice = null;
      this._loading = false;
      this._thawing = false;
      this._requestSeq = 0;
    }

    /**
     * Load a cold vault entry on demand and render its read-only preview.
     * On initial open, rejections propagate so invalid calls surface clearly to callers.
     * @param {string} uuid
     * @param {{ snapshotId?: string | null, pushHistory?: boolean, pageId?: string | null }} [options]
     * @returns {Promise<ColdPreviewModel>}
     */
    async showUuid(uuid, options = {}) {
      const { snapshotId = null, pushHistory = false, pageId = null } = options;
      const reqId = ++this._requestSeq;

      if (pushHistory && this._model && this._model.uuid !== uuid) {
        this._history.push({
          uuid: this._model.uuid,
          snapshotId: this._meta?.snapshotId ?? this._model.snapshotId,
        });
        if (this._history.length > MAX_HISTORY_ENTRIES) {
          this._history.shift();
        }
      }

      this._error = null;
      this._notice = null;
      const wasRendered = Boolean(this.rendered);
      if (wasRendered) {
        this._loading = true;
        await this.render(true);
      }

      try {
        const { model, read } = await loadPreview(uuid, { snapshotId });
        if (reqId !== this._requestSeq) {
          return model;
        }
        this._model = model;
        this._meta = {
          fromCache: read.fromCache,
          shardBytes: read.shardBytes,
          cached: read.cached,
          snapshotId: model.snapshotId,
        };
        this._activePageId = pageId ?? model.journal?.pages[0]?.id ?? null;
        this._sceneView = model.scene?.backgroundSrc ? "hero" : "thumb";
        this._loading = false;
        await this.render(true);
        return model;
      } catch (err) {
        if (reqId === this._requestSeq) {
          this._loading = false;
          if (!wasRendered) {
            throw err;
          }
          this._error = err instanceof Error ? err.message : String(err);
          await this.render(true);
        }
        throw err;
      }
    }

    /**
     * Step back to the previous previewed cold UUID without keeping past view models in memory.
     */
    async goBack() {
      const prev = this._history.pop();
      if (!prev) return;
      try {
        await this.showUuid(prev.uuid, { snapshotId: prev.snapshotId, pushHistory: false });
      } catch {
        // Error state already rendered inside open window
      }
    }

    /**
     * Render rich Foundry HTML, sanitize media paths, and bind in-place cold UUID navigation links.
     * @param {string} rawHtml
     * @param {string} emptyFallback
     * @param {string | null} snapshotId
     * @returns {Promise<HTMLElement>}
     */
    async _renderRichBlock(rawHtml, emptyFallback, snapshotId) {
      const container = el("div", null, "cf-rich-html");
      if (!rawHtml || !rawHtml.trim()) {
        container.append(el("p", emptyFallback, "cf-muted"));
        return container;
      }

      container.innerHTML = await enrichRichHtml(rawHtml);

      for (const imgNode of container.querySelectorAll("img")) {
        const rawSrc = imgNode.getAttribute("src");
        if (isSafeRasterDataUri(rawSrc)) {
          imgNode.setAttribute("loading", "lazy");
          continue;
        }
        const resolved = mediaUrl(rawSrc);
        if (resolved) {
          imgNode.setAttribute("src", resolved);
          imgNode.setAttribute("loading", "lazy");
        } else {
          imgNode.removeAttribute("src");
        }
      }

      const links = [...container.querySelectorAll("a[data-uuid], a.content-link")];
      await Promise.all(
        links.map(async link => {
          const target = resolveColdTargetUuid(link.getAttribute("data-uuid"));
          if (!target) return;
          const entry = await lookupCatalogEntry(target.primaryUuid, { snapshotId });
          if (!entry) return;

          link.classList.remove("broken", "content-link");
          link.classList.add("cf-cold-link");
          link.setAttribute("href", "#");
          link.setAttribute("data-cf-uuid", entry.uuid);
          link.setAttribute("title", t("COLDFISH.Preview.ColdLinkHint"));
          if (target.pageId) {
            link.setAttribute("data-cf-page-id", target.pageId);
          }

          const iconNode = link.querySelector("i");
          if (iconNode) {
            iconNode.className = "fa-solid fa-snowflake";
          }

          link.addEventListener("click", event => {
            event.preventDefault();
            event.stopPropagation();
            void this.showUuid(entry.uuid, {
              snapshotId,
              pushHistory: true,
              pageId: target.pageId,
            });
          });
        }),
      );

      return container;
    }

    /**
     * @param {ColdPreviewModel} model
     * @param {ColdPreviewItemSection} item
     * @returns {Promise<HTMLElement>}
     */
    async _renderItemBody(model, item) {
      const wrap = el("div", null, "cf-section-stack");
      const metaRows = [
        [t("COLDFISH.Preview.Item.Identifier"), item.identifier],
        [t("COLDFISH.Preview.Item.Rarity"), item.rarity],
        [t("COLDFISH.Preview.Item.Price"), item.price],
        [t("COLDFISH.Preview.Item.Weight"), item.weight],
        [t("COLDFISH.Preview.Item.Attunement"), item.attunement],
        [t("COLDFISH.Preview.Item.SpellLevel"), item.spellLevel !== null ? String(item.spellLevel) : null],
        [t("COLDFISH.Preview.Item.School"), item.spellSchool],
        [t("COLDFISH.Preview.Item.Activation"), item.activation],
        [t("COLDFISH.Preview.Item.Range"), item.range],
        [t("COLDFISH.Preview.Item.Duration"), item.duration],
        [t("COLDFISH.Preview.Item.Advancements"), item.advancementCount > 0 ? String(item.advancementCount) : null],
      ].filter((pair) => Boolean(pair[1]));

      if (metaRows.length > 0) {
        const grid = el("dl", null, "cf-kv-grid");
        for (const [label, value] of metaRows) {
          grid.append(el("dt", label), el("dd", String(value)));
        }
        wrap.append(grid);
      }

      if (item.properties.length > 0) {
        const propsRow = el("div", null, "cf-pill-row");
        propsRow.append(el("span", `${t("COLDFISH.Preview.Item.Properties")}:`, "cf-pill-label"));
        for (const prop of item.properties) {
          propsRow.append(el("span", prop, "cf-pill"));
        }
        wrap.append(propsRow);
      }

      const descPanel = el("section", null, "cf-panel");
      descPanel.append(el("h3", t("COLDFISH.Preview.Item.Description"), "cf-panel-title"));
      descPanel.append(
        await this._renderRichBlock(
          item.descriptionHtml,
          t("COLDFISH.Preview.EmptyDescription"),
          model.snapshotId,
        ),
      );
      wrap.append(descPanel);

      if (item.activities.length > 0) {
        const actPanel = el("section", null, "cf-panel");
        actPanel.append(el("h3", t("COLDFISH.Preview.Item.Activities"), "cf-panel-title"));
        const list = el("ul", null, "cf-compact-list");
        for (const act of item.activities) {
          list.append(el("li", `${act.name} (${act.type})`));
        }
        actPanel.append(list);
        wrap.append(actPanel);
      }

      if (item.effects.length > 0) {
        const effPanel = el("section", null, "cf-panel");
        effPanel.append(el("h3", t("COLDFISH.Preview.Item.Effects"), "cf-panel-title"));
        const list = el("ul", null, "cf-compact-list");
        for (const eff of item.effects) {
          list.append(el("li", eff.disabled ? `${eff.name} [off]` : eff.name));
        }
        effPanel.append(list);
        wrap.append(effPanel);
      }

      return wrap;
    }

    /**
     * @param {ColdPreviewModel} model
     * @param {ColdPreviewActorSection} actor
     * @returns {Promise<HTMLElement>}
     */
    async _renderActorBody(model, actor) {
      const wrap = el("div", null, "cf-section-stack");

      const statRows = [
        [t("COLDFISH.Preview.Actor.Type"), [actor.size, actor.creatureType].filter(Boolean).join(" ")],
        [t("COLDFISH.Preview.Actor.Alignment"), actor.alignment],
        [t("COLDFISH.Preview.Actor.AC"), actor.ac],
        [
          t("COLDFISH.Preview.Actor.HP"),
          actor.hp.max != null
            ? `${actor.hp.value ?? actor.hp.max}/${actor.hp.max}${actor.hp.formula ? ` (${actor.hp.formula})` : ""}`
            : actor.hp.formula,
        ],
        [
          t("COLDFISH.Preview.Actor.CR"),
          actor.cr !== null ? (actor.xp !== null ? `${actor.cr} (${actor.xp} XP)` : actor.cr) : null,
        ],
        [t("COLDFISH.Preview.Actor.Movement"), actor.movement],
        [t("COLDFISH.Preview.Actor.Senses"), actor.senses],
        [t("COLDFISH.Preview.Actor.Languages"), actor.languages],
        [t("COLDFISH.Preview.Actor.Resistances"), actor.resistances],
        [t("COLDFISH.Preview.Actor.Immunities"), actor.immunities],
        [t("COLDFISH.Preview.Actor.ConditionImmunities"), actor.conditionImmunities],
      ].filter((pair) => Boolean(pair[1]));

      if (statRows.length > 0) {
        const grid = el("dl", null, "cf-kv-grid");
        for (const [label, value] of statRows) {
          grid.append(el("dt", label), el("dd", String(value)));
        }
        wrap.append(grid);
      }

      const abGrid = el("div", null, "cf-ability-grid");
      for (const ab of actor.abilities) {
        const card = el("div", null, "cf-ability-card");
        const modText = ab.mod >= 0 ? `+${ab.mod}` : String(ab.mod);
        card.append(el("div", t(ab.labelKey), "cf-ability-label"));
        card.append(el("div", `${ab.value} (${modText})`, "cf-ability-score"));
        if (ab.save !== null) {
          const saveText = ab.save >= 0 ? `+${ab.save}` : String(ab.save);
          card.append(el("div", `ST ${saveText}`, "cf-ability-save"));
        }
        abGrid.append(card);
      }
      wrap.append(abGrid);

      const groupDefs = [
        [t("COLDFISH.Preview.Actor.Actions"), actor.embeddedItems.actions],
        [t("COLDFISH.Preview.Actor.Spells"), actor.embeddedItems.spells],
        [t("COLDFISH.Preview.Actor.Features"), actor.embeddedItems.features],
        [t("COLDFISH.Preview.Actor.Equipment"), actor.embeddedItems.equipment],
      ];
      for (const [heading, items] of groupDefs) {
        if (!Array.isArray(items) || items.length === 0) continue;
        const panel = el("section", null, "cf-panel");
        panel.append(el("h3", `${heading} (${items.length})`, "cf-panel-title"));
        const list = el("ul", null, "cf-actor-items");
        for (const entry of items) {
          const li = el("li", null, "cf-actor-item-row");
          const itemImg = mediaUrl(entry.img);
          if (itemImg) {
            const thumb = document.createElement("img");
            thumb.src = itemImg;
            thumb.alt = entry.name;
            thumb.className = "cf-mini-icon";
            thumb.loading = "lazy";
            li.append(thumb);
          }
          li.append(el("span", entry.name, "cf-actor-item-name"));
          li.append(el("span", entry.type, "cf-actor-item-type"));
          list.append(li);
        }
        panel.append(list);
        wrap.append(panel);
      }

      if (actor.biographyHtml) {
        const bioPanel = el("section", null, "cf-panel");
        bioPanel.append(el("h3", t("COLDFISH.Preview.Actor.Biography"), "cf-panel-title"));
        bioPanel.append(
          await this._renderRichBlock(
            actor.biographyHtml,
            t("COLDFISH.Preview.EmptyDescription"),
            model.snapshotId,
          ),
        );
        wrap.append(bioPanel);
      }

      return wrap;
    }

    /**
     * @param {ColdPreviewModel} model
     * @param {ColdPreviewJournalSection} journal
     * @returns {Promise<HTMLElement>}
     */
    async _renderJournalBody(model, journal) {
      const wrap = el("div", null, "cf-section-stack");
      if (journal.pages.length === 0) {
        wrap.append(el("p", t("COLDFISH.Preview.Journal.Empty"), "cf-muted"));
        return wrap;
      }

      let activePage =
        journal.pages.find(p => p.id === this._activePageId) ?? journal.pages[0];
      this._activePageId = activePage.id;

      const tabs = el("div", null, "cf-page-tabs");
      const bodyHost = el("section", null, "cf-panel cf-journal-page");
      let pageRenderSeq = 0;

      const renderActivePage = async () => {
        const seq = ++pageRenderSeq;
        const page = activePage;
        const titleEl = el("h3", page.name, "cf-panel-title");
        if (page.type === "text") {
          const richBlock = await this._renderRichBlock(
            page.textHtml,
            t("COLDFISH.Preview.EmptyDescription"),
            model.snapshotId,
          );
          if (seq !== pageRenderSeq) return;
          bodyHost.replaceChildren(titleEl, richBlock);
          return;
        }
        if (seq !== pageRenderSeq) return;
        const children = [titleEl];
        if (page.type === "image") {
          const imgSrc = mediaUrl(page.imageSrc);
          if (imgSrc) {
            const imgNode = document.createElement("img");
            imgNode.src = imgSrc;
            imgNode.alt = page.caption ?? page.name;
            imgNode.className = "cf-journal-image";
            children.push(imgNode);
          }
          if (page.caption) {
            children.push(el("p", page.caption, "cf-muted"));
          }
        } else {
          const msg = `${t("COLDFISH.Preview.Journal.UnsupportedPage")} (${page.type})`;
          children.push(el("p", msg, "cf-muted"));
          if (page.src) {
            children.push(el("p", page.src, "cf-mono-path"));
          }
        }
        bodyHost.replaceChildren(...children);
      };

      for (const page of journal.pages) {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = `cf-tab-btn${page.id === activePage.id ? " is-active" : ""}`;
        btn.textContent = page.name;
        btn.addEventListener("click", () => {
          this._activePageId = page.id;
          activePage = page;
          for (const child of tabs.children) {
            child.classList.toggle("is-active", child === btn);
          }
          void renderActivePage();
        });
        tabs.append(btn);
      }

      wrap.append(tabs);
      await renderActivePage();
      wrap.append(bodyHost);
      return wrap;
    }

    /**
     * @param {ColdPreviewModel} model
     * @param {ColdPreviewRollTableSection} rollTable
     * @returns {Promise<HTMLElement>}
     */
    async _renderRollTableBody(model, rollTable) {
      const wrap = el("div", null, "cf-section-stack");

      const metaRows = [
        [t("COLDFISH.Preview.RollTable.Formula"), rollTable.formula ?? "—"],
        [
          t("COLDFISH.Preview.RollTable.Replacement"),
          rollTable.replacement ? t("COLDFISH.Preview.RollTable.Yes") : t("COLDFISH.Preview.RollTable.No"),
        ],
        [
          t("COLDFISH.Preview.RollTable.DisplayRoll"),
          rollTable.displayRoll ? t("COLDFISH.Preview.RollTable.Yes") : t("COLDFISH.Preview.RollTable.No"),
        ],
      ];
      const grid = el("dl", null, "cf-kv-grid");
      for (const [label, value] of metaRows) {
        grid.append(el("dt", label), el("dd", String(value)));
      }
      wrap.append(grid);

      if (rollTable.descriptionHtml) {
        const desc = el("section", null, "cf-panel");
        desc.append(
          await this._renderRichBlock(
            rollTable.descriptionHtml,
            t("COLDFISH.Preview.EmptyDescription"),
            model.snapshotId,
          ),
        );
        wrap.append(desc);
      }

      if (rollTable.results.length === 0) {
        wrap.append(el("p", t("COLDFISH.Preview.RollTable.Empty"), "cf-muted"));
        return wrap;
      }

      const table = el("table", null, "cf-rolltable");
      const thead = el("thead");
      const headRow = el("tr");
      headRow.append(
        el("th", t("COLDFISH.Preview.RollTable.Range")),
        el("th", t("COLDFISH.Preview.RollTable.Result")),
      );
      thead.append(headRow);
      table.append(thead);

      const tbody = el("tbody");
      for (const res of rollTable.results) {
        const row = el("tr");
        row.append(el("td", res.rangeLabel, "cf-range-cell"));
        const cell = el("td", null, "cf-result-cell");
        const rowFlex = el("div", null, "cf-result-line");
        const iconUrl = mediaUrl(res.img);
        if (iconUrl) {
          const imgNode = document.createElement("img");
          imgNode.src = iconUrl;
          imgNode.alt = res.text;
          imgNode.className = "cf-mini-icon";
          imgNode.loading = "lazy";
          rowFlex.append(imgNode);
        }

        const coldTarget = resolveColdTargetUuid(res.documentUuid);
        const linkedEntry = coldTarget
          ? await lookupCatalogEntry(coldTarget.primaryUuid, { snapshotId: model.snapshotId })
          : null;
        if (linkedEntry) {
          const link = el("a", res.text || linkedEntry.name, "cf-cold-link");
          link.setAttribute("href", "#");
          link.setAttribute("data-cf-uuid", linkedEntry.uuid);
          link.addEventListener("click", event => {
            event.preventDefault();
            void this.showUuid(linkedEntry.uuid, {
              snapshotId: model.snapshotId,
              pushHistory: true,
              pageId: coldTarget?.pageId ?? null,
            });
          });
          rowFlex.append(link);
        } else {
          rowFlex.append(el("span", res.text || "—"));
        }

        cell.append(rowFlex);
        if (res.descriptionHtml) {
          cell.append(await this._renderRichBlock(res.descriptionHtml, "", model.snapshotId));
        }
        row.append(cell);
        tbody.append(row);
      }
      table.append(tbody);
      wrap.append(table);
      return wrap;
    }

    /**
     * @param {ColdPreviewModel} model
     * @param {ColdPreviewSceneSection} scene
     * @returns {HTMLElement}
     */
    _renderSceneBody(model, scene) {
      const wrap = el("div", null, "cf-section-stack");

      const hasHero = Boolean(scene.backgroundSrc);
      const hasThumb = Boolean(scene.thumb);
      if (hasHero && hasThumb && scene.backgroundSrc !== scene.thumb) {
        const toggleRow = el("div", null, "cf-page-tabs");
        const btnHero = document.createElement("button");
        btnHero.type = "button";
        btnHero.textContent = t("COLDFISH.Preview.Scene.ViewBackground");
        btnHero.className = `cf-tab-btn${this._sceneView === "hero" ? " is-active" : ""}`;

        const btnThumb = document.createElement("button");
        btnThumb.type = "button";
        btnThumb.textContent = t("COLDFISH.Preview.Scene.ViewThumb");
        btnThumb.className = `cf-tab-btn${this._sceneView === "thumb" ? " is-active" : ""}`;

        const imgWrap = el("div", null, "cf-scene-media");
        const renderImg = () => {
          imgWrap.replaceChildren();
          const chosen = this._sceneView === "thumb" ? scene.thumb : scene.backgroundSrc;
          const url = mediaUrl(chosen);
          if (url) {
            const img = document.createElement("img");
            img.src = url;
            img.alt = model.name;
            img.className = "cf-scene-image";
            imgWrap.append(img);
          }
          btnHero.classList.toggle("is-active", this._sceneView === "hero");
          btnThumb.classList.toggle("is-active", this._sceneView === "thumb");
        };
        btnHero.addEventListener("click", () => {
          this._sceneView = "hero";
          renderImg();
        });
        btnThumb.addEventListener("click", () => {
          this._sceneView = "thumb";
          renderImg();
        });
        toggleRow.append(btnHero, btnThumb);
        renderImg();
        wrap.append(toggleRow, imgWrap);
      } else {
        const chosen = scene.backgroundSrc ?? scene.thumb;
        const url = mediaUrl(chosen);
        if (url) {
          const imgWrap = el("div", null, "cf-scene-media");
          const img = document.createElement("img");
          img.src = url;
          img.alt = model.name;
          img.className = "cf-scene-image";
          imgWrap.append(img);
          wrap.append(imgWrap);
        } else {
          wrap.append(el("p", t("COLDFISH.Preview.Scene.NoImage"), "cf-muted"));
        }
      }

      const gridText =
        scene.gridSize !== null
          ? `${scene.gridSize}px${scene.gridDistance ? ` (${scene.gridDistance} ${scene.gridUnits ?? ""})` : ""}`.trim()
          : null;
      const metaRows = [
        [
          t("COLDFISH.Preview.Scene.Dimensions"),
          scene.width !== null && scene.height !== null ? `${scene.width} x ${scene.height}` : null,
        ],
        [t("COLDFISH.Preview.Scene.Grid"), gridText],
        [t("COLDFISH.Preview.Scene.Darkness"), String(scene.darkness)],
        [
          t("COLDFISH.Preview.Scene.TokenVision"),
          scene.tokenVision ? t("COLDFISH.Preview.RollTable.Yes") : t("COLDFISH.Preview.RollTable.No"),
        ],
      ].filter((pair) => Boolean(pair[1]));
      if (metaRows.length > 0) {
        const kv = el("dl", null, "cf-kv-grid");
        for (const [label, value] of metaRows) {
          kv.append(el("dt", label), el("dd", String(value)));
        }
        wrap.append(kv);
      }

      const countsGrid = el("div", null, "cf-counts-grid");
      const countDefs = [
        [t("COLDFISH.Preview.Scene.Count.Walls"), scene.counts.walls],
        [t("COLDFISH.Preview.Scene.Count.Lights"), scene.counts.lights],
        [t("COLDFISH.Preview.Scene.Count.Tokens"), scene.counts.tokens],
        [t("COLDFISH.Preview.Scene.Count.Notes"), scene.counts.notes],
        [t("COLDFISH.Preview.Scene.Count.Sounds"), scene.counts.sounds],
        [t("COLDFISH.Preview.Scene.Count.Tiles"), scene.counts.tiles],
        [t("COLDFISH.Preview.Scene.Count.Drawings"), scene.counts.drawings],
        [t("COLDFISH.Preview.Scene.Count.Regions"), scene.counts.regions],
      ];
      for (const [label, count] of countDefs) {
        const card = el("div", null, "cf-count-card");
        card.append(el("div", String(count), "cf-count-val"));
        card.append(el("div", String(label), "cf-count-label"));
        countsGrid.append(card);
      }
      wrap.append(countsGrid);

      if (scene.notes.length > 0) {
        const panel = el("section", null, "cf-panel");
        panel.append(el("h3", t("COLDFISH.Preview.Scene.Notes"), "cf-panel-title"));
        const list = el("ul", null, "cf-compact-list");
        for (const note of scene.notes) {
          list.append(el("li", note.text || note.entryId || "Note"));
        }
        panel.append(list);
        wrap.append(panel);
      }

      return wrap;
    }

    /**
     * @returns {Promise<HTMLElement>}
     */
    async _renderHTML() {
      const root = el("div", null, "cold-fish-preview-root");

      if (this._loading && !this._model) {
        root.append(el("div", t("COLDFISH.Preview.Loading"), "cf-banner"));
        return root;
      }

      if (this._error && !this._model) {
        const bar = el("div", null, "cf-toolbar");
        if (this._history.length > 0) {
          const backBtn = el("button", t("COLDFISH.Preview.Back"), "cf-btn");
          backBtn.addEventListener("click", () => void this.goBack());
          bar.append(backBtn);
        }
        root.append(bar, el("div", this._error, "cf-banner cf-banner-error"));
        return root;
      }

      const model = this._model;
      if (!model) {
        root.append(el("div", t("COLDFISH.Preview.Loading"), "cf-banner"));
        return root;
      }
      root.setAttribute("data-cf-preview-key", `${model.snapshotId}:${model.uuid}`);

      const toolbar = el("div", null, "cf-toolbar");
      if (this._history.length > 0) {
        const backBtn = document.createElement("button");
        backBtn.type = "button";
        backBtn.className = "cf-btn";
        backBtn.textContent = `← ${t("COLDFISH.Preview.Back")}`;
        backBtn.addEventListener("click", () => void this.goBack());
        toolbar.append(backBtn);
      }
      toolbar.append(el("div", t("COLDFISH.Preview.ReadOnlyBanner"), "cf-readonly-notice"));

      const actions = el("div", null, "cf-toolbar-actions");
      const existing = findExistingWorldDocument
        ? findExistingWorldDocument(model.uuid, model.documentType)
        : null;
      if (existing) {
        actions.append(el("span", t("COLDFISH.Thaw.Badge.InWorld"), "cf-thawed-badge"));
        const openBtn = document.createElement("button");
        openBtn.type = "button";
        openBtn.className = "cf-btn";
        openBtn.setAttribute("data-action", "open-world");
        openBtn.textContent = t("COLDFISH.Thaw.Button.OpenWorld");
        openBtn.addEventListener("click", () => {
          const sheet = /** @type {{ sheet?: { render?: (force?: boolean) => unknown } } | null} */ (
            existing.document
          )?.sheet;
          sheet?.render?.(true);
        });
        actions.append(openBtn);
      }

      if (onThaw) {
        const supported = isSupportedThawDocumentType(model.documentType);
        const permitted = supported && canThawDocumentType(model.documentType);
        const thawBtn = document.createElement("button");
        thawBtn.type = "button";
        thawBtn.className = "cf-btn cf-btn-primary";
        thawBtn.setAttribute("data-action", "thaw");
        thawBtn.disabled = this._thawing || !permitted;
        thawBtn.textContent = this._thawing
          ? t("COLDFISH.Thaw.Button.Thawing")
          : t("COLDFISH.Thaw.Button.Thaw");
        if (!supported) {
          thawBtn.title = tf("COLDFISH.Thaw.UnsupportedReason", { type: model.documentType });
        } else if (!permitted) {
          thawBtn.title = t("COLDFISH.Thaw.Error.PermissionDenied");
        }
        thawBtn.addEventListener("click", async () => {
          if (this._thawing || !permitted) return;
          const targetUuid = model.uuid;
          this._thawing = true;
          this._error = null;
          this._notice = null;
          await this.render(true);
          try {
            const res = await onThaw(targetUuid, {
              snapshotId: model.snapshotId,
              openSheet: true,
            });
            const msg = tf("COLDFISH.Thaw.Success", {
              created: res.createdCount,
              reused: res.reusedCount,
            });
            if (this._model?.uuid === targetUuid) {
              this._notice = { level: "info", text: msg };
            }
            notify("info", msg);
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            if (this._model?.uuid === targetUuid) {
              this._error = msg;
            }
            notify("error", msg);
          } finally {
            this._thawing = false;
            if (this.rendered) {
              await this.render(true);
            }
          }
        });
        actions.append(thawBtn);
      }
      if (actions.children.length > 0) {
        toolbar.append(actions);
      }
      root.append(toolbar);

      if (this._notice) {
        root.append(el("div", this._notice.text, "cf-banner cf-banner-success"));
      }
      if (this._error) {
        root.append(el("div", this._error, "cf-banner cf-banner-error"));
      }

      const header = el("header", null, "cf-preview-header");
      const thumbUrl = model.kind === "Scene" ? null : mediaUrl(model.img);
      if (thumbUrl) {
        const imgNode = document.createElement("img");
        imgNode.src = thumbUrl;
        imgNode.alt = model.name;
        imgNode.className = "cf-header-thumb";
        header.append(imgNode);
      }
      if (model.actor?.tokenImg && model.actor.tokenImg !== model.img) {
        const tokenUrl = mediaUrl(model.actor.tokenImg);
        if (tokenUrl) {
          const tok = document.createElement("img");
          tok.src = tokenUrl;
          tok.alt = t("COLDFISH.Preview.Actor.Token");
          tok.className = "cf-header-token";
          header.append(tok);
        }
      }

      const titleCol = el("div", null, "cf-title-col");
      titleCol.append(el("h2", model.name, "cf-preview-title"));
      if (model.originalName && model.originalName !== model.name) {
        titleCol.append(
          el("div", `${t("COLDFISH.Preview.OriginalName")}: ${model.originalName}`, "cf-original-name"),
        );
      }
      const subParts = [`${model.packLabel} · ${model.snapshotId}`];
      if (model.sourceLabel) {
        subParts.push(`${t("COLDFISH.Preview.Source")}: ${model.sourceLabel}`);
      }
      titleCol.append(el("div", subParts.join(" · "), "cf-submeta"));

      const badgeRow = el("div", null, "cf-badge-row");
      for (const badge of model.badges) {
        const chip = el("span", `${t(badge.labelKey)}: ${badge.value}`, "cf-badge");
        badgeRow.append(chip);
      }
      titleCol.append(badgeRow);
      header.append(titleCol);
      root.append(header);

      const mainBody = el("div", null, "cf-preview-body");
      if (model.kind === "Item" && model.item) {
        mainBody.append(await this._renderItemBody(model, model.item));
      } else if (model.kind === "Actor" && model.actor) {
        mainBody.append(await this._renderActorBody(model, model.actor));
      } else if (model.kind === "JournalEntry" && model.journal) {
        mainBody.append(await this._renderJournalBody(model, model.journal));
      } else if (model.kind === "RollTable" && model.rollTable) {
        mainBody.append(await this._renderRollTableBody(model, model.rollTable));
      } else if (model.kind === "Scene" && model.scene) {
        mainBody.append(this._renderSceneBody(model, model.scene));
      } else if (model.generic) {
        if (model.generic.summaryEntries.length > 0) {
          const kv = el("dl", null, "cf-kv-grid");
          for (const row of model.generic.summaryEntries) {
            kv.append(el("dt", row.label), el("dd", row.value));
          }
          mainBody.append(kv);
        }
        mainBody.append(
          await this._renderRichBlock(
            model.generic.descriptionHtml,
            t("COLDFISH.Preview.EmptyDescription"),
            model.snapshotId,
          ),
        );
      }
      root.append(mainBody);

      if (model.deps.length > 0) {
        const depsSection = el("section", null, "cf-panel cf-deps-panel");
        depsSection.append(el("h3", `${t("COLDFISH.Preview.Deps.Title")} (${model.deps.length})`, "cf-panel-title"));
        const depRow = el("div", null, "cf-dep-row");
        for (const dep of model.deps) {
          const btn = document.createElement("button");
          btn.type = "button";
          btn.className = "cf-dep-pill";
          btn.textContent = `${dep.documentType}: ${dep.name}`;
          btn.setAttribute("data-cf-dep-uuid", dep.uuid);
          btn.addEventListener("click", () => {
            void this.showUuid(dep.uuid, { snapshotId: model.snapshotId, pushHistory: true });
          });
          depRow.append(btn);
        }
        depsSection.append(depRow);
        root.append(depsSection);
      }

      const stats = getCacheStats();
      const footer = el("footer", null, "cf-preview-footer");
      const meta = this._meta;
      const hitLabel = !meta
        ? ""
        : !meta.cached
          ? t("COLDFISH.Preview.Telemetry.UncachedOversize")
          : meta.fromCache
            ? t("COLDFISH.Preview.Telemetry.CacheHit")
            : t("COLDFISH.Preview.Telemetry.CacheMiss");
      const leftText = meta
        ? `${hitLabel} · ${t("COLDFISH.Preview.Telemetry.ShardSize")}: ${formatByteSize(meta.shardBytes)}`
        : "";
      const rightText = tf("COLDFISH.Preview.Telemetry.CacheUsage", {
        entries: stats.entries,
        maxEntries: stats.maxEntries,
        used: formatByteSize(stats.bytes),
        budget: formatByteSize(stats.maxBytes),
      });
      footer.append(el("span", leftText), el("span", rightText));
      root.append(footer);

      return root;
    }

    /**
     * @param {HTMLElement} result
     * @param {HTMLElement} content
     */
    _replaceHTML(result, content) {
      const prevRoot = /** @type {(HTMLElement & { scrollTop?: number }) | null} */ (content.children?.[0] ?? null);
      const prevKey = prevRoot?.getAttribute?.("data-cf-preview-key") ?? this._renderedKey;
      const nextKey = result?.getAttribute?.("data-cf-preview-key") ?? null;
      const prevScrollTop =
        prevRoot && prevKey && prevKey === nextKey && typeof prevRoot.scrollTop === "number" && Number.isFinite(prevRoot.scrollTop)
          ? prevRoot.scrollTop
          : 0;
      content.replaceChildren(result);
      const nextRoot = /** @type {HTMLElement & { scrollTop?: number }} */ (result);
      if (nextRoot && typeof nextRoot.scrollTop === "number") {
        nextRoot.scrollTop = Math.max(0, prevScrollTop);
      }
      this._renderedKey = nextKey;
    }

    /**
     * @param {import('fvtt-types/utils').DeepPartial<foundry.applications.api.ApplicationV2.RenderContext>} context
     * @param {import('fvtt-types/utils').DeepPartial<foundry.applications.api.ApplicationV2.RenderOptions>} [options]
     * @returns {Promise<void>}
     */
    _onRender(context, options = {}) {
      const superResult = super._onRender?.(context, options);
      const titleNode = this.element?.querySelector(".window-title");
      if (titleNode) {
        titleNode.textContent = this._model
          ? `${t("COLDFISH.Preview.Title")} · ${this._model.name}`
          : t("COLDFISH.Preview.Title");
      }
      return Promise.resolve(superResult);
    }

    /**
     * Release view state immediately when closed so zero document/model data persists in UI memory.
     * @param {import('fvtt-types/utils').DeepPartial<foundry.applications.api.ApplicationV2.RenderOptions>} [options]
     */
    _onClose(options = {}) {
      super._onClose?.(options);
      this._requestSeq += 1;
      this._model = null;
      this._renderedKey = null;
      this._meta = null;
      this._activePageId = null;
      this._sceneView = "hero";
      this._history = [];
      this._error = null;
      this._notice = null;
      this._loading = false;
      this._thawing = false;
    }
  };
}
