import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import type { CoreMessage } from "../src/types.js";

const USER_VERBATIM = new Set(["user"]);
const isVerbatim = (s: any) => s === undefined || s === null || USER_VERBATIM.has(s?.kind);

export interface LoadedSession {
  file: string;
  messages: CoreMessage[];
  realUsers: number;
}

export async function loadSession(file: string): Promise<LoadedSession> {
  const rl = readline.createInterface({ input: fs.createReadStream(file) });
  const messages: CoreMessage[] = [];
  for await (const line of rl) {
    let o: any;
    try { o = JSON.parse(line); } catch { continue; }
    if (o.type !== "user/message" && o.type !== "assistant/message" && o.type !== "tool/result") continue;
    const d = o.data ?? {};
    const content = d.content ?? d.message?.content ?? [];
    const text = Array.isArray(content)
      ? content.filter((c: any) => c?.type === "text").map((c: any) => c.text ?? "").join("\n")
      : "";
    const role = o.type === "user/message" ? "user" : o.type === "assistant/message" ? "assistant" : "tool";
    messages.push({
      id: String(o.seq), role, contentType: "text", text,
      provenance: o.type === "user/message" ? (isVerbatim(d.source) ? "user-turn" : "plugin:injected") : undefined,
    } as any);
  }
  return { file, messages, realUsers: messages.filter((m: any) => m.provenance === "user-turn").length };
}

export async function listSessions(dir: string): Promise<string[]> {
  return fs.readdirSync(dir)
    .filter((f) => f.endsWith(".jsonl"))
    .map((f) => path.join(dir, f));
}
