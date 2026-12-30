import test from "node:test";
import assert from "node:assert/strict";

const { modelDisplayName } = await import("../../src/utils/model-label.js");

test("ash reports id and provider separately: shown as provider/id", () => {
  assert.equal(modelDisplayName("swift-1.5", "strata", "ash"), "strata/swift-1.5");
});

test("pi reports provider/id already: not doubled", () => {
  assert.equal(modelDisplayName("strata/swift-1.5", undefined, "pi"), "strata/swift-1.5");
  assert.equal(modelDisplayName("strata/swift-1.5", "strata", "pi"), "strata/swift-1.5");
});

test("a provider named like its backend adds nothing (claude-code)", () => {
  assert.equal(modelDisplayName("opus", "claude-code", "claude-code"), "opus");
});

test("labels match provider/id first, then the id as reported, then the bare id", () => {
  const labels = { "strata/swift-1.5": "swift", "deepseek-v4": "DS v4", "large": "L" };
  assert.equal(modelDisplayName("swift-1.5", "strata", "ash", labels), "swift");
  assert.equal(modelDisplayName("strata/swift-1.5", undefined, "pi", labels), "swift");
  assert.equal(modelDisplayName("deepseek-v4", "mistral", "ash", labels), "DS v4");
  assert.equal(modelDisplayName("mistral/large", undefined, "pi", labels), "L");
});

test("a backend label follows the owner's labels and precedes the id", () => {
  assert.equal(modelDisplayName("opus", "claude-code", "claude-code", {}, "Opus 5.6"), "Opus 5.6");
  assert.equal(modelDisplayName("opus", "claude-code", "claude-code", { opus: "Mine" }, "Opus 5.6"), "Mine");
  assert.equal(modelDisplayName("opus", "claude-code", "claude-code", {}, "  "), "opus");
});

test("no model, nothing to show", () => {
  assert.equal(modelDisplayName(undefined, "strata", "ash"), undefined);
});
