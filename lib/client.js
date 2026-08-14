// dsh-read-history — browser half.
// Registers a "对话历史导入" section in the Settings page (slot settings.section).
// The panel scans Claude Code / Codex logs, converts each conversation into a
// native DSH session (visible in the sidebar under its original workspace),
// and reports the outcome. Data flows over /dsh-history/* served by the host half.
window.__ModuleLoader__.load({
	id: "dsh-read-history",
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;
		Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
		let react = require("react");
		let react_jsx_runtime = require("react/jsx-runtime");
		let primitives = require("@deepseek-ai/dsh-client-ui-primitives");
		//#region lib/types/client/index.js
		const NS = "dsh-read-history";

		const zh = {
			"nav": "对话历史导入",
			"panel.title": "对话历史导入",
			"panel.desc": "把 Claude Code 和 Codex CLI 的历史会话导入 DSH：每个会话会成为一个原生会话，出现在左侧对应工作区里（与现有会话并列），点击即可查看完整历史。",
			"panel.import": "立即导入",
			"panel.importClaude": "导入 Claude",
			"panel.importCodex": "导入 Codex",
			"panel.importing": "导入中…",
			"panel.importedAt": "上次导入",
			"panel.never": "尚未导入",
			"panel.done": "导入完成：创建 %s 个 DSH 会话（跳过 %s 个），已出现在左侧对应工作区的会话列表里",
			"panel.doneFirst": "导入完成：创建 %s 个 DSH 会话，已出现在左侧对应工作区的会话列表里",
			"panel.empty": "还没有导入任何历史。点击「立即导入」扫描 Claude/Codex 的会话记录。",
			"panel.created": "已创建的会话",
			"panel.skipped": "跳过的会话",
			"panel.failed": "失败的会话",
			"panel.workspace": "工作区",
			"panel.turns": "轮次",
			"panel.error": "出错了",
			"panel.unknown": "未知"
		};
		const en = {
			"nav": "History Import",
			"panel.title": "Conversation History Import",
			"panel.desc": "Import Claude Code / Codex CLI conversations into DSH: each conversation becomes a native session listed under its original workspace in the sidebar, clickable to view the full history.",
			"panel.import": "Import now",
			"panel.importClaude": "Import Claude",
			"panel.importCodex": "Import Codex",
			"panel.importing": "Importing…",
			"panel.importedAt": "Last import",
			"panel.never": "Not imported yet",
			"panel.done": "Import complete: created %s DSH sessions (skipped %s); they now appear under their workspaces in the sidebar",
			"panel.doneFirst": "Import complete: created %s DSH sessions; they now appear under their workspaces in the sidebar",
			"panel.empty": "Nothing imported yet. Click “Import now” to scan Claude/Codex session logs.",
			"panel.created": "Created sessions",
			"panel.skipped": "Skipped",
			"panel.failed": "Failed",
			"panel.workspace": "Workspace",
			"panel.turns": "turns",
			"panel.error": "Error",
			"panel.unknown": "unknown"
		};

		/** Required client services. */
		const inject = ["slots", "locale"];

		async function fetchJson(url, options) {
			const res = await fetch(url, {
				headers: { "content-type": "application/json" },
				...options
			});
			let data;
			try {
				data = await res.json();
			} catch {
				throw new Error(`HTTP ${res.status}`);
			}
			if (!res.ok || data.ok === false) throw new Error(data.error || `HTTP ${res.status}`);
			return data;
		}

		function fmt(iso) {
			if (!iso) return "—";
			try {
				return new Date(iso).toLocaleString();
			} catch {
				return iso;
			}
		}

		const S = {
			root: {
				display: "flex",
				flexDirection: "column",
				gap: "14px",
				fontSize: "14px",
				lineHeight: 1.6
			},
			title: { fontSize: "16px", fontWeight: 600, margin: 0, color: "var(--dsw-alias-label-primary)" },
			meta: { color: "var(--dsw-alias-label-secondary)", fontSize: "13px" },
			card: {
				border: "1px solid var(--dsw-alias-border-l2)",
				borderRadius: "10px",
				padding: "12px 14px",
				background: "var(--dsw-alias-surface-l2, transparent)"
			},
			row: {
				display: "flex",
				alignItems: "center",
				gap: "8px",
				padding: "7px 10px",
				borderRadius: "8px",
				border: "none",
				background: "transparent",
				color: "var(--dsw-alias-label-primary)",
				textAlign: "left",
				width: "100%",
				fontSize: "13px"
			},
			secondary: { color: "var(--dsw-alias-label-secondary)", fontSize: "12px" },
			error: { color: "var(--dsw-alias-danger-fill, #e5484d)", fontSize: "13px" },
			empty: { color: "var(--dsw-alias-label-secondary)", padding: "20px 0", textAlign: "center" },
			// Premium success card: quiet neutral surface, readable primary text,
			// a small green check as the only accent.
			success: {
				display: "flex",
				alignItems: "flex-start",
				gap: "9px",
				padding: "11px 13px",
				borderRadius: "9px",
				background: "var(--dsw-alias-surface-l2, rgba(0,0,0,0.03))",
				border: "1px solid var(--dsw-alias-border-l2)",
				color: "var(--dsw-alias-label-primary)",
				fontSize: "13px",
				fontWeight: 500,
				lineHeight: 1.55
			},
			// Import buttons: both the same solid dark ("black") look.
			btnBlack: {
				background: "#18181b",
				color: "#fafafa",
				border: "1px solid #18181b"
			}
		};

		/** The Settings-page section: import control + status + created-session list. */
		function ImportSettingsPanel({ t, sessions }) {
			const [status, setStatus] = react.useState(null);
			const [created, setCreated] = react.useState(null);
			const [importingTool, setImportingTool] = react.useState(null);
			const [error, setError] = react.useState(null);
			const [done, setDone] = react.useState(null);
			const busy = importingTool !== null;

			const refresh = react.useCallback(async () => {
				try {
					const [s, c] = await Promise.all([
						fetchJson("/dsh-history/api/status"),
						fetchJson("/dsh-history/api/imported")
					]);
					setStatus(s);
					setCreated(c);
					setError(null);
				} catch (err) {
					setError(String(err));
				}
			}, []);

			react.useEffect(() => {
				refresh();
			}, [refresh]);

			const onImport = async (tool) => {
				setImportingTool(tool);
				setError(null);
				setDone(null);
				try {
					const r = await fetchJson("/dsh-history/api/import", {
						method: "POST",
						body: JSON.stringify({ tool })
					});
					// The imported sessions were announced as blank (hidden) while they
					// were being written; a full session.list pull shows them live.
					if (sessions && typeof sessions.refresh === "function") {
						try { await sessions.refresh(); } catch { /* best-effort */ }
					}
					await refresh();
					const msg = r.skipped > 0
						? t("panel.done").replace("%s", String(r.created)).replace("%s", String(r.skipped))
						: t("panel.doneFirst").replace("%s", String(r.created));
					setDone(msg);
				} catch (err) {
					setError(String(err));
				} finally {
					setImportingTool(null);
				}
			};

			const items = [];
			items.push(
				react_jsx_runtime.jsx("h2", { style: S.title, children: t("panel.title") }, "title"),
				react_jsx_runtime.jsx("div", { style: S.meta, children: t("panel.desc") }, "desc")
			);

			if (status) {
				items.push(
					react_jsx_runtime.jsx("div", {
						style: { ...S.card, ...S.meta },
						children: [
							react_jsx_runtime.jsx("div", {
								style: S.secondary,
								children: [
									`${t("panel.importedAt")}: ${status.importedAt ? fmt(status.importedAt) : t("panel.never")} · `,
									`${t("panel.created")}: ${status.created} · ${t("panel.skipped")}: ${status.skipped} · ${t("panel.failed")}: ${status.failed}`
								]
							}, "stats")
						]
					}, "status")
				);
			}

			// Import actions: both buttons share the same solid-dark look; only the
			// active one switches its label to the progress state.
			items.push(
				react_jsx_runtime.jsx("div", {
					style: { display: "flex", gap: "10px", flexWrap: "wrap", alignItems: "center" },
					children: [
						react_jsx_runtime.jsx(primitives.Button, {
							variant: "outline",
							size: "md",
							style: S.btnBlack,
							disabled: busy,
							onClick: () => onImport("claude"),
							children: importingTool === "claude" ? t("panel.importing") : t("panel.importClaude")
						}, "import-claude"),
						react_jsx_runtime.jsx(primitives.Button, {
							variant: "outline",
							size: "md",
							style: S.btnBlack,
							disabled: busy,
							onClick: () => onImport("codex"),
							children: importingTool === "codex" ? t("panel.importing") : t("panel.importCodex")
						}, "import-codex")
					]
				}, "actions")
			);

			// Success card and errors sit on their own rows, never crammed next to the buttons.
			if (done) {
				items.push(
					react_jsx_runtime.jsx("div", { style: S.success, children: [
						react_jsx_runtime.jsx("span", {
							style: { color: "var(--dsw-alias-state-success-primary, #30a46c)", display: "inline-flex", marginTop: "1px" },
							children: react_jsx_runtime.jsx(primitives.IconCheckOutline16, { size: 14 })
						}, "check"),
						react_jsx_runtime.jsx("span", { children: done })
					] }, "done")
				);
			}

			if (error) items.push(react_jsx_runtime.jsx("div", { style: S.error, children: `${t("panel.error")}: ${error}` }, "error"));

			const createdList = created?.created ?? null;
			if (createdList && createdList.length > 0) {
				const rows = createdList.map((c) =>
					react_jsx_runtime.jsx("div", {
						style: { ...S.row, ...S.card, marginTop: "4px", flexDirection: "column", alignItems: "flex-start", gap: "2px" },
						children: [
							react_jsx_runtime.jsx("span", { style: { fontWeight: 500 }, children: c.title || c.sourceId }, "title"),
							react_jsx_runtime.jsx("span", {
								style: S.secondary,
								children: `${t("panel.workspace")}: ${c.cwd || t("panel.unknown")} · ${c.turns} ${t("panel.turns")}`
							}, "sub"),
							react_jsx_runtime.jsx("span", { style: { ...S.secondary, opacity: 0.7, wordBreak: "break-all" }, children: c.dshId }, "id")
						]
					}, c.dshId)
				);
				items.push(
					react_jsx_runtime.jsx("div", {
						children: [
							react_jsx_runtime.jsx("h3", { style: { ...S.title, fontSize: "14px", marginTop: "8px" }, children: t("panel.created") }, "h"),
							...rows
						]
					}, "created")
				);
			} else if (createdList !== null && !busy) {
				items.push(react_jsx_runtime.jsx("div", { style: S.empty, children: t("panel.empty") }, "empty"));
			}

			return react_jsx_runtime.jsx("div", { style: S.root, children: items });
		}

		/**
		 * Client plugin body: register the settings section.
		 * @param ctx - client root context.
		 */
		function apply(ctx) {
			ctx.effect(() => ctx.locale.register(NS, { zh, en }), "dsh-read-history: dictionaries");
			const t = ctx.locale.bind(NS);
			// The client sessions runtime: after an import the freshly created
			// sessions are announced as blank (hidden); a refresh pulls the real
			// list so the workspace conversation records show up without an F5.
			const sessions = typeof ctx.get === "function" ? ctx.get("sessions") : undefined;
			ctx.slots.inject("settings.section", () => ctx.slots.register({
				name: "settings.section",
				id: "read-history",
				order: 20,
				label: () => t("nav"),
				locale: NS
			}, (props) => react_jsx_runtime.jsx(ImportSettingsPanel, { ...props, sessions })));
		}
		//#endregion
		exports.apply = apply;
		exports.inject = inject;
		return module.exports;
	}
});
