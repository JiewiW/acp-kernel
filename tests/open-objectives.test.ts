import { test } from "node:test";
import assert from "node:assert/strict";
import { createCore } from "../src/compress.js";
import { createInitialState } from "../src/state.js";
import { collectBlockContent } from "../src/decompress.js";
import { renderNudgeText } from "../src/nudge-text.js";
import type { Config, CoreMessage } from "../src/types.js";

// #442 verification shape (request at m00010, fold m00001-m00100, distill).
// Summary CONTENT is model-produced, so do NOT assert on it — assert the two
// kernel guarantees instead: guidance at every hop mandates the carry-forward,
// and block lineage keeps the original ask recoverable via full decompression.

function buildConfig(overrides: Partial<Config> = {}): Config {
  return {
    tiers: { enabled: true, tier2Trigger: 1, tier3Trigger: 2 },
    nudge: {
      maxContextLimitPct: 0.9,
      minContextLimitPct: 0.45,
      frequency: 1,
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
    // 逃生阀（方案 B）：占位 user 默认会被「原文保护」全部钉住，而本文件的 fold
    // 范围盖住整段 m00001-m00100 —— 任意 N 都救不了（最后一条 user 总在范围内）。
    // 于是释放到「只保最近 1 条」，并把会话末尾多铺一条 user（见 makeSession），
    // 让受保护的那条落在 fold 范围之外。
    userVerbatimKeep: 1,
    ...overrides,
  };
}

function msg(id: string, role: CoreMessage["role"], text: string): CoreMessage {
  return { id, role, contentType: "text", text };
}

const OBJECTIVE = "refactor the research runner into eight independent arms";

function makeSession(): CoreMessage[] {
  const messages: CoreMessage[] = [];
  // 101 条而非 100 条：末位多一条占位 user，作为 userVerbatimKeep=1 的受保护对象。
  // 它排在 fold 范围（m00001-m00100，即前 100 条）之外，所以折叠照样覆盖完整的前
  // 100 条 —— #442 的「请求落在 m00010、整段 lineage 可回溯」语义一字未改。
  for (let i = 0; i < 101; i++) {
    const role = i === 9 ? "user" : i % 2 === 0 ? "user" : "assistant";
    const text = i === 9 ? `Please ${OBJECTIVE}.` : `message ${i} `.repeat(30);
    messages.push(msg(`m${i}`, role, text));
  }
  return messages;
}


