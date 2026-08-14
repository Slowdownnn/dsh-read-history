// dsh-read-history — conversation log parser (Claude Code / Codex CLI JSONL → markdown).
// Zero dependencies: pure ESM, node builtins only, safe to import from the host plugin.

/**
 * Decode a Claude Code project folder name into a best-effort filesystem path.
 * Claude encodes every path separator (`:` and `\` or `/`) as `-`. Hyphens in
 * real names make decoding ambiguous, so this is best-effort: the authoritative
 * path is the `cwd` field inside each session entry, and this is only a fallback.
 * @param {string} folder - e.g. "D--code" or "C--Users-61978"
 * @returns {string|null} decoded path or null when it does not look like a Windows path
 */
export function decodeClaudeFolderName(folder) {
	if (typeof folder !== "string") return null;
	// Looks like a drive root, e.g. "D--code" (D: + \ + code).
	const m = /^([A-Za-z])--(.+)$/.exec(folder);
	if (!m) return null;
	const drive = m[1];
	// Every separator becomes `-`; split on `-` and join with `\`. Hyphens in
	// names are lost — acceptable fallback only.
	const rest = m[2].split("-").filter(Boolean).join("\\");
	return `${drive}:\\${rest}`;
}

/** Slash commands Claude Code / Codex use internally (not user content). */
const SLASH_COMMANDS = new Set([
	"model", "clear", "compact", "resume", "init", "review", "approve",
	"help", "status", "config", "doctor", "migrate", "login", "logout",
	"bug", "export", "import", "memory", "add-dir", "terminal-setup", "vim",
	"ide", "output-style", "permissions", "agents", "skills", "plugin",
	"usage", "cost", "context", "rewind", "rename", "todos", "theme",
	"security", "release-notes", "install-github-app"
]);

/** XML-style tags the tools inject around system/command/context content. */
const NOISE_TAGS = [
	"command-name", "command-message", "command-args",
	"local-command-caveat", "local-command-stdout", "local-command-stderr", "local-command-input",
	"bash-input", "bash-stdout", "bash-stderr",
	"system-reminder", "environment_context", "instructions",
	"app-context", "skills_instructions", "permissions instructions", "collaboration_mode"
];

/** Remove noise tags (and everything they wrap) from a text fragment. */
function stripNoiseTags(text) {
	let out = text;
	for (const tag of NOISE_TAGS) {
		out = out.replace(new RegExp(`<${tag}\\b[^>]*>[\\s\\S]*?<\\/${tag}>`, "gi"), " ");
	}
	// Leftover single/self-closing noise tags.
	out = out.replace(/<\/?(?:command-name|command-message|command-args|local-command-[a-z-]+|bash-(?:input|stdout|stderr)|system-reminder|environment_context|instructions|app-context|skills_instructions|permissions instructions|collaboration_mode)\b[^>]*>/gi, " ");
	return out;
}

/** Whether a (already tag-stripped) fragment is tool noise rather than user content. */
function isNoiseFragment(text) {
	const t = text.trim();
	if (!t) return true;
	// Bare slash command, e.g. "/model" (Codex) — not a path.
	const slash = /^\/\s*([a-z0-9_-]+)/.exec(t);
	if (slash && SLASH_COMMANDS.has(slash[1])) return true;
	// Wrapped slash command that survived stripping.
	if (/^<command-name>\/[\w-]+<\/command-name>/.test(t)) return true;
	// Codex-injected environment context / AGENTS.md instructions.
	if (t.startsWith("<environment_context") || t.startsWith("# AGENTS.md instructions for")) return true;
	// Codex-injected session/project/file/output-format context headers.
	if (t.startsWith("### Projectless Chat") || t.startsWith("### Writing blocks") || t.startsWith("# Files mentioned by the user") || t.startsWith("## My request:")) return true;
	// Codex Desktop approval / review scaffolding.
	if (/^(The following is the Codex agent history|>>> TRANSCRIPT DELTA|>>> TRANSCRIPT START|>>> TRANSCRIPT END|Some conversation entries were omitted|Use prior reviews as context|Reviewed Codex session id:|The Codex agent has requested the following next action|>>> APPROVAL REQUEST|Assess the exact planned action below|Planned action JSON:|Treat the transcript delta)/.test(t)) return true;
	// Transcript-delta dump lines ("[656] tool exec_command result: ...").
	if (/^\[\d+\]\s+(?:tool\s+\w+|assistant:|user:)/.test(t)) return true;
	// Interrupt / continuation notices.
	if (t.startsWith("[Request interrupted by user")) return true;
	if (t.startsWith("This session is being continued from a previous conversation")) return true;
	if (t.startsWith("Continue from where you left off.")) return true;
	return false;
}

/**
 * Clean one user text fragment: strip tool-injected tags and drop the fragment
 * when nothing but noise remains. Assistant output is kept verbatim.
 * @param {string} text
 * @returns {string} cleaned text, or "" when the fragment is pure noise.
 */
function cleanUserText(text) {
	if (typeof text !== "string") return "";
	const stripped = stripNoiseTags(text);
	if (isNoiseFragment(stripped)) return "";
	return stripped.replace(/[ \t]+/g, " ").trim();
}


function asText(content) {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.filter((c) => c && c.type === "text" && typeof c.text === "string")
		.map((c) => c.text)
		.join("\n");
}

function toolResultText(content) {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.map((c) => {
			if (!c) return "";
			if (c.type === "text" && typeof c.text === "string") return c.text;
			if (c.type === "tool_reference") return `[tool: ${c.tool_name ?? "?"}]`;
			return "";
		})
		.filter(Boolean)
		.join("\n");
}

/**
 * Parse one Claude Code session JSONL text.
 * @param {string} text - file content
 * @param {object} opts
 * @returns {{meta: object, messages: Array<object>, errors: Array<string>}}
 */
export function parseClaudeJsonl(text, opts = {}) {
	const includeThinking = !!opts.includeThinking;
	const lines = text.split("\n");
	const messages = [];
	const errors = [];
	let cwd = null;
	let sessionId = null;
	let startedAt = null;
	let endedAt = null;
	let source = null;

	for (const line of lines) {
		if (!line.trim()) continue;
		let entry;
		try {
			entry = JSON.parse(line);
		} catch {
			continue; // partial/failed line — skip silently
		}
		if (!entry || typeof entry !== "object") continue;
		const type = entry.type;
		if (type !== "user" && type !== "assistant") continue;
		if (entry.isMeta === true) continue; // Claude marks injected/meta noise (e.g. command caveats)
		const message = entry.message;
		if (!message || typeof message !== "object") continue;

		if (!cwd && typeof entry.cwd === "string") cwd = entry.cwd;
		if (!sessionId && typeof entry.sessionId === "string") sessionId = entry.sessionId;
		if (!source && typeof entry.source === "string") source = entry.source;
		const ts = typeof entry.timestamp === "string" ? entry.timestamp : null;
		if (ts) {
			if (!startedAt || ts < startedAt) startedAt = ts;
			if (!endedAt || ts > endedAt) endedAt = ts;
		}

		const blocks = [];
		const content = message.content;
		if (typeof content === "string") {
			const cleaned = type === "user" ? cleanUserText(content) : content.trim();
			if (cleaned) blocks.push({ kind: "text", text: cleaned });
		} else if (Array.isArray(content)) {
			for (const item of content) {
				if (!item || typeof item !== "object") continue;
				switch (item.type) {
					case "text":
						if (typeof item.text === "string") {
							const cleaned = type === "user" ? cleanUserText(item.text) : item.text.trim();
							if (cleaned) blocks.push({ kind: "text", text: cleaned });
						}
						break;
					case "thinking":
						if (includeThinking && typeof item.thinking === "string" && item.thinking.trim()) {
							blocks.push({ kind: "thinking", text: item.thinking });
						}
						break;
					case "tool_use":
						blocks.push({
							kind: "tool_call",
							id: item.id ?? null,
							name: item.name ?? "tool",
							input: item.input === undefined ? "" : JSON.stringify(item.input, null, 2)
						});
						break;
					case "tool_result":
						blocks.push({
							kind: "tool_result",
							id: item.tool_use_id ?? null,
							text: toolResultText(item.content),
							isError: !!item.is_error
						});
						break;
					default:
						break;
				}
			}
		}
		if (blocks.length === 0) continue;
		messages.push({ role: type, timestamp: ts, blocks });
	}

	return { meta: { cwd, sessionId, source, startedAt, endedAt }, messages, errors };
}

/**
 * Parse one Codex CLI session JSONL text (new response_item format plus legacy
 * top-level user/assistant rows).
 * @param {string} text - file content
 * @returns {{meta: object, messages: Array<object>, errors: Array<string>}}
 */
export function parseCodexJsonl(text) {
	const lines = text.split("\n");
	const messages = [];
	const errors = [];
	const meta = {};
	let source = "codex";

	for (const line of lines) {
		if (!line.trim()) continue;
		let entry;
		try {
			entry = JSON.parse(line);
		} catch {
			continue;
		}
		if (!entry || typeof entry !== "object") continue;

		if (entry.type === "session_meta" && entry.payload) {
			meta.cwd = typeof entry.payload.cwd === "string" ? entry.payload.cwd : meta.cwd;
			meta.sessionId = typeof entry.payload.session_id === "string" ? entry.payload.session_id : meta.sessionId;
			meta.startedAt = typeof entry.payload.timestamp === "string" ? entry.payload.timestamp : meta.startedAt;
			meta.source = typeof entry.payload.source === "string" ? entry.payload.source : meta.source;
			meta.cliVersion = typeof entry.payload.cli_version === "string" ? entry.payload.cli_version : meta.cliVersion;
			// Codex Desktop "review/judge" subagent sessions contain only
			// approval scaffolding, not a real conversation — skip them wholesale.
			const base = typeof entry.payload.base_instructions?.text === "string" ? entry.payload.base_instructions.text : "";
			if (/You are judging one planned coding-agent action/.test(base)) meta.isReviewSession = true;
			continue;
		}

		if (entry.type === "response_item" && entry.payload && entry.payload.type === "message") {
			const payload = entry.payload;
			const role = payload.role === "assistant" ? "assistant" : "user";
			const ts = typeof entry.timestamp === "string" ? entry.timestamp : null;
			const blocks = [];
			const content = payload.content;
			if (Array.isArray(content)) {
				for (const item of content) {
					if (!item || typeof item !== "object") continue;
					switch (item.type) {
						case "input_text":
							if (typeof item.text === "string") {
								const cleaned = cleanUserText(item.text);
								if (cleaned) blocks.push({ kind: "text", text: cleaned });
							}
							break;
						case "output_text":
							if (typeof item.text === "string" && item.text.trim()) {
								blocks.push({ kind: "text", text: item.text.trim() });
							}
							break;
						case "input_image":
							blocks.push({ kind: "text", text: "[图片输入]" });
							break;
						case "function_call":
							blocks.push({
								kind: "tool_call",
								id: item.call_id ?? null,
								name: item.name ?? "tool",
								input: item.arguments === undefined ? "" : JSON.stringify(item.arguments, null, 2)
							});
							break;
						case "function_call_output":
							blocks.push({
								kind: "tool_result",
								id: item.call_id ?? null,
								text: typeof item.output === "string" ? item.output : ""
							});
							break;
						default:
							break;
					}
				}
			}
			if (blocks.length > 0) messages.push({ role, timestamp: ts, blocks });
			continue;
		}

		// Legacy top-level rows: {"type":"user"|"assistant","content": "..."}
		if ((entry.type === "user" || entry.type === "assistant") && typeof entry.content === "string") {
			const ts = typeof entry.timestamp === "string" ? entry.timestamp : null;
			messages.push({
				role: entry.type,
				timestamp: ts,
				blocks: [{ kind: "text", text: entry.content }]
			});
		}
	}

	if (meta.isReviewSession) return { meta, messages: [], errors };
	return { meta, messages, errors };
}

