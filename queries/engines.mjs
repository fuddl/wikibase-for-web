import { defaultScope } from './scopes.mjs';
import { fetchWithUserAgent } from '../modules/fetch.mjs';

// What a SPARQL endpoint runs and supports is detected, not configured:
//
// - the engine from the response to a trivial query (no extra request
//   needed beyond it): Blazegraph sends an X-First-Solution-Millis header,
//   QLever adds a "meta" object to its JSON results;
// - each feature by a tiny probe query that only succeeds where the
//   feature works.
//
// Results are kept in browser.storage.local and refreshed weekly.
//
// A query can adapt to the endpoint it is about to run on:
//
//   query: ({ instance, params, engine }) => engine.has('mwapi')
//     ? `… SERVICE wikibase:mwapi { … } …`
//     : `… portable SPARQL 1.1 …`,
//
// or refuse to run where a feature is missing; the query manager then
// picks the first endpoint that has all of them:
//
//   requiredFeatures: ['mwapi'],
//
// Prefer plain SPARQL 1.1 where it is possible: it runs everywhere.
// A feature whose probe could not be completed counts as missing.

const engineNames = {
	blazegraph: 'Blazegraph',
	qlever: 'QLever',
	sparql: 'SPARQL endpoint',
	unreachable: 'unreachable endpoint',
};

const one = r => r.results.bindings.length === 1;
const value = (r, v) => r.results.bindings[0]?.[v]?.value;
const near = (actual, expected) => Math.abs(parseFloat(actual) - expected) < 1;

// Each probe: a tiny query that does not depend on the data, and a check
// that its result is what the feature produces.
export const probes = {
	labelService: {
		description: 'SERVICE wikibase:label',
		query: () => `SELECT ?x ?xLabel WHERE {
			BIND(<http://www.wikidata.org/entity/Q1> AS ?x)
			SERVICE wikibase:label { bd:serviceParam wikibase:language "en". }
		}`,
		ok: r => one(r) && 'xLabel' in r.results.bindings[0],
	},
	namedSubqueries: {
		description: 'Blazegraph named subqueries (WITH { … } AS %name)',
		query: () => `SELECT ?x WITH { SELECT ?x WHERE { BIND(1 AS ?x) } } AS %sub WHERE { INCLUDE %sub }`,
		ok: r => value(r, 'x') === '1',
	},
	mwapi: {
		description: 'SERVICE wikibase:mwapi for this wiki',
		query: ({ instance }) => `SELECT ?item WHERE {
			SERVICE wikibase:mwapi {
				bd:serviceParam wikibase:endpoint "${new URL(instance.instance).hostname}";
					wikibase:api "EntitySearch"; mwapi:search "a"; mwapi:language "en".
				?item wikibase:apiOutputItem mwapi:item.
			}
		}`,
		ok: r => Array.isArray(r.results.bindings),
	},
	bdSample: {
		description: 'SERVICE bd:sample',
		query: () => `SELECT ?s WHERE {
			SERVICE bd:sample { ?s <http://schema.org/version> ?o. bd:serviceParam bd:sample.limit 1 }
		}`,
		ok: r => r.results.bindings.length <= 1,
	},
	bdSlice: {
		description: 'SERVICE bd:slice',
		query: () => `SELECT ?s WHERE {
			SERVICE bd:slice { ?s <http://schema.org/version> ?o. bd:serviceParam bd:slice.offset 0; bd:slice.limit 1 }
		}`,
		ok: r => r.results.bindings.length <= 1,
	},
	decodeUri: {
		description: 'wikibase:decodeUri()',
		query: () => `SELECT ?d WHERE { BIND(wikibase:decodeUri("a%20b") AS ?d) }`,
		ok: r => value(r, 'd') === 'a b',
	},
	isSomeValue: {
		description: 'wikibase:isSomeValue()',
		query: () => `SELECT ?v WHERE { BIND(wikibase:isSomeValue(<http://www.wikidata.org/.well-known/genid/x>) AS ?v) }`,
		ok: r => ['true', 'false'].includes(value(r, 'v')),
	},
	wikibaseGeo: {
		description: 'geof:distance on Wikibase "Point(…)" literals, predeclared geof:',
		query: () => `SELECT ?d WHERE {
			BIND(geof:distance("Point(0 0)"^^geo:wktLiteral, "Point(1 0)"^^geo:wktLiteral) AS ?d)
		}`,
		ok: r => near(value(r, 'd'), 111.19),
	},
	geosparql: {
		description: 'OGC GeoSPARQL geof:distance on "POINT(…)" literals',
		query: () => `PREFIX geof: <http://www.opengis.net/def/function/geosparql/>
		SELECT ?d WHERE {
			BIND(geof:distance("POINT(0 0)"^^geo:wktLiteral, "POINT(1 0)"^^geo:wktLiteral) AS ?d)
		}`,
		ok: r => near(value(r, 'd'), 111.19),
	},
	gas: {
		description: 'Blazegraph GAS graph traversal service',
		query: () => `PREFIX gas: <http://www.bigdata.com/rdf/gas#>
		SELECT ?v WHERE {
			SERVICE gas:service {
				gas:program gas:gasClass "com.bigdata.rdf.graph.analytics.BFS";
					gas:in <http://www.wikidata.org/entity/Q1>; gas:out ?v;
					gas:maxIterations 1; gas:maxVisited 1 .
			}
		}`,
		ok: r => Array.isArray(r.results.bindings),
	},
	lenientBind: {
		description: 'BIND to a variable already in scope (not valid SPARQL 1.1)',
		query: () => `SELECT ?x WHERE { BIND(1 AS ?x) BIND(2 AS ?x) }`,
		ok: r => Array.isArray(r.results.bindings),
	},
};

const fingerprintQuery = 'SELECT ?x WHERE { BIND(1 AS ?x) }';
// Increase whenever a probe changes: stored results are then discarded.
const probeVersion = 2;
const storageKey = 'sparqlCapabilities';
const maxAge = 7 * 24 * 3600 * 1000;
const maxAgeIncomplete = 3600 * 1000;
const probeTimeout = 20000;

// Runs a query and classifies the answer: 'ok' with the parsed result,
// 'no' when the endpoint rejected it, 'unknown' when we learned nothing
// (network trouble, rate limit, gateway error, a login page …).
async function ask(url, query) {
	let response;
	try {
		response = await fetchWithUserAgent(
			`${url}?format=json&query=${encodeURIComponent(query)}`,
			{
				headers: { Accept: 'application/sparql-results+json' },
				signal: AbortSignal.timeout(probeTimeout),
			},
		);
	} catch (error) {
		return { outcome: 'unknown' };
	}
	const text = await response.text().catch(() => '');
	if (response.status === 429 || response.status >= 502) {
		return { outcome: 'unknown', response };
	}
	if (!response.ok) {
		return { outcome: 'no', response };
	}
	try {
		const result = JSON.parse(text);
		if (!Array.isArray(result?.results?.bindings)) {
			return { outcome: 'unknown', response };
		}
		return { outcome: 'ok', result, response };
	} catch (error) {
		// Blazegraph reports some failures inside a 200 response
		const isSparql = /sparql-results/.test(response.headers.get('content-type') ?? '');
		return { outcome: isSparql ? 'no' : 'unknown', response };
	}
}

function fingerprint({ result, response }) {
	if (response.headers.has('x-first-solution-millis')) {
		return 'blazegraph';
	}
	if (result?.meta && 'query-time-ms' in result.meta) {
		return 'qlever';
	}
	return 'sparql';
}

async function detect(url, instance) {
	const base = await ask(url, fingerprintQuery);
	if (base.outcome !== 'ok') {
		return { engine: 'unreachable', features: {}, complete: false };
	}
	const engine = fingerprint(base);
	const entries = await Promise.all(
		Object.entries(probes).map(async ([feature, probe]) => {
			const answer = await ask(url, probe.query({ instance }));
			if (answer.outcome === 'unknown') return [feature, undefined];
			let works = false;
			try {
				works = answer.outcome === 'ok' && probe.ok(answer.result);
			} catch (error) {}
			return [feature, works];
		}),
	);
	const features = Object.fromEntries(entries.filter(([, v]) => v !== undefined));
	return {
		engine,
		features,
		complete: Object.keys(features).length === Object.keys(probes).length,
	};
}

const known = new Map(); // url → record
const pending = new Map(); // url → promise of record

async function readStore() {
	try {
		return (await browser.storage.local.get(storageKey))?.[storageKey] ?? {};
	} catch (error) {
		return {};
	}
}

async function writeRecord(url, record) {
	try {
		const store = await readStore();
		store[url] = record;
		await browser.storage.local.set({ [storageKey]: store });
	} catch (error) {
		console.warn('Could not store SPARQL capabilities', error);
	}
}

function isFresh(record) {
	if (!record || record.probeVersion !== probeVersion) return false;
	const age = Date.now() - record.checkedAt;
	return age < (record.complete ? maxAge : maxAgeIncomplete);
}

function makeEngine(record) {
	const features = new Set(
		Object.entries(record.features ?? {})
			.filter(([, works]) => works)
			.map(([feature]) => feature),
	);
	return Object.freeze({
		id: record.engine,
		name: engineNames[record.engine] ?? record.engine,
		reachable: record.engine !== 'unreachable',
		features,
		has: feature => features.has(feature),
		hasAll: (list = []) => list.every(feature => features.has(feature)),
	});
}

// What the endpoint at `url` is and supports; detected on first use, then
// served from memory or storage. `instance` is the wikibase it belongs to.
export async function getEngine(url, instance) {
	if (isFresh(known.get(url))) {
		return makeEngine(known.get(url));
	}
	if (!pending.has(url)) {
		pending.set(
			url,
			(async () => {
				const stored = (await readStore())[url];
				if (isFresh(stored)) return stored;
				const record = {
					...(await detect(url, instance)),
					checkedAt: Date.now(),
					probeVersion,
				};
				await writeRecord(url, record);
				return record;
			})().finally(() => pending.delete(url)),
		);
	}
	const record = await pending.get(url);
	known.set(url, record);
	return makeEngine(record);
}

// Forget what was detected, e.g. after an endpoint changed its software.
export async function forgetEngine(url) {
	known.delete(url);
	const store = await readStore();
	delete store[url];
	await browser.storage.local.set({ [storageKey]: store });
}

// Accepts the legacy single `sparqlEndpoint` string as well as the
// `sparqlEndpoints` list and returns a clean list of { url, scope } in
// order of preference.
export function normalizeSparqlEndpoints(wikibase) {
	let list = wikibase.sparqlEndpoints;
	if (!Array.isArray(list) || list.length === 0) {
		list = wikibase.sparqlEndpoint ? [{ url: wikibase.sparqlEndpoint }] : [];
	}
	return list
		.map(entry => (typeof entry === 'string' ? { url: entry } : entry))
		.filter(entry => entry?.url)
		.map(entry => ({
			url: entry.url,
			scope: entry.scope ?? defaultScope(wikibase),
		}));
}
