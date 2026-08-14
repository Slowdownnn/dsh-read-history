// dsh-read-history — convert parsed Claude Code / Codex conversations into
// native DSH sessions so they appear in the sidebar under the right workspace.
// Event shapes follow the dsh-session contract: per turn
//   turn/start {turn} → step/start {turn,step} → user/message → assistant/message
//   → step/end → turn/end {turn, reason:{kind:'completed'}}.
import { randomUUID } from "node:crypto";
import { basename } from "node:path";
import { decodeClaudeFolderName } from "./parse.js";

/** Merge a message's text blocks into one string. */
function textOf(msg) {
	return (msg.blocks || [])
		.filter((b) => b.kind === "text" && typeof b.text === "string")
		.map((b) => b.text)
		.join("\n\n")
		.trim();
}

function userMessage(text) {
	return {
		id: `msg-${randomUUID()}`,
		role: "user",
		content: [{ type: "text", text }],
		source: { kind: "user" }
	};
}

function assistantMessage(text, tool) {
	const provider = tool === "codex" ? "codex" : "claude-code";
	return {
		id: `msg-${randomUUID()}`,
		role: "assistant",
		content: [{ type: "text", text }],
		source: { kind: "model", provider, model: provider }
	};
}

/**
 * Group parsed messages into turns: each user message starts a turn; all
 * following assistant text until the next user message folds into that turn's
 * single assistant message.
 * @param {Array<object>} messages - parser output rows {role, blocks}
 * @returns {Array<{user: string, assistant: string}>}
 */
export function groupTurns(messages) {
	const turns = [];
	let current = null;
	for (const msg of messages) {
		const text = textOf(msg);
		if (msg.role === "user") {
			if (!text) continue; // tool-result-only user rows are not real turns
			if (current) turns.push(current);
			current = { user: text, assistant: [] };
		} else if (msg.role === "assistant" && current) {
			if (text) current.assistant.push(text);
		}
	}
	if (current) turns.push(current);
	return turns
		.filter((t) => t.user || t.assistant.length > 0)
		.map((t) => ({ user: t.user, assistant: t.assistant.join("\n\n") }));
}

function safeBasename(file) {
	const name = String(file).replace(/\\/g, "/").split("/").pop() ?? "unknown";
	return name.replace(/\.jsonl$/, "") || "unknown";
}

function resolveCwd(row) {
	if (typeof row.meta.cwd === "string" && row.meta.cwd.length > 0) return row.meta.cwd;
	if (row.workspaceFolder) return decodeClaudeFolderName(row.workspaceFolder);
	return null;
}

/**
 * Check whether a session id already exists (live store or the persisted-id
 * set captured once at import start). The set avoids re-listing persistence
 * for every row (the O(n²) hot path).
 * @param {object} services - {sessions}
 * @param {string} dshId
 * @param {Set<string>} existingIds - persisted session ids (plus ids created this run)
 */
function sessionExists(services, dshId, existingIds) {
	if (services.sessions.get(dshId) !== undefined) return true;
	return existingIds.has(dshId);
}

/**
 * Create one DSH session from a parsed conversation row. Idempotent: skips
 * when a session with the derived id already exists (persisted).
 *
 * Sessions are PREPARED (never entered into the live store) and written
 * straight to persistence, so imported history does not occupy agent/session
 * memory and cannot be re-written from memory on a graceful restart.
 *
 * @param {object} services - {sessions, workspaceRegistry, sessionPersistence}
 * @param {object} row - {tool, file, workspaceFolder, meta, messages}
 * @param {Set<string>} existingIds - persisted session ids (plus ids created this run)
 * @param {string} title - display title to pin on the session log
 * @returns {Promise<{status: 'created'|'skipped'|'failed', sourceId, dshId, reason?, cwd?, turns?}>}
 */
export async function importRowToSession(services, row, existingIds, title) {
	const sourceId = row.meta.sessionId || safeBasename(row.file);
	const dshId = `session-${sourceId}`;
	try {
		if (sessionExists(services, dshId, existingIds)) {
			return { status: "skipped", sourceId, dshId, reason: "already-imported" };
		}
		const turns = groupTurns(row.messages);
		if (turns.length === 0) {
			return { status: "skipped", sourceId, dshId, reason: "no-turns" };
		}
		const cwd = resolveCwd(row);
		if (!cwd) {
			return { status: "skipped", sourceId, dshId, reason: "no-cwd" };
		}
		const started = row.meta.startedAt ? Date.parse(row.meta.startedAt) : NaN;
		const session = services.sessions.prepare(dshId, {
			meta: {
				cwd,
				...Number.isFinite(started) ? { createdAt: started } : {},
				agentPreset: "standard"
			}
		});
		let turn = 1;
		for (const t of turns) {
			session.append("turn/start", { turn });
			session.append("step/start", { turn, step: 1 });
			if (t.user) session.append("user/message", userMessage(t.user), { surfaceOp: "append" });
			if (t.assistant) {
				session.append("assistant/message", { turn, step: 1, message: assistantMessage(t.assistant, row.tool) }, { surfaceOp: "append" });
			}
			session.append("step/end", { turn, step: 1 });
			session.append("turn/end", { turn, reason: { kind: "completed" } });
			turn++;
		}
		// Pin the display title on the log directly (a prepared session is not
		// live, so sessionTitle.rename() is unavailable — the same session/title
		// event it would append works identically here).
		if (title) {
			session.append("session/title", {
				title: String(title).slice(0, 120),
				messageSeqs: [],
				source: { kind: "user" }
			});
		}
		// Durable write without a live store entry.
		await services.sessionPersistence.create(session.header);
		await services.sessionPersistence.append(session.id, session.events);
		existingIds.add(dshId);
		// Ensure a workspace exists at the session's OWN cwd and attach, so the
		// session appears under the workspace matching its original directory
		// (instead of falling into the ungrouped bucket). `create` is
		// resolve-or-create: repeated imports reuse the existing workspace.
		try {
			const ws = await services.workspaceRegistry.create(cwd, basename(cwd));
			if (ws) await ws.attachSession(session.id);
		} catch {
			/* workspace create/attach is best-effort; the session still persists under cwd */
		}
		return { status: "created", sourceId, dshId, cwd, turns: turns.length };
	} catch (err) {
		return { status: "failed", sourceId, dshId, reason: String(err) };
	}
}
