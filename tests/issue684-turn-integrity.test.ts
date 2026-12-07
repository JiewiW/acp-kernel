import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createCore } from "../src/compress.js";
import { createInitialState } from "../src/state.js";
import { defaultConfig } from "../src/config.js";
import { computeTurnGroups } from "../src/turn-integrity.js";
import { adjustBoundariesForReasoningPairs } from "../src/reasoning-pairs.js";
import type { CoreMessage } from "../src/types.js";

function user(id: string, text = "u"): CoreMessage {
  return {
    id,
    role: "user",
    contentType: "text",
    text: `${text}-${id} ` + "x".repeat(200),
  };
}
function reasoning(id: string): CoreMessage {
  return {
    id,
    role: "assistant",
    contentType: "reasoning",
    text: `think-${id} ` + "t".repeat(400),
  };
}
function toolCall(id: string, callId: string, toolName = "pwsh"): CoreMessage {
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
  toolName = "pwsh",
): CoreMessage {
  return {
    id,
    role: "user",
    contentType: "tool-result",
    toolName,
    toolCallId: callId,
    text: `result-${callId} ` + "r".repeat(200),
  };
}

function buildMessages(): CoreMessage[] {
  return [
    user("m00001"),
    user("m00002"),
    reasoning("m00003"),
    toolCall("m00004", "call_00_x"),
    toolCall("m00005", "call_01_x"),
    toolResult("m00006", "call_00_x"),
    toolResult("m00007", "call_01_x"),
    user("m00008"),
    user("m00009"),
  ];
}

const config = (over: Record<string, unknown> = {}) => ({
  ...defaultConfig(150000),
  // 本文件的 toolResult() 用 role:"user"，加上每条用例末尾的占位 user：默认
  // userVerbatimKeep=0（方案 A）会把它们全部保护成 BLOCKED → 不占 mNNNNN 编号，
  // 用例里按位置硬写的 m00003..m00007 全部错位。方案 B 只保最近 1 条 user（每条
  // 用例的末条，恰好在校验范围之外），范围内的编号与 turn 边界断言保持原样。
  userVerbatimKeep: 1,
  compress: {
    ...defaultConfig(150000).compress,
    minCompressRange: 1,
    minSummaryLength: 1,
    ...over,
  },
});

describe("computeTurnGroups", () => {
  it("groups reasoning + multi-call burst + all results as one atomic turn", () => {
    const groups = computeTurnGroups(buildMessages());
    const big = groups.find((g) => g.includes("m00003"))!;
    assert.deepEqual(
      new Set(big),
      new Set(["m00003", "m00004", "m00005", "m00006", "m00007"]),
    );
  });

  it("groups a no-reasoning burst with its results", () => {
    const msgs = [
      user("m1"),
      toolCall("m2", "c1"),
      toolResult("m3", "c1"),
      user("m4"),
    ];
    const groups = computeTurnGroups(msgs);
    assert.deepEqual(groups, [["m2", "m3"]]);
  });

  it("leaves orphan reasoning ungrouped", () => {
    const msgs = [user("m1"), reasoning("m2"), user("m3")];
    assert.deepEqual(computeTurnGroups(msgs), []);
  });
});

describe("adjustBoundariesForReasoningPairs (#684 whole-burst pull)", () => {
  it("forward pull covers the entire multi-call burst, not just the first companion", () => {
    const msgs = buildMessages();
    const r = adjustBoundariesForReasoningPairs(0, 2, msgs);
    assert.equal(r.endIndex, 4);
  });
});

describe("#684 regression: protected carve must not split a turn", () => {


});
