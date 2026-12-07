import { test } from "node:test";
import assert from "node:assert/strict";
import { createCore } from "../src/compress.js";
import { createInitialState } from "../src/state.js";
import { assignRefs } from "../src/refs.js";
import { defaultConfig, validateConfig } from "../src/config.js";
import { buildStatusReport } from "../src/report.js";
import type { CoreMessage } from "../src/types.js";

const LIMIT = 100000;
const countTokens = (text: string) => Math.ceil(text.length / 3);

function msg(
  id: string,
  text: string,
  role: CoreMessage["role"] = "user",
): CoreMessage {
  return { id, role, contentType: "text", text };
}

/** 3000 token 的大块用户指令。 */
const BIG_USER = "u".repeat(9000);
/** 10000 token 的填充块，用来把「最近 tokens 窗口」压在末尾一两条上。 */
const FILLER = "f".repeat(30000);

/**
 * 布局设计：前 7 条（idx 0..6）落在「最近 5 条 + 最近 5000 token」窗口之外，
 * 因此它们的可压缩性只由 userVerbatimKeep 决定，不被 preserveRecentMessages /
 * preserveRecentTokens 的软保护区提前拦下。末尾 5 条是纯 assistant 填充块，
 * 单条即超过 5000 token，保证 token 窗口不向前蔓延。
 *
 *   idx  role       id   说明
 *   0    assistant  a0
 *   1    user       u1   最老的 user
 *   2    assistant  a1
 *   3    user       u2   中间那条 user
 *   4    assistant  a2
 *   5    user       u3   三条里最新的 user（也是全场最近 user）
 *   6    assistant  a3
 *   7..11 assistant a4..a8  填充（最近 5 条保护窗口）
 */
function buildMessages(): CoreMessage[] {
  return [
    msg("a0", "start", "assistant"),
    msg("u1", BIG_USER),
    msg("a1", "ok", "assistant"),
    msg("u2", BIG_USER),
    msg("a2", "ok2", "assistant"),
    msg("u3", BIG_USER),
    msg("a3", "ok3", "assistant"),
    msg("a4", FILLER, "assistant"),
    msg("a5", FILLER, "assistant"),
    msg("a6", FILLER, "assistant"),
    msg("a7", FILLER, "assistant"),
    msg("a8", FILLER, "assistant"),
  ];
}

function stateWithRefs(messages: CoreMessage[]) {
  const state = createInitialState();
  state.messageRefs = assignRefs(messages, {
    existing: state.messageRefs,
    nextIndex: 1,
  }).map;
  return state;
}

const SUMMARY =
  "The assistant started the job and the user then stated a long requirement.";

function compressRange(
  config: ReturnType<typeof defaultConfig>,
  startRef: string,
  endRef: string,
) {
  const messages = buildMessages();
  return createCore().applyCompression({
    ranges: [{ startRef, endRef, summary: SUMMARY }],
    messages,
    state: stateWithRefs(messages),
    config,
  });
}


test("AC-2.1b 同一条范围里的 assistant 部分也不能掩护 user 消息蒙混过关", () => {
  const cfg = defaultConfig(LIMIT);
  // 范围扩到 a0..a2（跨 u1、u2 两条 user）
  const out = compressRange(cfg, "m00001", "m00004");
  assert.equal(out.result.blocksCreated, 0);
  assert.match(out.result.errors[0]!, /u1/);
  assert.match(out.result.errors[0]!, /u2/);
});


test("AC-2.2b 不变量：任何受保护 user 消息都不得进入块的 effectiveMessageIds", () => {
  // 跨两种方案、多组范围地扫一遍：受保护 user 要么让整段被拒，要么被排除出范围
  // （伴随 warning），但绝不允许出现在块的覆盖集里。
  const cases: Array<{ keep: number; start: string; end: string }> = [
    { keep: 0, start: "m00001", end: "m00006" },
    { keep: 1, start: "m00001", end: "m00006" },
    { keep: 2, start: "m00003", end: "m00006" },
    { keep: 2, start: "m00005", end: "m00006" },
  ];

  for (const { keep, start, end } of cases) {
    const messages = buildMessages();
    const out = createCore().applyCompression({
      ranges: [{ startRef: start, endRef: end, summary: SUMMARY }],
      messages,
      state: stateWithRefs(messages),
      config: defaultConfig(LIMIT, { userVerbatimKeep: keep }),
    });
    const protectedUserIds = messages
      .filter((m) => m.role === "user")
      .map((m) => m.id)
      .slice(keep === 0 ? 0 : -keep);
    const folded = new Set(
      out.state.blocks.flatMap((b) => b.effectiveMessageIds),
    );
    for (const id of protectedUserIds) {
      assert.equal(
        folded.has(id),
        false,
        `keep=${keep} 范围 ${start}..${end}：受保护 user ${id} 不得被折叠`,
      );
    }
    // 只要发生部分排除，就必须有 warning 说明（RL-4：不得静默）
    if (out.result.blocksCreated > 0) {
      assert.ok(
        out.result.warnings.length > 0,
        `keep=${keep} 范围 ${start}..${end}：部分排除必须给出 warning`,
      );
    }
  }
});


