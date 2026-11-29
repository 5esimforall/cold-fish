import test from "node:test";
import assert from "node:assert/strict";

import {
  evaluateModuleAdmission,
  filterLiveInboundRefs,
  isNonBlockingSettingKey,
  isProvenanceFieldPath,
} from "../module/scripts/domain/admission.mjs";

test("isProvenanceFieldPath and isNonBlockingSettingKey distinguish provenance/caches from live links", () => {
  assert.equal(isProvenanceFieldPath("_stats.compendiumSource"), true);
  assert.equal(isProvenanceFieldPath("actors[].items[]._stats.compendiumSource"), true);
  assert.equal(isProvenanceFieldPath("_stats.duplicateSource"), true);
  assert.equal(isProvenanceFieldPath("flags.core.sourceId"), true);
  assert.equal(isProvenanceFieldPath("flags.dnd5e.sourceId"), true);
  assert.equal(isProvenanceFieldPath("flags.512-library.source"), true);
  assert.equal(isProvenanceFieldPath("flags.cold-fish.sourceUuid"), true);

  assert.equal(isProvenanceFieldPath("system.description.value"), false);
  assert.equal(isProvenanceFieldPath("system.advancement[].configuration.items[].uuid"), false);
  assert.equal(isProvenanceFieldPath("system.activities.dnd5eactivity000.profiles[].uuid"), false);

  assert.equal(isNonBlockingSettingKey("truesight.review"), true);
  assert.equal(isNonBlockingSettingKey("bg3-hud-dnd5e.selectedCPRActionsModern"), false);
});

test("filterLiveInboundRefs ignores provenance fields and review caches while keeping live links", () => {
  const result = filterLiveInboundRefs([
    {
      sourceModuleOrWorld: "512-library",
      sourceDocKey: "!items!abc",
      fieldPath: "_stats.compendiumSource",
      targetUuid: "Compendium.the-griffons-saddlebag-book-2.items.Item.123",
    },
    {
      sourceModuleOrWorld: "512-library",
      sourceDocKey: "!items!def",
      fieldPath: "flags.512-library.source",
      targetUuid: "Compendium.heliana-core.items.Item.456",
    },
    {
      sourceModuleOrWorld: "world:arenae/settings",
      sourceDocKey: "!settings!ts",
      fieldPath: "value",
      settingKey: "truesight.review",
      targetUuid: "Compendium.erevan.erevan-bestiary.Actor.789",
    },
    {
      sourceModuleOrWorld: "world:arenae/actors",
      sourceDocKey: "!actors.items!pc1.feat1",
      fieldPath: "system.advancement.abc.configuration.items[].uuid",
      targetUuid: "Compendium.-pugilist.Pugilist-1.Item.xyz",
    },
  ]);

  assert.equal(result.ignoredProvenanceCount, 2);
  assert.equal(result.ignoredCacheCount, 1);
  assert.equal(result.liveRefs.length, 1);
  assert.equal(result.liveRefs[0].targetUuid, "Compendium.-pugilist.Pugilist-1.Item.xyz");
});

test("evaluateModuleAdmission approves Tier 1 zero-JS modules even with provenance-only hits", () => {
  const decision = evaluateModuleAdmission({
    moduleId: "the-griffons-saddlebag-book-2-magic-items-and-player-options",
    packCount: 3,
    scriptClassification: "none",
    inboundRefs: [
      {
        sourceModuleOrWorld: "512-library",
        sourceDocKey: "!items!x1",
        fieldPath: "_stats.compendiumSource",
        targetUuid: "Compendium.the-griffons-saddlebag-book-2-magic-items-and-player-options.items.Item.1",
      },
    ],
  });

  assert.equal(decision.tier, "tier1");
  assert.equal(decision.eligible, true);
  assert.deepEqual(decision.blockers, []);
  assert.deepEqual(decision.warnings, []);
  assert.equal(decision.ignoredProvenanceCount, 1);
});

test("evaluateModuleAdmission approves Tier 2 lightweight-glue modules with explicit warnings", () => {
  const decision = evaluateModuleAdmission({
    moduleId: "larsene-ledger-treasures-and-trinkets",
    packCount: 33,
    scriptClassification: "lightweight-glue",
    scriptPaths: ["dist/larsene-ledger-treasures-and-trinkets.js"],
    styles: ["dist/larsene-ledger-treasures-and-trinkets.css"],
    requires: [],
    requiredByEnabled: [],
    inboundRefs: [],
  });

  assert.equal(decision.tier, "tier2");
  assert.equal(decision.eligible, true);
  assert.deepEqual(decision.blockers, []);
  assert.deepEqual(
    decision.warnings.map(w => w.code),
    ["lightweight-glue-script", "module-styles-disabled"],
  );
});

test("evaluateModuleAdmission blocks custom documentTypes, runtime scripts, downstream requires, and live refs", () => {
  const toit = evaluateModuleAdmission({
    moduleId: "tome-of-intangible-treasures",
    packCount: 3,
    scriptClassification: "runtime",
    scriptPaths: ["module/main.mjs"],
    customDocumentTypes: ["Item.title", "Item.history", "Item.boon"],
  });
  assert.equal(toit.tier, "blocked");
  assert.equal(toit.eligible, false);
  assert.deepEqual(
    toit.blockers.map(b => b.code),
    ["custom-document-types", "runtime-script"],
  );

  const pugilist = evaluateModuleAdmission({
    moduleId: "-pugilist",
    packCount: 2,
    scriptClassification: "runtime",
    scriptPaths: ["local-compat.mjs"],
    requires: ["lib-wrapper"],
    inboundRefs: [
      {
        sourceModuleOrWorld: "world:arenae/actors",
        sourceDocKey: "!actors.items!p1.f1",
        fieldPath: "system.advancement.ln4.configuration.items[].uuid",
        targetUuid: "Compendium.-pugilist.Pugilist-1.Item.zhd",
      },
    ],
  });
  assert.equal(pugilist.tier, "blocked");
  assert.deepEqual(
    pugilist.blockers.map(b => b.code),
    ["runtime-script", "live-inbound-ref"],
  );

  const downstream = evaluateModuleAdmission({
    moduleId: "jb2a_patreon",
    packCount: 2,
    scriptClassification: "none",
    requiredByEnabled: ["eoh-setting-throne"],
  });
  assert.equal(downstream.tier, "blocked");
  assert.deepEqual(downstream.blockers.map(b => b.code), ["required-by-enabled"]);
});

test("evaluateModuleAdmission rejects missing moduleId", () => {
  assert.throws(
    () => evaluateModuleAdmission({ moduleId: "", packCount: 1, scriptClassification: "none" }),
    /non-empty moduleId/,
  );
});
