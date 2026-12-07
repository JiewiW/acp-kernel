import { test } from "node:test";
import assert from "node:assert/strict";
import { createCore } from "../src/compress.js";
import { createInitialState } from "../src/state.js";
import { assignRefs } from "../src/refs.js";
import { renderVisibleRefs } from "../src/render-refs.js";
import { runPipeline, makeIO } from "../src/pipeline.js";
import type { Config, CoreMessage } from "../src/types.js";

// Regression tests for bugs A-F found by the 3-way independent review. Each
// test is structured to FAIL against the pre-fix code and PASS after the fix.

function msg(
  id: string,
  text: string,
  role: CoreMessage["role"] = "user",
): CoreMessage {
  return { id, role, contentType: "text", text };
}

function toolCall(id: string, toolName: string): CoreMessage {
  return {
    id,
    role: "assistant",
    contentType: "tool-call",
    toolName,
    text: `call ${toolName}`,
  };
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
    },
    promotionThreshold: 5,
    truncate: { threshold: 1 },
    merge: { maxSummaryLength: 3000, minOldGenBlocks: 3 },
    compress: { minCompressRange: 0, maxSummaryLength: 0, minSummaryLength: 0 },
    protectedTools: [],
    preserveRecentMessages: 0,
    preserveRecentTokens: 0,
    modelContextLimit: 100000,
    // 只保留最近 1 条 user 原文：本文件的占位消息默认 role 是 user，
    // 若沿用缺省 0（保护全部 user）会把占位消息全钉死，导致压缩范围被拒。
    userVerbatimKeep: 1,
    ...overrides,
  };
}

// Bug A + E: resolveTargetTier always returned 1, so compressing T2 blocks
// produced another T2 (not T3) and never consumed the nested T2 block.

// Bug B: computeCompressibleRanges used refForIndex(i) = m{index+1} instead of
// the actual assigned ref, so ranges were wrong whenever a BLOCKED message
// skipped a number (or refs carried over from earlier turns).
test("compressibleRanges use real assigned refs, not array-index arithmetic", () => {
  const core = createCore();
  const state = createInitialState();
  // A protected tool-call sits in the middle: it gets BLOCKED and skips a
  // number, so c's real ref is m00002 (not m00003 as index arithmetic gives).
  // 本用例不验 user 语义：占位消息显式给 assistant，否则「最近 1 条 user 原文
  // 保护」会把尾部 user 变成 BLOCKED，受保护尾部整体前移，endRef 也随之错位。
  const messages = [
    msg("a", "alpha content", "assistant"),
    toolCall("p", "skill"),
    msg("c", "gamma content", "assistant"),
    msg("d", "delta content", "assistant"),
    msg("e", "epsilon content", "assistant"),
    msg("f", "zeta content", "assistant"),
    msg("g", "eta content", "assistant"),
  ];

  const result = core.processTurn({
    messages,
    state,
    // minPressureBenefitTokens: 0 = legacy any-pending pressure injection; this test exercises ref assignment, not the #198 benefit gate.
    config: config({
      protectedTools: ["skill"],
      preserveRecentMessages: 2,
      nudge: { ...config().nudge, growthRatio: 0, minPressureBenefitTokens: 0 },
    }),
    tokenCount: 99000,
  });

  assert.equal(result.nudge!.shouldInject, true);
  const ranges = result.nudge!.compressibleRanges;
  assert.ok(ranges.length >= 1, "compressible ranges reported");

  // Protected tool messages are classified separately, not into compressibleMsgs.
  // So compressible a,c,d,e carry REAL assigned refs: a=m00001, c=m00002,
  // d=m00003, e=m00004 (f,g are the protected tail).
  //
  // BLOCKED 是屏障：受保护的 p 把 a 与 c 隔开，所以第一个范围只覆盖 a。
  // 关键不变量（本测试真正要守的）仍然是「ref 是真实分配的号，不是数组下标」：
  // a 是 m00001，而它后面的 c 拿到 m00002 而非 m00003 —— 因为 p 被 BLOCKED、
  // 不占号。若用下标算术，就会写出 m00003 这种不存在的 ref。
  const first = ranges[0]!;
  assert.equal(
    first.startRef,
    "m00001",
    "startRef must be a's real assigned ref",
  );
  assert.equal(first.endRef, "m00001", "a 单独成段（p 是 BLOCKED 屏障）");
  // 后续范围的首个 ref 必须是 c 的真实 ref（m00002），证明没有下标算术。
  const second = ranges[1]!;
  assert.equal(
    second.startRef,
    "m00002",
    "c 的真实 ref 是 m00002（p 是 BLOCKED 不占号），不得用下标算成 m00003",
  );
});

// Bug C: processTurn mutated the caller's state.nudge because syncBlocks only
// shallow-spread state, sharing the nudge object by reference.

// Bug D: applySingleRange called advanceSurvival once per range inside the
// batch loop, so a 3-range compress inflated every block's survivedCount by 3
// (plus the per-turn advance). Survival must advance once per turn only.

// Bug C generalization (3-way review): nudgeNode mutated io.state.nudge in
// place; the default pipeline hid it because sync-blocks deep-clones first, but
// a composable host excluding sync-blocks leaked the stamp to caller input.

// 3-way review: render-refs must preserve user content that starts with
// ref-like tokens from the OLD format. With XML tags, [mNNNNN] is just text.
test("render-refs preserves user content that starts with a ref-like token", () => {
  const state = createInitialState();
  const messages = [
    msg("a", "[m1] is my first point"),
    msg("b", "[m00005] please review"),
    msg("c", "[m00003] [m00003] dup tags"),
  ];
  state.messageRefs = assignRefs(messages, {
    existing: state.messageRefs,
    nextIndex: 1,
  }).map;

  const rendered = renderVisibleRefs(messages, state);

  assert.match(
    rendered[0]!.text!,
    /^<acp tokens="\d+" type="text">m00001<\/acp>\n\[m1\] is my first point$/,
  );
  assert.match(
    rendered[1]!.text!,
    /^<acp tokens="\d+" type="text">m00002<\/acp>\n\[m00005\] please review$/,
  );
  assert.match(
    rendered[2]!.text!,
    /^<acp tokens="\d+" type="text">m00003<\/acp>\n\[m00003\] \[m00003\] dup tags$/,
  );
});

test("render-refs is idempotent across repeated renders", () => {
  const state = createInitialState();
  const messages = [msg("a", "alpha"), msg("b", "[m00002] beta")];
  state.messageRefs = assignRefs(messages, {
    existing: state.messageRefs,
    nextIndex: 1,
  }).map;

  const once = renderVisibleRefs(messages, state);
  const twice = renderVisibleRefs(once, state);
  assert.deepEqual(
    once.map((m) => m.text),
    twice.map((m) => m.text),
  );
  assert.match(
    once[0]!.text!,
    /^<acp tokens="\d+" type="text">m00001<\/acp>\nalpha$/,
  );
  assert.match(
    once[1]!.text!,
    /^<acp tokens="\d+" type="text">m00002<\/acp>\n\[m00002\] beta$/,
  );
});


test("batch: non-overlapping ranges all succeed", () => {
  const core = createCore();
  // 本用例不验 user 语义：压缩范围覆盖整个数组，方案 B 的任意 N 都救不了最后
  // 一条 user，故占位消息显式给 assistant 以免受原文保护。
  const messages = [
    msg("a", "x".repeat(2000), "assistant"),
    msg("b", "x".repeat(2000), "assistant"),
    msg("c", "x".repeat(2000), "assistant"),
    msg("d", "x".repeat(2000), "assistant"),
  ];
  const state = createInitialState();
  state.messageRefs = assignRefs(messages, {
    existing: state.messageRefs,
    nextIndex: 1,
  }).map;

  const result = core.applyCompression({
    ranges: [
      { startRef: "m00001", endRef: "m00002", summary: "ab summary" },
      { startRef: "m00003", endRef: "m00004", summary: "cd summary" },
    ],
    messages,
    state,
    config: config(),
  });

  assert.equal(result.result.blocksCreated, 2);
  assert.equal(result.result.errors.length, 0);
});

test("batch: disjoint range still compresses when two others overlap", () => {
  const core = createCore();
  // 本用例不验 user 语义：压缩范围覆盖整个数组，方案 B 的任意 N 都救不了最后
  // 一条 user，故占位消息显式给 assistant 以免受原文保护。
  const messages = [
    msg("a", "x".repeat(2000), "assistant"),
    msg("b", "x".repeat(2000), "assistant"),
    msg("c", "x".repeat(2000), "assistant"),
    msg("d", "x".repeat(2000), "assistant"),
    msg("e", "x".repeat(2000), "assistant"),
  ];
  const state = createInitialState();
  state.messageRefs = assignRefs(messages, {
    existing: state.messageRefs,
    nextIndex: 1,
  }).map;

  const result = core.applyCompression({
    ranges: [
      { startRef: "m00001", endRef: "m00002", summary: "ab summary" },
      {
        startRef: "m00002",
        endRef: "m00003",
        summary: "bc summary (overlaps ab)",
      },
      {
        startRef: "m00004",
        endRef: "m00005",
        summary: "de summary (disjoint)",
      },
    ],
    messages,
    state,
    config: config(),
  });

  assert.equal(result.result.errors.length, 0);
  assert.equal(result.result.blocksCreated, 2);
  assert.ok(
    result.result.warnings.some((w) => /overlaps an earlier range/i.test(w)),
    "an overlap warning is recorded",
  );
});

test("batch: overlap resolved deterministically regardless of input order", () => {
  const core = createCore();
  // 本用例不验 user 语义：压缩范围覆盖整个数组，方案 B 的任意 N 都救不了最后
  // 一条 user，故占位消息显式给 assistant 以免受原文保护。
  const messages = [
    msg("a", "x".repeat(2000), "assistant"),
    msg("b", "x".repeat(2000), "assistant"),
    msg("c", "x".repeat(2000), "assistant"),
    msg("d", "x".repeat(2000), "assistant"),
  ];
  const state = createInitialState();
  state.messageRefs = assignRefs(messages, {
    existing: state.messageRefs,
    nextIndex: 1,
  }).map;

  const run = (
    ranges: Parameters<typeof core.applyCompression>[0]["ranges"],
  ) => {
    const fresh = createInitialState();
    fresh.messageRefs = state.messageRefs;
    return core.applyCompression({
      ranges,
      messages,
      state: fresh,
      config: config(),
    });
  };

  const sorted = run([
    { startRef: "m00001", endRef: "m00002", summary: "ab summary" },
    {
      startRef: "m00002",
      endRef: "m00003",
      summary: "bc summary (overlaps ab)",
    },
    {
      startRef: "m00003",
      endRef: "m00004",
      summary: "cd summary (disjoint from ab)",
    },
  ]);
  const shuffled = run([
    {
      startRef: "m00003",
      endRef: "m00004",
      summary: "cd summary (disjoint from ab)",
    },
    {
      startRef: "m00002",
      endRef: "m00003",
      summary: "bc summary (overlaps ab)",
    },
    { startRef: "m00001", endRef: "m00002", summary: "ab summary" },
  ]);

  for (const [label, result] of [
    ["sorted", sorted],
    ["shuffled", shuffled],
  ] as const) {
    assert.equal(result.result.errors.length, 0, `${label}: no errors`);
    assert.equal(
      result.result.blocksCreated,
      2,
      `${label}: earliest range + disjoint range compressed`,
    );
    assert.ok(
      result.result.warnings.some((w) => /overlaps an earlier range/i.test(w)),
      `${label}: overlap warning present`,
    );
  }
});

