import assert from "node:assert/strict";
import test from "node:test";
import type { App } from "obsidian";
import { parseDeckConfigFromFrontmatter } from "../src/deckConfig";
import { createDeckFromPreset } from "../src/presets";
import { DeckAlreadyExistsError, StaleDeckError } from "../src/types";
import { SwipeTriageVaultService } from "../src/vaultService";
import { FakeApp } from "./obsidian-mock";

test("card removed externally throws StaleDeckError and NEVER writes Alpha's verdict onto Beta", async () => {
	const fake = new FakeApp();
	const service = new SwipeTriageVaultService(fake as unknown as App);
	const deck = createDeckFromPreset("ai-digest", "AI-Digest");

	const initial = [
		"---",
		"status: new",
		"---",
		"",
		"## 1. Alpha idea",
		"",
		"**What it is:** Alpha description.",
		"",
		"**Verdict:** pending",
		"",
		"## 2. Beta idea",
		"",
		"**What it is:** Beta description.",
		"",
		"**Verdict:** pending",
		"",
	].join("\n");

	fake.seedFile("AI-Digest/digest-2026-11-22.md", initial);
	const scan = await service.scanDeck(deck);
	assert.equal(scan.pendingCards.length, 2);
	const alphaCard = scan.pendingCards[0];

	// External tool removes Alpha, leaving Beta in position 0
	const alphaRemoved = [
		"---",
		"status: new",
		"---",
		"",
		"## 2. Beta idea",
		"",
		"**What it is:** Beta description.",
		"",
		"**Verdict:** pending",
		"",
	].join("\n");
	fake.seedFile("AI-Digest/digest-2026-11-22.md", alphaRemoved);

	await assert.rejects(
		() => service.applySwipe(deck, alphaCard, "left"),
		(err: unknown) =>
			err instanceof StaleDeckError && err.reason === "card-not-found"
	);

	// Beta MUST still be pending and byte-for-byte untouched
	assert.equal(fake.readRaw("AI-Digest/digest-2026-11-22.md"), alphaRemoved);

	// Same safety guarantee for Undo: swipe Alpha, then Alpha is removed externally -> Undo throws & leaves Beta untouched
	fake.seedFile("AI-Digest/digest-2026-11-22.md", initial);
	const scan2 = await service.scanDeck(deck);
	const undoAlpha = await service.applySwipe(deck, scan2.pendingCards[0], "left");
	fake.seedFile("AI-Digest/digest-2026-11-22.md", alphaRemoved);

	await assert.rejects(
		() => service.undoSwipe(undoAlpha),
		(err: unknown) =>
			err instanceof StaleDeckError && err.reason === "card-not-found"
	);
	assert.equal(fake.readRaw("AI-Digest/digest-2026-11-22.md"), alphaRemoved);
});

test("failed move rolls back frontmatter verdict so rescanning still finds the note pending", async () => {
	const fake = new FakeApp();
	const service = new SwipeTriageVaultService(fake as unknown as App);
	const deck = createDeckFromPreset("inbox", "Triage-Inbox");

	fake.seedFile(
		"Triage-Inbox/idea.md",
		"---\ntitle: Idea\n---\n\nSome note body.\n"
	);

	const before = await service.scanDeck(deck);
	assert.equal(before.pendingCards.length, 1);

	// Simulate move failure
	fake.failRename = true;
	await assert.rejects(() =>
		service.applySwipe(deck, before.pendingCards[0], "right")
	);
	fake.failRename = false;

	// Note must stay in Triage-Inbox without `verdict: keep`, and rescan MUST still return it
	const afterRaw = fake.readRaw("Triage-Inbox/idea.md") ?? "";
	assert.ok(!afterRaw.includes("verdict: keep"));

	const rescan = await service.scanDeck(deck);
	assert.equal(rescan.pendingCards.length, 1);
	assert.equal(rescan.pendingCards[0].title, "Idea");
});

test("failed sink append in cards mode rolls back both verdict and status so rescan still finds card pending", async () => {
	const fake = new FakeApp();
	const service = new SwipeTriageVaultService(fake as unknown as App);
	const deck = createDeckFromPreset("ai-digest", "AI-Digest");

	fake.seedFile(
		"AI-Digest/digest-2026-11-22.md",
		[
			"---",
			"title: Digest",
			"---",
			"",
			"## 1. Single card",
			"",
			"**What it is:** Only card in this digest.",
			"",
			"**Verdict:** pending",
			"",
		].join("\n")
	);

	const before = await service.scanDeck(deck);
	assert.equal(before.pendingCards.length, 1);

	// Simulate failure creating saved.md
	fake.failCreateForPath = "AI-Digest/saved.md";
	await assert.rejects(() =>
		service.applySwipe(deck, before.pendingCards[0], "right")
	);
	fake.failCreateForPath = null;

	const rawAfter = fake.readRaw("AI-Digest/digest-2026-11-22.md") ?? "";
	assert.ok(rawAfter.includes("**Verdict:** pending"));
	assert.ok(!rawAfter.includes("status: reviewed"));

	const rescan = await service.scanDeck(deck);
	assert.equal(rescan.pendingCards.length, 1);
});

test("digest undo deletes frontmatter status when the digest originally had no status property", async () => {
	const fake = new FakeApp();
	const service = new SwipeTriageVaultService(fake as unknown as App);
	const deck = createDeckFromPreset("ai-digest", "AI-Digest");

	fake.seedFile(
		"AI-Digest/no-status-2026-11-22.md",
		[
			"---",
			"title: Digest without status",
			"---",
			"",
			"## 1. Lone card",
			"",
			"**What it is:** Something cool.",
			"",
			"**Verdict:** pending",
			"",
		].join("\n")
	);

	const scan = await service.scanDeck(deck);
	const undoEntry = await service.applySwipe(deck, scan.pendingCards[0], "left");

	const afterSwipe = fake.readRaw("AI-Digest/no-status-2026-11-22.md") ?? "";
	assert.ok(afterSwipe.includes("status: reviewed"));

	await service.undoSwipe(undoEntry);
	const afterUndo = fake.readRaw("AI-Digest/no-status-2026-11-22.md") ?? "";
	assert.ok(afterUndo.includes("**Verdict:** pending"));
	assert.ok(
		!afterUndo.includes("status:"),
		`Expected status key to be deleted on undo, got:\n${afterUndo}`
	);
});

test("default inbox left swipe moves reversibly to Dismissed and Undo moves it right back", async () => {
	const fake = new FakeApp();
	const service = new SwipeTriageVaultService(fake as unknown as App);
	const deck = createDeckFromPreset("inbox", "Triage-Inbox");

	assert.equal(deck.directions.left.action, "move");
	assert.equal(deck.directions.left.targetFolder, "Triage-Inbox/Dismissed");

	fake.seedFile(
		"Triage-Inbox/fleeting.md",
		"---\ntitle: Fleeting thought\n---\n\nQuick idea.\n"
	);

	const scan = await service.scanDeck(deck);
	const undoEntry = await service.applySwipe(deck, scan.pendingCards[0], "left");

	assert.equal(fake.trashedPaths.length, 0);
	assert.equal(undoEntry.movedToPath, "Triage-Inbox/Dismissed/fleeting.md");
	assert.ok(fake.readRaw("Triage-Inbox/Dismissed/fleeting.md"));
	assert.equal(fake.readRaw("Triage-Inbox/fleeting.md"), undefined);

	const restored = await service.undoSwipe(undoEntry);
	assert.equal(restored, true);
	assert.ok(fake.readRaw("Triage-Inbox/fleeting.md"));
	assert.equal(fake.readRaw("Triage-Inbox/Dismissed/fleeting.md"), undefined);

	const rescan = await service.scanDeck(deck);
	assert.equal(rescan.pendingCards.length, 1);
});

test("scaffoldTriageFolder refuses to overwrite an existing _deck.md unless explicitly allowed", async () => {
	const fake = new FakeApp();
	const service = new SwipeTriageVaultService(fake as unknown as App);
	const customDeckContent =
		"---\nswipe-triage: true\nname: Custom hand-tuned deck\n---\n\nMy custom instructions.\n";

	fake.seedFile("My-Deck/_deck.md", customDeckContent);

	await assert.rejects(
		() => service.scaffoldTriageFolder("My-Deck", "inbox", "Overwritten", true),
		(err: unknown) => err instanceof DeckAlreadyExistsError
	);

	// Custom file must be completely untouched
	assert.equal(fake.readRaw("My-Deck/_deck.md"), customDeckContent);

	// Explicit overwrite succeeds and writes portable ./ paths
	await service.scaffoldTriageFolder(
		"My-Deck",
		"inbox",
		"Replaced deck",
		false,
		true
	);
	const written = fake.readRaw("My-Deck/_deck.md") ?? "";
	assert.ok(written.includes('name: "Replaced deck"'));
	assert.ok(written.includes('target_folder: "./Keep"'));
	assert.ok(written.includes('target_folder: "./Dismissed"'));
	assert.ok(!written.includes('target_folder: "My-Deck/'));

	// Moving/renaming the folder still resolves ./ paths cleanly!
	const reparsed = parseDeckConfigFromFrontmatter(
		{
			"swipe-triage": true,
			name: "Replaced deck",
			mode: "notes",
			directions: {
				right: {
					label: "Keep",
					verdict: "keep",
					color: "green",
					action: "move",
					target_folder: "./Keep",
				},
			},
		},
		"Renamed-Folder",
		"Renamed-Folder/_deck.md"
	);
	assert.equal(reparsed?.directions.right.targetFolder, "Renamed-Folder/Keep");
});

test("missing file throws StaleDeckError and invalid file_pattern fails closed with warning", async () => {
	const fake = new FakeApp();
	const service = new SwipeTriageVaultService(fake as unknown as App);
	const deck = createDeckFromPreset("inbox", "Triage-Inbox");

	fake.seedFile("Triage-Inbox/ghost.md", "---\ntitle: Ghost\n---\nBody\n");
	const scan = await service.scanDeck(deck);
	fake.deleteRaw("Triage-Inbox/ghost.md");

	await assert.rejects(
		() => service.applySwipe(deck, scan.pendingCards[0], "right"),
		(err: unknown) =>
			err instanceof StaleDeckError && err.reason === "missing-file"
	);

	// Invalid filePattern should report error and match 0 files rather than flooding the deck
	fake.seedFile("Triage-Inbox/real.md", "---\ntitle: Real\n---\nBody\n");
	const badDeck = { ...deck, filePattern: "[unclosed-regex" };
	const badScan = await service.scanDeck(badDeck);
	assert.equal(badScan.patternErrors.length, 1);
	assert.equal(badScan.pendingCards.length, 0);
});

test("notes-mode sink target without .md gets the extension, and a blank verdict falls back to the label so the note leaves the queue", async () => {
	const fake = new FakeApp();
	const service = new SwipeTriageVaultService(fake as unknown as App);
	const deck = createDeckFromPreset("reading-queue", "Reading");
	deck.directions.right = {
		label: "Star",
		verdict: "",
		color: "green",
		action: "append-note",
		targetNote: "Lists/starred",
		targetHeading: "## Starred",
	};

	fake.seedFile("Reading/article.md", "---\ntitle: Article\n---\n\nBody.\n");

	const scan = await service.scanDeck(deck);
	const undoEntry = await service.applySwipe(deck, scan.pendingCards[0], "right");

	assert.equal(fake.readRaw("Lists/starred"), undefined);
	assert.match(fake.readRaw("Lists/starred.md") ?? "", /- \[ \] \[\[article\]\]/);
	assert.match(fake.readRaw("Reading/article.md") ?? "", /verdict: star/);
	assert.equal((await service.scanDeck(deck)).pendingCards.length, 0);

	await service.undoSwipe(undoEntry);
	assert.doesNotMatch(fake.readRaw("Reading/article.md") ?? "", /verdict/);
	assert.doesNotMatch(fake.readRaw("Lists/starred.md") ?? "", /article/);
	assert.equal((await service.scanDeck(deck)).pendingCards.length, 1);
});

test("notes-mode verdict updates preserve existing frontmatter key casing without creating duplicates", async () => {
	const fake = new FakeApp();
	const service = new SwipeTriageVaultService(fake as unknown as App);
	const deck = createDeckFromPreset("reading-queue", "Reading");

	fake.seedFile(
		"Reading/note.md",
		"---\ntitle: Cased\nVerdict: pending\n---\n\nBody.\n"
	);

	const scan = await service.scanDeck(deck);
	assert.equal(scan.pendingCards.length, 1);

	const undoEntry = await service.applySwipe(deck, scan.pendingCards[0], "down");
	const afterSwipe = fake.readRaw("Reading/note.md") ?? "";
	assert.match(afterSwipe, /Verdict: later/);
	assert.doesNotMatch(afterSwipe, /\nverdict:/);

	await service.undoSwipe(undoEntry);
	const afterUndo = fake.readRaw("Reading/note.md") ?? "";
	assert.match(afterUndo, /Verdict: pending/);
	assert.doesNotMatch(afterUndo, /\nverdict:/);
});

test("misconfigured move or append-note throws before mutating the note", async () => {
	const fake = new FakeApp();
	const service = new SwipeTriageVaultService(fake as unknown as App);
	const deck = createDeckFromPreset("inbox", "Triage-Inbox");
	deck.directions.right.targetFolder = "";

	const initial = "---\ntitle: Safe\n---\n\nKeep me intact.\n";
	fake.seedFile("Triage-Inbox/safe.md", initial);
	const scan = await service.scanDeck(deck);

	await assert.rejects(
		() => service.applySwipe(deck, scan.pendingCards[0], "right"),
		/without a valid destination folder/
	);
	assert.equal(fake.readRaw("Triage-Inbox/safe.md"), initial);
});

test("undoing a move avoids overwriting when a new file arrived at the original path", async () => {
	const fake = new FakeApp();
	const service = new SwipeTriageVaultService(fake as unknown as App);
	const deck = createDeckFromPreset("inbox", "Triage-Inbox");

	fake.seedFile("Triage-Inbox/idea.md", "---\ntitle: Original\n---\n\nOld.\n");
	const scan = await service.scanDeck(deck);
	const undoEntry = await service.applySwipe(deck, scan.pendingCards[0], "right");

	// A brand-new note with the same filename is dropped into the inbox
	fake.seedFile("Triage-Inbox/idea.md", "---\ntitle: Brand new\n---\n\nNew.\n");

	const restored = await service.undoSwipe(undoEntry);
	assert.equal(restored, true);
	assert.match(fake.readRaw("Triage-Inbox/idea.md") ?? "", /Brand new/);
	assert.match(fake.readRaw("Triage-Inbox/idea-2.md") ?? "", /Original/);
	assert.equal(undoEntry.card.filePath, "Triage-Inbox/idea-2.md");
});

test("getExistingSinkNotePaths lists existing configured sink notes once", async () => {
	const fake = new FakeApp();
	const service = new SwipeTriageVaultService(fake as unknown as App);
	const deck = createDeckFromPreset("ai-digest", "AI-Digest");

	assert.deepEqual(service.getExistingSinkNotePaths(deck), []);
	fake.seedFile("AI-Digest/saved.md", "# Saved\n");
	assert.deepEqual(service.getExistingSinkNotePaths(deck), [
		"AI-Digest/saved.md",
	]);
});

test("final digest verdict and undo preserve all unrelated CRLF YAML and body bytes", async () => {
	const fake = new FakeApp();
	const service = new SwipeTriageVaultService(fake as unknown as App);
	const deck = createDeckFromPreset("ai-digest", "Digest");
	const path = "Digest/lossless.md";
	const initial = [
		"\uFEFF---",
		"# Preserve this comment",
		"detail: |",
		"  ---",
		"  A delimiter inside a YAML scalar",
		'"Status": new  # preserve inline comment',
		'title: "Québec"',
		"...",
		"",
		"## 1. Card",
		"",
		"  **verdict**:PeNdInG\t ",
		"Body with no trailing newline",
	].join("\r\n");
	fake.seedFile(path, initial);
	const [card] = (await service.scanDeck(deck)).pendingCards;

	const undo = await service.applySwipe(deck, card, "left");
	assert.equal(
		fake.readRaw(path),
		initial.replace("new  #", "reviewed  #").replace("PeNdInG", deck.directions.left.verdict)
	);
	await service.undoSwipe(undo);
	assert.equal(fake.readRaw(path), initial);

	const laterUndo = await service.applySwipe(deck, card, "left");
	const after = fake.readRaw(path)!;
	fake.seedFile(path, after.replace("Québec", "Montréal"));
	await service.undoSwipe(laterUndo);
	assert.equal(fake.readRaw(path), initial.replace("Québec", "Montréal"));
});

test("last card undo removes generated frontmatter and respects external verdict edits", async () => {
	const fake = new FakeApp();
	const service = new SwipeTriageVaultService(fake as unknown as App);
	const deck = createDeckFromPreset("ai-digest", "Digest");
	const path = "Digest/no-yaml.md";
	const initial = "## Card\r\n\r\n**Verdict**:\t";
	fake.seedFile(path, initial);
	const [card] = (await service.scanDeck(deck)).pendingCards;
	const undo = await service.applySwipe(deck, card, "left");
	assert.match(fake.readRaw(path)!, /^---\r\nstatus: reviewed\r\n---\r\n/);
	await service.undoSwipe(undo);
	assert.equal(fake.readRaw(path), initial);

	const laterUndo = await service.applySwipe(deck, card, "left");
	const edited = fake.readRaw(path)!.replace("Verdict**:\tno", "Verdict**:\texternal");
	fake.seedFile(path, edited);
	await assert.rejects(() => service.undoSwipe(laterUndo), /verdict changed externally/);
	assert.equal(fake.readRaw(path), edited);
});

test("append validation leaves the source untouched for traversal, self-targets, folders and bad headings", async () => {
	const fake = new FakeApp();
	const service = new SwipeTriageVaultService(fake as unknown as App);
	const deck = createDeckFromPreset("inbox", "Inbox");
	const path = "Inbox/item.md";
	const initial = "---\r\nVerdict: pending\r\n---\r\nBody";
	fake.seedFile(path, initial);
	fake.seedFile("Saved.md/folder-child.md", "folder collision");
	const [card] = (await service.scanDeck(deck)).pendingCards;

	for (const [target, heading] of [
		["", "## Saved"],
		["../Saved", "## Saved"],
		["Inbox/Item", "## Saved"],
		["Saved.md", "## Saved"],
		["Other", "Not a heading"],
	]) {
		Object.assign(deck.directions.right, {
			action: "append-note",
			targetNote: target,
			targetHeading: heading,
		});
		await assert.rejects(() => service.applySwipe(deck, card, "right"));
		assert.equal(fake.readRaw(path), initial);
	}
});

test("a replacement note is left untouched by stale swipes and move undo", async () => {
	const fake = new FakeApp();
	const service = new SwipeTriageVaultService(fake as unknown as App);
	const deck = createDeckFromPreset("inbox", "Inbox");
	const path = "Inbox/item.md";
	const direction = "right";
	fake.seedFile(path, "Original");
	const [card] = (await service.scanDeck(deck)).pendingCards;
	fake.deleteRaw(path);
	fake.seedFile(path, "Replacement");
	await assert.rejects(() => service.applySwipe(deck, card, direction), StaleDeckError);
	assert.equal(fake.readRaw(path), "Replacement");

	const [replacementCard] = (await service.scanDeck(deck)).pendingCards;
	const undo = await service.applySwipe(deck, replacementCard, direction);
	const destination = undo.movedToPath!;
	fake.deleteRaw(destination);
	fake.seedFile(destination, "Different note");
	await assert.rejects(() => service.undoSwipe(undo), StaleDeckError);
	assert.equal(fake.readRaw(destination), "Different note");
	assert.equal(fake.readRaw(path), undefined);
});

test("concurrent swipes on one digest cannot replace an already-written verdict", async () => {
	const fake = new FakeApp();
	const service = new SwipeTriageVaultService(fake as unknown as App);
	const deck = createDeckFromPreset("ai-digest", "Digest");
	const path = "Digest/concurrent.md";
	fake.seedFile(path, "## Card\n\n**Verdict:** pending\n");
	const [card] = (await service.scanDeck(deck)).pendingCards;
	const [first, second] = await Promise.allSettled([
		service.applySwipe(deck, card, "left"),
		service.applySwipe(deck, card, "up"),
	]);
	assert.equal(first.status, "fulfilled");
	assert.equal(second.status, "rejected");
	assert.match(fake.readRaw(path)!, /\*\*Verdict:\*\* no/);
});

test("trash swipe is deferred: Undo restores the note, commit trashes it", async () => {
	const fake = new FakeApp();
	const service = new SwipeTriageVaultService(fake as unknown as App);
	const deck = createDeckFromPreset("inbox", "Triage-Inbox");
	deck.directions.left = {
		label: "Trash",
		verdict: "trash",
		color: "red",
		action: "trash",
	};

	fake.seedFile("Triage-Inbox/a.md", "---\ntitle: A\n---\n\nBody A.\n");
	fake.seedFile("Triage-Inbox/b.md", "---\ntitle: B\n---\n\nBody B.\n");

	const [first, second] = (await service.scanDeck(deck)).pendingCards;
	const undone = await service.applySwipe(deck, first, "left");
	const kept = await service.applySwipe(deck, second, "left");

	// Nothing trashed yet, and both notes are out of the deck
	assert.equal(fake.trashedPaths.length, 0);
	assert.equal(undone.pendingTrash, true);
	assert.equal((await service.scanDeck(deck)).pendingCards.length, 0);

	assert.equal(await service.undoSwipe(undone), true);
	assert.equal((await service.scanDeck(deck)).pendingCards.length, 1);

	assert.equal(await service.commitPendingTrash([kept]), 1);
	assert.deepEqual(fake.trashedPaths, [second.filePath]);
	assert.equal(kept.trashed, true);
	assert.equal(kept.pendingTrash, false);
	// Committing twice is a no-op
	assert.equal(await service.commitPendingTrash([kept]), 0);
});

test("deferred trash leaves replacement notes and externally changed verdicts alone", async () => {
	const fake = new FakeApp();
	const service = new SwipeTriageVaultService(fake as unknown as App);
	const deck = createDeckFromPreset("inbox", "Inbox");
	deck.directions.left.action = "trash";
	deck.directions.left.verdict = "trash";
	fake.seedFile("Inbox/first.md", "First");
	fake.seedFile("Inbox/second.md", "Second");
	const [first, second] = (await service.scanDeck(deck)).pendingCards;
	const replaced = await service.applySwipe(deck, first, "left");
	const changed = await service.applySwipe(deck, second, "left");

	fake.deleteRaw(first.filePath);
	fake.seedFile(first.filePath, "---\nverdict: trash\n---\nReplacement");
	fake.seedFile(second.filePath, "---\nverdict: pending\n---\nKept");
	assert.equal(await service.commitPendingTrash([replaced, changed]), 0);
	assert.deepEqual(fake.trashedPaths, []);
	assert.match(fake.readRaw(first.filePath)!, /Replacement/);
	assert.match(fake.readRaw(second.filePath)!, /Kept/);
});

test("digest verdict from a padded label still undoes cleanly", async () => {
	const fake = new FakeApp();
	const service = new SwipeTriageVaultService(fake as unknown as App);
	const deck = createDeckFromPreset("ai-digest", "AI-Digest");
	deck.reviewedStatus = "";
	deck.directions.left = { ...deck.directions.left, label: " Nope ", verdict: "" };
	const initial = "## 1. Alpha\n\n**Verdict:** pending\n\n## 2. Beta\n\n**Verdict:** pending\n";
	fake.seedFile("AI-Digest/d.md", initial);
	const [alpha] = (await service.scanDeck(deck)).pendingCards;
	const entry = await service.applySwipe(deck, alpha, "left");
	assert.match(fake.readRaw("AI-Digest/d.md")!, /\*\*Verdict:\*\* nope\n/);
	await service.undoSwipe(entry);
	assert.equal(fake.readRaw("AI-Digest/d.md"), initial);
});

test("undo never strips a body line when the digest frontmatter was removed externally", async () => {
	const fake = new FakeApp();
	const service = new SwipeTriageVaultService(fake as unknown as App);
	const deck = createDeckFromPreset("ai-digest", "AI-Digest");
	fake.seedFile("AI-Digest/d.md", "---\ntitle: x\n---\n## 1. Alpha\n\n**Verdict:** pending\n");
	const [alpha] = (await service.scanDeck(deck)).pendingCards;
	const entry = await service.applySwipe(deck, alpha, "left");
	assert.match(fake.readRaw("AI-Digest/d.md")!, /status: reviewed/);
	const edited = "Intro\nstatus: reviewed\n## 1. Alpha\n\n**Verdict:** no\n";
	fake.seedFile("AI-Digest/d.md", edited);
	await assert.rejects(() => service.undoSwipe(entry), StaleDeckError);
	assert.equal(fake.readRaw("AI-Digest/d.md"), edited);
});

test("trashing empty digests skips files that gained pending cards since the scan", async () => {
	const fake = new FakeApp();
	const service = new SwipeTriageVaultService(fake as unknown as App);
	const deck = createDeckFromPreset("ai-digest", "AI-Digest");
	fake.seedFile("AI-Digest/empty.md", "# Nothing today\n");
	fake.seedFile("AI-Digest/stays-empty.md", "# Nothing\n");
	const { zeroCardFiles } = await service.scanDeck(deck);
	assert.equal(zeroCardFiles.length, 2);
	fake.seedFile("AI-Digest/empty.md", "## 1. New\n\n**Verdict:** pending\n");
	assert.equal(await service.trashFiles(zeroCardFiles, deck), 1);
	assert.deepEqual(fake.trashedPaths, ["AI-Digest/stays-empty.md"]);
});

test("digest reviewed status preserves UTF-8 BOM, quoted status keys, and nested status lines on swipe and undo", async () => {
	const fake = new FakeApp();
	const service = new SwipeTriageVaultService(fake as unknown as App);
	const deck = createDeckFromPreset("ai-digest", "AI-Digest");

	// UTF-8 BOM without frontmatter
	const bomNoFm = "\uFEFF## 1. BOM card\r\n\r\n**Verdict:** pending\r\n";
	fake.seedFile("AI-Digest/bom.md", bomNoFm);
	const [bomCard] = (await service.scanDeck(deck)).pendingCards;
	const bomUndo = await service.applySwipe(deck, bomCard, "left");
	assert.equal(
		fake.readRaw("AI-Digest/bom.md"),
		"\uFEFF---\r\nstatus: reviewed\r\n---\r\n## 1. BOM card\r\n\r\n**Verdict:** no\r\n"
	);
	await service.undoSwipe(bomUndo);
	assert.equal(fake.readRaw("AI-Digest/bom.md"), bomNoFm);

	// Quoted top-level "status" key and nested status key left untouched
	const quoted = [
		"---",
		'meta:',
		'  status: new',
		'"status": "new" # inline comment',
		"---",
		"",
		"## 1. Quoted card",
		"",
		"**Verdict:** pending",
		"",
	].join("\n");
	fake.deleteRaw("AI-Digest/bom.md");
	fake.seedFile("AI-Digest/quoted.md", quoted);
	const [quotedCard] = (await service.scanDeck(deck)).pendingCards;
	const quotedUndo = await service.applySwipe(deck, quotedCard, "left");
	const afterQuoted = fake.readRaw("AI-Digest/quoted.md") ?? "";
	assert.match(afterQuoted, /  status: new\n/);
	assert.match(afterQuoted, /"status": reviewed # inline comment\n/);
	await service.undoSwipe(quotedUndo);
	assert.equal(fake.readRaw("AI-Digest/quoted.md"), quoted);
});
