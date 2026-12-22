// "Resolve from" menu in the browser's Tools menu (and the toolbar button's
// context menu): resolve pages against all wikibases or just one of them.
// The choice is kept in storage.local under `resolveWikibase` (absent: all).
import wikibases from '../wikibases.mjs';

const storageKey = 'resolveWikibase';
const parentId = 'resolve-wikibase';
const allId = `${parentId}:*`;
const contexts = ['tools_menu', 'browser_action'];

let selected = null;

// wikibases that may be resolved at all (see "resolve" in the options)
function choices() {
	return Object.keys(wikibases).filter(key => wikibases[key]?.resolve !== false);
}

/**
 * The wikibase pages are resolved against, or null for all of them.
 * @returns {string|null}
 */
export function getSelectedWikibase() {
	return selected && choices().includes(selected) ? selected : null;
}

function itemId(key) {
	return key ? `${parentId}:${key}` : allId;
}

async function createMenu() {
	await browser.menus.remove(parentId).catch(() => {});
	const current = getSelectedWikibase();
	browser.menus.create({
		id: parentId,
		title: browser.i18n.getMessage('resolve_from') || 'Resolve from',
		contexts,
	});
	const item = (key, title) =>
		browser.menus.create({
			id: itemId(key),
			parentId,
			type: 'radio',
			title,
			checked: current === key,
			contexts,
		});
	item(null, browser.i18n.getMessage('all_wikibases') || 'All wikibases');
	browser.menus.create({ id: `${parentId}:separator`, parentId, type: 'separator', contexts });
	for (const key of choices()) {
		item(key, wikibases[key].name ?? key);
	}
}

// The separator splits the radio items into two groups, so the check marks
// are set here rather than left to the browser.
async function showSelection() {
	const current = getSelectedWikibase();
	await Promise.all(
		[null, ...choices()].map(key =>
			browser.menus.update(itemId(key), { checked: current === key }),
		),
	);
}

/**
 * Builds the menu. `onChange(selected)` runs after the user picked another
 * entry.
 * @param {function(string|null): void} onChange
 */
export async function initWikibaseMenu(onChange) {
	selected = (await browser.storage.local.get(storageKey))[storageKey] ?? null;
	await createMenu();

	browser.menus.onClicked.addListener(async info => {
		const id = String(info.menuItemId);
		if (!id.startsWith(`${parentId}:`)) return;
		const key = id === allId ? null : id.slice(parentId.length + 1);
		if (key !== null && !choices().includes(key)) return;
		const changed = key !== getSelectedWikibase();
		selected = key;
		await showSelection();
		if (!changed) return;
		await browser.storage.local.set({ [storageKey]: key });
		onChange(key);
	});
}
