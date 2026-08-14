// dsh-read-history — host half.
// A zero-dependency Cordis plugin for the DeepSeek Harness web profile:
// scans Claude Code (~/.claude/projects) and Codex CLI (~/.codex/sessions)
// conversation logs and converts each
// conversation into a NATIVE DSH session (event-sourced session log)
// registered under its original workspace, so the history appears in the web
// GUI's sidebar next to ordinary sessions. Serves status/import endpoints over
// /dsh-history/* on ctx.webServer.
import { readFileSync, readdirSync, writeFileSync, mkdirSync, statSync } from "node:fs";
import { join, basename } from "node:path";
import { homedir } from "node:os";
import {
	parseClaudeJsonl,
	parseCodexJsonl,
	decodeClaudeFolderName
} from "./parse.js";
import { importRowToSession } from "./convert.js";

/** Stable Cordis plugin name. */
const name = "dsh-read-history";
/** Services required: HTTP routes, session store, workspace registry, titles, persistence lookup. */
const inject = ["webServer", "sessions", "workspaceRegistry", "sessionTitle", "sessionPersistence"];

/** Route prefix served by this plugin. */
const PREFIX = "/dsh-history";
const INDEX_FILE = "index.json";

/** Module-level state: the last import result, shared by API handlers. */
let currentIndex = null;
let importPromise = null;
/** The resolved import result, captured for the API response without leaking it into Cordis's effect handling. */
let lastImportResult = null;

/** Resolve a config value with defaults. */
function resolveConfig(config = {}) {
	return {
		targetDir: config.targetDir || join(process.cwd(), ".dsh-history"),
		claudeRoot: config.claudeRoot || join(homedir(), ".claude", "projects"),
		codexRoot: config.codexRoot || join(homedir(), ".codex", "sessions"),
		includeThinking: !!config.includeThinking,
		autoImport: config.autoImport !== false
	};
}

function json(res, status, body) {
	const payload = JSON.stringify(body);
	res.writeHead(status, {
		"content-type": "application/json; charset=utf-8",
		"content-length": Buffer.byteLength(payload),
		"cache-control": "no-store"
	});
	res.end(payload);
}

function readBody(req) {
	return new Promise((resolve, reject) => {
		const chunks = [];
		let size = 0;
		req.on("data", (chunk) => {
			size += chunk.length;
			if (size > 1 << 20) {
				reject(new Error("body too large"));
				req.destroy();
				return;
			}
			chunks.push(chunk);
		});
		req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
		req.on("error", reject);
	});
}

/** Recursively collect *.jsonl files under a directory. */
function collectJsonl(root) {
	const out = [];
	const walk = (dir) => {
		let entries;
		try {
			entries = readdirSync(dir);
		} catch {
			return;
		}
		for (const entry of entries) {
			const full = join(dir, entry);
			let st;
			try {
				st = statSync(full);
			} catch {
				continue;
			}
			if (st.isDirectory()) walk(full);
			else if (entry.endsWith(".jsonl")) out.push({ file: full, size: st.size });
		}
	};
	walk(root);
	return out;
}

/** First user text (truncated) as a human title. */
function sessionTitle(messages, fallback) {
	for (const msg of messages) {
		if (msg.role !== "user") continue;
		for (const block of msg.blocks) {
			if (block.kind === "text" && block.text.trim()) {
				const t = block.text.trim().replace(/\s+/g, " ").slice(0, 80);
				return t || fallback;
			}
		}
	}
	return fallback;
}

/** Count user messages (approximates the number of turns). */
function countTurns(messages) {
	return messages.filter((m) => m.role === "user").length;
}

/** Scan + parse both sources into rows. */
function collectRows(cfg) {
	const rows = [];
	const fileErrors = [];
	let claudeCount = 0;
	let codexCount = 0;
	try {
		for (const folderName of readdirSync(cfg.claudeRoot)) {
			const folder = join(cfg.claudeRoot, folderName);
			let st;
			try {
				st = statSync(folder);
			} catch {
				continue;
			}
			if (!st.isDirectory()) continue;
			for (const file of readdirSync(folder)) {
				if (!file.endsWith(".jsonl")) continue;
				claudeCount++;
				const full = join(folder, file);
				try {
					const { meta, messages, errors } = parseClaudeJsonl(readFileSync(full, "utf8"), { includeThinking: cfg.includeThinking });
					rows.push({ tool: "claude-code", file: full, size: statSync(full).size, workspaceFolder: folderName, meta, messages, errors });
				} catch (err) {
					fileErrors.push(`claude ${basename(full)}: ${String(err)}`);
				}
			}
		}
	} catch (err) {
		fileErrors.push(`claude scan: ${String(err)}`);
	}
	try {
		for (const { file, size } of collectJsonl(cfg.codexRoot)) {
			codexCount++;
			try {
				const { meta, messages, errors } = parseCodexJsonl(readFileSync(file, "utf8"));
				rows.push({ tool: "codex", file, size, workspaceFolder: null, meta, messages, errors });
			} catch (err) {
				fileErrors.push(`codex ${basename(file)}: ${String(err)}`);
			}
		}
	} catch (err) {
		fileErrors.push(`codex scan: ${String(err)}`);
	}
	return { rows, fileErrors, claudeCount, codexCount };
}

/**
 * Run the import: scan + parse, convert each conversation into a native DSH
 * session (idempotent).
 * @param {object} cfg - resolved config
 * @param {object} services - {sessions, workspaceRegistry, sessionTitle}
 * @returns {object} summary
 */
async function runImport(cfg, services, tool) {
	const startedAt = new Date().toISOString();
	const { rows, fileErrors, claudeCount, codexCount } = collectRows(cfg);
	// tool: "claude" | "codex" | undefined — restrict which source is imported.
	const targets = tool === "claude" ? rows.filter((r) => r.tool === "claude-code")
		: tool === "codex" ? rows.filter((r) => r.tool === "codex")
		: rows;

	mkdirSync(cfg.targetDir, { recursive: true });

	// Load the persisted session-id set ONCE. Passing it into each row keeps the
	// import O(n) instead of re-listing persistence per row (the O(n²) hot path).
	let existingIds = new Set();
	try {
		const headers = await services.sessionPersistence.list();
		existingIds = new Set(headers.map((h) => h.id));
	} catch {
		/* persistence list is best-effort */
	}

	// 1. Convert every conversation into a native DSH session.
	const created = [];
	const skipped = [];
	const failed = [];
	for (const row of targets) {
		const sourceId = row.meta.sessionId || basename(row.file).replace(/\.jsonl$/, "");
		const title = sessionTitle(row.messages, sourceId);
		if (row.error || row.messages.length === 0) {
			skipped.push({ sourceId, reason: "empty" });
		} else {
			const outcome = await importRowToSession(services, row, existingIds, title);
			if (outcome.status === "created") {
				created.push({ sourceId, dshId: outcome.dshId, cwd: outcome.cwd, title, turns: outcome.turns });
			} else if (outcome.status === "failed") {
				failed.push({ sourceId, dshId: outcome.dshId, reason: outcome.reason });
			} else {
				skipped.push({ sourceId, dshId: outcome.dshId, reason: outcome.reason });
			}
		}
	}

	// Rebuild the cumulative imported-session list: every row whose derived
	// session id is in `existingIds` (persisted before this run plus any we just
	// created) is an imported session. No second persistence list() needed.
	const allCreated = [];
	for (const row of rows) {
		if (row.error || row.messages.length === 0) continue;
		const sourceId = row.meta.sessionId || basename(row.file).replace(/\.jsonl$/, "");
		const dshId = `session-${sourceId}`;
		if (!existingIds.has(dshId)) continue;
		const cwd = row.meta.cwd || (row.workspaceFolder ? decodeClaudeFolderName(row.workspaceFolder) : null) || "unknown";
		allCreated.push({ sourceId, dshId, cwd, title: sessionTitle(row.messages, sourceId), turns: countTurns(row.messages) });
	}
	// Fall back to the previous index when persistence is unavailable.
	if (allCreated.length === 0 && created.length > 0) allCreated.push(...created);

	const index = {
		version: 2,
		targetDir: cfg.targetDir,
		claudeRoot: cfg.claudeRoot,
		codexRoot: cfg.codexRoot,
		importedAt: startedAt,
		scanned: tool === "claude" ? { claude: claudeCount, codex: 0 }
			: tool === "codex" ? { claude: 0, codex: codexCount }
			: { claude: claudeCount, codex: codexCount },
		fileErrors,
		created: allCreated,
		skipped,
		failed,
		// This-run counts for the import response (created here is the cumulative
		// list; the response must report what THIS run actually created).
		createdCount: created.length
	};
	writeFileSync(join(cfg.targetDir, INDEX_FILE), JSON.stringify(index, null, 2), "utf8");
	currentIndex = index;
	return index;
}

function readIndexFile(cfg) {
	if (currentIndex) return currentIndex;
	try {
		return JSON.parse(readFileSync(join(cfg.targetDir, INDEX_FILE), "utf8"));
	} catch {
		return null;
	}
}

/**
 * Host plugin body.
 * @param ctx - cordis context
 * @param config - plugin config from the composition
 */
function apply(ctx, config = {}) {
	// Mutable runtime config: the /api/target endpoint can retarget the import
	// directory at runtime; the composition config remains the startup default.
	const cfg = resolveConfig(config);
	ctx.logger.info(
		`[dsh-read-history] target=${cfg.targetDir} claude=${cfg.claudeRoot} codex=${cfg.codexRoot} autoImport=${cfg.autoImport}`
	);

	const ensureImport = (tool) => {
		if (importPromise) return importPromise;
		importPromise = Promise.resolve().then(() =>
			ctx.inject(["sessions", "workspaceRegistry", "sessionTitle", "sessionPersistence"], (services) =>
				runImport(cfg, services, tool).then((result) => {
					// Cordis treats the inject callback's resolved value as a disposer:
					// returning a plain object here throws "TypeError: Invalid effect".
					// Capture the result instead and let the callback resolve to undefined.
					lastImportResult = result;
				})
			)
		).then(() => lastImportResult).finally(() => {
			importPromise = null;
		});
		return importPromise;
	};

	if (cfg.autoImport) {
		// Kick off the import at startup without blocking boot.
		queueMicrotask(() => {
			ensureImport().catch((err) => ctx.logger.warn(`[dsh-read-history] auto import failed: ${String(err)}`));
		});
	}

	ctx.inject(inject, (scope) => {
		const handle = async (req, res) => {
			const url = new URL(req.url ?? "/", "http://x");
			const path = url.pathname;
			const method = req.method ?? "GET";
			try {
				if (path === `${PREFIX}/api/status` && method === "GET") {
					const index = readIndexFile(cfg);
					return json(res, 200, {
						ok: true,
						targetDir: cfg.targetDir,
						claudeRoot: cfg.claudeRoot,
						codexRoot: cfg.codexRoot,
						exists: readIndexFile(cfg) !== null,
						importedAt: index?.importedAt ?? null,
						scanned: index?.scanned ?? null,
						created: index?.created?.length ?? 0,
						skipped: index?.skipped?.length ?? 0,
						failed: index?.failed?.length ?? 0
					});
				}
				if (path === `${PREFIX}/api/import` && method === "POST") {
					let tool;
					try {
						const parsed = JSON.parse(await readBody(req) || "{}");
						tool = parsed.tool === void 0 ? undefined : String(parsed.tool);
					} catch {
						tool = undefined;
					}
					// Never fall back to importing EVERYTHING for an unknown tool — a
					// stale client or a typo must fail loudly, not wipe in others' data.
					if (tool !== undefined && !["claude", "codex"].includes(tool)) {
						return json(res, 400, { ok: false, error: `unknown tool: ${tool}` });
					}
					const result = await ensureImport(tool);
					return json(res, 200, {
						ok: true,
						importedAt: result.importedAt,
						created: result.createdCount ?? result.created.length,
						skipped: result.skipped.length,
						failed: result.failed.length,
						scanned: result.scanned
					});
				}
				if (path === `${PREFIX}/api/imported` && method === "GET") {
					const index = readIndexFile(cfg);
					return json(res, 200, { ok: true, created: index?.created ?? [], skipped: index?.skipped ?? [], failed: index?.failed ?? [] });
				}
				if (path === `${PREFIX}/api/target` && method === "POST") {
					const body = await readBody(req);
					let next;
					try {
						next = JSON.parse(body).targetDir;
					} catch {
						next = null;
					}
					if (typeof next !== "string" || next.trim() === "") {
						return json(res, 400, { ok: false, error: "targetDir must be a non-empty string" });
					}
					cfg.targetDir = next.trim();
					ctx.logger.info(`[dsh-read-history] targetDir changed to ${cfg.targetDir}`);
					const result = await ensureImport();
					return json(res, 200, { ok: true, targetDir: cfg.targetDir, importedAt: result.importedAt, created: result.created.length });
				}
				return json(res, 404, { ok: false, error: `no route for ${method} ${path}` });
			} catch (err) {
				ctx.logger.warn(`[dsh-read-history] ${String(err)}`);
				return json(res, 500, { ok: false, error: String(err) });
			}
		};

		ctx.effect(() => scope.webServer.register({ kind: "prefix", path: PREFIX, handler: handle }), "dsh-read-history: routes");
	});
}

export { apply, inject, name };
