// Minimal Node loader: turn .css imports into empty modules so the primitives
// bundle (which inlines CSS in the real browser build) can load under Node.
export async function load(url, context, nextLoad) {
	if (url.endsWith(".css")) {
		return { format: "module", source: "export default {}", shortCircuit: true };
	}
	return nextLoad(url, context);
}
export async function resolve(specifier, context, nextResolve) {
	return nextResolve(specifier, context);
}
