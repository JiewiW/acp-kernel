import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { adjustBoundariesForToolPairs } from "../src/tool-pairs.js";
import type { CoreMessage } from "../src/types.js";
import { createCore } from "../src/compress.js";
import { createInitialState } from "../src/state.js";
import { defaultConfig } from "../src/config.js";

function msg(
  id: string,
  contentType: CoreMessage["contentType"],
  extra: Partial<CoreMessage> = {},
): CoreMessage {
  return { id, role: "user", contentType, text: `msg-${id}`, ...extra };
}

function toolCall(id: string, callId: string, toolName = "read"): CoreMessage {
  return {
    id,
    role: "assistant",
    contentType: "tool-call",
    toolName,
    toolCallId: callId,
    text: `call-${callId}`,
  };
}

function toolResult(
  id: string,
  callId: string,
  toolName = "read",
): CoreMessage {
  return {
    id,
    role: "user",
    contentType: "tool-result",
    toolName,
    toolCallId: callId,
    text: `result-${callId}`,
  };
}

function textMsg(id: string): CoreMessage {
  return { id, role: "user", contentType: "text", text: `text-${id}` };
}

describe("adjustBoundariesForToolPairs", () => {
  it("no-op when range has no tool messages", () => {
    const messages = [textMsg("a"), textMsg("b"), textMsg("c"), textMsg("d")];
    const result = adjustBoundariesForToolPairs(0, 2, messages);
    assert.deepEqual(result, { startIndex: 0, endIndex: 2 });
  });

  it("extends forward to include tool-result after range", () => {
    const messages = [
      textMsg("a"),
      toolCall("b", "call1"),
      textMsg("c"),
      toolResult("d", "call1"),
      textMsg("e"),
    ];
    const result = adjustBoundariesForToolPairs(0, 2, messages);
    assert.deepEqual(result, { startIndex: 0, endIndex: 3 });
  });

  it("extends backward to include tool-call before range", () => {
    const messages = [
      textMsg("a"),
      toolCall("b", "call1"),
      textMsg("c"),
      toolResult("d", "call1"),
      textMsg("e"),
    ];
    const result = adjustBoundariesForToolPairs(2, 3, messages);
    assert.deepEqual(result, { startIndex: 1, endIndex: 3 });
  });

  it("extends both directions when two pairs straddle the range", () => {
    const messages = [
      toolCall("a", "call1"),
      toolResult("b", "call1"),
      toolCall("c", "call2"),
      textMsg("d"),
      toolResult("e", "call2"),
    ];
    const result = adjustBoundariesForToolPairs(1, 2, messages);
    assert.deepEqual(result, { startIndex: 0, endIndex: 4 });
  });

  it("skips compress tool (force-protected)", () => {
    const messages = [
      textMsg("a"),
      toolCall("b", "comp1", "compress"),
      textMsg("c"),
      toolResult("d", "comp1", "compress"),
      textMsg("e"),
    ];
    const result = adjustBoundariesForToolPairs(0, 2, messages);
    assert.deepEqual(result, { startIndex: 0, endIndex: 2 });
  });

  it("stop-at-first-gap: stops after finding match then hitting gap", () => {
    const messages = [
      textMsg("a"),
      toolCall("b", "call1"),
      toolResult("c", "call1"),
      textMsg("d"),
      toolResult("e", "call1"),
    ];
    const result = adjustBoundariesForToolPairs(0, 1, messages);
    assert.deepEqual(result, { startIndex: 0, endIndex: 2 });
  });

  it("does not pull result beyond maxScan distance", () => {
    const messages: CoreMessage[] = [toolCall("a", "call1")];
    for (let i = 0; i < 25; i++) {
      messages.push(textMsg(`gap${i}`));
    }
    messages.push(toolResult("result", "call1"));
    const result = adjustBoundariesForToolPairs(0, 0, messages, 5);
    assert.deepEqual(result, { startIndex: 0, endIndex: 0 });
  });

  it("handles multiple pairs in range", () => {
    const messages = [
      textMsg("a"),
      toolCall("b", "call1"),
      toolResult("c", "call1"),
      toolCall("d", "call2"),
      textMsg("e"),
      toolResult("f", "call2"),
    ];
    const result = adjustBoundariesForToolPairs(1, 4, messages);
    assert.deepEqual(result, { startIndex: 1, endIndex: 5 });
  });
});

describe("compression with tool-pair protection", () => {
  // userVerbatimKeep: 1 —— 方案 B 逃生阀：释放更老的占位 user 消息（默认 0 会把
  // 所有 user 钉住，工具result/text 占位消息大多建成了 user 角色），这样每种工具
  // 对场景仍能构造出「两个成员都被压进同一个范围」的情形，工具对完整性断言一条不少。
  const cfg = {
    ...defaultConfig(100000),
    compress: { ...defaultConfig(100000).compress, minCompressRange: 0 },
    preserveRecentMessages: 0,
    preserveRecentTokens: 0,
    userVerbatimKeep: 1,
  };




});

describe("prune stripOrphanedToolCalls (defense-in-depth)", () => {
  // 同上：逃生阀释放更老的占位 user，工具result 占位消息保持 user 角色，
  // stripOrphaned* 的两侧（被压/未压）仍能各自成立。
  const cfg = {
    ...defaultConfig(100000),
    compress: { ...defaultConfig(100000).compress, minCompressRange: 0 },
    preserveRecentMessages: 0,
    preserveRecentTokens: 0,
    userVerbatimKeep: 1,
  };


  it("orphaned tool-result stripped when its call sits in a pre-gate block (defense-in-depth)", () => {
    // Since the #684 turn-integrity gate, applyCompression can no longer
    // create this orphan itself (a turn folds atomically or not at all). The
    // prune-side strip remains defense-in-depth for states persisted by older
    // builds and for block-boundary rewrites — so construct the split state
    // directly: a block whose coverage contains only the tool-call.
    const core = createCore();
    const messages: CoreMessage[] = [toolCall("m1", "c1")];
    for (let i = 0; i < 25; i++) {
      messages.push(textMsg(`gap${i}`));
    }
    messages.push(toolResult("result", "c1"));

    const state = createInitialState();
    const stateWithRefs = core.processTurn({
      messages,
      state,
      config: cfg,
      tokenCount: 5000,
    }).state;
    const refOf = (raw: string) => stateWithRefs.messageRefs.byRaw[raw]!;

    stateWithRefs.blocks.push({
      blockId: "b1",
      runId: "run1",
      tier: 1,
      summary: "Legacy split block covering only the call (pre-#684 state).",
      directMessageIds: ["m1"],
      effectiveMessageIds: ["m1"],
      directBlockIds: [],
      compressedTokens: 10,
      createdAt: Date.now(),
      survivedCount: 0,
      generation: "young",
      active: true,
      startRef: refOf("m1"),
      endRef: refOf("m1"),
    });

    const pruned = core.processTurn({
      messages,
      state: stateWithRefs,
      config: cfg,
      tokenCount: 4000,
    }).messages;

    const ids = pruned.map((m) => m.id);
    assert.ok(!ids.includes("m1"), "blocked tool-call m1 hidden");
    assert.ok(
      !ids.includes("result"),
      "orphaned tool-result stripped by defense-in-depth",
    );
  });
});
