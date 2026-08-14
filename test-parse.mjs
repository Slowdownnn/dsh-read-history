// Standalone parser smoke test against the user's real conversation logs.
import { readFileSync } from "node:fs";
import { parseClaudeJsonl, parseCodexJsonl, decodeClaudeFolderName } from "./lib/parse.js";

const home = "C:/Users/61978";

// --- Claude Code: the big D:\code session ---
const claudeFile = `${home}/.claude/projects/D--code/bb51d863-f326-4f9d-811b-46e7395600e6.jsonl`;
const claudeText = readFileSync(claudeFile, "utf8");
const claude = parseClaudeJsonl(claudeText);
console.log("== Claude ==");
console.log("meta:", JSON.stringify(claude.meta));
console.log("messages:", claude.messages.length, "user:", claude.messages.filter((m) => m.role === "user").length, "assistant:", claude.messages.filter((m) => m.role === "assistant").length);

// --- Codex: big D:\code session ---
const codexFile = `${home}/.codex/sessions/2026/08/05/rollout-2026-08-05T10-40-28-019fcfcb-32a8-7501-ad65-be418988e8dc.jsonl`;
const codexText = readFileSync(codexFile, "utf8");
const codex = parseCodexJsonl(codexText);
console.log("\n== Codex ==");
console.log("meta:", JSON.stringify(codex.meta));
console.log("messages:", codex.messages.length, "user:", codex.messages.filter((m) => m.role === "user").length, "assistant:", codex.messages.filter((m) => m.role === "assistant").length);

// --- decodeClaudeFolderName ---
for (const n of ["D--code", "C--Users-61978", "D--code-ZhongHe", "C--Users-61978-Downloads-ap-invoice-review-v2-ap-invoice-review-v2"]) {
	console.log(`decode("${n}") =`, decodeClaudeFolderName(n));
}
