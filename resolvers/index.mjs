import { domain } from './domain.mjs';
import { hash } from './hash.mjs';
import { siteLinks } from './siteLinks.mjs';
import { url } from './url.mjs';
import { urlMatchPattern } from './urlMatchPattern.mjs';
import { urlMatchPatternByDomain } from './urlMatchPatternByDomain.mjs';
import { wikibase } from './wikibase.mjs';
import { mediawikiCommonsFile } from './mediawiki-commons-file.mjs';
import { error429, error5xx } from './test.mjs';
import wikibases from '../wikibases.mjs';
import WikiBaseQueryManager from '../queries/index.mjs';
import Logger from '../modules/Logger.mjs';
import { trace, shortUrl, bestEntities } from '../modules/trace.mjs';

const queryManager = new WikiBaseQueryManager();

const resolvers = {
	list: [hash, siteLinks, url, urlMatchPatternByDomain, urlMatchPattern, wikibase, domain, mediawikiCommonsFile, error429, error5xx],
	abortController: null,
	abortUrl: null,
	// resolutions in progress, by url and allowed wikibases
	inProgress: new Map(),
};

function uniqueFilter(item, index, self) {
	return index === self.findIndex(el => JSON.stringify(el) === JSON.stringify(item));
}

class ResolverCache {
	constructor() {
		// tab ID → { url, data }: an entry is only valid for the url it was
		// resolved for, so a tab that navigated never gets its old results
		this.cacheByTabId = new Map();
		this.cacheByUrl = new Map(); // Store cache items by URL
		this.logger = new Logger('wikibase-for-web__cache');
	}

	/**
	 * Add a cache item for a specific tab ID and URL.
	 * All tabs currently showing the same URL are updated too.
	 * @param {number} tabId - The tab ID.
	 * @param {string} url - The URL of the tab.
	 * @param {*} data - The result of the resolution process.
	 */
	add(tabId = null, url = null, data) {
		if (tabId && url) {
			this.cacheByTabId.set(tabId, { url, data });
			this.logger.info(`Added tab ${tabId} to cache`, data);
		}
		if (url) {
			this.cacheByUrl.set(url, data);
			this.logger.info(`Added ${url} to cache`, data);

			browser.tabs.query({ url: url }, tabs => {
				(tabs ?? []).forEach(tab => {
					// the tab may have navigated on by the time this runs
					if (tab.url === url) {
						this.cacheByTabId.set(tab.id, { url, data });
					}
				});
			});
		}
	}

	/** Forget everything, e.g. when other wikibases are to be resolved. */
	clear() {
		this.cacheByTabId.clear();
		this.cacheByUrl.clear();
	}

	/**
	 * Retrieve the cached data for a tab ID or URL.
	 * @param {number|string} identifier - The tab ID or URL.
	 * @param {string} [url] - For a tab ID: the URL the tab shows now; an
	 *   entry resolved for any other URL is not returned.
	 * @returns {*} - The cached result, or undefined if not found.
	 */
	request(identifier, url) {
		if (typeof identifier === 'number') {
			const entry = this.cacheByTabId.get(identifier);
			if (!entry || (url !== undefined && entry.url !== url)) {
				return undefined;
			}
			this.logger.info(`Fullfiled request of tab ${identifier}`);
			return entry.data;
		} else if (typeof identifier === 'string') {
			this.logger.info(`Fullfiled request ${identifier}`);
			// Request by URL
			return this.cacheByUrl.get(identifier);
		}

		this.logger.info(`Could not fulfill request for ${identifier}`);
		return undefined;
	}

	/**
	 * Remove a cache item for a specific tab ID or URL.
	 * The tab's own entry is removed at once, so a lookup right after this
	 * call cannot find it; the url's entry is dropped once no tab shows it.
	 * @param {number|string} identifier - The tab ID or URL.
	 */
	remove(identifier) {
		if (typeof identifier === 'number') {
			const url = this.cacheByTabId.get(identifier)?.url;
			this.cacheByTabId.delete(identifier);
			if (url) {
				// Check if any tabs with this URL still exist
				browser.tabs.query({ url: url }, tabs => {
					if ((tabs ?? []).length === 0) {
						this.cacheByUrl.delete(url);
					}
				});
			}
		} else if (typeof identifier === 'string') {
			// Remove by URL and clear all associated tabs
			for (const [tabId, entry] of this.cacheByTabId) {
				if (entry.url === identifier) {
					this.cacheByTabId.delete(tabId);
				}
			}
			this.cacheByUrl.delete(identifier);
			this.logger.info(`Removed ${identifier} from cache`);
		}
	}
}

const resolvedCache = new ResolverCache();

// Resolves a url to candidates. Several events ask for the same url at
// nearly the same time (navigation, history state, hash change, the
// sidebar opening …): those requests share one run instead of cancelling
// and restarting it. With `abort`, a run for another url cancels the
// previous one; a cancelled run resolves to null and is not cached, so
// partial results never reach the sidebar.
resolvers.resolve = function (url, allowedWikibases = null, options = {}) {
	if (resolvedCache.request(url)) {
		trace('resolve: url cache hit', { url: shortUrl(url), entity: bestEntities(resolvedCache.request(url)) });
		return Promise.resolve(resolvedCache.request(url));
	}
	const key = JSON.stringify([url, allowedWikibases]);
	const running = this.inProgress.get(key);
	// a run that was cancelled but has not returned yet is not joined
	if (running && !running.controller.signal.aborted) {
		trace('resolve: joins running run', { url: shortUrl(url), run: running.id });
		if (options.abort) {
			// a later navigation elsewhere must still be able to cancel it
			this.abortController = running.controller;
			this.abortUrl = url;
		}
		return running.promise;
	}
	const controller = new AbortController();
	const id = (this.runCounter = (this.runCounter ?? 0) + 1);
	if (options.abort) {
		if (this.abortController && this.abortUrl !== url) {
			const stillRunning = [...this.inProgress.values()].some(
				run => run.controller === this.abortController,
			);
			if (stillRunning && !this.abortController.signal.aborted) {
				trace('resolve: cancels run', { of: shortUrl(this.abortUrl), for: shortUrl(url) });
			}
			this.abortController.abort();
		}
		this.abortController = controller;
		this.abortUrl = url;
	}
	trace('resolve: run starts', { run: id, url: shortUrl(url), abortable: !!options.abort, progress: !!options.progress, wikibases: allowedWikibases ?? 'all' });
	const promise = resolveFresh
		.call(this, url, allowedWikibases, options, controller.signal)
		.then(result => {
			trace(result === null ? 'resolve: run cancelled' : 'resolve: run finished', {
				run: id,
				url: shortUrl(url),
				entity: result === null ? '-' : bestEntities(result),
			});
			return result;
		})
		.finally(() => {
			if (this.inProgress.get(key)?.promise === promise) {
				this.inProgress.delete(key);
			}
		});
	this.inProgress.set(key, { promise, controller, id });
	return promise;
};

// Cancels every run, so none of them can still cache its results.
resolvers.abortAll = function () {
	for (const run of this.inProgress.values()) {
		run.controller.abort();
	}
	this.inProgress.clear();
};

async function resolveFresh(url, allowedWikibases, options, signal) {
	const showProgress = options.progress ?? false;

	const settings = await browser.storage.sync.get('disabledResolvers');
	const disabledResolvers = settings.disabledResolvers !== undefined
		? settings.disabledResolvers
		: ['error429', 'error5xx'];
	const activeResolvers = this.list.filter(r => !disabledResolvers.includes(r.id));

	const wikibaseNames = Object.keys(wikibases).filter(name => {
		if (allowedWikibases && !allowedWikibases.includes(name)) return false;
		if (wikibases[name]?.resolve === false) return false;
		return true;
	});

	if (showProgress) {
		await browser.runtime.sendMessage({
			type: 'resolving_started',
			url,
			resolvers: activeResolvers.map(r => r.id),
			wikibases: wikibaseNames
		});
	}

	let candidates = [];
	try {
		await Promise.all(
			activeResolvers.map(async resolver => {
				await Promise.all(
					wikibaseNames.map(async name => {
						if (signal.aborted) return;

						if (wikibases[name].disabledResolvers?.includes(resolver.id)) {
							if (showProgress) {
								await browser.runtime.sendMessage({
									type: 'resolving_progress',
									url,
									resolver: resolver.id,
									wikibase: name,
									applies: false,
								});
							}
							return;
						}

						const context = {
							wikibase: wikibases[name],
							queryManager: queryManager,
							wikibaseID: name,
							signal: signal,
						};
						try {
							const applies = await resolver.applies(url, context);
							let results = [];
							if (applies.length > 0) {
								for (const apply of applies) {
									if (signal.aborted) return;
									apply.resolved = await resolver.resolve(apply, context);
									if (apply.resolved) {
										results = [...results, ...apply.resolved];
									}
								}
								candidates = [...candidates, ...applies];
							}
							trace('resolver done', {
								url: shortUrl(url),
								resolver: resolver.id,
								wikibase: name,
								found: results.map(r => `${r.id}@${r.specificity}`),
							});

							if (showProgress) {
								await browser.runtime.sendMessage({
									type: 'resolving_progress',
									url,
									resolver: resolver.id,
									wikibase: name,
									status: 'finished',
									results: results,
									applies: applies.length > 0,
								});
							}
						} catch (error) {
							console.error(`Error resolving ${resolver.id} for ${name}:`, error);
							if (showProgress) {
								await browser.runtime.sendMessage({
									type: 'resolving_progress',
									url,
									resolver: resolver.id,
									wikibase: name,
									status: 'error',
									error: error.message,
									errorCode: error.status,
								});
							}
						}
					}),
				);
			}),
		);
	} catch (e) {
		if (e.name === 'AbortError') {
			return null;
		}
		throw e;
	}

	// cancelled: whatever resolved so far is incomplete
	if (signal.aborted) {
		return null;
	}

	candidates = candidates.filter(uniqueFilter);

	candidates.sort((a, b) => b.specificity - a.specificity);

	resolvedCache.add(null, url, candidates);

	return candidates;
}

export { resolvers, resolvedCache };
