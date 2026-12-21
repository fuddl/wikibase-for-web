import { calendarVocabulary } from './calendarVocabulary.mjs';
import { equivalentClasses } from './equivalentClasses.mjs';
import { equivalentProperties } from './equivalentProperties.mjs';
import { expectedIdsByLanguage } from './expectedIdsByLanguage.mjs';
import { expectedIdsByType } from './expectedIdsByType.mjs';
import { hyperonyms } from './hyperonyms.mjs';
import { inferredSenses } from './inferredSenses.mjs';
import { inheritedClasses } from './inheritedClasses.mjs';
import { instancesOrSubclasses } from './instancesOrSubclasses.mjs';
import { itemByDomain } from './itemByDomain.mjs';
import { itemByExternalId } from './itemByExternalId.mjs';
import { itemByUrl } from './itemByUrl.mjs';
import { labels } from './labels.mjs';
import { languageByIETF } from './languageByIETF.mjs';
import { languageByIso6391Code } from './languageByIso6391Code.mjs';
import { parentGeoRegions } from './parentGeoRegions.mjs';
import { propertyIcons } from './propertyIcons.mjs';
import { randomLemmaByLang } from './randomLemmaByLang.mjs';
import { reviewScoreHostnames } from './reviewScoreHostnames.mjs';
import { shortTitle } from './shortTitle.mjs';
import { unitSymbol } from './unitSymbol.mjs';
import { urlMatchPattern } from './urlMatchPattern.mjs';
import { urlMatchPatternByDomain } from './urlMatchPatternByDomain.mjs';
import { urlProperties } from './urlProperties.mjs';
import { propertyByFormatterUrl } from './propertyByFormatterUrl.mjs';
import { fetchJSON } from '../modules/fetch.mjs';
import { getEngine } from './engines.mjs';
import { defaultScope } from './scopes.mjs';

const queries = {
	calendarVocabulary,
	equivalentClasses,
	equivalentProperties,
	expectedIdsByLanguage,
	expectedIdsByType,
	hyperonyms,
	inferredSenses,
	inheritedClasses,
	instancesOrSubclasses,
	itemByDomain,
	itemByExternalId,
	itemByUrl,
	labels,
	languageByIETF,
	languageByIso6391Code,
	parentGeoRegions,
	propertyByFormatterUrl,
	propertyIcons,
	randomLemmaByLang,
	reviewScoreHostnames,
	shortTitle,
	unitSymbol,
	urlMatchPattern,
	urlMatchPatternByDomain,
	urlProperties,
};

// Concatenates SPARQL JSON results from several endpoints into one.
function mergeSparqlResults(results) {
	if (results.length === 1) {
		return results[0];
	}
	return {
		head: {
			vars: [...new Set(results.flatMap(r => r?.head?.vars ?? []))],
		},
		results: {
			bindings: results.flatMap(r => r?.results?.bindings ?? []),
		},
	};
}

class WikiBaseQueryManager {
	constructor(params) {
		this.cache = {};
		this.queries = queries;
	}


	queryCached(instance, queryObject, params) {
		if (
			queryObject?.requiredProps &&
			!this.checkRequiredProps(instance, queryObject.requiredProps) &&
			queryObject?.requiredItems &&
			!this.checkRequiredItems(instance, queryObject.requiredItems)
		) {
			return [];
		}

		const queryCacheTag = `${instance.id}:${queryObject.cacheTag({ params, instance })}`;

		if (this.scopesFor(instance, queryObject, params).length === 0) {
			this.cache[queryCacheTag] = [];
			return [];
		}

		// if its already cached, return cache
		if (queryCacheTag in this.cache) {
			return this.cache[queryCacheTag];
		} else {
			return false;
		}
	}

	async query(instance, queryObject, params, signal) {
		if (
			queryObject?.requiredProps &&
			!this.checkRequiredProps(instance, queryObject.requiredProps) &&
			queryObject?.requiredItems &&
			!this.checkRequiredItems(instance, queryObject.requiredItems)
		) {
			return [];
		}

		const queryCacheTag = `${instance.id}:${queryObject.cacheTag({ params, instance })}`;

		const cached = this.queryCached(instance, queryObject, params);
		if (cached) {
			return cached;
		}

		if (this.scopesFor(instance, queryObject, params).length === 0) {
			this.cache[queryCacheTag] = [];
			return [];
		}

		const prefixes = [];
		if (instance?.rdf_namespaces) {
			for (const [rdfKey, iri] of Object.entries(instance.rdf_namespaces)) {
				if (!rdfKey || !iri) continue;
				prefixes.push(`PREFIX ${rdfKey}: <${iri}>`);
			}
		}

		// Run on every scope the query targets (see scopes.mjs), then hand
		// the merged bindings to postProcess.
		const scopes = this.scopesFor(instance, queryObject, params);
		const settled = await Promise.allSettled(
			scopes.map(scope =>
				this.runOnScope(instance, queryObject, params, scope, prefixes, signal),
			),
		);
		const answered = settled.filter(r => r.status === 'fulfilled').map(r => r.value);
		const failed = settled.filter(r => r.status === 'rejected').map(r => r.reason);
		if (signal?.aborted) {
			throw signal.reason ?? failed[0];
		}
		if (answered.length === 0) {
			throw failed[0];
		}
		for (const error of failed) {
			console.warn(`Query ${queryObject.id}: a scope failed, using partial results`, error);
		}
		const queryResult = mergeSparqlResults(answered.map(a => a.result));
		const usedEngine = answered[0].engine;

		const processedResult = queryObject?.postProcess
			? queryObject.postProcess(queryResult, params, instance, usedEngine)
			: queryResult;
		// partial results are returned but not cached
		if (failed.length === 0) {
			this.cache[queryCacheTag] = processedResult;
		}

		return processedResult;
	}

	// Tries the endpoints of one scope in order until one answers.
	async runOnScope(instance, queryObject, params, scope, prefixes, signal) {
		let lastError;
		for (const endpoint of this.endpointsFor(instance, queryObject, scope)) {
			const engine = getEngine(endpoint.engine);
			const query = `${prefixes.join('\n')}\n${queryObject.query({ params, instance, engine, scope })}`;
			const queryUrl = `${endpoint.url}?format=json&query=${encodeURIComponent(query)}`;
			try {
				const result = await fetchJSON(queryUrl, { signal });
				return { result, engine, scope };
			} catch (error) {
				if (signal?.aborted || error?.name === 'AbortError') {
					throw error;
				}
				lastError = error;
				console.warn(
					`Query ${queryObject.id} failed on ${endpoint.url} (${engine.name}), trying next endpoint`,
					error,
				);
			}
		}
		throw lastError;
	}

	// Scopes this query runs on, among those the instance has endpoints for.
	// `scope` on a query object is a scope name, a list of them, or a
	// function of { instance, params } returning either; default: the
	// instance's default scope.
	scopesFor(instance, queryObject, params) {
		const declared =
			typeof queryObject?.scope === 'function'
				? queryObject.scope({ instance, params })
				: queryObject?.scope;
		const scopes = [...new Set([].concat(declared ?? defaultScope(instance)))];
		return scopes.filter(
			scope => this.endpointsFor(instance, queryObject, scope).length > 0,
		);
	}

	// Endpoints of a scope that can run this query, in order of preference:
	// those whose engine has every feature the query requires.
	endpointsFor(instance, queryObject, scope = defaultScope(instance)) {
		return (instance?.sparqlEndpoints ?? []).filter(
			endpoint =>
				endpoint.scope === scope &&
				getEngine(endpoint.engine).hasAll(queryObject?.requiredFeatures),
		);
	}

	checkRequiredProps(instance, requirements) {
		return requirements.every(
			requirement => requirement in (instance?.props ?? {}),
		);
	}
	checkRequiredItems(instance, requirements) {
		return requirements.every(
			requirement => requirement in (instance?.items ?? {}),
		);
	}
}

export default WikiBaseQueryManager;
