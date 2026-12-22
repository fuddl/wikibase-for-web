// Records the order of resolving events across the background page and the
// sidebar, for diagnosing timing problems.
//
// In the background page's console (about:debugging → Inspect):
//
//   wbTrace.enable()   start recording (kept across reloads)
//   wbTrace.dump()     print everything recorded, in order, all contexts
//   wbTrace.text()     the same as plain text, e.g. copy(wbTrace.text())
//   wbTrace.clear()    forget what was recorded
//   wbTrace.disable()  stop recording
//
// Entries from the sidebar are forwarded to the background page, so one
// dump shows how both sides interleave.

const storageKey = 'traceResolving';
const maxEntries = 2000;
const entries = [];
let enabled = false;
let context = 'unknown';
let isCollector = false;

// Short names for urls: the last path segment and the hash, enough to tell
// pages apart in a trace.
export function shortUrl(url) {
	if (!url) return String(url);
	try {
		const u = new URL(url);
		const last = u.pathname.split('/').filter(Boolean).pop() ?? u.hostname;
		return decodeURIComponent(last) + u.hash;
	} catch (e) {
		return String(url);
	}
}

// The entity ids a list of candidates would show: the resolved ones with
// the highest specificity, as the sidebar picks them.
export function bestEntities(candidates) {
	if (!Array.isArray(candidates)) return String(candidates);
	const resolved = candidates.flatMap(c => c?.resolved ?? []);
	if (resolved.length === 0) return '(no entity)';
	const max = Math.max(...resolved.map(r => Number(r.specificity)));
	return [
		...new Set(resolved.filter(r => Number(r.specificity) === max).map(r => r.id)),
	].join(', ');
}

function record(entry) {
	entries.push(entry);
	if (entries.length > maxEntries) {
		entries.splice(0, entries.length - maxEntries);
	}
}

function format(entry, start) {
	const time = new Date(entry.time).toISOString().slice(11, 23);
	const offset = start ? `+${String(entry.time - start).padStart(6)}ms` : '';
	const details = Object.entries(entry.details ?? {})
		.map(([k, v]) => `${k}=${typeof v === 'string' ? v : JSON.stringify(v)}`)
		.join(' ');
	return `${time} ${offset} ${entry.context.padEnd(10)} ${entry.event.padEnd(26)} ${details}`;
}

export function trace(event, details = {}) {
	if (!enabled) return;
	const entry = { time: Date.now(), context, event, details };
	console.debug(`[trace] ${format(entry)}`);
	if (isCollector) {
		record(entry);
	} else {
		browser.runtime
			.sendMessage({ type: 'trace_entry', entry })
			.catch(() => {});
	}
}

// Call once per context. The background page collects all entries.
export async function initTrace(name, { collector = false } = {}) {
	context = name;
	isCollector = collector;
	try {
		enabled = !!(await browser.storage.local.get(storageKey))?.[storageKey];
	} catch (e) {}
	browser.storage.onChanged?.addListener((changes, area) => {
		if (area === 'local' && storageKey in changes) {
			enabled = !!changes[storageKey].newValue;
		}
	});
	if (collector) {
		browser.runtime.onMessage.addListener(message => {
			if (message?.type === 'trace_entry' && enabled) {
				record(message.entry);
			}
			// no response: other listeners answer their own messages
		});
		globalThis.wbTrace = {
			enable: async () => {
				await browser.storage.local.set({ [storageKey]: true });
				enabled = true;
				return 'tracing on: reproduce the problem, then wbTrace.dump()';
			},
			disable: async () => {
				await browser.storage.local.set({ [storageKey]: false });
				enabled = false;
				return 'tracing off';
			},
			clear: () => {
				entries.length = 0;
				return 'cleared';
			},
			text: () => {
				const sorted = [...entries].sort((a, b) => a.time - b.time);
				const start = sorted[0]?.time;
				return sorted.map(e => format(e, start)).join('\n');
			},
			dump: () => {
				console.log(globalThis.wbTrace.text());
				return `${entries.length} entries`;
			},
		};
	}
}
