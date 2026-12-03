import { App, TFile, TFolder, normalizePath, parseYaml } from "obsidian";
import {
	DECK_CONFIG_FILENAME,
	applyDeckConfigToFrontmatter,
	deckConfigSemanticSignature,
	generateDeckFileMarkdown,
	generateSampleFiles,
	isDeckDisabled,
	normalizeSinkHeading,
	parseDeckConfigFromFrontmatter,
	deckFileId,
} from "./deckConfig";
import {
	appendSinkEntry,
	detectLineEnding,
	findBodyStartLine,
	joinLinesPreservingEol,
	splitLinesPreservingEol,
	formatLocalDate,
	formatSinkEntry,
	matchesDeckFileFilters,
	parseDigestFile,
	parseNoteCard,
	removeSinkEntry,
	updateCardVerdictInContent,
	validateDeckPatterns,
} from "./parser";
import { createDeckFromPreset } from "./presets";
import {
	DeckAlreadyExistsError,
	StaleDeckError,
	type DeckConfig,
	type DigestStatusPatch,
	type DirectionConfig,
	type PresetId,
	type SwipeDirection,
	type SwipeTriageSettings,
	type SwipeUndoEntry,
	type TriageCard,
	type UndoEntry,
} from "./types";

export interface DeckScanResult {
	pendingCards: TriageCard[];
	zeroCardFiles: TFile[];
	totalCardCount: number;
	folderExists: boolean;
	patternErrors: string[];
}

export interface VaultFolderSummary {
	path: string;
	name: string;
	noteCount: number;
	hasDeckFile: boolean;
}

export interface SaveDeckOptions {
	overwriteDeckFile?: boolean;
	/** When updating an existing `_deck.md`, patch only plugin-owned frontmatter keys and preserve user Markdown/properties. */
	patchExistingFile?: boolean;
	expectedDeckFile?: TFile;
	includeSamples?: boolean;
	createTargets?: boolean;
	/** Optional callback for non-fatal warnings (e.g., an optional sample card could not be written). */
	onWarning?: (message: string) => void;
}

type DeckFileState = DeckConfig | "disabled" | null;

function isDeckConfigNotePath(path: string): boolean {
	const leaf = path.split("/").pop() || "";
	return leaf.toLowerCase() === DECK_CONFIG_FILENAME.toLowerCase();
}

/** Vault path of a sink note, with the `.md` extension Obsidian needs to list the file. */
function sinkNotePath(target: string): string {
	const path = normalizePath(target.trim());
	return /\.md$/i.test(path) ? path : `${path}.md`;
}

/**
 * Verdict written for a swipe. Verdict-only actions fall back to the trimmed label,
 * because a blank verdict would leave the card pending forever.
 */
function noteVerdictValue(cfg: DirectionConfig): string {
	const verdict = cfg.verdict.trim();
	if (verdict || cfg.action === "move") return verdict;
	return cfg.label.trim().toLowerCase();
}

/** Finds an existing frontmatter key matching `target` case-insensitively. */
function findFrontmatterKey(
	fm: Record<string, unknown>,
	target: string
): string | undefined {
	if (Object.prototype.hasOwnProperty.call(fm, target)) return target;
	const lower = target.toLowerCase();
	return Object.keys(fm).find((k) => k.toLowerCase() === lower);
}

function readFrontmatter(content: string): Record<string, unknown> | undefined {
	const lines = splitLinesPreservingEol(content);
	const end = findBodyStartLine(lines);
	if (!end) return undefined;
	try {
		const value: unknown = parseYaml(joinLinesPreservingEol(lines.slice(1, end - 1)));
		return value && typeof value === "object" && !Array.isArray(value)
			? value as Record<string, unknown>
			: undefined;
	} catch {
		return undefined;
	}
}

/** Updates the status property without serializing the rest of the YAML. */
function markDigestReviewed(content: string, status: string): {
	content: string;
	patch?: DigestStatusPatch;
} {
	const lines = splitLinesPreservingEol(content);
	const end = findBodyStartLine(lines);
	const eol = detectLineEnding(content);
	const yamlValue = /^[a-z][\w-]*$/i.test(status) && parseYaml(status) === status
		? status
		: JSON.stringify(status);
	if (!end) {
		const before = content.startsWith("\uFEFF") ? "\uFEFF" : "";
		const after = `${before}---${eol}status: ${yamlValue}${eol}---${eol}`;
		return { content: after + content.slice(before.length), patch: { kind: "frontmatter", before, after } };
	}

	const originalFrontmatter = joinLinesPreservingEol(lines.slice(0, end));
	const fm = readFrontmatter(originalFrontmatter);
	const key = fm && findFrontmatterKey(fm, "status");
	let patch: DigestStatusPatch;
	if (fm && key) {
		const current = fm[key];
		if (typeof current !== "string" || !/^(new|active)$/i.test(current)) return { content };
		const scalar = /^(?<prefix>(["']?)(?<key>status)\2[ \t]*:[ \t]+)(?:"(?:new|active)"|'(?:new|active)'|new|active)(?<tail>[ \t]*(?:#.*)?)$/i;
		const index = lines.slice(1, end - 1).findIndex(
			(line) => scalar.exec(line.text)?.groups?.key === key
		);
		if (index === -1) return { content };
		const line = lines[index + 1];
		const groups = scalar.exec(line.text)!.groups!;
		const before = line.text + line.eol;
		line.text = `${groups.prefix}${yamlValue}${groups.tail}`;
		patch = { kind: "line", before, after: line.text + line.eol };
	} else {
		const line = { text: `status: ${yamlValue}`, eol };
		lines.splice(end - 1, 0, line);
		patch = { kind: "line", before: "", after: line.text + line.eol };
	}

	// A line edit is safe only if the edited YAML still resolves to the intended status.
	const updatedFrontmatter = joinLinesPreservingEol(lines.slice(0, findBodyStartLine(lines)));
	const next = readFrontmatter(updatedFrontmatter);
	if (next?.[key ?? "status"] !== status) return { content };
	return { content: updatedFrontmatter + content.slice(originalFrontmatter.length), patch };
}

function restoreReviewedStatus(content: string, patch?: DigestStatusPatch): string {
	if (!patch) return content;
	if (patch.kind === "frontmatter" && content.startsWith(patch.after)) {
		return patch.before + content.slice(patch.after.length);
	}
	const lines = splitLinesPreservingEol(content);
	const end = findBodyStartLine(lines);
	if (patch.kind === "line" && end) {
		const indexes = lines.slice(1, end - 1).flatMap(
			(line, index) => line.text + line.eol === patch.after ? [index + 1] : []
		);
		if (indexes.length === 1) {
			const [index] = indexes;
			lines.splice(index, 1, ...splitLinesPreservingEol(patch.before));
			return joinLinesPreservingEol(lines);
		}
	}
	throw new StaleDeckError("card-ambiguous", "The digest status changed externally.");
}

export class SwipeTriageVaultService {
	private app: App;
	private cardFiles = new WeakMap<TriageCard, TFile>();
	private undoFiles = new WeakMap<SwipeUndoEntry, TFile>();
	private freshDeckFiles = new WeakMap<
		TFile,
		{
			state: NonNullable<DeckFileState>;
			path: string;
			signature: string;
			writtenMtime: number;
		}
	>();
	private writeQueue: Promise<unknown> = Promise.resolve();

	constructor(app: App) {
		this.app = app;
	}

	private readDeckFromFile(file: TFile, folderPath: string): DeckFileState {
		const fm = this.app.metadataCache.getFileCache(file)?.frontmatter;
		const parsed = isDeckDisabled(fm)
			? "disabled"
			: parseDeckConfigFromFrontmatter(fm, folderPath, file.path);
		const fresh = this.freshDeckFiles.get(file);
		if (fresh) {
			if (
				fresh.path !== file.path ||
				file.stat.mtime !== fresh.writtenMtime
			) {
				this.freshDeckFiles.delete(file);
				return parsed;
			}
			const signature = parsed && (
				parsed === "disabled" ? parsed : deckConfigSemanticSignature(parsed)
			);
			if (signature === fresh.signature) {
				this.freshDeckFiles.delete(file);
				return parsed;
			}
			return fresh.state;
		}
		return parsed;
	}

	/**
	 * Returns all folders in the vault (excluding vault root) sorted by path,
	 * along with how many direct Markdown notes each contains.
	 */
	listVaultFolders(): VaultFolderSummary[] {
		const folders: VaultFolderSummary[] = [];
		const visit = (folder: TFolder) => {
			if (!folder.isRoot()) {
				folders.push(this.summarizeFolder(folder));
			}
			for (const child of folder.children) {
				if (child instanceof TFolder) {
					visit(child);
				}
			}
		};
		visit(this.app.vault.getRoot());
		folders.sort((a, b) => a.path.localeCompare(b.path));
		return folders;
	}

	/**
	 * Summarizes an existing vault folder by path, or returns null if it does not exist yet.
	 */
	getFolderSummary(folderPath: string): VaultFolderSummary | null {
		const cleaned = folderPath.trim().replace(/^\/+|\/+$/g, "");
		if (cleaned.split(/[\\/]/).includes("..")) return null;
		const abstract = cleaned
			? this.app.vault.getAbstractFileByPath(normalizePath(cleaned))
			: this.app.vault.getRoot();
		if (!(abstract instanceof TFolder)) return null;
		return this.summarizeFolder(abstract);
	}

	private summarizeFolder(folder: TFolder): VaultFolderSummary {
		let noteCount = 0;
		let hasDeckFile = false;
		for (const child of folder.children) {
			if (child instanceof TFile && child.extension === "md") {
				if (child.name === DECK_CONFIG_FILENAME) {
					hasDeckFile = true;
				} else {
					noteCount++;
				}
			}
		}
		const path = folder.isRoot() ? "" : normalizePath(folder.path);
		return {
			path,
			name: folder.isRoot() ? "Vault root (/)" : folder.name,
			noteCount,
			hasDeckFile,
		};
	}

	/**
	 * Returns all Markdown note paths in the vault (excluding `_deck.md`), sorted alphabetically.
	 */
	listVaultNotes(): string[] {
		return this.app.vault
			.getMarkdownFiles()
			.filter((file) => file.name !== DECK_CONFIG_FILENAME)
			.map((file) => file.path)
			.sort((a, b) => a.localeCompare(b));
	}

	/**
	 * Returns all available decks, merging configured decks from settings with
	 * any auto-discovered `_deck.md` files in the vault.
	 * An explicitly disabled `_deck.md` also suppresses any saved registration for its folder.
	 */
	getAllDecks(settings: SwipeTriageSettings): DeckConfig[] {
		const discoveredByFolder = new Map<string, NonNullable<DeckFileState>>();

		if (settings.autoDiscoverDeckFiles) {
			for (const file of this.app.vault.getMarkdownFiles()) {
				if (file.name !== DECK_CONFIG_FILENAME) continue;
				const folderPath = file.parent?.isRoot() ? "" : file.parent?.path ?? "";
				const parsed = this.readDeckFromFile(file, folderPath);
				if (parsed) discoveredByFolder.set(normalizePath(folderPath), parsed);
			}
		}

		const result: DeckConfig[] = [];
		const seenFolders = new Set<string>();

		for (const deck of settings.decks) {
			const normFolder = normalizePath(deck.folderPath.trim());
			const discovered = discoveredByFolder.get(normFolder);
			const fileState = discovered ?? this.getDeckFileState(normFolder);
			if (fileState === "disabled") continue;
			const useFile = fileState && (discovered || deck.source === "deck-file");
			result.push(useFile ? { ...fileState, id: deck.id } : { ...deck, source: "settings" });
			seenFolders.add(normFolder);
		}

		for (const [normFolder, deck] of discoveredByFolder.entries()) {
			if (deck !== "disabled" && !seenFolders.has(normFolder)) {
				result.push(deck);
			}
		}

		return result;
	}

	/**
	 * Returns the existing `_deck.md` TFile for a folder path, or null if none exists.
	 */
	getExistingDeckFile(folderPath: string): TFile | null {
		const cleaned = folderPath.trim().replace(/^\/+|\/+$/g, "");
		if (cleaned.split(/[\\/]/).includes("..")) return null;
		const deckPath = cleaned
			? normalizePath(`${cleaned}/${DECK_CONFIG_FILENAME}`)
			: DECK_CONFIG_FILENAME;
		const existing = this.app.vault.getAbstractFileByPath(deckPath);
		return existing instanceof TFile ? existing : null;
	}

	/**
	 * Reads and parses an existing `_deck.md` inside `folderPath` if valid.
	 */
	getExistingDeckConfig(folderPath: string): DeckConfig | null {
		const state = this.getDeckFileState(folderPath);
		return state === "disabled" ? null : state;
	}

	private getDeckFileState(folderPath: string): DeckFileState {
		const deckFile = this.getExistingDeckFile(folderPath);
		if (!deckFile) return null;
		const cleaned = folderPath.trim().replace(/^\/+|\/+$/g, "");
		return this.readDeckFromFile(deckFile, cleaned);
	}

	/** Disables an existing deck file while retaining its configuration and note body. */
	disableDeckFile(deck: DeckConfig): Promise<boolean> {
		const file = this.getExistingDeckFile(deck.folderPath);
		if (!file) return Promise.resolve(false);
		const path = file.path;

		return this.enqueueWrite(async () => {
			const assertSameFile = () => {
				if (file.path !== path || this.app.vault.getAbstractFileByPath(path) !== file) {
					throw new Error("_deck.md moved or was replaced. Reopen the deck list and try again.");
				}
			};
			assertSameFile();
			const fm = readFrontmatter(await this.app.vault.read(file));
			assertSameFile();
			if (!isDeckDisabled(fm)) {
				if (!parseDeckConfigFromFrontmatter(fm, deck.folderPath, path)) return false;
				await this.app.fileManager.processFrontMatter(file, (properties: Record<string, unknown>) => {
					assertSameFile();
					if (!isDeckDisabled(properties) &&
						!parseDeckConfigFromFrontmatter(properties, deck.folderPath, path)) {
						throw new Error("_deck.md changed. Reopen the deck list and try again.");
					}
					properties["swipe-triage"] = false;
					// Older discovery code treated this property as a separate opt-in.
					for (const key of Object.keys(properties)) {
						if (key.toLowerCase() === "type" && properties[key] === "swipe-triage-deck") {
							delete properties[key];
						}
					}
				});
			}
			this.freshDeckFiles.set(file, {
				state: "disabled",
				path,
				signature: "disabled",
				writtenMtime: file.stat.mtime,
			});
			return true;
		});
	}

	private getExcludedSinkPaths(deck: DeckConfig): Set<string> {
		const paths = new Set<string>();
		const dirs: SwipeDirection[] = ["left", "down", "right", "up"];
		for (const d of dirs) {
			const target = deck.directions[d].targetNote?.trim();
			if (deck.directions[d].action === "append-note" && target) {
				paths.add(sinkNotePath(target).toLowerCase());
			}
		}
		return paths;
	}

	/**
	 * Returns unique sink note paths configured on `append-note` directions
	 * that currently exist in the vault.
	 */
	getExistingSinkNotePaths(deck: DeckConfig): string[] {
		const seen = new Set<string>();
		const result: string[] = [];
		const dirs: SwipeDirection[] = ["right", "up", "down", "left"];
		for (const d of dirs) {
			const cfg = deck.directions[d];
			if (cfg.action !== "append-note" || !cfg.targetNote?.trim()) continue;
			const path = sinkNotePath(cfg.targetNote);
			const key = path.toLowerCase();
			if (seen.has(key)) continue;
			seen.add(key);
			const existing = this.app.vault.getAbstractFileByPath(path);
			if (existing instanceof TFile) {
				result.push(existing.path);
			}
		}
		return result;
	}

	/**
	 * Scans a deck's folder and returns all pending cards, 0-card digest files,
	 * and any pattern validation errors.
	 */
	async scanDeck(deck: DeckConfig): Promise<DeckScanResult> {
		const patternErrors = validateDeckPatterns(deck);
		const cleanedFolder = deck.folderPath.trim().replace(/^\/+|\/+$/g, "");
		const abstract = cleanedFolder
			? this.app.vault.getAbstractFileByPath(normalizePath(cleanedFolder))
			: this.app.vault.getRoot();

		if (!(abstract instanceof TFolder)) {
			return {
				pendingCards: [],
				zeroCardFiles: [],
				totalCardCount: 0,
				folderExists: false,
				patternErrors,
			};
		}

		const sinkPaths = this.getExcludedSinkPaths(deck);
		const candidateFiles: TFile[] = [];

		for (const child of abstract.children) {
			if (!(child instanceof TFile) || child.extension !== "md") continue;
			if (child.name === DECK_CONFIG_FILENAME) continue;
			if (sinkPaths.has(child.path.toLowerCase())) continue;
			if (!matchesDeckFileFilters(child.name, deck)) continue;
			candidateFiles.push(child);
		}

		candidateFiles.sort((a, b) => b.name.localeCompare(a.name));

		const pendingCards: TriageCard[] = [];
		const zeroCardFiles: TFile[] = [];
		let totalCardCount = 0;

		if (deck.mode === "cards") {
			for (const file of candidateFiles) {
				const content = await this.app.vault.cachedRead(file);
				const fallbackDate = formatLocalDate(file.stat.ctime);
				const parsed = parseDigestFile(
					content,
					file.path,
					file.name,
					deck,
					fallbackDate
				);
				totalCardCount += parsed.totalCount;
				if (parsed.isZeroCard) {
					zeroCardFiles.push(file);
				} else {
					for (const card of parsed.pendingCards) this.cardFiles.set(card, file);
					pendingCards.push(...parsed.pendingCards);
				}
			}
		} else {
			for (const file of candidateFiles) {
				totalCardCount++;
				const content = await this.app.vault.cachedRead(file);
				const card = parseNoteCard(
					content,
					readFrontmatter(content),
					file.path,
					file.name,
					file.basename,
					file.stat.ctime,
					deck
				);
				if (card) {
					this.cardFiles.set(card, file);
					pendingCards.push(card);
				}
			}
		}

		return {
			pendingCards,
			zeroCardFiles,
			totalCardCount,
			folderExists: true,
			patternErrors,
		};
	}

	/** Serialize writes from any open triage pane in this vault. */
	private enqueueWrite<T>(write: () => Promise<T>): Promise<T> {
		const result = this.writeQueue.then(write);
		this.writeQueue = result.catch(() => {});
		return result;
	}

	/** Applies a swipe, rolling back the source verdict if the destination step fails. */
	applySwipe(deck: DeckConfig, card: TriageCard, direction: SwipeDirection): Promise<SwipeUndoEntry> {
		return this.enqueueWrite(() => this.applySwipeToFile(deck, card, direction));
	}

	private async applySwipeToFile(
		deck: DeckConfig,
		card: TriageCard,
		direction: SwipeDirection
	): Promise<SwipeUndoEntry> {
		const abstract = this.app.vault.getAbstractFileByPath(card.filePath);
		const scannedFile = this.cardFiles.get(card);
		if (!(abstract instanceof TFile) || (scannedFile && abstract !== scannedFile)) {
			throw new StaleDeckError(
				"missing-file",
				`Source note no longer exists at "${card.filePath}".`
			);
		}

		const entry = deck.mode === "cards"
			? await this.applyDigestCardSwipe(deck, card, abstract, direction)
			: await this.applyNoteCardSwipe(deck, card, abstract, direction);
		this.undoFiles.set(entry, abstract);
		return entry;
	}

	private async applyDigestCardSwipe(
		deck: DeckConfig,
		card: TriageCard,
		file: TFile,
		direction: SwipeDirection
	): Promise<SwipeUndoEntry> {
		const dirConfig = deck.directions[direction];
		if (dirConfig.action === "move" || dirConfig.action === "trash") {
			throw new Error("Move and trash actions require a one-note-per-card deck.");
		}
		const sink = this.getSwipeSink(file, dirConfig);
		const verdictValue = noteVerdictValue(dirConfig);
		this.validateSwipeVerdict(deck, verdictValue);

		let previousVerdict = card.verdict;
		let previousVerdictLine: string | undefined;
		let statusPatch: DigestStatusPatch | undefined;

		await this.app.vault.process(file, (content) => {
			const result = updateCardVerdictInContent(content, card, verdictValue, deck);
			if (result.previousVerdict && result.previousVerdict.toLowerCase() !== deck.pendingValue.trim().toLowerCase()) {
				throw new StaleDeckError("card-ambiguous", "The card verdict changed externally.");
			}
			previousVerdict = result.previousVerdict;
			previousVerdictLine = result.previousLineText;
			if (result.remainingPendingCount === 0 && deck.reviewedStatus.trim()) {
				const reviewed = markDigestReviewed(result.updatedContent, deck.reviewedStatus.trim());
				statusPatch = reviewed.patch;
				return reviewed.content;
			}
			return result.updatedContent;
		});

		try {
			let appendedSinkNotePath: string | null = null;
			let appendedSinkHeading: string | null = null;
			let appendedSinkLine: string | null = null;
			let createdSinkSection = false;

			if (sink) {
				const { path: sinkPath, heading } = sink;
				const entryLine = formatSinkEntry(card);
				const res = await this.appendToSinkNote(sinkPath, heading, entryLine);
				if (!res.alreadyPresent) {
					appendedSinkNotePath = sinkPath;
					appendedSinkHeading = heading;
					appendedSinkLine = entryLine;
					createdSinkSection = res.createdSection;
				}
			}

			return {
				kind: "swipe",
				deck,
				direction,
				directionConfig: dirConfig,
				card: { ...card, verdict: previousVerdict },
				previousVerdict,
				hadPreviousVerdictProp: true,
				previousVerdictLine,
				movedToPath: null,
				appendedSinkNotePath,
				appendedSinkHeading,
				appendedSinkLine,
				createdSinkSection,
				statusPatch,
				writtenVerdict: verdictValue,
				trashed: false,
			};
		} catch (err) {

			try {
				await this.app.vault.process(file, (content) => {
					const res = updateCardVerdictInContent(
						content,
						card,
						previousVerdict,
						deck,
						{ restoreLineText: previousVerdictLine, expectedVerdict: verdictValue }
					);
					return restoreReviewedStatus(res.updatedContent, statusPatch);
				});
			} catch {
				// Best-effort rollback
			}
			throw err;
		}
	}

	private async applyNoteCardSwipe(
		deck: DeckConfig,
		card: TriageCard,
		file: TFile,
		direction: SwipeDirection
	): Promise<SwipeUndoEntry> {
		const dirConfig = deck.directions[direction];
		const verdictField = deck.verdictField.trim() || "verdict";

		const sink = this.getSwipeSink(file, dirConfig);
		let destFolder: string | undefined;
		const verdictValue = noteVerdictValue(dirConfig);
		if (dirConfig.action === "move") {
			const targetFolder = dirConfig.targetFolder?.trim();
			if (!targetFolder || targetFolder.split(/[\\/]/).includes("..")) {
				throw new Error(`Direction "${dirConfig.label}" uses move without a valid destination folder.`);
			}
			destFolder = normalizePath(targetFolder);
			const currentFolder = file.parent?.isRoot()
				? "/"
				: normalizePath(file.parent?.path ?? "");
			if (destFolder === currentFolder && !verdictValue) {
				throw new Error("This move leaves the note in its current folder without a verdict.");
			}
		}
		if (verdictValue || dirConfig.action !== "move") {
			this.validateSwipeVerdict(deck, verdictValue);
		}
		const assertPending = (fm: Record<string, unknown>) => {
			const key = findFrontmatterKey(fm, verdictField);
			const value = key === undefined ? null : fm[key];
			const normalized = typeof value === "string"
				? value.trim().toLowerCase()
				: typeof value === "number" || typeof value === "boolean"
					? String(value)
					: null;
			if (value != null && normalized !== "" && normalized !== deck.pendingValue.trim().toLowerCase()) {
				throw new StaleDeckError("card-ambiguous", "The note verdict changed externally.");
			}
		};
		if (!verdictValue) {
			assertPending(readFrontmatter(await this.app.vault.read(file)) ?? {});
		}

		if (destFolder !== undefined) await this.ensureFolderExists(destFolder);

		let wroteVerdict = false;
		let hadPreviousVerdictProp = false;
		let previousVerdictProp: unknown;
		let actualVerdictKey = verdictField;

		if (verdictValue) {
			await this.app.fileManager.processFrontMatter(
				file,
				(fm: Record<string, unknown>) => {
					assertPending(fm);
					const existingKey = findFrontmatterKey(fm, verdictField);
					if (existingKey !== undefined) {
						actualVerdictKey = existingKey;
						hadPreviousVerdictProp = true;
						previousVerdictProp = fm[existingKey];
					}
					fm[actualVerdictKey] = verdictValue;
					wroteVerdict = true;
				}
			);
		}

		let appendedSinkNotePath: string | null = null;
		let appendedSinkHeading: string | null = null;
		let appendedSinkLine: string | null = null;
		let createdSinkSection = false;
		let movedToPath: string | null = null;

		try {
			if (sink) {
				const { path: sinkPath, heading } = sink;
				const entryLine = formatSinkEntry(card);
				const res = await this.appendToSinkNote(sinkPath, heading, entryLine);
				if (!res.alreadyPresent) {
					appendedSinkNotePath = sinkPath;
					appendedSinkHeading = heading;
					appendedSinkLine = entryLine;
					createdSinkSection = res.createdSection;
				}
			}

			if (destFolder !== undefined) {
				const currentFolder = file.parent?.isRoot()
					? "/"
					: normalizePath(file.parent?.path ?? "");
				// Already in the destination: don't rename it to "name-2.md" against itself
				if (currentFolder !== destFolder) {
					const destPath = this.resolveUniqueFilePath(destFolder, file.name);
					if (destPath !== file.path) {
						await this.app.fileManager.renameFile(file, destPath);
						movedToPath = destPath;
					}
				}
			}

			return {
				kind: "swipe",
				deck,
				direction,
				directionConfig: dirConfig,
				card,
				previousVerdictProp,
				hadPreviousVerdictProp,
				actualVerdictKey,
				writtenVerdict: verdictValue || undefined,
				movedToPath,
				appendedSinkNotePath,
				appendedSinkHeading,
				appendedSinkLine,
				createdSinkSection,
				trashed: false,
				pendingTrash: dirConfig.action === "trash",
			};
		} catch (err) {
			// Roll back sink append and frontmatter verdict so rescanning never loses the card
			if (appendedSinkNotePath && appendedSinkHeading && appendedSinkLine) {
				try {
					const sinkFile =
						this.app.vault.getAbstractFileByPath(appendedSinkNotePath);
					if (sinkFile instanceof TFile) {
						const h = appendedSinkHeading;
						const l = appendedSinkLine;
						const rmEmpty = createdSinkSection;
						await this.app.vault.process(sinkFile, (content) =>
							removeSinkEntry(content, h, l, rmEmpty)
						);
					}
				} catch {
					// Best-effort rollback
				}
			}
			if (wroteVerdict) {
				try {
					await this.app.fileManager.processFrontMatter(
						file,
						(fm: Record<string, unknown>) => {
							if (fm[actualVerdictKey] !== verdictValue) return;
							if (hadPreviousVerdictProp) {
								fm[actualVerdictKey] = previousVerdictProp;
							} else {
								delete fm[actualVerdictKey];
							}
						}
					);
				} catch {
					// Best-effort rollback
				}
			}
			throw err;
		}
	}

	/** Finalizes trash swipes whose original files still have the written verdict. */
	commitPendingTrash(entries: readonly UndoEntry[]): Promise<number> {
		return this.enqueueWrite(async () => {
			let count = 0;
			const failures: unknown[] = [];
			for (const entry of entries) {
				if (entry.kind !== "swipe" || !entry.pendingTrash) continue;
				const file = this.undoFiles.get(entry);
				if (!file || this.app.vault.getAbstractFileByPath(entry.card.filePath) !== file) {
					entry.pendingTrash = false;
					continue;
				}
				try {
					const fm = readFrontmatter(await this.app.vault.read(file));
					const key = fm && findFrontmatterKey(fm, entry.actualVerdictKey ?? entry.deck.verdictField.trim());
					if (fm && key && fm[key] === entry.writtenVerdict &&
						this.app.vault.getAbstractFileByPath(entry.card.filePath) === file) {
						await this.app.fileManager.trashFile(file);
						entry.trashed = true;
						count++;
					}
					entry.pendingTrash = false;
				} catch (err) {
					failures.push(err);
				}
			}
			if (failures.length > 0) throw failures[0];
			return count;
		});
	}

	/**
	 * Reverses a previous swipe (returns false if the file was trashed and cannot
	 * be restored programmatically).
	 */
	undoSwipe(entry: SwipeUndoEntry): Promise<boolean> {
		return this.enqueueWrite(() => this.undoSwipeOnFile(entry));
	}

	private async undoSwipeOnFile(entry: SwipeUndoEntry): Promise<boolean> {
		if (entry.trashed) {
			return false;
		}

		const currentPath = entry.movedToPath ?? entry.card.filePath;
		const abstract = this.app.vault.getAbstractFileByPath(currentPath);
		const expectedFile = this.undoFiles.get(entry);
		if (!(abstract instanceof TFile) || (expectedFile && abstract !== expectedFile)) {
			throw new StaleDeckError(
				"missing-file",
				`Note not found for undo at "${currentPath}".`
			);
		}

		if (entry.deck.mode === "cards" && entry.writtenVerdict !== undefined) {
			const prevVal = entry.previousVerdict ?? entry.deck.pendingValue;
			await this.app.vault.process(abstract, (content) => {
				const res = updateCardVerdictInContent(
					content,
					entry.card,
					prevVal,
					entry.deck,
					{ restoreLineText: entry.previousVerdictLine, expectedVerdict: entry.writtenVerdict }
				);
				return restoreReviewedStatus(res.updatedContent, entry.statusPatch);
			});
			entry.writtenVerdict = undefined;
		} else if (entry.deck.mode === "notes") {
			const verdictField = entry.actualVerdictKey ?? (entry.deck.verdictField.trim() || "verdict");
			const assertWrittenVerdict = (fm: Record<string, unknown>) => {
				const key = findFrontmatterKey(fm, verdictField);
				if (key === undefined || fm[key] !== entry.writtenVerdict) {
					throw new StaleDeckError("card-ambiguous", "The note verdict changed externally.");
				}
				return key;
			};
			if (entry.movedToPath && entry.writtenVerdict !== undefined) {
				assertWrittenVerdict(readFrontmatter(await this.app.vault.read(abstract)) ?? {});
			}
			if (entry.movedToPath && entry.movedToPath !== entry.card.filePath) {
				const parentSlash = entry.card.filePath.lastIndexOf("/");
				const parentDir =
					parentSlash > 0 ? entry.card.filePath.slice(0, parentSlash) : "";
				if (parentDir) {
					await this.ensureFolderExists(parentDir);
				}
				let restorePath = entry.card.filePath;
				if (this.app.vault.getAbstractFileByPath(restorePath)) {
					const fileName =
						parentSlash >= 0
							? entry.card.filePath.slice(parentSlash + 1)
							: entry.card.filePath;
					restorePath = this.resolveUniqueFilePath(parentDir, fileName);
				}
				await this.app.fileManager.renameFile(abstract, restorePath);
				entry.movedToPath = null;
				if (restorePath !== entry.card.filePath) {
					entry.card = {
						...entry.card,
						id: `note::${restorePath}`,
						filePath: restorePath,
						fileName: abstract.name,
						fileBasename: abstract.basename,
					};
				}
			}

			if (entry.writtenVerdict !== undefined) {
				await this.app.fileManager.processFrontMatter(
					abstract,
					(fm: Record<string, unknown>) => {
						const key = assertWrittenVerdict(fm);
						if (entry.hadPreviousVerdictProp) {
							fm[key] = entry.previousVerdictProp;
						} else {
							delete fm[key];
						}
					}
				);
				entry.writtenVerdict = undefined;
			}
		}

		if (
			entry.appendedSinkNotePath &&
			entry.appendedSinkHeading &&
			entry.appendedSinkLine
		) {
			const sinkFile = this.app.vault.getAbstractFileByPath(
				entry.appendedSinkNotePath
			);
			if (sinkFile instanceof TFile) {
				const heading = entry.appendedSinkHeading;
				const line = entry.appendedSinkLine;
				const removeEmpty = entry.createdSinkSection;
				await this.app.vault.process(sinkFile, (content) =>
					removeSinkEntry(content, heading, line, removeEmpty)
				);
			}
		}

		entry.pendingTrash = false;
		this.cardFiles.set(entry.card, abstract);
		return true;
	}

	/** Trashes digests that are still empty; files that gained cards since the scan are kept. */
	trashFiles(files: TFile[], deck: DeckConfig): Promise<number> {
		return this.enqueueWrite(async () => {
			let count = 0;
			for (const file of files) {
				if (this.app.vault.getAbstractFileByPath(file.path) !== file) continue;
				const content = await this.app.vault.read(file);
				if (!parseDigestFile(content, file.path, file.name, deck, "").isZeroCard) continue;
				await this.app.fileManager.trashFile(file);
				count++;
			}
			return count;
		});
	}

	async writeDeckFile(
		deck: DeckConfig,
		overwrite = true,
		patchExisting = false,
		expectedDeckFile?: TFile
	): Promise<TFile> {
		const rawFolder = deck.folderPath.trim().replace(/^\/+|\/+$/g, "");
		if (rawFolder.split(/[\\/]/).includes("..")) {
			throw new Error("The deck folder must be inside the vault.");
		}
		const folder = rawFolder ? normalizePath(rawFolder) : "";
		if (folder) {
			await this.ensureFolderExists(folder);
		}
		const deckPath = folder
			? normalizePath(`${folder}/${DECK_CONFIG_FILENAME}`)
			: DECK_CONFIG_FILENAME;
		const normalizedDeck: DeckConfig = { ...deck, folderPath: folder };
		const existing = this.app.vault.getAbstractFileByPath(deckPath);
		if (expectedDeckFile && existing !== expectedDeckFile) {
			throw new Error("_deck.md moved or was replaced. Reopen the deck editor to continue.");
		}
		if (existing && !(existing instanceof TFile)) {
			throw new Error(`A folder already exists at "${deckPath}".`);
		}
		let file: TFile;
		if (existing instanceof TFile) {
			if (!overwrite) throw new DeckAlreadyExistsError(existing.path);
			if (patchExisting) {
				await this.app.fileManager.processFrontMatter(
					existing,
					(fm: Record<string, unknown>) => {
						applyDeckConfigToFrontmatter(fm, normalizedDeck);
					}
				);
			} else {
				const content = generateDeckFileMarkdown(normalizedDeck);
				await this.app.vault.process(existing, () => content);
			}
			file = existing;
		} else {
			const content = generateDeckFileMarkdown(normalizedDeck);
			file = await this.app.vault.create(deckPath, content);
		}
		const savedDeck: DeckConfig = {
			...normalizedDeck,
			source: "deck-file",
			deckFilePath: file.path,
		};
		this.freshDeckFiles.set(file, {
			state: savedDeck,
			path: file.path,
			signature: deckConfigSemanticSignature(savedDeck),
			writtenMtime: file.stat.mtime,
		});
		return file;
	}

	private assertFolderPathAvailable(folderPath: string): void {
		const normalized = normalizePath(folderPath);
		if (!normalized || normalized === "/") return;
		const segments = normalized.split("/");
		let current = "";
		for (const seg of segments) {
			current = current ? `${current}/${seg}` : seg;
			const existing = this.app.vault.getAbstractFileByPath(current);
			if (existing && !(existing instanceof TFolder)) {
				throw new Error(`A file already exists at "${current}".`);
			}
		}
	}

	private assertSinkNotePathAvailable(sinkPath: string): void {
		if (!sinkPath || sinkPath === "/" || sinkPath.split(/[\\/]/).includes("..")) {
			throw new Error(`"${sinkPath}" is not a valid note path.`);
		}
		if (isDeckConfigNotePath(sinkPath)) {
			throw new Error(
				`"${DECK_CONFIG_FILENAME}" is reserved for deck configuration. Choose a different target note.`
			);
		}
		const existing = this.app.vault.getAbstractFileByPath(sinkPath);
		if (existing instanceof TFolder) {
			throw new Error(
				`A folder already exists at "${sinkPath}". Choose a different target note.`
			);
		}
		const lastSlash = sinkPath.lastIndexOf("/");
		if (lastSlash > 0) {
			this.assertFolderPathAvailable(sinkPath.slice(0, lastSlash));
		}
	}

	/**
	 * Saves a customized deck configuration to `_deck.md`, automatically creating
	 * the deck folder, any destination folders or sink notes, and optional sample cards.
	 * Validates all targets before mutating the vault, and refuses to overwrite an
	 * existing `_deck.md` unless `overwriteDeckFile` is true.
	 */
	saveDeckConfig(deck: DeckConfig, options: SaveDeckOptions = {}): Promise<DeckConfig> {
		return this.enqueueWrite(() => this.saveDeckConfigToVault(deck, options));
	}

	private async saveDeckConfigToVault(
		deck: DeckConfig,
		options: SaveDeckOptions
	): Promise<DeckConfig> {
		const {
			overwriteDeckFile = false,
			patchExistingFile = false,
			expectedDeckFile,
			includeSamples = false,
			createTargets = true,
			onWarning,
		} = options;

		const rawFolder = deck.folderPath.trim().replace(/^\/+|\/+$/g, "");
		if (rawFolder.split(/[\\/]/).includes("..")) {
			throw new Error("The deck folder must be inside the vault.");
		}
		const cleanedFolder = rawFolder ? normalizePath(rawFolder) : "";
		if (cleanedFolder) {
			this.assertFolderPathAvailable(cleanedFolder);
		}

		const deckPath = cleanedFolder
			? normalizePath(`${cleanedFolder}/${DECK_CONFIG_FILENAME}`)
			: DECK_CONFIG_FILENAME;
		const existingAtDeckPath = this.app.vault.getAbstractFileByPath(deckPath);
		if (expectedDeckFile && existingAtDeckPath !== expectedDeckFile) {
			throw new Error("_deck.md moved or was replaced. Reopen the deck editor to continue.");
		}
		if (existingAtDeckPath instanceof TFolder) {
			throw new Error(`A folder already exists at "${deckPath}".`);
		}
		if (existingAtDeckPath instanceof TFile && !overwriteDeckFile) {
			throw new DeckAlreadyExistsError(existingAtDeckPath.path);
		}

		const dirs: SwipeDirection[] = ["left", "down", "right", "up"];
		const normalizedDirections = { ...deck.directions };
		const deckFolderComparable = cleanedFolder || "/";
		const folderPaths = new Set([deckFolderComparable]);
		const notePaths = new Set([deckPath]);
		for (const d of dirs) {
			const cfg = deck.directions[d];
			const action =
				deck.mode === "cards" && (cfg.action === "move" || cfg.action === "trash")
					? "verdict"
					: cfg.action;
			const targetFolder =
				action === "move" && cfg.targetFolder?.trim()
					? normalizePath(cfg.targetFolder.trim())
					: undefined;
			const targetNote =
				action === "append-note" && cfg.targetNote?.trim()
					? sinkNotePath(cfg.targetNote)
					: undefined;
			const targetHeading =
				action === "append-note"
					? normalizeSinkHeading(cfg.targetHeading || "## Saved items")
					: undefined;

			if (action === "move") {
				if (!targetFolder || targetFolder.split(/[\\/]/).includes("..")) {
					throw new Error(
						`Swipe "${cfg.label || d}" uses "Move to folder" without a valid destination folder.`
					);
				}
				this.assertFolderPathAvailable(targetFolder);
				folderPaths.add(targetFolder);
				if (targetFolder === deckFolderComparable && !cfg.verdict.trim()) {
					throw new Error(
						`Swipe "${cfg.label || d}" moves notes to the same folder without a status verdict.`
					);
				}
			}
			if (action === "append-note") {
				if (!targetNote || targetNote.split(/[\\/]/).includes("..")) {
					throw new Error(
						`Swipe "${cfg.label || d}" uses "Save link to note" without a valid destination note.`
					);
				}
				this.assertSinkNotePathAvailable(targetNote);
				notePaths.add(targetNote);
				const parent = targetNote.slice(0, Math.max(0, targetNote.lastIndexOf("/")));
				if (parent) folderPaths.add(parent);
			}

			normalizedDirections[d] = {
				label: cfg.label.trim() || d,
				verdict: cfg.verdict.trim(),
				color: cfg.color,
				action,
				...(targetFolder ? { targetFolder } : {}),
				...(targetFolder && cfg.targetFolderSpec ? { targetFolderSpec: cfg.targetFolderSpec } : {}),
				...(targetNote ? { targetNote } : {}),
				...(targetNote && cfg.targetNoteSpec ? { targetNoteSpec: cfg.targetNoteSpec } : {}),
				...(targetHeading ? { targetHeading } : {}),
			};
		}

		for (const note of notePaths) {
			for (const folder of folderPaths) {
				if (folder === note || folder.startsWith(`${note}/`)) {
					throw new Error(`"${note}" is needed as both a note and a folder. Choose a different destination.`);
				}
			}
		}

		const normalizedDeck: DeckConfig = {
			...deck,
			id: deckFileId(cleanedFolder),
			name: deck.name.trim() || cleanedFolder.split("/").pop() || "Vault root",
			folderPath: cleanedFolder,
			directions: normalizedDirections,
		};

		const patternErrors = validateDeckPatterns(normalizedDeck);
		if (patternErrors.length > 0) {
			throw new Error(patternErrors[0]);
		}

		if (cleanedFolder) {
			await this.ensureFolderExists(cleanedFolder);
		}

		if (createTargets) {
			for (const d of dirs) {
				const cfg = normalizedDeck.directions[d];
				if (cfg.action === "move" && cfg.targetFolder) {
					await this.ensureFolderExists(normalizePath(cfg.targetFolder));
				}
				if (cfg.action === "append-note" && cfg.targetNote) {
					const sinkPath = sinkNotePath(cfg.targetNote);
					if (!this.app.vault.getAbstractFileByPath(sinkPath)) {
						await this.createSinkNote(
							sinkPath,
							cfg.targetHeading || "## Saved items"
						);
					}
				}
			}
		}

		const deckFile = await this.writeDeckFile(
			normalizedDeck,
			overwriteDeckFile,
			patchExistingFile,
			expectedDeckFile
		);
		const createdDeck: DeckConfig = {
			...normalizedDeck,
			source: "deck-file",
			deckFilePath: deckFile.path,
		};

		if (includeSamples) {
			const today = formatLocalDate();
			const samples = generateSampleFiles(createdDeck, today);
			let failedSamples = 0;
			for (const sample of samples) {
				const samplePath = cleanedFolder
					? normalizePath(`${cleanedFolder}/${sample.relativeName}`)
					: sample.relativeName;
				if (!this.app.vault.getAbstractFileByPath(samplePath)) {
					try {
						await this.app.vault.create(samplePath, sample.content);
					} catch (err) {
						failedSamples++;
						console.warn(`Swipe Triage: could not create sample card "${samplePath}"`, err);
					}
				}
			}
			if (failedSamples > 0) {
				onWarning?.(
					"Deck saved, but some sample cards could not be created."
				);
			}
		}

		return createdDeck;
	}

	/**
	 * Scaffolds a ready-to-use triage folder with `_deck.md`, outcome folders or
	 * sink notes, and sample cards. Refuses to overwrite an existing `_deck.md`
	 * unless `overwriteDeckFile` is explicitly true.
	 */
	async scaffoldTriageFolder(
		folderPath: string,
		preset: PresetId,
		customName?: string,
		includeSamples = true,
		overwriteDeckFile = false
	): Promise<DeckConfig> {
		if (folderPath.split(/[\\/]/).includes("..")) {
			throw new Error("The deck folder must be inside the vault.");
		}
		const rawFolder = folderPath.trim().replace(/^\/+|\/+$/g, "");
		const cleanedFolder = rawFolder ? normalizePath(rawFolder) : "";

		const deck = createDeckFromPreset(
			preset,
			cleanedFolder,
			customName,
			deckFileId(cleanedFolder)
		);

		return this.saveDeckConfig(deck, {
			overwriteDeckFile,
			includeSamples,
			createTargets: true,
		});
	}

	async openCardSourceNote(card: TriageCard): Promise<void> {
		const file = this.app.vault.getAbstractFileByPath(card.filePath);
		if (!(file instanceof TFile)) {
			throw new StaleDeckError(
				"missing-file",
				`Note not found: ${card.filePath}`
			);
		}
		const leaf = this.app.workspace.getLeaf("tab");
		await leaf.openFile(file, {
			eState: card.headingSubpath
				? { subpath: `#${card.headingSubpath}` }
				: undefined,
		});
	}

	async openFileByPath(path: string): Promise<void> {
		const file = this.app.vault.getAbstractFileByPath(normalizePath(path));
		if (!(file instanceof TFile)) {
			throw new Error(`File not found: ${path}`);
		}
		const leaf = this.app.workspace.getLeaf("tab");
		await leaf.openFile(file);
	}

	private getSwipeSink(file: TFile, cfg: DirectionConfig): { path: string; heading: string } | undefined {
		if (cfg.action !== "append-note") return;
		const target = cfg.targetNote?.trim();
		const heading = cfg.targetHeading?.trim() || "## Saved items";
		if (!target || target.split(/[\\/]/).includes("..") || normalizePath(target) === "/") {
			throw new Error(`Direction "${cfg.label}" uses append-note without a valid target note.`);
		}
		const path = sinkNotePath(target);
		if (
			isDeckConfigNotePath(path) ||
			path.toLowerCase() === file.path.toLowerCase() ||
			this.app.vault.getAbstractFileByPath(path) instanceof TFolder
		) {
			throw new Error(`Cannot append to "${path}". Choose a different Markdown note.`);
		}
		if (!/^#{1,6}[ \t]+[^\r\n]+$/.test(heading)) {
			throw new Error("The saved note section must be a Markdown heading on one line.");
		}
		return { path, heading };
	}

	private validateSwipeVerdict(deck: DeckConfig, verdict: string): void {
		if (!verdict || verdict.toLowerCase() === deck.pendingValue.trim().toLowerCase()) {
			throw new Error("The swipe verdict must differ from the pending value.");
		}
	}

	private buildSinkNoteContent(
		sinkPath: string,
		sectionHeading: string,
		initialEntry?: string
	): string {
		const today = formatLocalDate();
		const basename =
			sinkPath.split("/").pop()?.replace(/\.md$/i, "") || "Saved items";
		const lines = [
			"---",
			`title: ${JSON.stringify(basename)}`,
			`created: ${today}`,
			`updated: ${today}`,
			"tags: [swipe-triage]",
			"---",
			"",
			`# ${basename}`,
			"",
		];
		if (!initialEntry) {
			lines.push("Items promoted during Swipe Triage sessions land below.", "");
		}
		lines.push(sectionHeading, "");
		if (initialEntry) {
			lines.push(initialEntry, "");
		}
		return lines.join("\n");
	}

	private async createSinkNote(
		sinkPath: string,
		sectionHeading: string,
		initialEntry?: string
	): Promise<void> {
		const lastSlash = sinkPath.lastIndexOf("/");
		if (lastSlash > 0) {
			await this.ensureFolderExists(sinkPath.slice(0, lastSlash));
		}
		const content = this.buildSinkNoteContent(
			sinkPath,
			sectionHeading,
			initialEntry
		);
		await this.app.vault.create(sinkPath, content);
	}

	private async appendToSinkNote(
		sinkPath: string,
		sectionHeading: string,
		entryLine: string
	): Promise<{ createdSection: boolean; alreadyPresent: boolean }> {
		const existing = this.app.vault.getAbstractFileByPath(sinkPath);

		if (!(existing instanceof TFile)) {
			await this.createSinkNote(sinkPath, sectionHeading, entryLine);
			return { createdSection: true, alreadyPresent: false };
		}

		let createdSection = false;
		let alreadyPresent = false;
		await this.app.vault.process(existing, (content) => {
			const res = appendSinkEntry(content, sectionHeading, entryLine);
			createdSection = res.createdSection;
			alreadyPresent = res.alreadyPresent;
			return res.updatedContent;
		});
		return { createdSection, alreadyPresent };
	}

	private async ensureFolderExists(folderPath: string): Promise<void> {
		const normalized = normalizePath(folderPath);
		if (!normalized || normalized === "/") return;

		const segments = normalized.split("/");
		let current = "";
		for (const seg of segments) {
			current = current ? `${current}/${seg}` : seg;
			const existing = this.app.vault.getAbstractFileByPath(current);
			if (existing instanceof TFolder) continue;
			if (existing) throw new Error(`A file already exists at "${current}".`);
			try {
				await this.app.vault.createFolder(current);
			} catch (err) {
				if (!(this.app.vault.getAbstractFileByPath(current) instanceof TFolder)) throw err;
			}
		}
	}

	private resolveUniqueFilePath(destFolder: string, fileName: string): string {
		const join = (name: string) =>
			destFolder && destFolder !== "/"
				? normalizePath(`${destFolder}/${name}`)
				: normalizePath(name);
		const candidate = join(fileName);
		if (!this.app.vault.getAbstractFileByPath(candidate)) {
			return candidate;
		}
		const dotIdx = fileName.lastIndexOf(".");
		const base = dotIdx > 0 ? fileName.slice(0, dotIdx) : fileName;
		const ext = dotIdx > 0 ? fileName.slice(dotIdx) : "";
		let counter = 2;
		while (true) {
			const numbered = join(`${base}-${counter}${ext}`);
			if (!this.app.vault.getAbstractFileByPath(numbered)) {
				return numbered;
			}
			counter++;
		}
	}
}
