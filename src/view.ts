import {
	Component,
	ItemView,
	Keymap,
	MarkdownRenderer,
	Menu,
	Notice,
	Platform,
	Scope,
	TAbstractFile,
	TFile,
	WorkspaceLeaf,
	normalizePath,
	setIcon,
} from "obsidian";
import { DECK_CONFIG_FILENAME } from "./deckConfig";
import type SwipeTriagePlugin from "./main";
import {
	AiPromptModal,
	DeckSetupModal,
	describeAction,
	FolderSuggestModal,
	KeyboardShortcutsModal,
	TrashEmptyFilesModal,
} from "./modals";
import { sortCards, stripMarkdownForPreview } from "./parser";
import {
	StaleDeckError,
	type DeckConfig,
	type DirectionColor,
	type SessionStats,
	type SortMode,
	type SwipeDirection,
	type TriageCard,
	type UndoEntry,
} from "./types";

export const VIEW_TYPE_SWIPE_TRIAGE = "swipe-triage-view";

const DIRECTION_ARROW: Record<SwipeDirection, string> = {
	left: "←",
	down: "↓",
	up: "↑",
	right: "→",
};

const DIRECTION_KEY: Record<SwipeDirection, string> = {
	left: "A",
	down: "S",
	up: "W",
	right: "D",
};

const SORT_LABELS: Record<SortMode, string> = {
	newest: "Newest",
	oldest: "Oldest",
	score: "Top score",
};

interface UndoSlot {
	id: number;
	entry: UndoEntry;
}

class CardRenderComponent extends Component {
	disposed = false;

	override addChild<T extends Component>(child: T): T {
		if (!this.disposed) return super.addChild(child);
		child.unload();
		return child;
	}

	override onunload(): void {
		this.disposed = true;
	}
}

interface MountedCard {
	card: TriageCard;
	deck: DeckConfig;
	el: HTMLElement;
	component: CardRenderComponent;
	scrollCleanup: () => void;
}

function isEditableTarget(target: EventTarget | null): boolean {
	// Duck-typed on purpose: `instanceof HTMLElement` is false for elements in pop-out windows
	const el = target as Partial<HTMLElement> | null;
	const tag = el?.tagName;
	if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") {
		return true;
	}
	return Boolean(el?.isContentEditable);
}

function prefersReducedMotion(): boolean {
	return (
		typeof window !== "undefined" &&
		window.matchMedia("(prefers-reduced-motion: reduce)").matches
	);
}

export class SwipeTriageView extends ItemView {
	private plugin: SwipeTriagePlugin;
	private decks: DeckConfig[] = [];
	private activeDeck: DeckConfig | null = null;
	private folderExists = true;
	private patternErrors: string[] = [];
	private queue: TriageCard[] = [];
	private zeroCardFiles: TFile[] = [];
	private sortMode: SortMode = "newest";
	private undoStack: UndoSlot[] = [];
	private nextUndoSlotId = 1;
	private sessionStats: SessionStats = { left: 0, down: 0, right: 0, up: 0 };
	private isLoading = false;
	private isAnimating = false;
	private writeQueue: Promise<void> = Promise.resolve();
	private pointerCleanup: (() => void) | null = null;
	private refreshRequest = 0;
	private queueRevision = 0;
	private reloadPending = false;
	private closed = false;
	private autoRefreshTimer: number | null = null;
	private isPointerDragging = false;
	private lastPatternWarningKey = "";

	// Persistent shell references (never nuked on every swipe)
	private shellEl: HTMLElement | null = null;
	private deckSelectEl: HTMLSelectElement | null = null;
	private deckSelectSignature = "";
	private progressPillEl: HTMLElement | null = null;
	private sessionPillEl: HTMLElement | null = null;
	private sortGroupEl: HTMLElement | null = null;
	private sortGroupSignature = "";
	private editDeckBtnEl: HTMLButtonElement | null = null;
	private progressTrackEl: HTMLElement | null = null;
	private progressFillEl: HTMLElement | null = null;
	private patternBannerEl: HTMLElement | null = null;
	private patternBannerSignature = "";
	private stageEl: HTMLElement | null = null;
	private stackEl: HTMLElement | null = null;
	private actionBarEl: HTMLElement | null = null;
	private actionBarSignature = "";
	private undoBtnEl: HTMLButtonElement | null = null;
	private skipBtnEl: HTMLButtonElement | null = null;
	private announcerEl: HTMLElement | null = null;

	// Mounted 3-card physical stack slots
	private activeSlot: MountedCard | null = null;
	private nextSlot: MountedCard | null = null;
	private backSlot: MountedCard | null = null;

	constructor(leaf: WorkspaceLeaf, plugin: SwipeTriagePlugin) {
		super(leaf);
		this.plugin = plugin;
	}

	getViewType(): string {
		return VIEW_TYPE_SWIPE_TRIAGE;
	}

	getDisplayText(): string {
		return "Swipe Triage";
	}

	getIcon(): string {
		return "layers";
	}

	async onOpen(): Promise<void> {
		this.closed = false;
		this.ensureShell();
		this.registerKeyboardShortcuts();
		this.registerVaultWatchers();
		await this.reloadDeck();
	}

	async onClose(): Promise<void> {
		this.closed = true;
		this.refreshRequest++;
		if (this.autoRefreshTimer !== null) {
			window.clearTimeout(this.autoRefreshTimer);
			this.autoRefreshTimer = null;
		}
		this.cleanupPointerHandlers();
		this.unmountAllCards();
		await this.writeQueue;
		await this.commitPendingTrash(this.undoStack);
	}

	private async commitPendingTrash(slots: UndoSlot[]): Promise<void> {
		const entries = slots.map((slot) => slot.entry);
		if (!entries.some((entry) => entry.kind === "swipe" && entry.pendingTrash)) return;
		try {
			await this.plugin.vaultService.commitPendingTrash(entries);
		} catch (err) {
			console.error("Swipe Triage: failed to trash notes", err);
			new Notice("Could not move some notes to trash. Check console for details.");
		}
	}

	private registerVaultWatchers(): void {
		const isRelevantPath = (filePath: string): boolean => {
			if (
				this.plugin.settings.autoDiscoverDeckFiles &&
				(filePath === DECK_CONFIG_FILENAME ||
					filePath.endsWith(`/${DECK_CONFIG_FILENAME}`))
			) {
				return true;
			}
			if (!this.activeDeck) return false;
			const folder = normalizePath(this.activeDeck.folderPath.trim());
			if (!folder || folder === "/") {
				return !filePath.includes("/");
			}
			return filePath === folder || filePath.startsWith(`${folder}/`) || folder.startsWith(`${filePath}/`);
		};

		const scheduleRefresh = (file: TAbstractFile, oldPath?: string) => {
			if (!isRelevantPath(file.path) && !(oldPath && isRelevantPath(oldPath))) {
				return;
			}
			this.queueAutoRefresh();
		};

		this.registerEvent(this.app.vault.on("create", (f) => scheduleRefresh(f)));
		this.registerEvent(this.app.vault.on("modify", (f) => scheduleRefresh(f)));
		this.registerEvent(this.app.vault.on("delete", (f) => scheduleRefresh(f)));
		this.registerEvent(
			this.app.vault.on("rename", (f, oldPath) => scheduleRefresh(f, oldPath))
		);
		this.registerEvent(
			this.app.metadataCache.on("changed", (f) => scheduleRefresh(f))
		);
	}

	/** Debounced background rescan; `reloadDeck` re-queues it while a swipe is landing. */
	private queueAutoRefresh(): void {
		if (this.closed) return;
		if (this.autoRefreshTimer !== null) {
			window.clearTimeout(this.autoRefreshTimer);
		}
		this.autoRefreshTimer = window.setTimeout(() => {
			this.autoRefreshTimer = null;
			void this.reloadDeck(!this.reloadPending);
		}, 500);
	}

	private isMidSwipe(): boolean {
		return this.isAnimating || this.isPointerDragging;
	}

	/** Everything the deck view draws from, with the queue in canonical order. */
	private renderSignature(queue: TriageCard[]): string {
		return JSON.stringify([
			this.decks,
			this.activeDeck?.id,
			this.folderExists,
			this.patternErrors,
			this.zeroCardFiles.map((f) => f.path),
			sortCards(queue, this.sortMode),
		]);
	}

	getActiveDeck(): DeckConfig | null {
		return this.activeDeck;
	}

	private announce(message: string): void {
		if (!this.announcerEl) return;
		// Clear then set on next frame so identical consecutive messages are still spoken
		this.announcerEl.setText("");
		window.requestAnimationFrame(() => {
			this.announcerEl?.setText(message);
		});
	}

	private registerKeyboardShortcuts(): void {
		if (!this.scope) {
			this.scope = new Scope(this.app.scope);
		}

		const handler = this.scope.register(null, null, (evt) => {
			if (
				evt.defaultPrevented ||
				evt.isComposing ||
				isEditableTarget(evt.target)
			) {
				return;
			}

			const key = evt.key;
			const lower = key.length === 1 ? key.toLowerCase() : key;

			if (evt.ctrlKey || evt.metaKey || evt.altKey) {
				const mod = Platform.isMacOS ? evt.metaKey && !evt.ctrlKey : evt.ctrlKey && !evt.metaKey;
				if (!mod || evt.altKey || evt.shiftKey || lower !== "z") return;
				if (!evt.repeat && this.undoStack.length > 0) void this.undoLastAction();
				return this.undoStack.length > 0 ? false : undefined;
			}
			if (key === " " || evt.code === "Space") {
				const target = evt.target as Element | null;
				if (target?.closest?.("button, summary, a[href], [role=button]")) return;
				if (!evt.repeat) this.skipCurrentCard();
				return false;
			}
			if (evt.repeat || (evt.shiftKey && key !== "?")) return;

			if (key === "ArrowLeft" || lower === "a") {
				void this.triggerSwipe("left");
				return false;
			}
			if (key === "ArrowDown" || lower === "s") {
				void this.triggerSwipe("down");
				return false;
			}
			if (key === "ArrowRight" || lower === "d") {
				void this.triggerSwipe("right");
				return false;
			}
			if (key === "ArrowUp" || lower === "w") {
				void this.triggerSwipe("up");
				return false;
			}
			if (lower === "z") {
				void this.undoLastAction();
				return false;
			}
			if (lower === "o") {
				void this.openCurrentSourceNote();
				return false;
			}
			if (lower === "v") {
				this.openCurrentExternalLink();
				return false;
			}
			if (lower === "e") {
				this.toggleActiveCardSteps();
				return false;
			}
			if (lower === "r") {
				void this.reloadDeck();
				return false;
			}
			if (key === "?") {
				this.plugin.openModal(new KeyboardShortcutsModal(this.app, this.activeDeck));
				return false;
			}
		});
		const scope = this.scope;
		this.register(() => scope.unregister(handler));
	}

	async selectDeckById(deckId: string): Promise<void> {
		this.plugin.settings.activeDeckId = deckId;
		const reload = this.reloadDeck();
		await this.plugin.saveSettings();
		await reload;
	}

	async reloadDeck(silent = false): Promise<void> {
		if (this.closed) return;
		const request = ++this.refreshRequest;
		if (this.isMidSwipe()) {
			this.reloadPending ||= !silent;
			this.queueAutoRefresh();
			return;
		}

		silent = silent && !this.reloadPending && !this.isLoading;
		this.reloadPending = false;
		if (!silent) {
			this.isLoading = true;
			this.syncView();
		}

		let skipRender = false;
		const isCurrent = () => !this.closed && request === this.refreshRequest;
		const revision = this.queueRevision;
		const deferStaleScan = () => {
			if (!this.isMidSwipe() && revision === this.queueRevision) return false;
			skipRender = true;
			this.reloadPending ||= !silent;
			this.queueAutoRefresh();
			return true;
		};

		try {
			await this.writeQueue;
			if (!isCurrent() || deferStaleScan()) return;
			const before = silent ? this.renderSignature(this.queue) : null;
			const decks = this.plugin.vaultService.getAllDecks(this.plugin.settings);
			const targetId = this.plugin.settings.activeDeckId;
			const activeDeck = decks.find((d) => d.id === targetId) ?? decks[0] ?? null;
			const scan = activeDeck ? await this.plugin.vaultService.scanDeck(activeDeck) : null;
			if (!isCurrent() || deferStaleScan()) return;

			const prevDeck = this.activeDeck;
			const switchedDeck =
				Boolean(prevDeck) &&
				(activeDeck?.id !== prevDeck?.id ||
					normalizePath(activeDeck?.folderPath?.trim() ?? "") !==
						normalizePath(prevDeck?.folderPath?.trim() ?? ""));
			if (switchedDeck || activeDeck?.defaultSort !== prevDeck?.defaultSort) {
				this.sortMode = activeDeck?.defaultSort ?? "newest";
			}
			if (switchedDeck) {
				this.lastPatternWarningKey = "";
				const pendingTrash = this.undoStack;
				this.writeQueue = this.writeQueue.then(() =>
					this.commitPendingTrash(pendingTrash)
				);
				this.undoStack = [];
				this.sessionStats = { left: 0, down: 0, right: 0, up: 0 };
			}
			this.decks = decks;
			this.activeDeck = activeDeck;
			this.folderExists = scan?.folderExists ?? false;
			this.zeroCardFiles = scan?.zeroCardFiles ?? [];
			this.patternErrors = scan?.patternErrors ?? [];
			const nextQueue = sortCards(scan?.pendingCards ?? [], this.sortMode);

			// A no-op background scan preserves scroll position, focus, and skip order.
			skipRender = before !== null && before === this.renderSignature(nextQueue);
			if (skipRender) {
				// Refresh each card's file identity, keeping the existing skip order and DOM.
				const scannedById = new Map(nextQueue.map((card) => [card.id, card]));
				this.queue = this.queue.map((card) => scannedById.get(card.id) ?? card);
			} else {
				this.queue = nextQueue;
			}

			if (this.patternErrors.length > 0) {
				const warningKey = `${activeDeck?.id}:${this.patternErrors.join("|")}`;
				if (warningKey !== this.lastPatternWarningKey) {
					this.lastPatternWarningKey = warningKey;
					new Notice(`Swipe Triage: ${this.patternErrors[0]}`, 6000);
				}
			}
		} catch (err) {
			if (!isCurrent() || deferStaleScan()) return;
			console.error("Swipe Triage: failed to scan deck", err);
			if (!silent) new Notice("Could not scan deck folder. Check console for details.");
			skipRender = silent;
		} finally {
			if (isCurrent()) {
				this.isLoading = false;
				if (!skipRender) this.syncView();
			}
		}
	}

	private setSortMode(mode: SortMode): void {
		if (this.isLoading || this.isMidSwipe() || this.sortMode === mode) return;
		this.queueRevision++;
		this.sortMode = mode;
		this.queue = sortCards(this.queue, this.sortMode);
		this.syncView();
	}

	private getAvailableSortModes(): SortMode[] {
		return this.sortMode === "score" || this.hasScoredCards()
			? ["newest", "oldest", "score"]
			: ["newest", "oldest"];
	}

	private getSessionTotalTriaged(): number {
		return (
			this.sessionStats.left +
			this.sessionStats.down +
			this.sessionStats.right +
			this.sessionStats.up
		);
	}

	private async triggerSwipe(direction: SwipeDirection): Promise<void> {
		if (
			this.closed ||
			this.isLoading ||
			this.isMidSwipe() ||
			!this.activeDeck ||
			this.queue.length === 0
		) {
			return;
		}

		const deck = this.activeDeck;
		const card = this.queue[0];
		const dirConfig = deck.directions[direction];
		this.isAnimating = true;
		this.cleanupPointerHandlers();

		if (this.actionBarEl) {
			this.actionBarEl.dataset.activeDir = direction;
			this.actionBarEl.setCssProps({ "--st-drag-progress": "1" });
		}

		const reduced = prefersReducedMotion();
		const exitingSlot = this.activeSlot;

		if (exitingSlot) {
			exitingSlot.el.removeClass("is-dragging");
			exitingSlot.el.addClass("is-exiting");
			exitingSlot.el.addClass(`is-exiting--${direction}`);
			exitingSlot.el.dataset.swipeDir = direction;
			exitingSlot.el.dataset.swipeColor = dirConfig.color;
			exitingSlot.el.dataset.thresholdMet = "true";
			exitingSlot.el.setCssProps({
				"--st-swipe-progress": "1",
				transform: "",
			});

			if (this.nextSlot) {
				this.nextSlot.el.setCssProps({ transform: "", opacity: "" });
				this.nextSlot.el.addClass("is-promoting");
			}
			if (this.backSlot) {
				this.backSlot.el.setCssProps({ transform: "", opacity: "" });
				this.backSlot.el.addClass("is-promoting-back");
			}

			if (!reduced) {
				await new Promise((resolve) => window.setTimeout(resolve, 210));
			}
		}

		if (this.closed) return;
		if (this.actionBarEl) {
			delete this.actionBarEl.dataset.activeDir;
			this.actionBarEl.setCssProps({ "--st-drag-progress": "" });
		}

		this.queueRevision++;
		this.queue = this.queue.filter((c) => c.id !== card.id);
		this.sessionStats[direction]++;

		const undoSlot: UndoSlot = {
			id: this.nextUndoSlotId++,
			entry: {
				kind: "swipe",
				deck,
				direction,
				directionConfig: dirConfig,
				card,
				previousVerdict: card.verdict,
				hadPreviousVerdictProp: true,
				movedToPath: null,
				appendedSinkNotePath: null,
				appendedSinkHeading: null,
				appendedSinkLine: null,
				createdSinkSection: false,
				trashed: false,
			},
		};
		this.undoStack.push(undoSlot);

		this.isAnimating = false;
		const focused = this.stageEl?.doc.activeElement;
		const restoreFocus = focused && (exitingSlot?.el.contains(focused) ||
			(this.queue.length === 0 && this.actionBarEl?.contains(focused)));
		this.promoteAfterSwipe(exitingSlot);
		this.syncToolbar();
		this.syncActionBar();
		if (restoreFocus) this.focusCardOrToolbar();
		this.announce(
			`${dirConfig.label}: ${card.title}. ${this.queue.length} remaining.`
		);

		this.writeQueue = this.writeQueue
			.then(async () => {
				const completedUndo = await this.plugin.vaultService.applySwipe(
					deck,
					card,
					direction
				);
				undoSlot.entry = completedUndo;
			})
			.catch((err) => {
				const idx = this.undoStack.indexOf(undoSlot);
				if (idx !== -1) {
					this.undoStack.splice(idx, 1);
				}
				this.sessionStats[direction] = Math.max(
					0,
					this.sessionStats[direction] - 1
				);

				this.queueRevision++;
				if (this.closed) return;
				if (err instanceof StaleDeckError) {
					new Notice(
						`"${card.title}" changed or was removed externally. Refreshing deck.`
					);
					void this.reloadDeck(true);
					return;
				}

				console.error("Swipe Triage: failed to apply swipe", err);
				const detail =
					err instanceof Error && err.message
						? ` (${err.message})`
						: "";
				new Notice(`Failed to update "${card.title}"${detail}. Restoring card.`);
				if (this.isLoading || this.isMidSwipe()) {
					this.queue.push(card);
					this.queueAutoRefresh();
				} else {
					this.queue.unshift(card);
					this.syncView();
				}
			});
	}

	/**
	 * Promotes the already-rendered next card directly into the active slot
	 * without rebuilding the toolbar, action bar, or re-rendering Markdown.
	 */
	private promoteAfterSwipe(exitingSlot: MountedCard | null): void {
		if (exitingSlot) {
			this.destroyMountedCard(exitingSlot);
			if (this.activeSlot === exitingSlot) {
				this.activeSlot = null;
			}
		}

		if (!this.activeDeck || this.queue.length === 0 || !this.stackEl) {
			this.syncStage();
			return;
		}

		const nextTop = this.queue[0];
		if (this.nextSlot && this.nextSlot.card.id === nextTop.id) {
			const promoted = this.nextSlot;
			this.nextSlot = null;

			promoted.el.removeClass("st-card--next");
			promoted.el.removeClass("is-promoting");
			promoted.el.addClass("st-card--active");
			promoted.el.removeAttribute("inert");
			promoted.el.setCssProps({ transform: "", opacity: "" });
			this.activeSlot = promoted;
			this.attachPointerHandlers(promoted.el, this.activeDeck);

			this.backSlot?.el.removeClass("is-promoting-back");
			this.syncPreviewCards(this.activeDeck);
			return;
		}

		// Fallback if queue order changed concurrently
		this.syncStage();
	}

	private skipCurrentCard(): void {
		if (this.isLoading || this.isMidSwipe() || this.queue.length === 0) {
			return;
		}
		if (this.queue.length === 1) {
			new Notice("Only one pending item left.");
			return;
		}
		const card = this.queue.shift();
		if (!card) return;
		this.queueRevision++;
		this.queue.push(card);
		this.undoStack.push({
			id: this.nextUndoSlotId++,
			entry: { kind: "skip", card },
		});
		this.syncView();
		this.announce(`Skipped ${card.title}.`);
	}

	private async undoLastAction(): Promise<void> {
		if (this.isLoading || this.isMidSwipe() || this.undoStack.length === 0) {
			return;
		}
		this.isAnimating = true;
		const intendedSlotId = this.undoStack[this.undoStack.length - 1].id;
		let enterFromDirection: SwipeDirection | undefined;

		try {
			await this.writeQueue;
			// If the pending write failed, `.catch()` already popped and restored it — don't pop an older swipe!
			const topSlot = this.undoStack[this.undoStack.length - 1];
			if (this.closed || !topSlot || topSlot.id !== intendedSlotId) {
				return;
			}
			this.queueRevision++;
			const entry = topSlot.entry;

			if (entry.kind === "skip") {
				const idx = this.queue.findIndex((c) => c.id === entry.card.id);
				this.undoStack.pop();
				if (idx === -1) return;
				const [card] = this.queue.splice(idx, 1);
				this.queue.unshift(card);
				new Notice("Restored skipped item.");
				this.announce(`Restored skipped item: ${entry.card.title}.`);
				return;
			}

			if (entry.trashed) {
				this.undoStack.pop();
				new Notice(
					`"${entry.card.title}" was moved to trash. Restore it manually from your trash folder.`
				);
				return;
			}

			const wasMoved = Boolean(entry.movedToPath);
			await this.plugin.vaultService.undoSwipe(entry);
			this.undoStack.pop();
			this.sessionStats[entry.direction] = Math.max(
				0,
				this.sessionStats[entry.direction] - 1
			);
			this.queue = [entry.card, ...this.queue.filter((c) => c.id !== entry.card.id)];
			enterFromDirection = entry.direction;

			const extras: string[] = [];
			if (wasMoved) extras.push("moved back");
			if (entry.appendedSinkLine) extras.push("removed from saved note");
			const suffix = extras.length > 0 ? ` (${extras.join(", ")})` : "";
			new Notice(`Undid "${entry.directionConfig.label}"${suffix}.`);
			this.announce(`Undid ${entry.directionConfig.label}: ${entry.card.title}.`);
		} catch (err) {
			if (err instanceof StaleDeckError) {
				this.undoStack.pop();
				new Notice(
					"Could not undo because the source note or card changed externally. Refreshing deck."
				);
				void this.reloadDeck(true);
				return;
			}
			console.error("Swipe Triage: undo failed", err);
			new Notice("Failed to undo last action. Check console for details.");
		} finally {
			this.isAnimating = false;
			this.syncView(enterFromDirection);
		}
	}

	private async openCurrentSourceNote(): Promise<void> {
		if (this.queue.length === 0) return;
		try {
			await this.plugin.vaultService.openCardSourceNote(this.queue[0]);
		} catch (err) {
			if (err instanceof StaleDeckError) {
				new Notice("Source note no longer exists. Refreshing deck.");
				void this.reloadDeck(true);
				return;
			}
			console.error("Swipe Triage: could not open note", err);
			new Notice("Could not open source note.");
		}
	}

	private openCurrentExternalLink(): void {
		const url = this.queue[0]?.sourceUrl;
		if (!url) {
			new Notice("This card has no external source link.");
			return;
		}
		window.open(url, "_blank", "noopener,noreferrer");
	}

	private toggleActiveCardSteps(): void {
		const details =
			this.activeSlot?.el.querySelector<HTMLDetailsElement>(".st-how-details");
		if (details) {
			details.open = !details.open;
		}
	}

	private openCreateFolderModal(initialFolderPath?: string): void {
		this.plugin.openModal(new DeckSetupModal(this.app, this.plugin.vaultService, {
			openModal: this.plugin.openModal,
			initialFolderPath,
			onSaved: async (deck, previousDeckId) => {
				await this.plugin.selectScaffoldedDeck(deck, previousDeckId);
				await this.reloadDeck();
			},
		}));
	}

	private openEditDeckModal(deck?: DeckConfig | null): void {
		const target = deck ?? this.activeDeck;
		if (!target) {
			this.openCreateFolderModal();
			return;
		}
		this.plugin.openModal(new DeckSetupModal(this.app, this.plugin.vaultService, {
			openModal: this.plugin.openModal,
			existingDeck: target,
			onSaved: async (saved, previousDeckId) => {
				await this.plugin.selectScaffoldedDeck(saved, previousDeckId);
				await this.reloadDeck();
			},
		}));
	}

	private pickExistingFolderToSetup(): void {
		this.plugin.openModal(new FolderSuggestModal(this.app, this.plugin.vaultService, {
			placeholder: "Pick a folder from your vault to swipe...",
			includeRoot: true,
			showNoteCounts: true,
			onChoose: (chosen) => {
				const existingDeck =
					this.plugin.vaultService.getExistingDeckConfig(chosen);
				if (existingDeck) {
					this.openEditDeckModal(existingDeck);
				} else {
					this.openCreateFolderModal(chosen);
				}
			},
		}));
	}

	private openAiPromptModal(): void {
		if (!this.activeDeck) {
			new Notice("Select or create a deck first.");
			return;
		}
		this.plugin.openModal(new AiPromptModal(this.app, this.activeDeck));
	}

	private openTrashEmptyModal(): void {
		if (!this.activeDeck) return;
		this.plugin.openModal(new TrashEmptyFilesModal(
			this.app,
			this.zeroCardFiles,
			this.activeDeck,
			this.plugin.vaultService,
			() => {
				void this.reloadDeck();
			}
		));
	}

	private cleanupPointerHandlers(): void {
		this.isPointerDragging = false;
		if (this.pointerCleanup) {
			this.pointerCleanup();
			this.pointerCleanup = null;
		}
	}

	private destroyMountedCard(slot: MountedCard): void {
		slot.component.disposed = true;
		slot.scrollCleanup();
		this.removeChild(slot.component);
		slot.el.remove();
	}

	private unmountAllCards(): void {
		if (this.activeSlot) {
			this.destroyMountedCard(this.activeSlot);
			this.activeSlot = null;
		}
		if (this.nextSlot) {
			this.destroyMountedCard(this.nextSlot);
			this.nextSlot = null;
		}
		if (this.backSlot) {
			this.destroyMountedCard(this.backSlot);
			this.backSlot = null;
		}
		this.stackEl = null;
	}

	/** Mounts the persistent view chrome once so swipes never nuke toolbar or focus. */
	private ensureShell(): void {
		if (this.shellEl) return;

		const container = this.contentEl;
		container.empty();
		container.addClass("st-view-root");

		const shell = container.createDiv({ cls: "st-shell" });
		this.shellEl = shell;

		// Top toolbar
		const bar = shell.createDiv({ cls: "st-toolbar" });
		const leftGroup = bar.createDiv({ cls: "st-toolbar-left" });

		setIcon(leftGroup.createSpan({ cls: "st-deck-icon" }), "layers");
		const select = leftGroup.createEl("select", {
			cls: "st-deck-select dropdown st-hidden",
			attr: { "aria-label": "Active triage deck" },
		});
		select.addEventListener("change", () => {
			void this.selectDeckById(select.value);
		});
		this.deckSelectEl = select;

		this.progressPillEl = leftGroup.createSpan({
			cls: "st-progress-pill st-hidden",
		});
		this.sessionPillEl = leftGroup.createSpan({
			cls: "st-session-pill st-hidden",
		});

		const rightGroup = bar.createDiv({ cls: "st-toolbar-right" });
		this.sortGroupEl = rightGroup.createDiv({
			cls: "st-sort-toggle st-hidden",
			attr: { role: "group", "aria-label": "Sort items" },
		});

		const edit = rightGroup.createEl("button", {
			cls: "st-icon-btn",
			attr: { "aria-label": "Edit deck and swipe actions" },
		});
		setIcon(edit, "sliders-horizontal");
		edit.addEventListener("click", () => this.openEditDeckModal());
		this.editDeckBtnEl = edit;

		const moreBtn = rightGroup.createEl("button", {
			cls: "st-icon-btn st-more-btn",
			attr: { "aria-label": "More actions", "aria-haspopup": "menu" },
		});
		setIcon(moreBtn, "more-horizontal");
		moreBtn.addEventListener("click", () => this.openMoreMenu(moreBtn));

		this.progressTrackEl = bar.createDiv({
			cls: "st-progress st-hidden",
			attr: {
				role: "progressbar",
				"aria-label": "Session progress",
				"aria-valuemin": "0",
			},
		});
		this.progressFillEl = this.progressTrackEl.createDiv({
			cls: "st-progress-fill",
		});

		// Inline pattern error banner (visible only when a deck has invalid regex)
		this.patternBannerEl = shell.createDiv({
			cls: "st-pattern-banner st-hidden",
			attr: { role: "alert" },
		});

		// Stage
		this.stageEl = shell.createDiv({ cls: "st-stage" });

		// Action bar (hidden when caught up / empty / loading)
		this.actionBarEl = shell.createDiv({ cls: "st-action-bar st-hidden" });

		// Live region for screen readers
		this.announcerEl = shell.createDiv({
			cls: "st-sr-only",
			attr: { "aria-live": "polite", "aria-atomic": "true" },
		});
	}

	private syncView(enterFromDirection?: SwipeDirection): void {
		if (this.closed) return;
		this.ensureShell();
		this.syncToolbar();
		this.syncPatternBanner();
		const focused = this.stageEl?.doc.activeElement;
		const restoreFocus = focused &&
			(this.stageEl?.contains(focused) || this.actionBarEl?.contains(focused));
		this.syncStage(enterFromDirection);
		this.syncActionBar();
		if (restoreFocus && (!focused.isConnected || focused.closest(".st-hidden"))) this.focusCardOrToolbar();
	}

	private syncToolbar(): void {
		if (
			!this.deckSelectEl ||
			!this.progressPillEl ||
			!this.sessionPillEl ||
			!this.sortGroupEl ||
			!this.editDeckBtnEl ||
			!this.progressTrackEl ||
			!this.progressFillEl
		) {
			return;
		}

		// Sync deck selector only when deck list changes
		const selectSig = JSON.stringify([
			this.decks.map((d) => [d.id, d.name]),
			this.activeDeck?.id ?? null,
		]);
		if (selectSig !== this.deckSelectSignature) {
			this.deckSelectSignature = selectSig;
			this.deckSelectEl.empty();
			if (this.decks.length > 0) {
				this.deckSelectEl.removeClass("st-hidden");
				for (const deck of this.decks) {
					const opt = this.deckSelectEl.createEl("option", {
						value: deck.id,
						text: deck.name,
					});
					if (this.activeDeck && deck.id === this.activeDeck.id) {
						opt.selected = true;
					}
				}
			} else {
				this.deckSelectEl.addClass("st-hidden");
			}
		}

		const pendingCount = this.queue.length;
		const triaged = this.getSessionTotalTriaged();

		if (this.activeDeck && this.folderExists) {
			this.progressPillEl.removeClass("st-hidden");
			this.progressPillEl.setText(`${pendingCount} left`);
		} else {
			this.progressPillEl.addClass("st-hidden");
		}

		if (triaged > 0) {
			this.sessionPillEl.removeClass("st-hidden");
			this.sessionPillEl.setText(`${triaged} done`);
		} else {
			this.sessionPillEl.addClass("st-hidden");
		}

		// Sort toggle (show when there are at least 2 cards to sort)
		const sortModes = this.getAvailableSortModes();
		const showSort = this.queue.length > 1;
		const sortSig = JSON.stringify([showSort, sortModes]);
		if (sortSig !== this.sortGroupSignature) {
			this.sortGroupSignature = sortSig;
			this.sortGroupEl.empty();
			if (showSort) {
				this.sortGroupEl.removeClass("st-hidden");
				for (const mode of sortModes) {
					const btn = this.sortGroupEl.createEl("button", {
						cls: "st-sort-btn",
						text: SORT_LABELS[mode],
						attr: { "data-sort": mode },
					});
					btn.addEventListener("click", () => this.setSortMode(mode));
				}
			} else {
				this.sortGroupEl.addClass("st-hidden");
			}
		}

		this.sortGroupEl.querySelectorAll<HTMLButtonElement>("button[data-sort]").forEach((btn) => {
			const active = btn.dataset.sort === this.sortMode;
			btn.toggleClass("is-active", active);
			btn.setAttribute("aria-pressed", String(active));
		});
		this.editDeckBtnEl.toggleClass("st-hidden", !this.activeDeck);

		const total = triaged + pendingCount;
		if (this.activeDeck && this.folderExists && total > 0) {
			this.progressTrackEl.removeClass("st-hidden");
			this.progressTrackEl.setAttribute("aria-valuemax", String(total));
			this.progressTrackEl.setAttribute("aria-valuenow", String(triaged));
			this.progressFillEl.setCssProps({
				"--st-progress": `${((triaged / total) * 100).toFixed(1)}%`,
			});
		} else {
			this.progressTrackEl.addClass("st-hidden");
		}
	}

	private syncPatternBanner(): void {
		if (!this.patternBannerEl) return;
		const signature = JSON.stringify([this.patternErrors[0], this.activeDeck?.deckFilePath]);
		if (signature === this.patternBannerSignature) return;
		this.patternBannerSignature = signature;
		this.patternBannerEl.empty();
		if (this.patternErrors.length === 0) {
			this.patternBannerEl.addClass("st-hidden");
			return;
		}
		this.patternBannerEl.removeClass("st-hidden");
		const icon = this.patternBannerEl.createSpan({
			cls: "st-pattern-banner-icon",
		});
		setIcon(icon, "alert-triangle");
		this.patternBannerEl.createSpan({
			cls: "st-pattern-banner-text",
			text: this.patternErrors[0],
		});
		const deckFilePath = this.activeDeck?.deckFilePath;
		if (deckFilePath) {
			const fixBtn = this.patternBannerEl.createEl("button", {
				cls: "st-pattern-banner-btn",
				text: "Edit _deck.md",
			});
			fixBtn.addEventListener("click", () => {
				void this.plugin.vaultService
					.openFileByPath(deckFilePath)
					.catch(() => new Notice("Could not open _deck.md."));
			});
		}
	}

	private focusCardOrToolbar(): void {
		if (this.activeSlot) this.activeSlot.el.focus({ preventScroll: true });
		else this.shellEl?.querySelector<HTMLButtonElement>(".st-more-btn")?.focus();
	}

	private syncStage(enterFromDirection?: SwipeDirection): void {
		if (!this.stageEl) return;
		if (!enterFromDirection && !this.isLoading && this.folderExists && this.activeDeck && this.activeSlot && this.stackEl &&
			this.sameMountedCard(this.activeSlot, this.queue[0], this.activeDeck)) {
			this.syncPreviewCards(this.activeDeck);
			return;
		}
		this.cleanupPointerHandlers();
		this.unmountAllCards();
		this.stageEl.empty();

		if (this.isLoading) {
			this.renderLoadingSkeleton(this.stageEl);
			return;
		}

		if (!this.activeDeck || !this.folderExists) {
			this.renderSetupEmptyState(this.stageEl);
			return;
		}

		if (this.queue.length === 0) {
			this.renderCaughtUpState(this.stageEl);
			return;
		}

		this.renderDeck(this.stageEl, enterFromDirection);
	}

	private sameMountedCard(slot: MountedCard, card: TriageCard | undefined, deck: DeckConfig): boolean {
		return card?.id === slot.card.id &&
			JSON.stringify(card) === JSON.stringify(slot.card) &&
			JSON.stringify(deck) === JSON.stringify(slot.deck);
	}

	private syncPreviewCards(deck: DeckConfig): void {
		if (!this.stackEl || !this.activeSlot) return;

		if (this.nextSlot && !this.sameMountedCard(this.nextSlot, this.queue[1], deck)) {
			this.destroyMountedCard(this.nextSlot);
			this.nextSlot = null;
		}
		if (this.backSlot && !this.sameMountedCard(this.backSlot, this.queue[2], deck)) {
			this.destroyMountedCard(this.backSlot);
			this.backSlot = null;
		}
		if (!this.nextSlot && this.queue[1]) {
			this.nextSlot = this.mountCard(this.stackEl, this.queue[1], deck, "next");
			this.stackEl.insertBefore(this.nextSlot.el, this.activeSlot.el);
		}
		if (!this.backSlot && this.queue[2]) {
			this.backSlot = this.mountCard(this.stackEl, this.queue[2], deck, "back");
			this.stackEl.insertBefore(this.backSlot.el, this.nextSlot?.el ?? this.activeSlot.el);
		}
	}

	private syncActionBar(): void {
		if (!this.actionBarEl) return;
		const show =
			!this.isLoading &&
			Boolean(this.activeDeck) &&
			this.folderExists &&
			this.queue.length > 0;

		if (!show || !this.activeDeck) {
			this.actionBarEl.addClass("st-hidden");
			return;
		}

		this.actionBarEl.removeClass("st-hidden");
		const deck = this.activeDeck;
		const barSig = JSON.stringify([deck.id, deck.mode, deck.directions]);

		if (barSig !== this.actionBarSignature) {
			this.actionBarSignature = barSig;
			this.actionBarEl.empty();
			this.undoBtnEl = null;
			this.skipBtnEl = null;

			const makeBtn = (opts: {
				cls: string;
				dir?: SwipeDirection;
				color?: DirectionColor;
				icon: string;
				label: string;
				description?: string;
				hotkey: string;
				onClick: () => void;
			}) => {
				const colorClass = opts.color ? ` st-color--${opts.color}` : "";
				const keys = opts.dir ? `${DIRECTION_ARROW[opts.dir]} / ${opts.hotkey}` : opts.hotkey;
				const hint = [opts.label, opts.description, `(${keys})`].filter(Boolean).join(" · ");
				const btn = this.actionBarEl!.createEl("button", {
					cls: `st-action-btn ${opts.cls}${colorClass}`,
					attr: {
						"aria-label": hint,
						...(opts.dir ? { "data-dir": opts.dir } : {}),
					},
				});
				setIcon(btn.createSpan({ cls: "st-action-icon" }), opts.icon);
				btn.createSpan({ cls: "st-action-label", text: opts.label });
				btn.createSpan({ cls: "st-action-key", text: opts.hotkey });
				btn.addEventListener("click", opts.onClick);
				return btn;
			};

			this.undoBtnEl = makeBtn({
				cls: "st-action-btn--minor",
				icon: "undo-2",
				label: "Undo",
				hotkey: Platform.isMacOS ? "⌘Z" : "Ctrl+Z",
				onClick: () => void this.undoLastAction(),
			});

			for (const dir of ["left", "down", "up", "right"] as const) {
				const cfg = deck.directions[dir];
				makeBtn({
					cls: "st-action-btn--dir",
					dir,
					color: cfg.color,
					icon: cfg.action === "trash" ? "trash-2" : `arrow-${dir}`,
					label: cfg.label,
					description: describeAction(cfg),
					hotkey: DIRECTION_KEY[dir],
					onClick: () => void this.triggerSwipe(dir),
				});
			}

			this.skipBtnEl = makeBtn({
				cls: "st-action-btn--minor",
				icon: "skip-forward",
				label: "Skip",
				hotkey: "Space",
				onClick: () => this.skipCurrentCard(),
			});

		}

		if (this.undoBtnEl) {
			this.undoBtnEl.disabled = this.undoStack.length === 0;
		}
		if (this.skipBtnEl) {
			this.skipBtnEl.disabled = this.queue.length <= 1;
		}
	}

	/** Sorting by score only means something when a card carries one. */
	private hasScoredCards(): boolean {
		return this.queue.some((c) => c.score !== null);
	}

	private openMoreMenu(anchor: HTMLElement): void {
		const menu = new Menu();

		const deck = this.activeDeck;
		if (deck) {
			menu.addItem((item) =>
				item
					.setTitle("Edit this deck...")
					.setIcon("sliders-horizontal")
					.onClick(() => this.openEditDeckModal(deck))
			);
			menu.addItem((item) =>
				item
					.setTitle("Remove this deck...")
					.setIcon("x")
					.setWarning(true)
					.onClick(() => this.plugin.openRemoveDeckModal(deck))
			);
		}

		menu.addItem((item) =>
			item
				.setTitle("Set up another folder...")
				.setIcon("folder-plus")
				.onClick(() => this.openCreateFolderModal())
		);

		menu.addItem((item) =>
			item
				.setTitle("Refresh deck")
				.setIcon("refresh-cw")
				.onClick(() => void this.reloadDeck())
		);

		if (this.activeDeck) {
			menu.addSeparator();
			if (this.activeDeck.deckFilePath) {
				const deckFilePath = this.activeDeck.deckFilePath;
				menu.addItem((item) =>
					item
						.setTitle("Open _deck.md")
						.setIcon("file-text")
						.onClick(() => {
							void this.plugin.vaultService
								.openFileByPath(deckFilePath)
								.catch(() => new Notice("Could not open _deck.md."));
						})
				);
			}

			const sinkPaths = this.plugin.vaultService.getExistingSinkNotePaths(
				this.activeDeck
			);
			for (const sinkPath of sinkPaths) {
				const leafName = sinkPath.split("/").pop() || sinkPath;
				menu.addItem((item) =>
					item
						.setTitle(`Open ${leafName}`)
						.setIcon("bookmark")
						.onClick(() => {
							void this.plugin.vaultService
								.openFileByPath(sinkPath)
								.catch(() => new Notice(`Could not open ${leafName}.`));
						})
				);
			}

			menu.addItem((item) =>
				item
					.setTitle("Copy AI prompt")
					.setIcon("bot")
					.onClick(() => this.openAiPromptModal())
			);
		}

		if (this.queue.length > 1) {
			menu.addSeparator();
			for (const mode of this.getAvailableSortModes()) {
				menu.addItem((item) =>
					item
						.setTitle(`Sort by ${SORT_LABELS[mode].toLowerCase()}`)
						.setChecked(this.sortMode === mode)
						.onClick(() => this.setSortMode(mode))
				);
			}
		}

		menu.addSeparator();
		menu.addItem((item) =>
			item
				.setTitle("Keyboard shortcuts")
				.setIcon("keyboard")
				.onClick(() =>
					this.plugin.openModal(new KeyboardShortcutsModal(this.app, this.activeDeck))
				)
		);

		const emptyCount = this.zeroCardFiles.length;
		if (this.activeDeck?.mode === "cards" && emptyCount > 0) {
			menu.addSeparator();
			menu.addItem((item) =>
				item
					.setTitle(`Trash ${emptyCount} empty digest notes`)
					.setIcon("trash-2")
					.onClick(() => this.openTrashEmptyModal())
			);
		}

		const rect = anchor.getBoundingClientRect();
		menu.showAtPosition({ x: rect.left, y: rect.bottom + 4 });
	}

	private renderLoadingSkeleton(stage: HTMLElement): void {
		const skeleton = stage.createDiv({
			cls: "st-skeleton-card",
			attr: { "aria-busy": "true", "aria-label": "Loading triage deck" },
		});
		const meta = skeleton.createDiv({ cls: "st-skeleton-meta" });
		meta.createDiv({ cls: "st-skeleton-pill st-skeleton-pill--sm" });
		meta.createDiv({ cls: "st-skeleton-pill st-skeleton-pill--xs" });
		const body = skeleton.createDiv({ cls: "st-skeleton-body" });
		body.createDiv({ cls: "st-skeleton-line st-skeleton-line--title" });
		body.createDiv({ cls: "st-skeleton-line st-skeleton-line--full" });
		body.createDiv({ cls: "st-skeleton-line st-skeleton-line--med" });
		body.createDiv({ cls: "st-skeleton-block" });
	}

	private renderDeck(
		stage: HTMLElement,
		enterFromDirection?: SwipeDirection
	): void {
		if (!this.activeDeck) return;
		const stack = stage.createDiv({ cls: "st-card-stack" });
		this.stackEl = stack;

		// Mount bottom-to-top: back (index 2), next (index 1), active (index 0)
		if (this.queue.length > 2) {
			this.backSlot = this.mountCard(stack, this.queue[2], this.activeDeck, "back");
		}

		if (this.queue.length > 1) {
			this.nextSlot = this.mountCard(stack, this.queue[1], this.activeDeck, "next");
		}

		this.activeSlot = this.mountCard(stack, this.queue[0], this.activeDeck, "active");

		if (enterFromDirection && !prefersReducedMotion()) {
			const el = this.activeSlot.el;
			el.addClass(`is-entering--${enterFromDirection}`);
			// Force layout so the browser transitions cleanly back to resting state
			void el.offsetWidth;
			window.requestAnimationFrame(() => {
				el.removeClass(`is-entering--${enterFromDirection}`);
			});
		}

		this.attachPointerHandlers(this.activeSlot.el, this.activeDeck);
	}

	private renderCardMarkdown(
		targetEl: HTMLElement,
		markdown: string,
		sourcePath: string,
		component: CardRenderComponent,
		inline = true
	): void {
		if (inline) targetEl.addClass("st-inline-md");
		void MarkdownRenderer.render(this.app, markdown, targetEl, sourcePath, component)
			.catch((err) => {
				if (component.disposed) return;
				console.error("Swipe Triage: could not render card Markdown", err);
				targetEl.setText(markdown);
			});
	}

	private mountCard(
		stack: HTMLElement,
		card: TriageCard,
		deck: DeckConfig,
		role: "active" | "next" | "back"
	): MountedCard {
		const component = new CardRenderComponent();
		this.addChild(component);

		const cardEl = stack.createDiv({ cls: `st-card st-card--${role}` });
		cardEl.tabIndex = -1;
		if (role !== "active") cardEl.setAttribute("inert", "");

		// Include stamps on active AND next so promoting next → active is instant
		if (role !== "back") {
			const dirs: SwipeDirection[] = ["right", "left", "down", "up"];
			for (const dir of dirs) {
				const cfg = deck.directions[dir];
				cardEl.createDiv({
					cls: `st-stamp st-stamp--${dir} st-color--${cfg.color}`,
					text: cfg.label.toUpperCase(),
					attr: { "aria-hidden": "true" },
				});
			}
		}

		// Keep the header available for swiping even partway through a long note.
		const metaRow = cardEl.createDiv({ cls: "st-card-meta" });

		if (card.date) {
			const dateBadge = metaRow.createSpan({ cls: "st-badge st-badge--date" });
			const iconEl = dateBadge.createSpan({ cls: "st-badge-icon" });
			setIcon(iconEl, "calendar");
			dateBadge.createSpan({ text: card.date });
		}

		if (card.score !== null) {
			const highClass = card.score >= 9 ? " st-badge--score-high" : "";
			const scoreBadge = metaRow.createSpan({
				cls: `st-badge st-badge--score${highClass}`,
			});
			const iconEl = scoreBadge.createSpan({ cls: "st-badge-icon" });
			setIcon(iconEl, "sparkles");
			scoreBadge.createSpan({ text: card.score.toFixed(1) });
		}

		if (card.seenInMultipleSources) {
			metaRow.createSpan({
				cls: "st-badge st-badge--multi",
				text: "Multi-source",
			});
		}

		if (card.effort) {
			const effortBadge = metaRow.createSpan({
				cls: "st-badge st-badge--effort",
			});
			const iconEl = effortBadge.createSpan({ cls: "st-badge-icon" });
			setIcon(iconEl, "clock");
			effortBadge.createSpan({ text: card.effort });
		}

		if (card.unverifiedQuote || card.warningText) {
			const warnBadge = metaRow.createSpan({
				cls: "st-badge st-badge--warning",
				attr: {
					"aria-label":
						card.warningText ||
						"Source quote could not be verified — treat details with extra caution",
				},
			});
			const iconEl = warnBadge.createSpan({ cls: "st-badge-icon" });
			setIcon(iconEl, "alert-triangle");
			warnBadge.createSpan({ text: card.warningText || "Unverified quote" });
		}

		for (const tag of card.tags.slice(0, 4)) {
			metaRow.createSpan({
				cls: "st-badge st-badge--tag",
				text: `#${tag}`,
			});
		}

		const body = cardEl.createDiv({ cls: "st-card-body" });
		body.tabIndex = 0;
		body.createEl("h2", {
			cls: "st-card-title",
			text: card.title,
		});

		if (role === "back") {
			// Lightweight 3rd-card silhouette — never runs heavy MarkdownRenderer
			const snippet =
				card.whatItIs || stripMarkdownForPreview(card.extraMarkdown, 140);
			if (snippet) {
				body.createEl("p", {
					cls: "st-section-text st-next-preview",
					text: snippet,
				});
			}
			return {
				card,
				deck,
				el: cardEl,
				component,
				scrollCleanup: () => {},
			};
		}

		if (card.whatItIs) {
			const sec = body.createDiv({ cls: "st-section" });
			sec.createDiv({
				cls: "st-section-label",
				text: card.mode === "notes" ? "Summary" : "What it is",
			});
			const textEl = sec.createDiv({ cls: "st-section-text" });
			this.renderCardMarkdown(textEl, card.whatItIs, card.filePath, component);
		}

		if (card.whyItMatters) {
			const whySec = body.createDiv({ cls: "st-section st-section--why" });
			whySec.createDiv({
				cls: "st-section-label",
				text: "Why it matters",
			});
			const textEl = whySec.createDiv({ cls: "st-section-text" });
			this.renderCardMarkdown(
				textEl,
				card.whyItMatters,
				card.filePath,
				component
			);
		}

		if (card.sourceQuote) {
			const quoteEl = body.createEl("blockquote", { cls: "st-quote" });
			this.renderCardMarkdown(
				quoteEl,
				card.sourceQuote,
				card.filePath,
				component
			);
		}

		if (card.howToTrySteps.length > 0) {
			const details = body.createEl("details", { cls: "st-how-details" });
			const summary = details.createEl("summary", { cls: "st-how-summary" });
			const chev = summary.createSpan({ cls: "st-how-chevron" });
			setIcon(chev, "chevron-right");
			const stepCount = card.howToTrySteps.length;
			summary.createSpan({
				text:
					stepCount > 1
						? `How to try it (${stepCount} steps)`
						: "How to try it",
			});

			if (stepCount === 1) {
				const singleEl = details.createDiv({ cls: "st-how-single" });
				this.renderCardMarkdown(
					singleEl,
					card.howToTrySteps[0],
					card.filePath,
					component
				);
			} else {
				const ol = details.createEl("ol", { cls: "st-how-list" });
				for (const step of card.howToTrySteps) {
					const li = ol.createEl("li");
					this.renderCardMarkdown(li, step, card.filePath, component);
				}
			}
		}

		// Render full Markdown body on BOTH active and next cards so promotion has zero flash
		if (card.extraMarkdown) {
			const mdEl = body.createDiv({ cls: "st-markdown-body" });
			this.renderCardMarkdown(mdEl, card.extraMarkdown, card.filePath, component, false);
		}

		// Delegated wikilink click & hover-preview handlers covering structured fields and extraMarkdown
		body.addEventListener("click", (evt) => {
			const link = (evt.target as Element | null)?.closest?.("a.internal-link");
			const href =
				link?.getAttribute("data-href") ?? link?.getAttribute("href");
			if (!href) return;
			evt.preventDefault();
			void this.app.workspace.openLinkText(
				href,
				card.filePath,
				Keymap.isModEvent(evt) || "tab"
			).catch((err) => {
				console.error("Swipe Triage: could not open card link", err);
				new Notice("Could not open card link.");
			});
		});

		body.addEventListener("mouseover", (evt) => {
			const link = (evt.target as Element | null)?.closest?.("a.internal-link");
			if (!link) return;
			const href =
				link.getAttribute("data-href") ?? link.getAttribute("href");
			if (!href) return;
			this.app.workspace.trigger("hover-link", {
				event: evt,
				source: VIEW_TYPE_SWIPE_TRIAGE,
				hoverParent: this,
				targetEl: link,
				linktext: href,
				sourcePath: card.filePath,
			});
		});

		// Scroll fade state tracking
		const updateScrollFade = () => {
			const canScroll = body.scrollHeight > body.clientHeight + 4;
			body.toggleClass("is-scrolled-top", canScroll && body.scrollTop > 4);
			body.toggleClass(
				"is-scrollable-bottom",
				canScroll && body.scrollTop + body.clientHeight < body.scrollHeight - 4
			);
		};
		body.addEventListener("scroll", updateScrollFade, { passive: true });
		let resizeObserver: ResizeObserver | null = null;
		// The card's own window, so pop-out panes observe on their own render loop
		const WinResizeObserver = body.doc.defaultView?.ResizeObserver;
		if (WinResizeObserver) {
			resizeObserver = new WinResizeObserver(updateScrollFade);
			resizeObserver.observe(body);
			for (const child of Array.from(body.children)) resizeObserver.observe(child);
		}
		const cardWindow = body.win;
		const frame = cardWindow.requestAnimationFrame(updateScrollFade);

		const scrollCleanup = () => {
			cardWindow.cancelAnimationFrame(frame);
			body.removeEventListener("scroll", updateScrollFade);
			resizeObserver?.disconnect();
		};

		// Card footer
		const footer = cardEl.createDiv({ cls: "st-card-footer" });
		if (card.sourceUrl) {
			const link = footer.createEl("a", {
				cls: "st-source-link",
				href: card.sourceUrl,
				attr: {
					target: "_blank",
					rel: "noopener noreferrer",
					title: `${card.sourceUrl} (V)`,
				},
			});
			const linkIcon = link.createSpan({ cls: "st-source-icon" });
			setIcon(linkIcon, "external-link");
			link.createSpan({
				cls: "st-source-label",
				text: card.sourceLabel || card.sourceUrl,
			});
		} else if (card.sourceLabel) {
			footer.createSpan({
				cls: "st-source-fallback",
				text: card.sourceLabel,
			});
		} else {
			footer.createSpan({
				cls: "st-source-fallback",
				text: card.fileName,
			});
		}

		if (card.sourceVia) {
			footer.createSpan({
				cls: "st-source-via",
				text: `via ${card.sourceVia}`,
			});
		}

		const openNote = footer.createEl("button", {
			cls: "st-open-note",
			attr: { "aria-label": "Open source note (O)" },
		});
		setIcon(openNote.createSpan(), "file-text");
		openNote.createSpan({ text: "Open note" });
		openNote.addEventListener("click", () => void this.openCurrentSourceNote());

		return { card, deck, el: cardEl, component, scrollCleanup };
	}

	private renderSetupEmptyState(stage: HTMLElement): void {
		const box = stage.createDiv({ cls: "st-empty-state" });
		if (!this.activeDeck) {
			box.addClass("st-welcome");
			const art = box.createDiv({ cls: "st-welcome-art", attr: { "aria-hidden": "true" } });
			for (const side of ["left", "right", "front"]) {
				const page = art.createDiv({ cls: `st-page st-page--${side}` });
				if (side === "front") {
					setIcon(page.createSpan(), "layers");
					for (let i = 0; i < 3; i++) page.createDiv();
				}
			}
			for (const [dir, color] of [["left", "red"], ["right", "green"]] as const) {
				setIcon(art.createSpan({ cls: `st-art-arrow st-art-arrow--${dir} st-color--${color}` }), `arrow-${dir}`);
			}
			box.createEl("h2", {
				cls: "st-empty-title",
				text: "Turn a folder into a swipe deck",
			});
			box.createEl("p", {
				cls: "st-empty-subtitle",
				text: "Review one note at a time. Swipe right to keep it, left to dismiss it, or choose your own actions.",
			});
			const actions = box.createDiv({ cls: "st-empty-actions" });
			const pickBtn = actions.createEl("button", { cls: "mod-cta" });
			setIcon(pickBtn.createSpan(), "folder-open");
			pickBtn.createSpan({ text: "Choose a folder" });
			pickBtn.addEventListener("click", () => this.pickExistingFolderToSetup());

			const newBtn = actions.createEl("button");
			setIcon(newBtn.createSpan(), "folder-plus");
			newBtn.createSpan({ text: "Create a new folder" });
			newBtn.addEventListener("click", () => this.openCreateFolderModal());
			box.createEl("p", {
				cls: "st-welcome-tip",
				text: "You can try sample cards in a new folder. Your notes stay put until you swipe.",
			});
			return;
		}

		const iconEl = box.createDiv({ cls: "st-empty-icon" });
		setIcon(iconEl, "folder-plus");
		box.createEl("h2", {
			cls: "st-empty-title",
			text: `Folder "${this.activeDeck.folderPath || "/"}" not found`,
		});

		box.createEl("p", {
			cls: "st-empty-subtitle",
			text: "This deck's folder doesn't exist yet or was moved. Edit the deck to pick a folder, or set up another folder.",
		});

		const actions = box.createDiv({ cls: "st-empty-actions" });
		const editBtn = actions.createEl("button", {
			cls: "mod-cta",
			text: "Edit deck",
		});
		editBtn.addEventListener("click", () => this.openEditDeckModal());

		const createBtn = actions.createEl("button", {
			text: "Set up another folder",
		});
		createBtn.addEventListener("click", () => this.openCreateFolderModal());

		const refreshBtn = actions.createEl("button", { text: "Refresh" });
		refreshBtn.addEventListener("click", () => void this.reloadDeck());
	}

	private renderCaughtUpState(stage: HTMLElement): void {
		const deck = this.activeDeck;
		const box = stage.createDiv({ cls: "st-empty-state" });

		const triaged = this.getSessionTotalTriaged();
		const iconEl = box.createDiv({
			cls: triaged ? "st-empty-icon st-empty-icon--done" : "st-empty-icon",
		});
		const folder = deck?.folderPath || "the vault root";
		setIcon(iconEl, triaged ? "check-circle-2" : "inbox");
		box.createEl("h2", {
			cls: "st-empty-title",
			text: triaged ? "All caught up" : "No pending cards",
		});

		let message = `Add a Markdown note directly to ${folder}. New notes appear here automatically.`;
		if (triaged) {
			message = `You reviewed ${triaged} ${triaged === 1 ? "card" : "cards"} this session.`;
		} else if (deck?.mode === "cards") {
			message = `In ${folder}, add a ${"#".repeat(deck.headingLevel)} heading and a **${deck.verdictField}:** ${deck.pendingValue} line beneath it. Each matching section becomes a card.`;
		}
		box.createEl("p", { cls: "st-empty-subtitle", text: message });

		if (triaged > 0 && deck) {
			const dirs: SwipeDirection[] = ["right", "up", "down", "left"];

			// Proportional session breakdown bar
			const barEl = box.createDiv({
				cls: "st-session-bar",
				attr: { "aria-hidden": "true" },
			});
			for (const d of dirs) {
				const count = this.sessionStats[d];
				if (count <= 0) continue;
				const cfg = deck.directions[d];
				const seg = barEl.createDiv({
					cls: `st-session-bar-seg st-color--${cfg.color}`,
				});
				seg.setCssProps({
					"--st-seg-weight": String(count),
				});
			}

			const statsRow = box.createDiv({ cls: "st-empty-stats" });
			for (const d of dirs) {
				const cfg = deck.directions[d];
				const count = this.sessionStats[d];
				statsRow.createSpan({
					cls: `st-stat-chip st-color--${cfg.color}${
						count === 0 ? " is-zero" : ""
					}`,
					text: `${cfg.label}: ${count}`,
				});
			}
		}

		const actions = box.createDiv({ cls: "st-empty-actions" });

		if (this.undoStack.length > 0) {
			const undoBtn = actions.createEl("button", { cls: "mod-cta", text: "Undo last swipe" });
			undoBtn.addEventListener("click", () => void this.undoLastAction());
		}

		if (deck) {
			const sinkPaths = this.plugin.vaultService.getExistingSinkNotePaths(deck);
			if (sinkPaths.length > 0) {
				const primarySink = sinkPaths[0];
				const leafName = primarySink.split("/").pop() || primarySink;
				const sinkBtn = actions.createEl("button", {
					text: `Open ${leafName}`,
				});
				sinkBtn.addEventListener("click", () => {
					void this.plugin.vaultService
						.openFileByPath(primarySink)
						.catch(() => new Notice(`Could not open ${leafName}.`));
				});
			}
		}

		if (deck) {
			const editBtn = actions.createEl("button", { text: "Edit deck" });
			editBtn.addEventListener("click", () => this.openEditDeckModal());
		}

		if (deck?.mode === "cards") {
			const promptBtn = actions.createEl("button", { text: "Copy AI prompt" });
			promptBtn.addEventListener("click", () => this.openAiPromptModal());
		}

		const refreshBtn = actions.createEl("button", {
			cls: this.undoStack.length ? "" : "mod-cta",
			text: "Refresh deck",
		});
		refreshBtn.addEventListener("click", () => void this.reloadDeck());

		if (deck?.mode === "cards" && this.zeroCardFiles.length > 0) {
			const trashBtn = actions.createEl("button", {
				text: `Trash ${this.zeroCardFiles.length} empty digest notes`,
			});
			trashBtn.addEventListener("click", () => this.openTrashEmptyModal());
		}
	}

	private attachPointerHandlers(cardEl: HTMLElement, deck: DeckConfig): void {
		let pointerId: number | null = null;
		let startX = 0;
		let startY = 0;
		let lastY = 0;
		let startTime = 0;
		let dx = 0;
		let dy = 0;
		let mode: "undecided" | "swipe" | "scroll" = "undecided";
		let scrollTarget: HTMLElement | null = null;
		let lastDirection: SwipeDirection | null = null;
		let hadThresholdMet = false;

		const resetVisuals = () => {
			cardEl.removeClass("is-dragging");
			cardEl.setCssProps({
				transform: "",
				opacity: "",
				"--st-swipe-progress": "",
			});
			delete cardEl.dataset.swipeDir;
			delete cardEl.dataset.swipeColor;
			delete cardEl.dataset.thresholdMet;
			hadThresholdMet = false;

			if (this.nextSlot) {
				this.nextSlot.el.setCssProps({
					transform: "",
					opacity: "",
				});
			}
			if (this.backSlot) {
				this.backSlot.el.setCssProps({
					transform: "",
					opacity: "",
				});
			}
			if (this.actionBarEl) {
				delete this.actionBarEl.dataset.activeDir;
				this.actionBarEl.setCssProps({ "--st-drag-progress": "" });
			}
		};

		const onPointerDown = (evt: PointerEvent) => {
			if (this.isAnimating || pointerId !== null || evt.button !== 0 || !evt.isPrimary) return;

			const target = evt.target as HTMLElement | null;
			if (
				target?.closest(
					"a, button, summary, input, textarea, select, label"
				)
			) {
				return;
			}

			pointerId = evt.pointerId;
			this.isPointerDragging = true;
			startX = evt.clientX;
			startY = evt.clientY;
			lastY = evt.clientY;
			startTime = performance.now();
			dx = 0;
			dy = 0;
			mode = "undecided";
			scrollTarget = target?.closest<HTMLElement>(".st-card-meta, .st-card-body") ?? null;
			lastDirection = null;
			hadThresholdMet = false;
		};

		const onPointerMove = (evt: PointerEvent) => {
			if (pointerId === null || evt.pointerId !== pointerId) return;

			dx = evt.clientX - startX;
			dy = evt.clientY - startY;

			if (mode === "undecided") {
				if (Math.hypot(dx, dy) < 10) return;

				const isVertical = Math.abs(dy) > Math.abs(dx) * 1.15;
				if (isVertical && scrollTarget && evt.pointerType === "touch") {
					const body = scrollTarget;
					if (body.scrollHeight > body.clientHeight + 2) {
						const atTop = body.scrollTop <= 2;
						const atBottom =
							body.scrollTop + body.clientHeight >= body.scrollHeight - 2;
						if ((dy > 0 && !atTop) || (dy < 0 && !atBottom)) {
							mode = "scroll";
							lastY = evt.clientY;
							try {
								cardEl.setPointerCapture(pointerId);
							} catch {
								// Ignore unsupported pointer capture
							}
							evt.preventDefault();
							return;
						}
					}
				}

				mode = "swipe";
				cardEl.addClass("is-dragging");
				try {
					cardEl.setPointerCapture(pointerId);
				} catch {
					// Ignore unsupported pointer capture
				}
			}

			if (mode === "scroll") {
				const body = scrollTarget;
				if (body) {
					body.scrollTop -= evt.clientY - lastY;
				}
				lastY = evt.clientY;
				evt.preventDefault();
				return;
			}

			evt.preventDefault();

			const rect = cardEl.getBoundingClientRect();
			const horizThreshold = Math.min(115, Math.max(72, rect.width * 0.27));
			const vertThreshold = Math.min(95, Math.max(64, rect.height * 0.2));

			const isHorizontal = Math.abs(dx) >= Math.abs(dy) * 0.85;
			let direction: SwipeDirection;
			let progress: number;

			if (isHorizontal) {
				direction = dx >= 0 ? "right" : "left";
				progress = Math.min(1, Math.abs(dx) / horizThreshold);
			} else {
				direction = dy >= 0 ? "down" : "up";
				progress = Math.min(1, Math.abs(dy) / vertThreshold);
			}

			lastDirection = direction;
			const thresholdMet = progress >= 1;
			if (thresholdMet && !hadThresholdMet) {
				hadThresholdMet = true;
				if (typeof navigator !== "undefined" && "vibrate" in navigator) {
					try {
						navigator.vibrate(10);
					} catch {
						// Ignore unsupported haptics
					}
				}
			} else if (!thresholdMet) {
				hadThresholdMet = false;
			}

			const rot = Math.max(-15, Math.min(15, dx * 0.042));
			cardEl.dataset.swipeDir = direction;
			cardEl.dataset.swipeColor = deck.directions[direction].color;
			if (thresholdMet) {
				cardEl.dataset.thresholdMet = "true";
			} else {
				delete cardEl.dataset.thresholdMet;
			}
			cardEl.setCssProps({
				transform: `translate3d(${dx}px, ${dy}px, 0) rotate(${rot}deg)`,
				"--st-swipe-progress": progress.toFixed(3),
			});

			// Live-link bottom action bar to current drag direction
			if (this.actionBarEl) {
				this.actionBarEl.dataset.activeDir = direction;
				this.actionBarEl.setCssProps({
					"--st-drag-progress": progress.toFixed(3),
				});
			}

			// Smoothly elevate underlying stack cards
			if (this.nextSlot) {
				const scale = 0.96 + 0.04 * progress;
				const offsetY = 10 - 10 * progress;
				const opacity = 0.86 + 0.14 * progress;
				this.nextSlot.el.setCssProps({
					transform: `scale(${scale.toFixed(3)}) translateY(${offsetY.toFixed(
						1
					)}px)`,
					opacity: opacity.toFixed(3),
				});
			}
			if (this.backSlot) {
				const scale = 0.92 + 0.04 * progress;
				const offsetY = 19 - 9 * progress;
				const opacity = 0.64 + 0.22 * progress;
				this.backSlot.el.setCssProps({
					transform: `scale(${scale.toFixed(3)}) translateY(${offsetY.toFixed(
						1
					)}px)`,
					opacity: opacity.toFixed(3),
				});
			}
		};

		const finishPointer = (evt: PointerEvent, cancelled: boolean) => {
			if (pointerId === null || evt.pointerId !== pointerId) return;

			const activeId = pointerId;
			const finishedMode = mode;
			pointerId = null;
			mode = "undecided";
			this.isPointerDragging = false;

			try {
				if (cardEl.hasPointerCapture(activeId)) {
					cardEl.releasePointerCapture(activeId);
				}
			} catch {
				// Ignore
			}

			if (finishedMode !== "swipe") return;

			if (cancelled || !lastDirection) {
				resetVisuals();
				return;
			}

			const rect = cardEl.getBoundingClientRect();
			const horizThreshold = Math.min(115, Math.max(72, rect.width * 0.27));
			const vertThreshold = Math.min(95, Math.max(64, rect.height * 0.2));
			const elapsed = Math.max(1, performance.now() - startTime);

			const isHorizontal = lastDirection === "left" || lastDirection === "right";
			const dist = isHorizontal ? Math.abs(dx) : Math.abs(dy);
			const threshold = isHorizontal ? horizThreshold : vertThreshold;
			const velocity = dist / elapsed;

			const committed = dist >= threshold || (dist >= 44 && velocity >= 0.55);

			if (committed) {
				void this.triggerSwipe(lastDirection);
			} else {
				resetVisuals();
			}
		};

		const onPointerUp = (evt: PointerEvent) => finishPointer(evt, false);
		const onPointerCancel = (evt: PointerEvent) => finishPointer(evt, true);
		// A touch is implicitly captured by the child it lands on. When the card takes the capture
		// over, that child's lostpointercapture bubbles up here; only the card's own loss ends a drag.
		const onLostCapture = (evt: PointerEvent) => {
			if (evt.target === cardEl) finishPointer(evt, true);
		};
		const onPointerLeave = (evt: PointerEvent) => {
			if (!cardEl.hasPointerCapture(evt.pointerId)) finishPointer(evt, true);
		};

		cardEl.addEventListener("pointerdown", onPointerDown);
		cardEl.addEventListener("pointermove", onPointerMove);
		cardEl.addEventListener("pointerup", onPointerUp);
		cardEl.addEventListener("pointercancel", onPointerCancel);
		cardEl.addEventListener("lostpointercapture", onLostCapture);
		cardEl.addEventListener("pointerleave", onPointerLeave);
		// Obsidian mobile skips its swipe-to-open-sidebar gesture for touches inside this.
		cardEl.dataset.ignoreSwipe = "true";

		this.pointerCleanup = () => {
			cardEl.removeEventListener("pointerdown", onPointerDown);
			cardEl.removeEventListener("pointermove", onPointerMove);
			cardEl.removeEventListener("pointerup", onPointerUp);
			cardEl.removeEventListener("pointercancel", onPointerCancel);
			cardEl.removeEventListener("lostpointercapture", onLostCapture);
			cardEl.removeEventListener("pointerleave", onPointerLeave);
			delete cardEl.dataset.ignoreSwipe;
			if (pointerId !== null && cardEl.hasPointerCapture(pointerId)) {
				cardEl.releasePointerCapture(pointerId);
			}
			pointerId = null;
		};
	}
}
