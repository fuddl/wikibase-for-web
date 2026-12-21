import { searchScopes } from './scopes.mjs';

export const itemByExternalId = {
	id: 'item-by-external-id',
	// params.scopes: other query services that items with ids of this
	// property may be in (from the url match pattern queries)
	scope: ({ instance, params }) => searchScopes(instance, params.scopes),
	query: ({ instance, params }) => `
		SELECT ?item WHERE {
			?item t:${params.property} ${params.case == 'insensitive' ? '?id' : `"${params.id.replace(/"/g, '\\"')}"`}.
			${params.case == 'insensitive' ? `filter(lcase(?id) = "${params.id}")` : ''}
		}

	`,
	cacheTag: ({ instance, params }) =>
		`external-id:${params.id}:${params.property}:${params.case}:${(params.scopes ?? []).join(',')}`,
	postProcess: ({ results }) => {
		if (results.bindings.length === 0) {
			return [];
		}
		// a set: the item may be found in more than one query service
		const processed = new Set();
		results.bindings.forEach(bind => {
			processed.add(bind.item.value.match(/\w\d+(?:-\w\d+)?$/)[0]);
		});
		return [...processed];
	},
};
