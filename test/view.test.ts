import assert from "node:assert/strict";
import test from "node:test";
import type { WorkspaceLeaf } from "obsidian";
import SwipeTriagePlugin from "../src/main";
import { parseDigestFile } from "../src/parser";
import { createDeckFromPreset } from "../src/presets";
import type { SwipeUndoEntry } from "../src/types";
import type { DeckScanResult, SwipeTriageVaultService } from "../src/vaultService";
import { SwipeTriageView } from "../src/view";

function deferred<T>() {
	let resolve!: (value: T) => void;
	let reject!: (reason: unknown) => void;
	const promise = new Promise<T>((yes, no) => {
		resolve = yes;
		reject = no;
	});
	return { promise, resolve, reject };
}

function createView() {
	const deck = createDeckFromPreset("ai-digest", "Digest");
	const cards = parseDigestFile(
		"## 1. Alpha\n\n**Verdict:** pending\n\n## 2. Beta\n\n**Verdict:** pending\n",
		"Digest/2026-12-01.md",
		"2026-12-01.md",
		deck
	).pendingCards;
	const scan: DeckScanResult = {
		pendingCards: cards,
		totalCardCount: cards.length,
		folderExists: true,
		patternErrors: [],
		zeroCardFiles: [],
	};
	const plugin = new SwipeTriagePlugin();
	const service = {
		getAllDecks: () => [deck],
		scanDeck: async () => scan,
	};
	plugin.vaultService = service as unknown as SwipeTriageVaultService;
	const view = new SwipeTriageView({} as WorkspaceLeaf, plugin);
	view["syncView"] = () => {};
	return { view, service, cards, scan };
}

test("an explicit empty settings deck list persists with either discovery setting", async () => {
	const plugin = new SwipeTriagePlugin();
	for (const autoDiscoverDeckFiles of [true, false]) {
		plugin.loadData = async () => ({ decks: [], autoDiscoverDeckFiles });
		await plugin.loadSettings();
		assert.deepEqual(plugin.settings.decks, []);
		assert.equal(plugin.settings.autoDiscoverDeckFiles, autoDiscoverDeckFiles);
	}
	plugin.loadData = async () => ({});
	await plugin.loadSettings();
	assert.ok(plugin.settings.decks.length > 0);
});

test("an older scan cannot replace a newer refresh or clear its loading state", async () => {
	const { view, service, cards, scan } = createView();
	const firstScan = deferred<DeckScanResult>();
	const firstStarted = deferred<void>();
	service.scanDeck = () => {
		firstStarted.resolve();
		return firstScan.promise;
	};
	const first = view.reloadDeck();
	await firstStarted.promise;

	const secondScan = deferred<DeckScanResult>();
	const secondStarted = deferred<void>();
	service.scanDeck = () => {
		secondStarted.resolve();
		return secondScan.promise;
	};
	const second = view.reloadDeck();
	await secondStarted.promise;
	firstScan.resolve(scan);
	await first;
	assert.equal(view["isLoading"], true);
	assert.deepEqual(view["queue"], []);

	secondScan.resolve({ ...scan, pendingCards: [cards[1]] });
	await second;
	assert.equal(view["isLoading"], false);
	assert.deepEqual(view["queue"], [cards[1]]);
});

test("a background scan started before skip discards its snapshot and preserves skip order", async () => {
	const { view, service, cards, scan } = createView();
	await view.reloadDeck();
	const inFlight = deferred<DeckScanResult>();
	const started = deferred<void>();
	let rescheduled = false;
	view["queueAutoRefresh"] = () => {
		rescheduled = true;
	};
	service.scanDeck = () => {
		started.resolve();
		return inFlight.promise;
	};
	const refresh = view.reloadDeck(true);
	await started.promise;

	view["skipCurrentCard"]();
	inFlight.resolve({ ...scan, pendingCards: [cards[0]] });
	await refresh;
	assert.deepEqual(view["queue"], [cards[1], cards[0]]);
	assert.equal(rescheduled, true);
});

test("undo requested during a rejected swipe does not consume the previous undo slot", async (t) => {
	const { view, cards } = createView();
	const write = deferred<SwipeUndoEntry>();
	view["queueAutoRefresh"] = () => {};
	view["plugin"].vaultService.applySwipe = () => write.promise;
	t.mock.method(console, "error", () => {});
	await view.reloadDeck();
	view["skipCurrentCard"]();
	const [earlierSlot] = view["undoStack"];
	await view["triggerSwipe"]("left");

	const undo = view["undoLastAction"]();
	write.reject(new Error("Simulated write failure"));
	await undo;
	assert.deepEqual(view["undoStack"], [earlierSlot]);
	assert.deepEqual(new Set(view["queue"]), new Set(cards));

	await view["undoLastAction"]();
	assert.equal(view["queue"][0], cards[0]);
	assert.equal(view["undoStack"].length, 0);
});

test("closing the view discards an in-flight scan and avoids a late render", async () => {
	const { view, service, scan } = createView();
	const inFlight = deferred<DeckScanResult>();
	const started = deferred<void>();
	service.scanDeck = () => {
		started.resolve();
		return inFlight.promise;
	};
	let renders = 0;
	view["syncView"] = () => { renders++; };
	const loading = view.reloadDeck();
	await started.promise;
	await view.onClose();
	inFlight.resolve(scan);
	await loading;
	assert.equal(renders, 1);
	assert.deepEqual(view["queue"], []);
});
