import { processUrlPatterns, resolveUrlPattern } from './urlMatchPattern.mjs';

// The domain names a url match pattern's domain qualifier may name for a
// url: its registrable-looking domain (domain.com) and its full hostname.
export function domainVariants(location) {
	let hostname;
	try {
		hostname = new URL(location).hostname;
	} catch (e) {
		return [];
	}
	const domainParts = hostname.split('.');
	const domains = [];
	if (domainParts.length >= 2) {
		domains.push(domainParts.slice(-2).join('.'));
	}
	if (hostname !== domains[0]) {
		domains.push(hostname);
	}
	return domains;
}

export const urlMatchPatternByDomain = {
	id: 'urlMatchPatternByDomain',
	applies: async function (location, { wikibase, queryManager, metadata, signal }) {
		// Skip this resolver if domainName property isn't defined
		if (!wikibase?.props?.domainName) {
			return [];
		}
		
		// subdomain.domain.com and domain.com
		const domains = domainVariants(location);
		if (domains.length === 0) {
			return [];
		}

		// Get patterns specific to these domains
		const patterns = await queryManager.query(
			wikibase,
			queryManager.queries.urlMatchPatternByDomain,
			{ domains },
			signal
		);

		// Process patterns using shared utility (with higher specificity base)
		return processUrlPatterns(location, patterns, wikibase, 550);
	},
	resolve: resolveUrlPattern,
}; 