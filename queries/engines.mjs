import { defaultScope } from './scopes.mjs';

// SPARQL engines and the non-standard features they support.
//
// A query can adapt to the engine it is about to run on:
//
//   query: ({ instance, params, engine }) => engine.has('mwapi')
//     ? `… SERVICE wikibase:mwapi { … } …`
//     : `… portable SPARQL 1.1 …`,
//
// or refuse to run where a feature is missing; the query manager then
// picks the first endpoint whose engine has all of them:
//
//   requiredFeatures: ['mwapi'],
//
// Prefer plain SPARQL 1.1 where it is possible: it runs everywhere.
//
// Feature list after
// https://www.wikidata.org/wiki/Wikidata:SPARQL_query_service/WDQS_backend_update/Migrate

export const features = {
	// SERVICE wikibase:label
	labelService: 'Wikibase label service',
	// WITH { … } AS %name
	namedSubqueries: 'Blazegraph named subqueries',
	// SERVICE wikibase:mwapi
	mwapi: 'MediaWiki API service',
	// SERVICE gas:service
	gas: 'Blazegraph GAS graph traversal',
	// hint:Query, hint:Prior …
	queryHints: 'Blazegraph query hints',
	// bd:sample, bd:slice
	bdSample: 'Blazegraph sample service',
	bdSlice: 'Blazegraph slice service',
	// wikibase:decodeUri()
	decodeUri: 'wikibase:decodeUri()',
	// wikibase:isSomeValue()
	isSomeValue: 'wikibase:isSomeValue()',
	// wikibase:around, wikibase:box, geof:distance
	wikibaseGeo: 'Wikibase geospatial services',
	// geof:sfWithin, geof:distance … over GeoSPARQL literals
	geosparql: 'GeoSPARQL functions',
	// QLever's path search service
	pathSearch: 'QLever path search',
	// BIND to a variable that is already in scope (not valid SPARQL 1.1)
	lenientBind: 'BIND to an in-scope variable',
};

const definitions = {
	blazegraph: {
		name: 'Blazegraph',
		features: [
			'labelService',
			'namedSubqueries',
			'mwapi',
			'gas',
			'queryHints',
			'bdSample',
			'bdSlice',
			'decodeUri',
			'isSomeValue',
			'wikibaseGeo',
			'lenientBind',
		],
	},
	qlever: {
		name: 'QLever',
		features: ['labelService', 'namedSubqueries', 'geosparql', 'pathSearch'],
	},
};

function makeEngine(id, { name, features }) {
	const set = new Set(features);
	return Object.freeze({
		id,
		name,
		features: set,
		has: feature => set.has(feature),
		hasAll: (list = []) => list.every(feature => set.has(feature)),
	});
}

export const engines = Object.fromEntries(
	Object.entries(definitions).map(([id, def]) => [id, makeEngine(id, def)]),
);

// Self-hosted Wikibases ship the Blazegraph-based WDQS unless told otherwise.
export const defaultEngine = 'blazegraph';

export function getEngine(id) {
	return engines[id] ?? engines[defaultEngine];
}

export function guessEngine(url) {
	return /qlever|query(-scholarly)?-next\./i.test(url ?? '')
		? 'qlever'
		: defaultEngine;
}

// Accepts the legacy single `sparqlEndpoint` string as well as the
// `sparqlEndpoints` list and returns a clean list of
// { url, engine, scope } in order of preference.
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
			engine: engines[entry.engine] ? entry.engine : guessEngine(entry.url),
			scope: entry.scope ?? defaultScope(wikibase),
		}));
}
