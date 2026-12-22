import { resolvers, resolvedCache } from '../resolvers/index.mjs';
import { getTabMetadata } from '../modules/getTabMetadata.mjs';
import { WikibaseEditQueue } from '../modules/WikibaseEditQueue.mjs';
import { WikibaseEntityUsageTracker } from '../modules/WikibaseEntityUsageTracker.mjs';
import wikibases from '../wikibases.mjs';
import { initTrace, trace, shortUrl, bestEntities } from '../modules/trace.mjs';
import { getSelectedWikibase, initWikibaseMenu } from './wikibase-menu.mjs';

initTrace('background', { collector: true });

const wikibaseEditQueue = new WikibaseEditQueue({
	resolvedCache: resolvedCache,
});

const contentTabsQuery = {
	url: ['http://*/*', 'https://*/*'],
	currentWindow: true,
	status: 'complete',
};

let prevQueueLength = 0;

async function updatePageActionVisibility(tabId) {
	const queue = wikibaseEditQueue.queue || [];
	if (queue.length > 0) {
		await browser.pageAction.show(tabId);
		await browser.pageAction.setPopup({ tabId, popup: browser.runtime.getURL('popup/edit-queue.html') });
	} else {
		await browser.pageAction.hide(tabId);
		await browser.pageAction.setPopup({ tabId, popup: '' });
	}
}

async function updateAllPageActions() {
	const tabs = await browser.tabs.query({});
	for (const tab of tabs) {
		await updatePageActionVisibility(tab.id);
	}
}

// On startup, clear any stale popup registration from a previous session
browser.tabs.query({}).then(tabs => {
	for (const tab of tabs) {
		browser.pageAction.setPopup({ tabId: tab.id, popup: '' });
		browser.pageAction.hide(tab.id);
	}
});

wikibaseEditQueue.setProgressUpdateCallback(async queueObj => {
	try {
		const queue = queueObj.queue || [];
		const len = queue.length;

		await updateAllPageActions();

		prevQueueLength = len;

		await browser.runtime.sendMessage({
			type: 'update_edit_queue_progress',
			queue: queue,
		});
	} catch (error) {
		// Ignore message delivery errors if popup is closed
	}
});

// Keep track if sidebar is open
let isSidebarOpen = false;

// Check sidebar state on startup
async function checkSidebarState() {
	try {
		isSidebarOpen = await browser.sidebarAction.isOpen({});

		// Start the sidebar check interval
		checkSidebarToUnhighlight(true);

		// If sidebar is open on startup, initialize with current tab
		if (isSidebarOpen) {
			const currentTab = await getCurrentTab();
			if (currentTab) {
				await resolveCurrentTab(currentTab.id);
			}
		}
	} catch (error) {
		console.error('Error checking sidebar state:', error);
		isSidebarOpen = false;
	}
}

// Call once on initialization
checkSidebarState();

function getCurrentTab() {
	// Query for the active tab in the current window
	return browser.tabs
		.query({ active: true, currentWindow: true })
		.then(tabs => {
			// Since there can only be one active tab in the current window, take the first one
			if (tabs.length > 0) {
				return tabs[0];
			} else {
				throw new Error('No active tab found');
			}
		});
}

async function findTabByUrl(url) {
	try {
		const tabs = await browser.tabs.query({
			url: url.replace(/\#.+/, ''),
		});

		if (tabs.length > 0) {
			const firstTab = tabs[0];
			return firstTab.id; // Return the ID of the first matching tab
		} else {
			console.log(`No tabs found with URL: ${url}`);
			return null; // No matching tabs found
		}
	} catch (error) {
		console.error(`Error finding tab by URL: ${error}`);
		return null; // Error case
	}
}

// Helper function to check if a tab is still active and no navigation occurred
async function isTabStillValidForUpdate(tabId, originalUrl) {
	// Check if the tab is still the active tab
	const currentTab = await getCurrentTab();
	const isStillActive = currentTab.id === tabId;

	// Check if the URL is still the same (no navigation occurred)
	const noNavigation = originalUrl && currentTab.url === originalUrl;

	// Return true only if the tab is still active and no navigation occurred
	return isStillActive && noNavigation;
}

async function updateSidebar(resolved, priority = 'high', { source = 'unknown', url } = {}) {
	if (!isSidebarOpen) {
		trace('send resolved: skipped', { source, url: shortUrl(url), reason: 'sidebar closed' });
		return;
	}
	const tabUrl = (await getCurrentTab().catch(() => null))?.url;
	trace('send resolved', {
		source,
		for: shortUrl(url),
		tabShows: shortUrl(tabUrl),
		stale: url !== undefined && tabUrl !== url,
		entity: bestEntities(resolved),
	});

	await browser.runtime.sendMessage({
		type: 'resolved',
		candidates: resolved,
		priority,
		url,
	});
}

async function resolveUrl(url, options = {}) {
	const only = getSelectedWikibase();
	return await resolvers.resolve(url, only ? [only] : null, options);
}

// Another wikibase was picked in the "Resolve from" menu: results so far
// were resolved against the old choice, so drop them and resolve again.
initWikibaseMenu(async selected => {
	trace('resolve from changed', { wikibase: selected ?? 'all' });
	resolvers.abortAll();
	resolvedCache.clear();
	const tab = await getCurrentTab().catch(() => null);
	if (tab?.id !== undefined) {
		await resolveCurrentTab(tab.id);
	}
}).catch(error => console.error('Error creating the "Resolve from" menu:', error));

async function resolveAndUpdateSidebar(url, tabId) {
	// Always check cache first
	if (tabId && resolvedCache.request(tabId, url)) {
		const cachedResults = resolvedCache.request(tabId, url);
		if (isSidebarOpen) {
			await updateSidebar(cachedResults, 'high', { source: 'resolveAndUpdateSidebar:cache', url });
		}
		return cachedResults;
	}

	// Only do a new resolution if the sidebar is open
	if (!isSidebarOpen) return null;

	const results = await resolveUrl(url, { progress: true, abort: true });
	if (results) {
		await updateSidebar(results, 'high', { source: 'resolveAndUpdateSidebar:fresh', url });
		// Always cache the results regardless of sidebar state
		if (tabId) {
			resolvedCache.add(tabId, url, results);
		}
		return results;
	}
	return null;
}

async function resolveCurrentTab(tabId) {
	const currentTab = await getCurrentTab();
	trace('resolveCurrentTab', {
		tabId,
		activeTab: currentTab?.id,
		tabShows: shortUrl(currentTab?.url),
		cached: !!resolvedCache.request(tabId, currentTab?.url),
	});

	// First check cache before doing anything else; only results for the
	// url the tab shows now count
	if (resolvedCache.request(tabId, currentTab.url)) {
		const cachedResults = resolvedCache.request(tabId, currentTab.url);
		if (isSidebarOpen) {
			await updateSidebar(cachedResults, 'high', { source: 'resolveCurrentTab:cache', url: currentTab.url });
		}
		return cachedResults;
	}

	// Don't proceed with resolution if sidebar is closed
	if (!isSidebarOpen) return null;

	if (
		currentTab.url.startsWith('about:') ||
		currentTab.url.startsWith('chrome:') ||
		currentTab.url.startsWith('moz-extension:') ||
		currentTab.url.startsWith('view-source:')
	) {
		// early escape internal urls (frame navigations are filtered out by
		// the webNavigation listeners)
		return null;
	}

	let results = [];
	if (tabId === currentTab.id) {
		// Store the URL we're resolving to check later if navigation occurred
		const urlToResolve = currentTab.url;

		results = await resolveUrl(currentTab.url, { progress: true, abort: true });

		if (results && results.length > 0) {
			// Always cache results
			resolvedCache.add(tabId, currentTab.url, results);

			// Only update sidebar if the tab is still active and no navigation occurred
			const stillValid = isSidebarOpen && await isTabStillValidForUpdate(tabId, urlToResolve);
			if (stillValid) {
				await updateSidebar(results, 'high', { source: 'resolveCurrentTab:fresh', url: urlToResolve });
			} else {
				trace('send resolved: skipped', { source: 'resolveCurrentTab:fresh', url: shortUrl(urlToResolve), reason: 'tab navigated or inactive' });
			}
		}
	} else {
		results = await resolveUrl(currentTab.url, { progress: false, abort: false });
		if (results && results.length > 0) {
			// Always cache results
			resolvedCache.add(tabId, currentTab.url, results);
		}
	}

	return results;
}

// Navigation events also fire for every frame inside a page (e.g. ads,
// which keep loading); only the top frame (frameId 0) changes the page.
browser.webNavigation.onCommitted.addListener(async function (details) {
	if (details.frameId !== 0) return;
	trace('onCommitted', { tabId: details.tabId, frameId: details.frameId, url: shortUrl(details.url), transition: details.transitionType });
	const currentTab = await getCurrentTab();

	// Always clear cache for the tab that navigated
	resolvedCache.remove(details.tabId);

	// Only resolve if sidebar is open
	if (isSidebarOpen && currentTab.id === details.tabId) {
		await resolveCurrentTab(details.tabId);
	}
});


let historyStateTimer = null;

browser.webNavigation.onHistoryStateUpdated.addListener(async (details) => {
	if (details.frameId !== 0) return;
	trace('onHistoryStateUpdated', { tabId: details.tabId, frameId: details.frameId, url: shortUrl(details.url) });
	clearTimeout(historyStateTimer);

	historyStateTimer = setTimeout(async () => {
		const currentTab = await getCurrentTab();
		trace('historyState timer fires', { tabId: details.tabId, tabShows: shortUrl(currentTab?.url) });
		if (isSidebarOpen && currentTab.id === details.tabId) {
			resolvedCache.remove(details.tabId);
			await resolveCurrentTab(details.tabId);
		}
	}, 300);
});


let shouldHighlightLinks = false;

browser.tabs.onActivated.addListener(async activeInfo => {
	const { tabId } = activeInfo;
	const tabUrl = (await browser.tabs.get(tabId).catch(() => null))?.url;
	trace('tabActivated', { tabId, tabShows: shortUrl(tabUrl), cached: !!resolvedCache.request(tabId, tabUrl) });

	// Always check cache first regardless of sidebar state
	if (tabUrl && resolvedCache.request(tabId, tabUrl)) {
		// If sidebar is open, update it with cached results
		if (isSidebarOpen) {
			await updateSidebar(resolvedCache.request(tabId, tabUrl), 'high', { source: 'tabActivated:cache', url: tabUrl });
		}
	} else if (isSidebarOpen) {
		// Only attempt new resolution if sidebar is open AND no cache exists
		await resolveCurrentTab(tabId);
	}
});

browser.tabs.onUpdated.addListener(async (tabId, changeInfo, tab) => {
	await updatePageActionVisibility(tabId);
});

browser.runtime.onMessage.addListener((message, sender, sendResponse) => {
	if (message.type === 'request_resolve') {
		trace('request_resolve received', { url: shortUrl(message.url), from: sender?.url ? shortUrl(sender.url) : 'extension' });
		return (async () => {
			if (!message.url) {
				const currentTab = await getCurrentTab();

				// Check cache first
				if (resolvedCache.request(currentTab.id, currentTab.url)) {
					const cachedResults = resolvedCache.request(currentTab.id, currentTab.url);
					if (isSidebarOpen) {
						await updateSidebar(cachedResults, 'high', { source: 'request_resolve:cache', url: currentTab.url });
					}
					return cachedResults;
				}

				// Only do an actual resolution if the sidebar is open
				if (!isSidebarOpen) return 'sidebar closed';

				// Store current URL to check if navigation occurred
				const urlToResolve = currentTab.url;
				const tabToResolve = currentTab.id;

				const results = await resolveUrl(currentTab.url, { progress: true, abort: true });

				if (results && results.length > 0) {
					// Always cache results
					resolvedCache.add(currentTab.id, currentTab.url, results);

					// Only update the sidebar if the tab is still active and no navigation occurred
					if (isSidebarOpen && await isTabStillValidForUpdate(tabToResolve, urlToResolve)) {
						await updateSidebar(results, 'high', { source: 'request_resolve:fresh', url: urlToResolve });
					}
					return results;
				}
				return 'done';
			} else {
				// For specific URL requests
				const results = await resolveUrl(message.url, { progress: false, abort: false });
				return results;
			}
		})();
	} else if (message.type === 'add_to_edit_queue') {
		wikibaseEditQueue.addJobs(message.edits, message.viewId);
		return Promise.resolve('done');
	} else if (message.type === 'get_edit_queue') {
		return Promise.resolve({
			queue: wikibaseEditQueue.queue,
			isProcessing: wikibaseEditQueue.isProcessing,
		});
	} else if (message.type === 'retry_job') {
		wikibaseEditQueue.retryJob(message.index);
		return Promise.resolve('done');
	} else if (message.type === 'clear_completed_edits') {
		wikibaseEditQueue.clearCompletedJobs();
		return Promise.resolve('done');
	} else if (message.type === 'request_metadata') {
		return (async () => {
			const tabId = await findTabByUrl(message.url);
			const metadata = await getTabMetadata(tabId);
			return { response: metadata };
		})();
	} else if (message.type === 'hash_changed') {
		trace('hash_changed received', { url: shortUrl(message.url) });
		return (async () => {
			const tabId = await findTabByUrl(message.url);

			if (tabId) {
				// Store the URL to check for navigation
				const urlToResolve = message.url;

				// Determine if it is for the active tab to show progress and abort previous runs
				const currentTab = await getCurrentTab();
				const isForActiveTab = (currentTab && currentTab.id === tabId);

				// Always do a new resolution for hash changes as they might change the entity
				const results = await resolveUrl(message.url, { progress: isForActiveTab, abort: isForActiveTab });

				if (results && results.length > 0) {
					// Always update the cache
					resolvedCache.add(tabId, message.url, results);

					// Only update the sidebar if it's open and this is still the active tab
					if (isSidebarOpen && await isTabStillValidForUpdate(tabId, urlToResolve)) {
						await updateSidebar(results, 'high', { source: 'hash_changed:fresh', url: urlToResolve });
					}
				}
			}

			return 'done';
		})();
	} else if (message.type === 'request_finish') {
		if (resolvers.abortController) {
			resolvers.abortController.abort();
		}
		return Promise.resolve('done');
	} else if (message.type === 'request_navigate') {
		if (resolvers.abortController) {
			resolvers.abortController.abort();
		}
		return (async () => {
			try {
				await browser.runtime.sendMessage({
					type: 'navigate',
					entity: message.entity,
				});
			} catch (error) {
				console.error(error);
			}
			return 'done';
		})();
	} else if (message.type === 'request_workbench') {
		return (async () => {
			try {
				await browser.runtime.sendMessage({
					type: 'workbench',
					workbench: message.workbench,
				});
			} catch (error) {
				console.error(error);
			}
			return 'done';
		})();
	} else if (message.type === 'highlight_elements') {
		return (async () => {
			// Forward 'highlight_links' to the active tab
			shouldHighlightLinks = message ?? true;
			const activeTab = await getCurrentTab();
			await browser.tabs.sendMessage(activeTab.id, message);
			await checkSidebarToUnhighlight(true);

			return true;
		})();
	} else if (message.type === 'unhighlight_elements') {
		return (async () => {
			// Forward 'unhighlight_links' to all open tabs
			for (const tab of await browser.tabs.query(contentTabsQuery)) {
				await browser.tabs.sendMessage(tab.id, { type: 'unhighlight_elements' });
			}
			shouldHighlightLinks = false;
			await checkSidebarToUnhighlight(false);

			return true;
		})();
	} else if (message.type === 'highlight_jobs') {
		return (async () => {
			// Forward 'highlight_jobs' to all open tabs
			for (const tab of await browser.tabs.query(contentTabsQuery)) {
				try {
					await browser.tabs.sendMessage(tab.id, message);
				} catch (error) {
					// tab may not respond due to it not being loaded
					console.error(error);
				}
			}
			return 'done';
		})();
	}
});

let sidebarCheckInterval = null;

// Function to check if the sidebar is open, to unhighlight links when the
// user chooses to close thie sidebar. we need this since there is no event
// listener for that. nor does the sidebar window have a onbeforunload event
async function checkSidebarToUnhighlight(active) {
	if (active && !sidebarCheckInterval) {
		// Start the interval if it's not already running

		sidebarCheckInterval = setInterval(async () => {
			const sidebarPanel = await browser.sidebarAction.isOpen({});

			// Update the global sidebar state
			if (isSidebarOpen !== sidebarPanel) {
				isSidebarOpen = sidebarPanel;
				trace('sidebar open state', { open: sidebarPanel });

				// If sidebar just opened, update with cached content for current tab
				if (isSidebarOpen) {
					const currentTab = await getCurrentTab();
					if (currentTab) {
						// Just show cached results for the current tab
						// without triggering a new resolution
						if (resolvedCache.request(currentTab.id, currentTab.url)) {
							await updateSidebar(resolvedCache.request(currentTab.id, currentTab.url), 'high', { source: 'sidebarOpened:cache', url: currentTab.url });
						} else {
							// Only resolve if not in cache
							await resolveCurrentTab(currentTab.id);
						}
					}
				}
			}

			if (!sidebarPanel) {
				// If the sidebar is closed, send 'unhighlight_links' to all tabs
				for (const tab of await browser.tabs.query(contentTabsQuery)) {
					await browser.tabs.sendMessage(tab.id, {
						type: 'unhighlight_elements',
					});
				}
				shouldHighlightLinks = false;

				// Stop the sidebar check once it's closed
				checkSidebarToUnhighlight(false);
			}
		}, 1000); // Check every second
	} else {
		// Stop the interval if it's running
		if (sidebarCheckInterval) {
			clearInterval(sidebarCheckInterval);
			sidebarCheckInterval = null;
		}
	}
}

const requestFilter = {
	urls: Object.values(wikibases).map(
		entry => `${entry.api.instance.apiEndpoint}*`,
	),
};

const pendingEdits = new Map();

// detects if an entity was changed in order to possibly reload and rerender 
// the entity in the sidebar.
browser.webRequest.onCompleted.addListener(function (details) {
	if (details.method === 'POST') {
		const wbk = Object.values(wikibases).find(
			entry => details.url.startsWith(entry.api.instance.apiEndpoint),
		);

		if (!wbk) return;

		let editedEntity = pendingEdits.get(details.requestId);
		pendingEdits.delete(details.requestId);

		if (!editedEntity) {
			const match = (details.originUrl || details.initiator || details.url || '')
				.replace(wbk.instance, '')
				.match(/([QPLM]\d+)/);
			if (match) {
				editedEntity = match[0];
			}
		}

		if (editedEntity) {
			const finalMatch = String(editedEntity).match(/([QPLM]\d+)/);
			if (finalMatch) {
				editedEntity = finalMatch[0];
			}

			browser.runtime
				.sendMessage({
					type: 'update_entity',
					entity: `${wbk.id}:${editedEntity}`,
					priority: 'low',
				})
				.then(response => { })
				.catch(error => console.error('Message failed:', error));
		}
	}
}, requestFilter);

browser.webRequest.onErrorOccurred.addListener(function (details) {
	pendingEdits.delete(details.requestId);
}, requestFilter);

browser.webRequest.onBeforeRequest.addListener(
	function (details) {
		if (details.method === 'POST') {
			const wbk = Object.values(wikibases).find(
				entry => details.url.startsWith(entry.api.instance.apiEndpoint),
			);
			if (!wbk) return;

			const tracker = new WikibaseEntityUsageTracker(wbk.id);
			const action = details.requestBody?.formData?.action;
			if (!action) {
				return;
			}

			const formData = details.requestBody.formData;
			let entityId = null;

			if (formData.entity && formData.entity[0]) {
				entityId = formData.entity[0];
			} else if (formData.id && formData.id[0]) {
				entityId = formData.id[0];
			} else if (formData.claim && formData.claim[0]) {
				try {
					const claimObj = JSON.parse(formData.claim[0]);
					if (claimObj.id) entityId = claimObj.id.split('$')[0];
				} catch (e) {
					entityId = formData.claim[0].split('|')[0].split('$')[0];
				}
			} else if (formData.statement && formData.statement[0]) {
				entityId = formData.statement[0].split('|')[0].split('$')[0];
			}

			if (entityId) {
				pendingEdits.set(details.requestId, entityId);
			}


			if (action.includes('wbcreateclaim')) {
				if (details.requestBody?.formData?.entity?.length) {
					details.requestBody.formData.entity.forEach(entity => {
						tracker.add(entity, 'subject');
					});
				}
			}

			if (action.includes('wbsetclaim')) {
				if (details.requestBody?.formData?.claim?.[0]) {
					const claim = JSON.parse(details.requestBody.formData.claim[0]);

					if (claim?.id) {
						tracker.add(claim.id.split('$')[0], 'subject');
					}

					if (claim?.mainsnak?.property) {
						tracker.add(claim.mainsnak.property);
					}
					if (claim?.mainsnak?.datavalue?.value?.id) {
						tracker.add(claim.mainsnak.datavalue.value.id, 'object');
					}
				}
			}
		}
	},
	requestFilter,
	['requestBody'],
);

browser.webNavigation.onBeforeNavigate.addListener(details => {
	if (details.frameId !== 0) return;
	trace('onBeforeNavigate', { tabId: details.tabId, frameId: details.frameId, url: shortUrl(details.url) });
	resolvedCache.remove(details.tabId);
});

browser.browserAction.onClicked.addListener(async () => {
	await browser.sidebarAction.toggle();

	// Update sidebar state after toggle
	isSidebarOpen = await browser.sidebarAction.isOpen({});

	// Start/restart the check interval
	checkSidebarToUnhighlight(isSidebarOpen);

	await updateAllPageActions();
});

// Add listener for keyboard shortcuts
browser.commands.onCommand.addListener(async (command) => {
	if (command === "toggle-sidebar") {
		await browser.sidebarAction.toggle();

		// Update sidebar state after toggle
		isSidebarOpen = await browser.sidebarAction.isOpen({});

		// Start/restart the check interval
		checkSidebarToUnhighlight(isSidebarOpen);

		await updateAllPageActions();
	}
});
