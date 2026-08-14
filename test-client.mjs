// Client bundle smoke test: load lib/client.js in a mocked browser-like
// environment, run apply(), and server-render the panel to catch errors.
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
// Anchor module resolution at the DSH installation so react/react-dom resolve.
const require = createRequire("C:/Users/61978/AppData/Local/npm-cache/_npx/1e7f6d9597241db0/node_modules/@deepseek-ai/dsh/package.json");
const React = require("react");
const { renderToString } = require("react-dom/server");

let loaded = null;
globalThis.window = {
	__ModuleLoader__: { load: (handoff) => { loaded = handoff; } }
};

const primitivesMock = {
	Pill: (props) => React.createElement("span", { style: props.style }, props.children),
	Button: (props) => React.createElement("button", { onClick: props.onClick, disabled: props.disabled, style: props.style }, props.children),
	IconChevronLeftOutline14: () => React.createElement("i", null, "<"),
	IconRefreshOutline16: () => React.createElement("i", null, "R"),
	IconCheckOutline16: () => React.createElement("i", null, "✓"),
	IconAgentPresetOutline16: () => React.createElement("i", null, "A"),
	IconBranchOutline16: () => React.createElement("i", null, "B"),
	MarkdownText: (props) => React.createElement("div", { style: props.style }, "MD:", String(props.text || "").slice(0, 80)),
	writeClipboard: async () => {}
};

const requireShim = (spec) => {
	if (spec === "react") return React;
	if (spec === "react/jsx-runtime") return require("react/jsx-runtime");
	if (spec === "@deepseek-ai/dsh-client-ui-primitives") return primitivesMock;
	throw new Error("unexpected require: " + spec);
};

const code = readFileSync(new URL("./lib/client.js", import.meta.url), "utf8");
(0, eval)(code);
console.log("1. loaded id:", loaded.id);

const mod = loaded.factory(requireShim);
console.log("2. exports:", Object.keys(mod).join(", "));

let dicts = null;
const registered = [];
let registerCapture = null;
const ctx = {
	effect: (fn) => { const d = fn(); return d === undefined ? () => {} : d; },
	locale: {
		register: (ns, d) => { dicts = d; return () => {}; },
		bind: (ns) => (key) => (dicts && dicts[ns] && dicts[ns][key]) ?? key
	},
	slots: {
		inject: (name, thunk) => { registered.push({ name, thunk }); return () => {}; },
		register: (opts, comp) => { registerCapture = { opts, comp }; return () => {}; }
	}
};

mod.apply(ctx);
console.log("3. slots.inject called:", registered.map((r) => r.name).join(", "));
registered[0].thunk();
console.log("4. register options:", JSON.stringify({ name: registerCapture.opts.name, id: registerCapture.opts.id, order: registerCapture.opts.order, labelType: typeof registerCapture.opts.label }));
console.log("   label():", registerCapture.opts.label());

// Server-render the panel in its initial state (loading).
const html = renderToString(React.createElement(registerCapture.comp, { t: (k) => k }));
console.log("5. SSR render OK, html length:", html.length);
console.log("   html head:", html.slice(0, 200).replace(/\n/g, " "));

// Panel rendered successfully with default props.
const Overview = registerCapture.comp;
console.log("6. panel component rendered successfully — no runtime errors in load/apply/render path.");
