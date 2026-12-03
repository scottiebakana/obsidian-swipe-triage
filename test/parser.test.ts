import assert from "node:assert/strict";
import test from "node:test";
import {
	generateAiPrompt,
	generateDeckFileMarkdown,
	generateSampleFiles,
	normalizeSinkHeading,
	parseDeckConfigFromFrontmatter,
	resolveDeckTargetPath,
	slugifyVerdict,
} from "../src/deckConfig.ts";
import {
	appendSinkEntry,
	formatLocalDate,
	formatSinkEntry,
	matchesDeckFileFilters,
	parseDigestFile,
	parseNoteCard,
	removeSinkEntry,
	sortCards,
	stripMarkdownForPreview,
	updateCardVerdictInContent,
} from "../src/parser.ts";
import { createDeckFromPreset } from "../src/presets.ts";

test("parseDeckConfigFromFrontmatter parses _deck.md overrides and relative paths", () => {
	const deck = parseDeckConfigFromFrontmatter(
		{
			"swipe-triage": true,
			name: "Research inbox",
			preset: "inbox",
			mode: "notes",
			verdict_field: "triage",
			pending_value: "new",
			directions: {
				right: {
					label: "Promote",
					verdict: "promoted",
					color: "purple",
					action: "append-note",
					target_note: "./shortlist.md",
					target_heading: "## Shortlist",
				},
				down: {
					label: "Park",
					verdict: "parked",
					color: "orange",
					action: "move",
					target_folder: "./Parked",
				},
			},
		},
		"Projects/Research",
		"Projects/Research/_deck.md"
	);

	assert.ok(deck);
	assert.equal(deck.name, "Research inbox");
	assert.equal(deck.mode, "notes");
	assert.equal(deck.verdictField, "triage");
	assert.equal(deck.pendingValue, "new");
	assert.equal(deck.directions.right.label, "Promote");
	assert.equal(deck.directions.right.color, "purple");
	assert.equal(deck.directions.right.targetNote, "Projects/Research/shortlist.md");
	assert.equal(deck.directions.down.targetFolder, "Projects/Research/Parked");

	// Non-opt-in notes return null
	assert.equal(
		parseDeckConfigFromFrontmatter(
			{ title: "Regular note" },
			"Notes",
			"Notes/_deck.md"
		),
		null
	);
});

test("parseDigestFile handles structured cards, nested-bracket links, free-form cards, and CRLF lossless round-trips", () => {
	const deck = createDeckFromPreset("ai-digest", "AI-Digest");
	const sampleCrlf = [
		"---",
		'title: "Digest — 2026-11-08"',
		"status: new",
		"---",
		"",
		"# Digest — 2026-11-08",
		"",
		"## 1. Local semantic vault search",
		"",
		"_score 9.5 · seen in multiple sources_",
		"",
		"**What it is:** A self-hosted semantic index for Markdown vaults.",
		"",
		"**Why it matters for you:** Runs fully offline with local embeddings.",
		"",
		"> Queries private notes without uploading a single byte.",
		"",
		"**How to try it:**",
		"",
		"1. Pull the repo",
		"2. Point it at a test folder",
		"",
		"**Effort:** an evening",
		"",
		"**Verdict:** pending",
		"",
		"**Source:** [[AINews] Local Search (v2.0)](https://example.com/local-search) _(via news-feed)_",
		"",
		"## 2. Minimal free-form card",
		"",
		"Plain Markdown bullets work without strict boilerplate:",
		"",
		"- Bullet A",
		"- Bullet B",
		"",
		"_(source quote could not be verified — treat with caution)_",
		"",
		"**Verdict:** pending",
		"",
		"## Not a card section",
		"",
		"No verdict line here so it should be ignored.",
	].join("\r\n");

	const parsed = parseDigestFile(
		sampleCrlf,
		"AI-Digest/digest-2026-11-08.md",
		"digest-2026-11-08.md",
		deck
	);

	assert.equal(parsed.totalCount, 2);
	assert.equal(parsed.pendingCount, 2);
	assert.equal(parsed.isZeroCard, false);

	const c1 = parsed.cards[0];
	assert.equal(c1.title, "Local semantic vault search");
	assert.equal(c1.score, 9.5);
	assert.equal(c1.seenInMultipleSources, true);
	assert.equal(c1.howToTrySteps.length, 2);
	assert.equal(c1.sourceLabel, "[AINews] Local Search (v2.0)");
	assert.equal(c1.sourceUrl, "https://example.com/local-search");
	assert.equal(c1.sourceVia, "news-feed");
	assert.equal(c1.sourceQuote, "Queries private notes without uploading a single byte.");
	assert.equal(c1.unverifiedQuote, false);

	const c2 = parsed.cards[1];
	assert.equal(c2.title, "Minimal free-form card");
	assert.equal(c2.unverifiedQuote, true);
	assert.ok(c2.extraMarkdown.includes("- Bullet A"));
	assert.ok(!c2.extraMarkdown.includes("**Verdict:**"));

	// Byte-for-byte lossless update and undo preserving CRLF
	const updated = updateCardVerdictInContent(
		sampleCrlf,
		c1,
		"more-like-this",
		deck
	);
	assert.equal(updated.changed, true);
	assert.equal(updated.remainingPendingCount, 1);
	assert.ok(updated.updatedContent.includes("**Verdict:** more-like-this\r\n"));

	const updatedAll = updateCardVerdictInContent(
		updated.updatedContent,
		c2,
		"no",
		deck
	);
	assert.equal(updatedAll.remainingPendingCount, 0);

	const undo2 = updateCardVerdictInContent(
		updatedAll.updatedContent,
		c2,
		"pending",
		deck
	);
	const undo1 = updateCardVerdictInContent(
		undo2.updatedContent,
		c1,
		"pending",
		deck
	);
	assert.equal(undo1.updatedContent, sampleCrlf);
});

test("parseNoteCard parses standalone notes, respects pending filter, and skips already-triaged notes", () => {
	const deck = createDeckFromPreset("inbox", "Triage-Inbox");

	const pendingContent = [
		"---",
		'title: "Great article on local models"',
		"created: 2026-11-20",
		"score: 8.5",
		"effort: 10 minutes",
		"tags: [ai, reading]",
		'summary: "Benchmark comparing quantized models on 16GB GPUs."',
		"source: https://example.com/benchmarks",
		"---",
		"",
		"# Great article on local models",
		"",
		"Key takeaway: Q4 quantization keeps 98% accuracy.",
	].join("\n");

	const card = parseNoteCard(
		pendingContent,
		{
			title: "Great article on local models",
			created: "2026-11-20",
			score: 8.5,
			effort: "10 minutes",
			tags: ["ai", "reading"],
			summary: "Benchmark comparing quantized models on 16GB GPUs.",
			source: "https://example.com/benchmarks",
		},
		"Triage-Inbox/great-article.md",
		"great-article.md",
		"great-article",
		Date.now(),
		deck
	);

	assert.ok(card);
	assert.equal(card.mode, "notes");
	assert.equal(card.title, "Great article on local models");
	assert.equal(card.score, 8.5);
	assert.deepEqual(card.tags, ["ai", "reading"]);
	assert.equal(card.sourceUrl, "https://example.com/benchmarks");
	assert.equal(
		card.extraMarkdown,
		"Key takeaway: Q4 quantization keeps 98% accuracy."
	);

	// Already triaged note returns null
	const done = parseNoteCard(
		pendingContent,
		{ verdict: "keep" },
		"Triage-Inbox/done.md",
		"done.md",
		"done",
		Date.now(),
		deck
	);
	assert.equal(done, null);
});

test("sink note append, deduplication, heading-level boundaries, and undo removal round-trip cleanly", () => {
	const base = [
		"# Top",
		"",
		"### Saved items",
		"",
		"- [ ] Existing item",
		"",
		"### Other subsection",
		"",
		"- [ ] Keep this separate",
		"",
		"# Next top section",
		"",
	].join("\n");
	const heading = "### Saved items";

	const noteLine = formatSinkEntry({
		mode: "notes",
		fileBasename: "local-models",
		title: "Local Models Guide",
		whatItIs: "Summary of GPU sizing.",
		sourceUrl: "https://example.com/gpu",
		date: "2026-11-22",
	});
	assert.equal(
		noteLine,
		"- [ ] [[local-models|Local Models Guide]] — Summary of GPU sizing. ([Source](https://example.com/gpu)) _(2026-11-22)_"
	);

	const step1 = appendSinkEntry(base, heading, noteLine);
	assert.equal(step1.createdSection, false);
	assert.equal(step1.alreadyPresent, false);

	// New line must land BEFORE `### Other subsection`, not after it!
	const insertedIdx = step1.updatedContent.indexOf(noteLine);
	const otherIdx = step1.updatedContent.indexOf("### Other subsection");
	assert.ok(insertedIdx > 0 && insertedIdx < otherIdx);

	const dup = appendSinkEntry(step1.updatedContent, heading, noteLine);
	assert.equal(dup.alreadyPresent, true);
	assert.equal(dup.updatedContent, step1.updatedContent);

	const undone = removeSinkEntry(step1.updatedContent, heading, noteLine, false);
	assert.equal(undone, base);

	// Also verify section creation + complete undo removal on a fresh note
	const fresh = "# Saved\n\nIntro paragraph.\n";
	const created = appendSinkEntry(fresh, "## Saved items", noteLine);
	assert.equal(created.createdSection, true);
	const reverted = removeSinkEntry(
		created.updatedContent,
		"## Saved items",
		noteLine,
		true
	);
	assert.equal(reverted.trimEnd(), fresh.trimEnd());
	assert.ok(!reverted.includes("## Saved items"));
});

test("fenced code blocks containing ## headings do not split digest cards", () => {
	const deck = createDeckFromPreset("ai-digest", "AI-Digest");
	const md = [
		"---",
		"status: new",
		"---",
		"",
		"## 1. Markdown code example card",
		"",
		"**What it is:** Demonstrates fenced headings.",
		"",
		"```markdown",
		"## Fake heading inside code fence",
		"**Verdict:** fake",
		"```",
		"",
		"**Verdict:** pending",
		"",
	].join("\n");

	const parsed = parseDigestFile(md, "AI-Digest/fenced.md", "fenced.md", deck);
	assert.equal(parsed.totalCount, 1);
	assert.equal(parsed.cards[0].title, "Markdown code example card");
	assert.ok(parsed.cards[0].extraMarkdown.includes("## Fake heading inside code fence"));
	assert.equal(parsed.cards[0].verdict, "pending");

	const updated = updateCardVerdictInContent(md, parsed.cards[0], "tried", deck);
	assert.ok(updated.updatedContent.includes("**Verdict:** fake"));
	assert.ok(updated.updatedContent.includes("**Verdict:** tried"));
});

test("deck scaffolding, filters, sorting, and AI prompt generation work across all presets", () => {
	const digestDeck = createDeckFromPreset("ai-digest", "AI-Digest");
	assert.equal(matchesDeckFileFilters("digest-2026-11-08.md", digestDeck), true);
	assert.equal(matchesDeckFileFilters("digest-week-2026-11-08.md", digestDeck), false);
	assert.equal(matchesDeckFileFilters("_index.md", digestDeck), false);

	const deckMd = generateDeckFileMarkdown(digestDeck);
	assert.ok(deckMd.includes("swipe-triage: true"));
	assert.ok(deckMd.includes("mode: cards"));

	const samples = generateSampleFiles(digestDeck, "2026-11-22");
	assert.equal(samples.length, 1);
	const parsedSamples = parseDigestFile(
		samples[0].content,
		`AI-Digest/${samples[0].relativeName}`,
		samples[0].relativeName,
		digestDeck
	);
	assert.equal(parsedSamples.pendingCount, 3);

	const byScore = sortCards(parsedSamples.pendingCards, "score");
	assert.equal(byScore[0].score, 9.5);
	assert.equal(byScore[2].score, null);

	const prompt = generateAiPrompt(digestDeck);
	assert.ok(prompt.includes("AI-Digest/"));
	assert.ok(prompt.includes("**Verdict:** pending"));
	assert.ok(prompt.includes("more-like-this"));
});

test("_deck.md targets cannot escape the vault and dates use the local day", () => {
	const deck = parseDeckConfigFromFrontmatter(
		{
			"swipe-triage": true,
			mode: "notes",
			directions: {
				left: { action: "move", target_folder: "../../outside" },
				right: { action: "append-note", target_note: "./../../outside.md" },
				up: { action: "move", target_folder: "./Done" },
			},
		},
		"Inbox",
		"Inbox/_deck.md"
	);
	assert.ok(deck);
	assert.equal(deck.directions.left.targetFolder, undefined);
	assert.equal(deck.directions.right.targetNote, undefined);
	assert.equal(deck.directions.up.targetFolder, "Inbox/Done");

	// 23:30 local is already "tomorrow" in UTC for every zone west of Greenwich
	const lateEvening = new Date(2026, 10, 22, 23, 30).getTime();
	assert.equal(formatLocalDate(lateEvening), "2026-11-22");
	assert.equal(formatLocalDate(0), "");
});

test("parseDigestFile accepts **Field**: (colon outside bold), Wikipedia paren URLs, and lossless round-trip", () => {
	const deck = createDeckFromPreset("ai-digest", "AI-Digest");
	const md = [
		"## 1. Rust memory model",
		"",
		"**Score**: 8.8",
		"",
		"**What it is**: Ownership and borrowing without a GC.",
		"",
		"**Why it matters**: Eliminates data races at compile time.",
		"",
		"**Effort**: 20 minutes",
		"",
		"**Verdict**: pending",
		"",
		"**Source**: [Rust on Wikipedia](https://en.wikipedia.org/wiki/Rust_(programming_language)) _(via wiki)_",
		"",
	].join("\n");

	const parsed = parseDigestFile(md, "AI-Digest/rust.md", "rust.md", deck);
	assert.equal(parsed.totalCount, 1);
	const card = parsed.cards[0];
	assert.equal(card.score, 8.8);
	assert.equal(card.whatItIs, "Ownership and borrowing without a GC.");
	assert.equal(card.whyItMatters, "Eliminates data races at compile time.");
	assert.equal(card.effort, "20 minutes");
	assert.equal(
		card.sourceUrl,
		"https://en.wikipedia.org/wiki/Rust_(programming_language)"
	);
	assert.equal(card.sourceVia, "wiki");

	const updated = updateCardVerdictInContent(md, card, "more-like-this", deck);
	assert.ok(updated.updatedContent.includes("**Verdict**: more-like-this\n"));

	const reverted = updateCardVerdictInContent(
		updated.updatedContent,
		card,
		"pending",
		deck
	);
	assert.equal(reverted.updatedContent, md);
});

test("sortCards supports oldest-first FIFO ordering, _deck.md default_sort: oldest, and stripMarkdownForPreview", () => {
	const deck = parseDeckConfigFromFrontmatter(
		{
			"swipe-triage": true,
			mode: "notes",
			default_sort: "oldest",
		},
		"Inbox",
		"Inbox/_deck.md"
	);
	assert.equal(deck?.defaultSort, "oldest");

	const base = createDeckFromPreset("inbox", "Inbox");
	const makeCard = (title: string, date: string) =>
		parseNoteCard(
			`---\ntitle: ${title}\n${date ? `date: ${date}\n` : ""}---\nBody`,
			{ title, ...(date ? { date } : {}) },
			`Inbox/${title}.md`,
			`${title}.md`,
			title,
			0,
			base
		)!;

	const cNew = makeCard("Newer", "2026-11-25");
	const cOld = makeCard("Older", "2026-11-01");
	const cUndated = makeCard("Undated", "");

	const oldest = sortCards([cNew, cUndated, cOld], "oldest");
	assert.deepEqual(
		oldest.map((c) => c.title),
		["Older", "Newer", "Undated"]
	);

	const cleaned = stripMarkdownForPreview(
		"## Heading\n\nUse `sqlite-vec` with **bold**, _italic_, and `snake_case_name` or plain snake_case_var plus [[Notes/Ref|Reference]] and [site](https://example.com)."
	);
	assert.equal(
		cleaned,
		"Heading Use sqlite-vec with bold, italic, and snake_case_name or plain snake_case_var plus Reference and site."
	);
});

test("mixed-case deck keys work at the vault root and invalid dates fall back cleanly", () => {
	const deck = parseDeckConfigFromFrontmatter({
		"SWIPE-TRIAGE": true,
		"DEFAULT_SORT": "OLDEST",
		Directions: { RIGHT: { Verdict: "done", Action: "MOVE" } },
	}, "", "_deck.md")!;
	assert.equal(deck.defaultSort, "oldest");
	assert.equal(deck.directions.right.targetFolder, "Keep");
	assert.equal(deck.directions.right.verdict, "done");
	assert.equal(deck.directions.right.action, "move");

	const dated = parseNoteCard("", { Date: "2025-02-29" }, "fallback.md", "fallback.md", "fallback", 0, deck)!;
	const valid = parseNoteCard("", { CREATED: "2024-02-29" }, "valid.md", "valid.md", "valid", 0, deck)!;
	assert.equal(dated.date, "");
	assert.equal(valid.date, "2024-02-29");
	assert.deepEqual(sortCards([dated, valid], "oldest"), [valid, dated]);
	assert.equal(formatLocalDate(9e18), "");
});

test("custom verdict labels and mixed newline styles change only the value", () => {
	const deck = {
		headingLevel: 2 as const,
		verdictField: "Review *now*",
		pendingValue: "pending",
	};
	const original = "\uFEFF## Card\r\n  **REVIEW *NOW***:Pending\t\rBody\nLast line";
	const [card] = parseDigestFile(original, "note.md", "note.md", deck).pendingCards;
	const result = updateCardVerdictInContent(original, card, "done", deck);
	assert.equal(result.updatedContent, original.replace("Pending", "done"));
	assert.equal(updateCardVerdictInContent(result.updatedContent, card, result.previousVerdict, deck, {
		restoreLineText: result.previousLineText,
	}).updatedContent, original);
	assert.throws(() => updateCardVerdictInContent(original, card, "done\n## another heading", deck));
});

test("deck setup path, heading, and verdict helpers normalize user input safely", () => {
	assert.equal(resolveDeckTargetPath("00 Inbox", "./Keep"), "00 Inbox/Keep");
	assert.equal(resolveDeckTargetPath("", "./Keep"), "Keep");
	assert.equal(resolveDeckTargetPath("00 Inbox", "/"), "/");
	assert.equal(resolveDeckTargetPath("00 Inbox", "Projects/Active/"), "Projects/Active");
	assert.equal(resolveDeckTargetPath("00 Inbox", "../Outside"), undefined);
	assert.equal(resolveDeckTargetPath("00 Inbox", "./"), undefined);

	assert.equal(slugifyVerdict("Move to Projects!"), "move-to-projects");
	assert.equal(slugifyVerdict("   ", "right"), "right");

	assert.equal(normalizeSinkHeading("Saved items"), "## Saved items");
	assert.equal(normalizeSinkHeading("### Starred"), "### Starred");
	assert.equal(normalizeSinkHeading("   "), "## Saved items");

	// Explicit vault-relative paths and cleared exclude filters survive serialization & re-parsing
	const deck = createDeckFromPreset("inbox", "Inbox", "Inbox");
	deck.excludePattern = "";
	deck.directions.right.targetFolder = "Inbox/Keep";
	deck.directions.right.targetFolderSpec = "Inbox/Keep";
	const md = generateDeckFileMarkdown(deck);
	assert.ok(md.includes('exclude_pattern: ""'));
	assert.ok(md.includes('target_folder: "Inbox/Keep"'));
	assert.ok(!md.includes('target_folder: "./Keep"'));

	const reparsed = parseDeckConfigFromFrontmatter(
		{
			"swipe-triage": true,
			name: "Inbox",
			mode: "notes",
			exclude_pattern: "",
			directions: {
				right: {
					label: "Keep",
					verdict: "keep",
					color: "green",
					action: "move",
					target_folder: "Inbox/Keep",
				},
			},
		},
		"Inbox",
		"Inbox/_deck.md"
	);
	assert.equal(reparsed?.excludePattern, "");
	assert.equal(reparsed?.directions.right.targetFolder, "Inbox/Keep");
	assert.equal(reparsed?.directions.right.targetFolderSpec, "Inbox/Keep");
});
