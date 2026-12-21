// A Wikibase's data may be split over several query services ("scopes"),
// each with its own endpoints. Scopes are described in the wikibase config:
//
//   sparqlScopes: {
//     main: { default: true },
//     scholarly: {
//       // items identified by properties that are instances of these
//       // classes may (also) be in this scope
//       propertyClasses: ['Q29548341'],
//       // the scope holds no property entities (no wikibase:directClaim,
//       // wikibase:propertyType …), only statements about its items
//       propertyEntities: false,
//     },
//   },
//
// A further split is then a config change: queries and resolvers only read
// these descriptions through the helpers below.

export const fallbackScope = 'main';

export function scopeDefinitions(instance) {
	return instance?.sparqlScopes ?? { [fallbackScope]: { default: true } };
}

// The scope everything that is not routed elsewhere goes to.
export function defaultScope(instance) {
	const definitions = scopeDefinitions(instance);
	return (
		Object.keys(definitions).find(id => definitions[id]?.default) ??
		fallbackScope
	);
}

// Scopes whose items are recognised by the class of an identifier property.
function routedScopes(instance) {
	return Object.entries(scopeDefinitions(instance)).filter(
		([, definition]) => definition?.propertyClasses?.length,
	);
}

function scopeVariable(index) {
	return `?inScope${index}`;
}

// SPARQL variables, to add to the SELECT of a query that binds ?prop.
export function propertyScopeVariables(instance) {
	return routedScopes(instance)
		.map((_, index) => scopeVariable(index))
		.join(' ');
}

// SPARQL patterns binding, for the property in `propertyVar`, one boolean
// per routed scope: whether items with its ids may be in that scope.
export function propertyScopeBindings(instance, propertyVar = '?prop') {
	const instanceOf = instance?.props?.instanceOf;
	if (!instanceOf) {
		return '';
	}
	return routedScopes(instance)
		.map(
			([, definition], index) => `
			BIND(EXISTS {
				VALUES ?scopeClass${index} { ${definition.propertyClasses.map(c => `wd:${c}`).join(' ')} }
				${propertyVar} t:${instanceOf} ?scopeClass${index}.
			} AS ${scopeVariable(index)})`,
		)
		.join('\n');
}

// Reads the booleans bound by propertyScopeBindings back into scope ids.
export function propertyScopesFromBinding(instance, binding) {
	return routedScopes(instance)
		.filter((_, index) => binding?.[`inScope${index}`]?.value === 'true')
		.map(([id]) => id);
}

// The scopes to search for an item: the default one plus any others.
export function searchScopes(instance, extraScopes = []) {
	return [...new Set([defaultScope(instance), ...extraScopes])];
}

// Whether the scope's graph holds property entities (wikibase:directClaim …).
export function hasPropertyEntities(instance, scope) {
	return scopeDefinitions(instance)?.[scope]?.propertyEntities !== false;
}
