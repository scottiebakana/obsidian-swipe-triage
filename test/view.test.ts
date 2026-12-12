import assert from "node:assert/strict";
import test from "node:test";
import type { App, WorkspaceLeaf } from "obsidian";
import SwipeTriagePlugin from "../src/main";
import { DeckSetupModal, describeAction } from "../src/modals";
import { parseDigestFile } from "../src/parser";
import { createDeckFromPreset } from "../src/presets";
import type { SwipeUndoEntry } from "../src/types";
import { SwipeTriageVaultService, type DeckScanResult } from "../src/vaultService";
import { SwipeTriageView } from "../src/view";
import { FakeApp } from "./obsidian-mock";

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

test("fresh installs start with no phantom decks and saved deck lists persist with either discovery setting", async () => {
	const plugin = new SwipeTriagePlugin();
	const customDeck = createDeckFromPreset("inbox", "Inbox");
	for (const autoDiscoverDeckFiles of [true, false]) {
		plugin.loadData = async () => ({ decks: [], autoDiscoverDeckFiles });
		await plugin.loadSettings();
		assert.deepEqual(plugin.settings.decks, []);
		assert.equal(plugin.settings.autoDiscoverDeckFiles, autoDiscoverDeckFiles);

		plugin.loadData = async () => ({
			decks: [customDeck],
			activeDeckId: customDeck.id,
			autoDiscoverDeckFiles,
		});
		await plugin.loadSettings();
		assert.equal(plugin.settings.decks.length, 1);
		assert.equal(plugin.settings.activeDeckId, customDeck.id);
	}
	plugin.loadData = async () => ({});
	await plugin.loadSettings();
	assert.deepEqual(plugin.settings.decks, []);
	assert.equal(plugin.settings.activeDeckId, "");
	assert.equal(plugin.settings.autoDiscoverDeckFiles, true);
});

test("removing an old settings-only deck can be retried after a save failure", async () => {
	const plugin = new SwipeTriagePlugin();
	const fake = new FakeApp();
	plugin.vaultService = new SwipeTriageVaultService(fake as unknown as App);
	const extra = createDeckFromPreset("inbox", "Extra");
	const keep = createDeckFromPreset("inbox", "Main");
	plugin.settings.decks = [extra, keep];
	plugin.settings.activeDeckId = extra.id;
	fake.seedFile("Extra/_deck.md", "An ordinary note that happens to match the config filename.");
	plugin.saveData = async () => { throw new Error("Settings save failed."); };

	await assert.rejects(plugin.removeDeck(extra), /Settings save failed/);
	assert.deepEqual(plugin.settings.decks, [extra, keep]);
	assert.equal(plugin.settings.activeDeckId, extra.id);

	plugin.saveData = async () => {};
	await plugin.removeDeck(extra);
	assert.deepEqual(plugin.settings.decks, [keep]);
	assert.equal(plugin.settings.activeDeckId, keep.id);
	assert.equal(fake.readRaw("Extra/_deck.md"),
		"An ordinary note that happens to match the config filename.");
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

test("editing a registered deck preserves its stable ID, registration, Undo stack, and deferred trash", async () => {
	const fakeDeck = createDeckFromPreset("inbox", "Inbox", "My Inbox", "registered-inbox");
	const plugin = new SwipeTriagePlugin();
	plugin.saveData = async () => {};
	plugin.settings = {
		activeDeckId: "registered-inbox",
		autoDiscoverDeckFiles: true,
		decks: [fakeDeck],
	};

	const cards = [
		{
			id: "note::Inbox/one.md",
			mode: "notes" as const,
			filePath: "Inbox/one.md",
			fileName: "one.md",
			fileBasename: "one",
			date: "2026-12-01",
			cardIndex: 0,
			cardNumber: null,
			headingRaw: "",
			headingSubpath: "",
			bodyFingerprint: "one",
			title: "One",
			score: null,
			seenInMultipleSources: false,
			whatItIs: "",
			whyItMatters: "",
			sourceQuote: null,
			unverifiedQuote: false,
			warningText: null,
			howToTrySteps: [],
			extraMarkdown: "Body",
			effort: "",
			verdict: "pending",
			verdictLineIndex: -1,
			sourceLabel: "",
			sourceUrl: "",
			sourceVia: "",
			tags: [],
		},
	];
	let currentDeck = fakeDeck;
	let committedTrash = false;
	const service = {
		getAllDecks: (s: typeof plugin.settings) =>
			s.decks.map((d) => ({ ...currentDeck, id: d.id })),
		scanDeck: async (): Promise<DeckScanResult> => ({
			pendingCards: cards,
			totalCardCount: cards.length,
			folderExists: true,
			patternErrors: [],
			zeroCardFiles: [],
		}),
		commitPendingTrash: async () => {
			committedTrash = true;
			return 1;
		},
	};
	plugin.vaultService = service as unknown as SwipeTriageVaultService;

	const view = new SwipeTriageView({} as WorkspaceLeaf, plugin);
	view["syncView"] = () => {};
	await view.reloadDeck();

	// Seed a pending trash undo slot
	view["undoStack"].push({
		id: 1,
		entry: {
			kind: "swipe",
			deck: currentDeck,
			direction: "left",
			directionConfig: currentDeck.directions.left,
			card: cards[0],
			hadPreviousVerdictProp: false,
			movedToPath: null,
			appendedSinkNotePath: null,
			appendedSinkHeading: null,
			appendedSinkLine: null,
			createdSinkSection: false,
			trashed: false,
			pendingTrash: true,
		},
	});

	// Simulate saving an edited version of the registered deck
	const edited: typeof fakeDeck = {
		...fakeDeck,
		id: "deck-file:Inbox",
		name: "Renamed Inbox",
		source: "deck-file",
		deckFilePath: "Inbox/_deck.md",
	};
	currentDeck = edited;
	await plugin.selectScaffoldedDeck(edited, "registered-inbox");

	assert.equal(plugin.settings.activeDeckId, "registered-inbox");
	assert.equal(plugin.settings.decks.length, 1);
	assert.equal(plugin.settings.decks[0].id, "registered-inbox");
	assert.equal(plugin.settings.decks[0].name, "Renamed Inbox");

	await view.reloadDeck();
	assert.equal(committedTrash, false);
	assert.equal(view["undoStack"].length, 1);
});

function createSetup(initialFolderPath?: string) {
	const fake = new FakeApp();
	fake.seedFile("Reading-Queue/book.md", "Book review");
	const service = new SwipeTriageVaultService(fake as unknown as App);
	return new DeckSetupModal(fake as unknown as App, service, {
		initialFolderPath,
		openModal: () => {},
	});
}

test("trying templates preserves unsaved swipe actions, filters and explicit folder choices", () => {
	const setup = createSetup();
	setup["applyFolderPathChange"]("Triage-Inbox", true);
	setup["directions"].right.label = "File";
	setup["directions"].right.targetFolder = "./Library";
	setup["filePattern"] = "^Clip";
	setup["applyPreset"]("inbox");
	assert.equal(setup["directions"].right.label, "File");

	setup["applyPreset"]("ai-digest");
	assert.equal(setup["mode"], "cards");
	assert.equal(setup["filePattern"], "");
	assert.equal(setup["folderInput"], "Triage-Inbox");
	setup["applyFolderPathChange"]("Other");
	setup["applyPreset"]("inbox");
	const { deck } = setup["buildDeckConfig"]();
	assert.equal(deck?.mode, "notes");
	assert.equal(deck?.filePattern, "^Clip");
	assert.equal(deck?.directions.right.label, "File");
	assert.equal(deck?.directions.right.targetFolder, "Other/Library");
	assert.equal(deck?.directions.right.targetFolderSpec, "./Library");
});

test("sample cards follow an untouched template folder until the user chooses otherwise", () => {
	const setup = createSetup();
	setup["samplesToggle"] = { setValue: (value) => setup["onSamplesChanged"](value) };
	assert.equal(setup["includeSamples"], true);
	setup["applyPreset"]("reading-queue");
	assert.equal(setup["folderInput"], "Reading-Queue");
	assert.equal(setup["includeSamples"], false);
	setup["applyPreset"]("inbox");
	assert.equal(setup["includeSamples"], true);
	setup["onSamplesChanged"](false);
	setup["applyPreset"]("reading-queue");
	setup["applyPreset"]("inbox");
	assert.equal(setup["includeSamples"], false);
});

test("manual setup previews resolved paths and identifies the editor needing correction", () => {
	const setup = createSetup("Work/Inbox");
	const right = setup["directions"].right;
	assert.equal(describeAction(setup["buildDirection"]("right").config!), "Move to Work/Inbox/Keep");
	right.targetFolder = "Projects/Keep";
	assert.equal(describeAction(setup["buildDirection"]("right").config!), "Move to Projects/Keep");
	right.targetFolder = "../Outside";
	assert.equal(setup["buildDeckConfig"]().direction, "right");
	right.action = "append-note";
	right.targetNote = "./Favourites";
	assert.equal(describeAction(setup["buildDirection"]("right").config!), "Save to Work/Inbox/Favourites.md");
	setup["applyFolderPathChange"]("/");
	assert.equal(describeAction(setup["buildDirection"]("right").config!), "Save to Favourites.md");
	setup["excludePattern"] = "[";
	assert.equal(setup["buildDeckConfig"]().advanced, true);
});
