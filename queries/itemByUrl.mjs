import { hasPropertyEntities, searchScopes } from './scopes.mjs';

export const itemByUrl = {
	id: 'item-by-url',
	// params.scopes: other query services the page's item may be in (those
	// of identifier properties whose url match patterns match the page)
	scope: ({ instance, params }) =>
		searchScopes(
			instance,
			(params.scopes ?? []).filter(
				scope => hasPropertyEntities(instance, scope) || params.properties?.length,
			),
		),
	query: ({ instance, params, scope }) => {
		const urls = params.urls.map(url => `<${url}>`).join(' ');
		// Without property entities wikibase:directClaim is unavailable
		// there: name the predicates instead.
		if (!hasPropertyEntities(instance, scope)) {
			return `
				SELECT ?url ?item WHERE {
					VALUES ?url { ${urls} }
					VALUES ?predicate { ${params.properties.map(p => `t:${p}`).join(' ')} }
					?item ?predicate ?url.
				}
			`;
		}
		return `
			SELECT ?url ?item WHERE {
				VALUES ?url { ${urls} }
				?item ?predicate ?url.
				?property wikibase:directClaim ?predicate.
			}
		`;
	},
	cacheTag: ({ instance, params }) =>
		`url:${params.urls.join('/')}:${(params.scopes ?? []).join(',')}`,
	postProcess: ({ results }) => {
		if (results.bindings.length === 0) {
			return [];
		}
		const processed = [];
		results.bindings.forEach(bind => {
			processed.push({
				item: bind.item.value.replace(
					/^.*\/([A-Z]+[0-9]+(-[A-Z0-9]+)?)$/,
					'$1',
				),
				url: bind.url.value,
			});
		});
		return processed;
	},
};
