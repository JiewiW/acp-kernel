import { test } from "node:test";
import assert from "node:assert/strict";
import { createCore } from "../src/compress.js";
import { createInitialState } from "../src/state.js";
import { prune, isSummaryMessageId, summaryMessageId } from "../src/prune.js";
import { syncBlocks } from "../src/sync.js";
import type { CompressionState, Config, CoreMessage } from "../src/types.js";

// Regression tests for dog/billion-context-pi#195: compress cannot promote an
// active block after pruning replaces its raw messages with the synthetic
// `acp_summary_bN` message. Most tests FAIL against the pre-fix code; the
// consumed-semantics test pins behavior that must be preserved (it passed
// pre-fix only by accident — the anchor lookup failed — and must not regress
// now that visibleBlockAnchor makes those anchors resolvable).

function msg(
  id: string,
  text: string,
  role: CoreMessage["role"] = "user",
): CoreMessage {
  return { id, role, contentType: "text", text };
}

function config(overrides: Partial<Config> = {}): Config {
  return {
    tiers: { enabled: true, tier2Trigger: 5, tier3Trigger: 10 },
    nudge: {
      maxContextLimitPct: 0.55,
      minContextLimitPct: 0.45,
      frequency: 5,
      iterationThreshold: 15,
      force: "soft",
      growthRatio: 0.05,
      growthFloor: 6000,
      growthCap: 50000,
      minGrowthFloor: 5000,
      minGrowthRatio: 0.45,
      emergencyThresholdPct: 0.98,
      tier2GrowthMultiplier: 1.5,
    },
    promotionThreshold: 5,
    truncate: { threshold: 1 },
    compress: { minCompressRange: 0, maxSummaryLength: 0, minSummaryLength: 0 },
    protectedTools: [],
    preserveRecentMessages: 5,
    preserveRecentTokens: 0,
    modelContextLimit: 100000,
    // 方案 B 逃生阀：本文件验的是 prune 之后 promoted/consumed 的块语义，占位
    // 的 user 消息不是被检验的对象；只保留最近 1 条 user，更老的允许被 prune
    // 折叠、允许进压缩范围（keep=0 = 全部保留时，被块覆盖的占位 user 会撑在
    // 线上、且让覆盖它们的 m-ref 范围直接抛错）。
    userVerbatimKeep: 1,
    ...overrides,
  };
}

interface BlockSpec {
  blockId: string;
  effectiveMessageIds: string[];
  directMessageIds?: string[];
  directBlockIds?: string[];
  tier?: 1 | 2 | 3;
  active?: boolean;
}

function makeState(specs: BlockSpec[], nextBlockId: number): CompressionState {
  const state = createInitialState();
  state.blocks = specs.map((spec) => ({
    blockId: spec.blockId,
    runId: "r1",
    tier: spec.tier ?? 1,
    topic: undefined,
    summary: `T${spec.tier ?? 1} summary for ${spec.blockId}.`,
    directMessageIds: [...(spec.directMessageIds ?? spec.effectiveMessageIds)],
    effectiveMessageIds: [...spec.effectiveMessageIds],
    directBlockIds: [...(spec.directBlockIds ?? [])],
    compressedTokens: 100,
    createdAt: Date.now(),
    survivedCount: 0,
    generation: "young" as const,
    active: spec.active ?? true,
  }));
  state.nextBlockId = nextBlockId;
  return state;
}


test("promote-after-prune: two T1 blocks promote into one T2 consuming both", () => {
  const core = createCore();
  const cfg = config();
  const messages = Array.from({ length: 11 }, (_, i) =>
    msg(
      `raw-${i + 1}`,
      `m${i + 1} `.repeat(200),
      i % 2 === 0 ? "user" : "assistant",
    ),
  );
  const state = makeState(
    [
      { blockId: "b2", effectiveMessageIds: ["raw-3", "raw-4"] },
      { blockId: "b3", effectiveMessageIds: ["raw-5", "raw-6"] },
    ],
    4,
  );

  const turn = core.processTurn({
    messages,
    state,
    config: cfg,
    tokenCount: 9000,
  });
  const applied = core.applyCompression({
    ranges: [{ startRef: "b2", endRef: "b3", summary: "S".repeat(80) }],
    messages: turn.messages,
    state: turn.state,
    config: cfg,
  });
  assert.deepEqual(
    applied.result.errors,
    [],
    `unexpected errors: ${applied.result.errors.join("; ")}`,
  );
  assert.equal(applied.result.blocksCreated, 1);

  const newBlock = applied.state.blocks[applied.state.blocks.length - 1]!;
  assert.equal(newBlock.tier, 2);
  assert.deepEqual(newBlock.directBlockIds, ["b2", "b3"]);
  assert.deepEqual(newBlock.effectiveMessageIds.sort(), [
    "raw-3",
    "raw-4",
    "raw-5",
    "raw-6",
  ]);
});


test("control: compressing a block BEFORE pruning still works (no behavior change)", () => {
  const core = createCore();
  const cfg = config();
  const messages = [
    msg("raw-1", "u1 ".repeat(200)),
    msg("raw-2", "a1 ".repeat(200), "assistant"),
    msg("raw-3", "u3 ".repeat(200)),
    msg("raw-4", "a4 ".repeat(200), "assistant"),
    msg("raw-5", "u5 ".repeat(200)),
    msg("raw-6", "a6 ".repeat(200), "assistant"),
    msg("raw-7", "u7 ".repeat(200)),
  ];
  const state = makeState(
    [{ blockId: "b2", effectiveMessageIds: ["raw-3", "raw-4"] }],
    3,
  );

  const applied = core.applyCompression({
    ranges: [{ startRef: "b2", endRef: "b2", summary: "S".repeat(80) }],
    messages,
    state,
    config: cfg,
  });
  assert.deepEqual(applied.result.errors, []);
  assert.equal(applied.result.blocksCreated, 1);
  const newBlock = applied.state.blocks[applied.state.blocks.length - 1]!;
  assert.equal(newBlock.tier, 2);
  assert.deepEqual(newBlock.directBlockIds, ["b2"]);
  assert.deepEqual(newBlock.effectiveMessageIds.sort(), ["raw-3", "raw-4"]);
});

test("syncBlocks: a block whose only visible representation is its rendered summary stays active", () => {
  const state = makeState(
    [{ blockId: "b2", effectiveMessageIds: ["raw-3", "raw-4"] }],
    3,
  );
  const prunedView = [
    msg("raw-1", "u1 ".repeat(200)),
    msg("raw-2", "a1 ".repeat(200), "assistant"),
    {
      id: summaryMessageId("b2"),
      role: "system" as const,
      contentType: "text" as const,
      text: "[Compressed conversation section]\nsum",
    },
    msg("raw-5", "u5 ".repeat(200)),
  ];
  const { state: synced, deactivated } = syncBlocks(prunedView, state);
  assert.deepEqual(deactivated, []);
  assert.equal(synced.blocks.find((b) => b.blockId === "b2")!.active, true);
});

test("prune idempotency: re-pruning an already-pruned view keeps the summary in place without duplicating it", () => {
  const state = makeState(
    [{ blockId: "b2", effectiveMessageIds: ["raw-3", "raw-4"] }],
    3,
  );
  const full = [
    msg("raw-1", "u1 ".repeat(200)),
    msg("raw-2", "a1 ".repeat(200), "assistant"),
    msg("raw-3", "u3 ".repeat(200)),
    msg("raw-4", "a4 ".repeat(200), "assistant"),
    msg("raw-5", "u5 ".repeat(200)),
    msg("raw-6", "a6 ".repeat(200), "assistant"),
    msg("raw-7", "u7 ".repeat(200)),
  ];
  const once = prune(full, state);
  const twice = prune(once, state);
  assert.deepEqual(
    twice.map((m) => m.id),
    once.map((m) => m.id),
  );
  const summaries = twice.filter((m) => m.id === summaryMessageId("b2"));
  assert.equal(summaries.length, 1);
  assert.equal(
    twice.indexOf(summaries[0]!),
    once.indexOf(once.find((m) => m.id === summaryMessageId("b2"))!),
  );
});



test("promote-after-prune: compressing a consumed block's bN ref snaps to its active ancestor and distills to T3", () => {
  const core = createCore();
  const cfg = config();
  const messages = [
    msg("raw-1", "u1 ".repeat(200)),
    msg("raw-2", "a1 ".repeat(200), "assistant"),
    msg("raw-3", "u3 ".repeat(200)),
    msg("raw-4", "a4 ".repeat(200), "assistant"),
    msg("raw-5", "u5 ".repeat(200)),
    msg("raw-6", "a6 ".repeat(200), "assistant"),
    msg("raw-7", "u7 ".repeat(200)),
  ];
  const state = makeState(
    [
      { blockId: "b2", effectiveMessageIds: ["raw-3", "raw-4"], active: false },
      { blockId: "b3", effectiveMessageIds: ["raw-5", "raw-6"], active: false },
      {
        blockId: "b5",
        effectiveMessageIds: ["raw-3", "raw-4", "raw-5", "raw-6"],
        directMessageIds: [],
        directBlockIds: ["b2", "b3"],
        tier: 2,
      },
    ],
    6,
  );

  const turn = core.processTurn({
    messages,
    state,
    config: cfg,
    tokenCount: 5000,
  });
  assert.ok(
    turn.messages.some((m) => m.id === summaryMessageId("b5")),
    "b5 summary should be visible",
  );

  const applied = core.applyCompression({
    ranges: [{ startRef: "b2", endRef: "b2", summary: "S".repeat(80) }],
    messages: turn.messages,
    state: turn.state,
    config: cfg,
  });
  assert.deepEqual(
    applied.result.errors,
    [],
    `unexpected errors: ${applied.result.errors.join("; ")}`,
  );
  assert.ok(
    applied.result.warnings.some((w) =>
      /was consumed by a higher-tier block/.test(w),
    ),
    `expected ancestor-snap guidance, got: ${JSON.stringify(applied.result.warnings)}`,
  );
  assert.equal(applied.result.blocksCreated, 1);

  const newBlock = applied.state.blocks[applied.state.blocks.length - 1]!;
  assert.equal(newBlock.tier, 3);
  assert.deepEqual(newBlock.directBlockIds, ["b5"]);
  assert.deepEqual(newBlock.directMessageIds, []);
  assert.deepEqual(newBlock.effectiveMessageIds.sort(), [
    "raw-3",
    "raw-4",
    "raw-5",
    "raw-6",
  ]);
  for (const id of newBlock.effectiveMessageIds) {
    assert.ok(!isSummaryMessageId(id), `synthetic id leaked into block: ${id}`);
  }
  assert.equal(
    applied.state.blocks.find((b) => b.blockId === "b5")!.active,
    false,
  );
});

