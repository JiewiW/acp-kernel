import { createInitialState } from "../src/state.js";
import { assignRefs } from "../src/refs.js";
import { defaultConfig } from "../src/config.js";
import { collectUserVerbatimIds } from "../src/prune.js";
import { computeProtectedRefs, buildCompressibleRanges } from "../src/recommend.js";
import { loadSession, listSessions } from "./load.js";

const countTokens = (t: string) => Math.ceil(t.length / 3);
const KEEP = process.env.KEEP === undefined ? undefined : Number(process.env.KEEP);

interface Row { file: string; msgs: number; users: number; tok: number; ranges: number; usable: number; usableTok: number; crossed: number; }

const files = await listSessions("D:/dsh");
const rows: Row[] = [];

for (const f of files) {
  let s;
  try { s = await loadSession(f); } catch { continue; }
  const { messages } = s;
  if (messages.length < 20) continue; // 太小无意义

  const kept = KEEP === undefined
    ? collectUserVerbatimIds(messages)
    : collectUserVerbatimIds(messages, KEEP);
  const state = createInitialState();
  state.messageRefs = assignRefs(messages, {
    existing: state.messageRefs, nextIndex: 1,
    isProtected: (m: any) => kept.has(m.id),
  }).map;

  const cfg = KEEP === undefined
    ? defaultConfig(200000, { preserveRecentMessages: 0 })
    : defaultConfig(200000, { preserveRecentMessages: 0, userVerbatimKeep: KEEP } as any);
  const prot = computeProtectedRefs(messages, state, cfg, countTokens);
  const ranges = buildCompressibleRanges(messages, state, cfg, prot, countTokens).compressible;

  // 跨越受保护消息检测
  const idxByRef = new Map<string, number>();
  messages.forEach((m, i) => { const r = state.messageRefs.byRaw[m.id]; if (r && r !== "BLOCKED") idxByRef.set(r, i); });
  const blockedIdx = messages.map((m, i) => state.messageRefs.byRaw[m.id] === "BLOCKED" ? i : -1).filter(i => i >= 0);
  let crossed = 0;
  for (const r of ranges) {
    const lo = idxByRef.get(r.startRef), hi = idxByRef.get(r.endRef);
    if (lo === undefined || hi === undefined) continue;
    if (blockedIdx.some(b => lo < b && b < hi)) crossed++;
  }

  const tok = messages.reduce((a, m) => a + countTokens(m.text ?? ""), 0);
  const usable = ranges.filter(r => r.chars >= 5000);
  rows.push({ file: f.split(/[\/]/).pop()!, msgs: messages.length, users: s.realUsers,
    tok, ranges: ranges.length, usable: usable.length,
    usableTok: usable.reduce((a, r) => a + r.tokens, 0), crossed });
}

// 汇总
const totTok = rows.reduce((a, r) => a + r.tok, 0);
const totUsable = rows.reduce((a, r) => a + r.usableTok, 0);
const totCrossed = rows.reduce((a, r) => a + r.crossed, 0);
const zeroUsable = rows.filter(r => r.usable === 0 && r.tok > 20000);
console.log(`会话数=${rows.length}  总token≈${totTok}`);
console.log(`可用token≈${totUsable} (${(totUsable/totTok*100).toFixed(1)}%)`);
console.log(`跨越受保护消息的范围=${totCrossed}`);
console.log(`>20K token 却完全无可用范围的会话=${zeroUsable.length}`);
for (const r of zeroUsable.slice(0, 8)) console.log(`   ${r.file}: ${r.msgs}msg/${r.users}user/${r.tok}tok 范围=${r.ranges} 可用=0`);
