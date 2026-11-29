// @ts-check

/**
 * @typedef {import('../../../types/admission.d.ts').AdmissionBlocker} AdmissionBlocker
 * @typedef {import('../../../types/admission.d.ts').AdmissionDecision} AdmissionDecision
 * @typedef {import('../../../types/admission.d.ts').AdmissionWarning} AdmissionWarning
 * @typedef {import('../../../types/admission.d.ts').InboundFilterResult} InboundFilterResult
 * @typedef {import('../../../types/admission.d.ts').InboundRefEntry} InboundRefEntry
 * @typedef {import('../../../types/admission.d.ts').ModuleAdmissionInput} ModuleAdmissionInput
 */

const PROVENANCE_SUFFIXES = [
  "_stats.compendiumSource",
  "_stats.duplicateSource",
  "flags.core.sourceId",
  "flags.dnd5e.sourceId",
  "flags.plutonium-cn.sourceId",
  "flags.babele.originalId",
];

const NON_BLOCKING_SETTING_KEYS = new Set([
  "truesight.review",
  "quick-insert.indexingDisabled",
]);

/**
 * Strip array brackets (`[]`) so embedded and top-level field paths match uniformly.
 * @param {string} fieldPath
 * @returns {string}
 */
function normalizeFieldPath(fieldPath) {
  return fieldPath.replace(/\[\]/g, "");
}

/**
 * Determine whether a JSON field path stores historical provenance rather than a live runtime link.
 * @param {string} fieldPath
 * @returns {boolean}
 */
export function isProvenanceFieldPath(fieldPath) {
  if (typeof fieldPath !== "string" || !fieldPath) {
    return false;
  }
  const normalized = normalizeFieldPath(fieldPath);
  if (
    normalized === "compendiumSource" ||
    normalized === "duplicateSource" ||
    normalized.endsWith(".compendiumSource") ||
    normalized.endsWith(".duplicateSource")
  ) {
    return true;
  }
  for (const suffix of PROVENANCE_SUFFIXES) {
    if (normalized === suffix || normalized.endsWith(`.${suffix}`)) {
      return true;
    }
  }
  if (normalized.startsWith("flags.cold-fish.") || normalized.includes(".flags.cold-fish.")) {
    return true;
  }
  const libraryIdx = normalized.indexOf("flags.512-library.");
  if (libraryIdx !== -1 && (libraryIdx === 0 || normalized[libraryIdx - 1] === ".")) {
    return normalized.slice(libraryIdx).toLowerCase().includes("source");
  }
  return false;
}

/**
 * Determine whether a world setting key is a known non-blocking index or review cache.
 * @param {string} settingKey
 * @returns {boolean}
 */
export function isNonBlockingSettingKey(settingKey) {
  return typeof settingKey === "string" && NON_BLOCKING_SETTING_KEYS.has(settingKey);
}

/**
 * Separate live runtime inbound references from provenance fields and non-blocking setting caches.
 * @param {readonly InboundRefEntry[]} refs
 * @returns {InboundFilterResult}
 */
export function filterLiveInboundRefs(refs) {
  /** @type {InboundRefEntry[]} */
  const liveRefs = [];
  let ignoredProvenanceCount = 0;
  let ignoredCacheCount = 0;

  for (const entry of refs ?? []) {
    if (entry.settingKey && isNonBlockingSettingKey(entry.settingKey)) {
      ignoredCacheCount += 1;
      continue;
    }
    if (isProvenanceFieldPath(entry.fieldPath)) {
      ignoredProvenanceCount += 1;
      continue;
    }
    liveRefs.push(entry);
  }

  return {
    liveRefs,
    ignoredProvenanceCount,
    ignoredCacheCount,
  };
}

/**
 * Evaluate whether a compendium-bearing module can safely enter the cold tier (Tier 1 or Tier 2).
 * @param {ModuleAdmissionInput} input
 * @returns {AdmissionDecision}
 */
export function evaluateModuleAdmission(input) {
  if (!input || typeof input.moduleId !== "string" || !input.moduleId.trim()) {
    throw new Error("ModuleAdmissionInput requires a non-empty moduleId");
  }

  const customTypes = [...(input.customDocumentTypes ?? [])];
  const requiredBy = [...(input.requiredByEnabled ?? [])];
  const styles = [...(input.styles ?? [])];
  const requires = [...(input.requires ?? [])];
  const scriptPaths = [...(input.scriptPaths ?? [])];
  const { liveRefs, ignoredProvenanceCount, ignoredCacheCount } = filterLiveInboundRefs(input.inboundRefs ?? []);

  /** @type {AdmissionBlocker[]} */
  const blockers = [];
  /** @type {AdmissionWarning[]} */
  const warnings = [];

  if (customTypes.length > 0) {
    blockers.push({
      code: "custom-document-types",
      detail: `Declares custom documentTypes (${customTypes.join(", ")}) that cannot be instantiated when disabled`,
      items: customTypes,
    });
  }

  if (input.scriptClassification === "runtime") {
    blockers.push({
      code: "runtime-script",
      detail: "Registers runtime hooks, APIs, or D&D5e config extensions required by active worlds",
      items: scriptPaths,
    });
  }

  if (requiredBy.length > 0) {
    blockers.push({
      code: "required-by-enabled",
      detail: `Required by enabled module(s): ${requiredBy.join(", ")}`,
      items: requiredBy,
    });
  }

  if (liveRefs.length > 0) {
    const sources = [...new Set(liveRefs.map(ref => ref.sourceModuleOrWorld))];
    blockers.push({
      code: "live-inbound-ref",
      detail: `Targeted by ${liveRefs.length} live inbound reference(s) from ${sources.join(", ")}`,
      items: sources,
    });
  }

  if (input.scriptClassification === "lightweight-glue") {
    warnings.push({
      code: "lightweight-glue-script",
      detail: "Disabling module removes welcome popups, custom journal sheets, or bundled fonts",
      items: scriptPaths,
    });
  }

  if (styles.length > 0) {
    warnings.push({
      code: "module-styles-disabled",
      detail: "Module stylesheets are not loaded while the module remains disabled",
      items: styles,
    });
  }

  if (requires.length > 0) {
    warnings.push({
      code: "upstream-dependency-kept-hot",
      detail: `Upstream dependency (${requires.join(", ")}) should stay active if referenced by thawed documents`,
      items: requires,
    });
  }

  const eligible = blockers.length === 0;
  /** @type {import('../../../types/admission.d.ts').AdmissionTier} */
  const tier = !eligible
    ? "blocked"
    : input.scriptClassification === "lightweight-glue"
      ? "tier2"
      : "tier1";

  return {
    moduleId: input.moduleId,
    tier,
    eligible,
    packCount: input.packCount,
    blockers,
    warnings,
    liveInboundRefs: liveRefs,
    ignoredProvenanceCount,
    ignoredCacheCount,
  };
}
