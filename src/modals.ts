import {
	App,
	FuzzySuggestModal,
	Modal,
	Notice,
	Platform,
	Setting,
	TFile,
	normalizePath,
	setIcon,
	type FuzzyMatch,
} from "obsidian";
import {
	generateAiPrompt,
	normalizeSinkHeading,
	resolveDeckTargetPath,
	slugifyVerdict,
	toPortableDeckPath,
	deckFileId,
} from "./deckConfig";
import { validateDeckPatterns } from "./parser";
import { PRESET_LIST, createDeckFromPreset } from "./presets";
import {
	DeckAlreadyExistsError,
	type DeckConfig,
	type DeckMode,
	type DirectionActionType,
	type DirectionColor,
	type DirectionConfig,
	type PresetId,
	type SortMode,
	type SwipeDirection,
} from "./types";
import type { SwipeTriageVaultService } from "./vaultService";

export function describeAction(cfg: DirectionConfig): string {
	switch (cfg.action) {
		case "move":
			if (!cfg.targetFolder) return "Choose a folder";
			return `Move to ${cfg.targetFolder === "/" ? "vault root" : cfg.targetFolder}`;
		case "append-note": {
			const path = cfg.targetNote;
			if (!path) return "Choose a note";
			return `Save to ${/\.md$/i.test(path) ? path : path + ".md"}`;
		}
		case "trash":
			return "Trash on close or deck switch";
		case "verdict":
			return `Mark as ${cfg.verdict}`;
	}
}

interface FolderChoice {
	path: string;
	displayName: string;
	meta?: string;
	isQuickSuggestion?: boolean;
}

export interface FolderSuggestOptions {
	placeholder?: string;
	includeRoot?: boolean;
	quickSuggestions?: { path: string; label: string }[];
	showNoteCounts?: boolean;
	returnFocusTo?: HTMLElement | null;
	onChoose: (folderPath: string) => void;
}

/**
 * Touch- and keyboard-friendly fuzzy folder picker backed by a single snapshot of vault folders.
 */
export class FolderSuggestModal extends FuzzySuggestModal<FolderChoice> {
	private vaultService: SwipeTriageVaultService;
	private options: FolderSuggestOptions;
	private items: FolderChoice[];

	constructor(
		app: App,
		vaultService: SwipeTriageVaultService,
		options: FolderSuggestOptions
	) {
		super(app);
		this.vaultService = vaultService;
		this.options = options;
		this.items = this.buildItems();
		this.setPlaceholder(options.placeholder || "Choose a folder...");
		this.setInstructions([
			{ command: "↑↓", purpose: "to navigate" },
			{ command: "↵", purpose: "to select" },
			{ command: "esc", purpose: "to cancel" },
		]);
	}

	private buildItems(): FolderChoice[] {
		const items: FolderChoice[] = [];
		const seen = new Set<string>();

		for (const quick of this.options.quickSuggestions ?? []) {
			const key = quick.path.toLowerCase();
			if (seen.has(key)) continue;
			seen.add(key);
			items.push({
				path: quick.path,
				displayName: quick.path,
				meta: quick.label,
				isQuickSuggestion: true,
			});
		}

		const folders = this.vaultService.listVaultFolders();
		for (const folder of folders) {
			const key = folder.path.toLowerCase();
			if (seen.has(key)) continue;
			seen.add(key);

			let meta: string | undefined;
			if (this.options.showNoteCounts) {
				const parts: string[] = [];
				parts.push(
					folder.noteCount === 1
						? "1 note"
						: `${folder.noteCount} notes`
				);
				if (folder.hasDeckFile) {
					parts.push("has deck");
				}
				meta = parts.join(" · ");
			} else if (folder.hasDeckFile) {
				meta = "deck folder";
			}

			items.push({
				path: folder.path,
				displayName: folder.path,
				meta,
			});
		}

		if (this.options.includeRoot) {
			const rootSummary = this.vaultService.getFolderSummary("/");
			const parts: string[] = [];
			if (this.options.showNoteCounts && rootSummary) {
				parts.push(
					rootSummary.noteCount === 1
						? "1 note"
						: `${rootSummary.noteCount} notes`
				);
			}
			if (rootSummary?.hasDeckFile) {
				parts.push("has deck");
			}
			items.push({
				path: "/",
				displayName: "Vault root (/)",
				meta: parts.length > 0 ? parts.join(" · ") : undefined,
			});
		}

		return items;
	}

	getItems(): FolderChoice[] {
		return this.items;
	}

	getItemText(item: FolderChoice): string {
		return item.displayName;
	}

	override renderSuggestion(match: FuzzyMatch<FolderChoice>, el: HTMLElement): void {
		const item = match.item;
		const row = el.createDiv({ cls: "st-suggest-row" });
		const iconEl = row.createSpan({ cls: "st-suggest-icon" });
		setIcon(iconEl, item.isQuickSuggestion ? "folder-plus" : "folder");
		row.createSpan({ cls: "st-suggest-title", text: item.displayName });
		if (item.meta) {
			row.createSpan({ cls: "st-suggest-meta", text: item.meta });
		}
	}

	onChooseItem(item: FolderChoice): void {
		this.options.onChoose(item.path);
	}

	override onClose(): void {
		super.onClose();
		const target = this.options.returnFocusTo;
		if (target && target.isConnected) {
			window.setTimeout(() => {
				if (target.isConnected) target.focus();
			}, 0);
		}
	}
}

/**
 * Touch- and keyboard-friendly fuzzy note picker backed by a single snapshot of vault notes.
 */
export class NoteSuggestModal extends FuzzySuggestModal<string> {
	private items: string[];
	private onChoose: (notePath: string) => void;
	private returnFocusTo?: HTMLElement | null;

	constructor(
		app: App,
		vaultService: SwipeTriageVaultService,
		onChoose: (notePath: string) => void,
		returnFocusTo?: HTMLElement | null
	) {
		super(app);
		this.items = vaultService.listVaultNotes();
		this.onChoose = onChoose;
		this.returnFocusTo = returnFocusTo;
		this.setPlaceholder("Choose a note to append saved links to...");
	}

	getItems(): string[] {
		return this.items;
	}

	getItemText(item: string): string {
		return item;
	}

	override renderSuggestion(match: FuzzyMatch<string>, el: HTMLElement): void {
		const row = el.createDiv({ cls: "st-suggest-row" });
		const iconEl = row.createSpan({ cls: "st-suggest-icon" });
		setIcon(iconEl, "file-text");
		row.createSpan({ cls: "st-suggest-title", text: match.item });
	}

	onChooseItem(item: string): void {
		this.onChoose(item);
	}

	override onClose(): void {
		super.onClose();
		const target = this.returnFocusTo;
		if (target && target.isConnected) {
			window.setTimeout(() => {
				if (target.isConnected) target.focus();
			}, 0);
		}
	}
}

interface DirectionDraft {
	label: string;
	verdict: string;
	verdictCustom: boolean;
	color: DirectionColor;
	action: DirectionActionType;
	/** Remembers the notes-mode action (`move`/`trash`) when temporarily switching to `cards` mode. */
	savedNotesAction?: DirectionActionType;
	targetFolder: string;
	targetNote: string;
	targetHeading: string;
}

const DIRECTION_ORDER: { dir: SwipeDirection; title: string }[] = [
	{ dir: "right", title: "Swipe right" },
	{ dir: "left", title: "Swipe left" },
	{ dir: "up", title: "Swipe up" },
	{ dir: "down", title: "Swipe down" },
];

const COLOR_OPTIONS: { id: DirectionColor; label: string }[] = [
	{ id: "green", label: "Green" },
	{ id: "red", label: "Red" },
	{ id: "blue", label: "Blue" },
	{ id: "orange", label: "Orange" },
	{ id: "purple", label: "Purple" },
	{ id: "muted", label: "Neutral" },
];

const ACTION_OPTIONS_NOTES: { id: DirectionActionType; label: string }[] = [
	{ id: "move", label: "Move to folder" },
	{ id: "append-note", label: "Save link to note" },
	{ id: "verdict", label: "Mark status only" },
	{ id: "trash", label: "Move to trash" },
];

const ACTION_OPTIONS_CARDS: { id: DirectionActionType; label: string }[] = [
	{ id: "verdict", label: "Mark status only" },
	{ id: "append-note", label: "Save item to note" },
];

function normalizeFolderInput(raw: string): string {
	const trimmed = raw.trim();
	if (!trimmed) return "";
	if (trimmed === "/") return "/";
	return trimmed.replace(/^\/+|\/+$/g, "");
}

function deckFolderPathFromInput(input: string): string {
	const normalized = normalizeFolderInput(input);
	return normalized === "/" ? "" : normalized;
}

function createDirectionDraftsFromDeck(
	deck: DeckConfig,
	preserveExistingVerdicts: boolean
): Record<SwipeDirection, DirectionDraft> {
	const folder = deck.folderPath.trim().replace(/^\/+|\/+$/g, "");
	const build = (dir: SwipeDirection): DirectionDraft => {
		const cfg = deck.directions[dir];
		const autoSlug = slugifyVerdict(cfg.label, dir);
		const verdict = cfg.verdict.trim();
		const allowEmptyMoveVerdict = preserveExistingVerdicts && cfg.action === "move";
		return {
			label: cfg.label,
			verdict: allowEmptyMoveVerdict ? verdict : verdict || autoSlug,
			verdictCustom: preserveExistingVerdicts
				? true
				: Boolean(verdict && verdict.toLowerCase() !== autoSlug),
			color: cfg.color,
			action: cfg.action,
			targetFolder:
				cfg.targetFolderSpec ??
				(cfg.targetFolder ? toPortableDeckPath(folder, cfg.targetFolder) : ""),
			targetNote:
				cfg.targetNoteSpec ??
				(cfg.targetNote ? toPortableDeckPath(folder, cfg.targetNote) : ""),
			targetHeading: cfg.targetHeading || "## Saved items",
		};
	};
	return {
		left: build("left"),
		down: build("down"),
		right: build("right"),
		up: build("up"),
	};
}

export interface DeckSetupModalOptions {
	openModal: (modal: Modal) => void;
	/** When set, opens in Edit mode pre-filled with this deck's configuration. */
	existingDeck?: DeckConfig;
	/** Optional initial folder when creating a new deck (e.g., from folder menu or picker). */
	initialFolderPath?: string;
	/** Called after `_deck.md` and target folders/notes are created/saved. */
	onSaved?: (deck: DeckConfig, previousDeckId?: string) => void | Promise<void>;
}

/**
 * Visual, mobile-friendly deck setup & editor modal.
 * Lets users pick any vault folder and customize all 4 swipe labels, colors, actions,
 * and destination folders/notes without ever editing YAML by hand.
 */
export class DeckSetupModal extends Modal {
	private vaultService: SwipeTriageVaultService;
	private options: DeckSetupModalOptions;
	private isEditing: boolean;
	private folderLocked: boolean;
	private originalDeckFile: ReturnType<SwipeTriageVaultService["getExistingDeckFile"]>;
	private preset: PresetId = "inbox";
	/** Displayed folder input value: "" = empty/unset, "/" = vault root, "Inbox" = folder path. */
	private folderInput: string;
	private deckName: string;
	private nameManuallyEdited: boolean;
	private mode: DeckMode;
	private defaultSort: SortMode;
	private headingLevel: 2 | 3;
	private verdictField: string;
	private pendingValue: string;
	private reviewedStatus: string;
	private filePattern: string;
	private excludePattern: string;
	private directions: Record<SwipeDirection, DirectionDraft>;
	private includeSamples: boolean;
	private samplesManuallyToggled = false;
	private overwriteExisting = false;
	private isSaving = false;

	// Live DOM handles
	private folderInputEl: HTMLInputElement | null = null;
	private nameInputEl: HTMLInputElement | null = null;
	private folderStatusEl: HTMLElement | null = null;
	private existingNoticeEl: HTMLElement | null = null;
	private presetDrafts = new Map<PresetId, ReturnType<DeckSetupModal["snapshotPreset"]>>();
	private folderChosen = false;
	private modeHintEl: HTMLElement | null = null;
	private directionRows = new Map<SwipeDirection, HTMLDetailsElement>();
	private directionsListEl: HTMLElement | null = null;
	private advancedEl: HTMLElement | null = null;
	private includePatternEl?: HTMLInputElement;
	private excludePatternEl?: HTMLInputElement;
	private samplesToggle: { setValue: (v: boolean) => void } | null = null;
	private saveBtnEl: HTMLButtonElement | null = null;
	private errorEl: HTMLElement | null = null;

	constructor(
		app: App,
		vaultService: SwipeTriageVaultService,
		options: DeckSetupModalOptions
	) {
		super(app);
		this.vaultService = vaultService;
		this.options = options;

		const existing = options.existingDeck;
		this.isEditing = Boolean(existing);
		this.folderLocked = Boolean(existing && existing.source === "deck-file");
		this.originalDeckFile = this.folderLocked && existing
			? this.vaultService.getExistingDeckFile(existing.folderPath)
			: null;

		if (existing) {
			const cleaned = existing.folderPath.trim().replace(/^\/+|\/+$/g, "");
			this.folderInput = cleaned || "/";
			this.deckName = existing.name;
			this.nameManuallyEdited = true;
			this.mode = existing.mode;
			this.defaultSort = existing.defaultSort;
			this.headingLevel = existing.headingLevel;
			this.verdictField = existing.verdictField;
			this.pendingValue = existing.pendingValue;
			this.reviewedStatus = existing.reviewedStatus;
			this.filePattern = existing.filePattern;
			this.excludePattern = existing.excludePattern;
			this.directions = createDirectionDraftsFromDeck(existing, true);
			this.includeSamples = false;
			this.overwriteExisting = false;
			return;
		}

		const normalizedInitial =
			options.initialFolderPath !== undefined
				? normalizeFolderInput(options.initialFolderPath)
				: PRESET_LIST[0].defaultFolder;
		const effectiveFolder = deckFolderPathFromInput(
			normalizedInitial || PRESET_LIST[0].defaultFolder
		);
		const base = createDeckFromPreset("inbox", effectiveFolder);
		this.folderInput = normalizedInitial || PRESET_LIST[0].defaultFolder;
		this.deckName =
			options.initialFolderPath !== undefined
				? effectiveFolder
					? effectiveFolder.split("/").pop() || PRESET_LIST[0].name
					: "Vault root"
				: PRESET_LIST[0].name;
		this.nameManuallyEdited = false;
		this.mode = base.mode;
		this.defaultSort = base.defaultSort;
		this.headingLevel = base.headingLevel;
		this.verdictField = base.verdictField;
		this.pendingValue = base.pendingValue;
		this.reviewedStatus = base.reviewedStatus;
		this.filePattern = base.filePattern;
		this.excludePattern = base.excludePattern;
		this.directions = createDirectionDraftsFromDeck(base, false);

		const summary = this.folderInput
			? this.vaultService.getFolderSummary(this.folderInput)
			: null;
		this.includeSamples = !(summary && summary.noteCount > 0);
	}

	onOpen(): void {
		this.setTitle(this.isEditing ? "Edit swipe deck" : "Set up a swipe folder");

		const { contentEl } = this;
		contentEl.empty();
		contentEl.addClass("st-modal", "st-setup-modal");
		this.modalEl.addClass("st-setup-modal-container");

		const body = contentEl.createDiv({ cls: "st-setup-modal-body" });

		body.addEventListener("input", () => this.clearError());
		this.renderFolderSection(body);
		if (!this.isEditing) {
			new Setting(body)
				.setClass("st-samples")
				.setName("Add sample cards")
				.addToggle((toggle) => {
					this.samplesToggle = toggle;
					toggle.setValue(this.includeSamples).onChange((value) => this.onSamplesChanged(value));
				});
			this.renderPresetPicker(body);
		}

		const heading = body.createDiv({ cls: "st-setup-heading", text: "Swipe actions" });
		heading.createSpan({ text: "Select a row to edit" });
		this.directionsListEl = body.createDiv({ cls: "st-dir-editor-list" });
		this.renderDirectionEditors();
		this.modeHintEl = body.createDiv({ cls: "st-mode-hint" });
		this.renderSummaryPreview();

		// Collapsible advanced options
		const advDetails = body.createEl("details", { cls: "st-advanced-details" });
		const advSummary = advDetails.createEl("summary", { cls: "st-advanced-summary" });
		const chev = advSummary.createSpan({ cls: "st-how-chevron" });
		setIcon(chev, "chevron-right");
		advSummary.createSpan({ text: "Advanced options" });
		this.advancedEl = advDetails.createDiv({ cls: "st-advanced-body" });
		this.renderAdvancedOptions();

		// Sticky footer so primary action is always reachable on mobile without scrolling
		const footer = contentEl.createDiv({ cls: "st-modal-footer" });
		this.errorEl = footer.createDiv({
			cls: "st-settings-error st-hidden",
			attr: { role: "alert" },
		});

		const actions = footer.createDiv({ cls: "st-modal-actions" });
		const savedIn = actions.createSpan({ cls: "st-save-location" });
		setIcon(savedIn.createSpan(), "file-text");
		savedIn.createSpan({ text: "Settings live in _deck.md" });
		const cancelBtn = actions.createEl("button", {
			text: "Cancel",
			attr: { type: "button" },
		});
		cancelBtn.addEventListener("click", () => this.close());

		const saveBtn = actions.createEl("button", {
			text: this.defaultSubmitLabel(),
			cls: "mod-cta",
			attr: { type: "button" },
		});
		this.saveBtnEl = saveBtn;
		saveBtn.addEventListener("click", () => {
			void this.handleSave(saveBtn);
		});

		this.updateFolderStatusAndExistingState();
	}

	private defaultSubmitLabel(): string {
		return this.isEditing ? "Save changes" : "Set up & open deck";
	}

	private renderSummaryPreview(): void {
		if (this.modeHintEl) {
			const hashes = "#".repeat(this.headingLevel);
			this.modeHintEl.setText(this.mode === "notes"
				? "One card per note. Setup creates any missing folders and notes."
				: `Each ${hashes} heading needs a **${this.verdictField || "Verdict"}:** ${this.pendingValue || "pending"} line to appear as a card.`);
		}
		for (const [dir, row] of this.directionRows) {
			const draft = this.directions[dir];
			const label = draft.label.trim();
			row.querySelector(".st-dir-name")?.setText(label || "Name required");
			const detail = row.querySelector(".st-dir-result");
			if (!detail) continue;
			const { config: cfg } = this.buildDirection(dir);
			detail.toggleClass("is-invalid", !cfg);
			detail.setText(cfg ? describeAction(cfg) : label ? "Check destination" : "Enter a swipe name");
		}
	}

	private renderFolderSection(container: HTMLElement): void {
		const fields = container.createDiv({ cls: "st-setup-fields" });
		if (this.folderLocked) {
			const locked = fields.createDiv({ cls: "st-locked-folder" });
			locked.createDiv({ cls: "st-setup-heading", text: "Deck folder" });
			const path = locked.createDiv({ cls: "st-locked-path" });
			setIcon(path.createSpan(), "folder");
			path.createSpan({ text: this.folderInput || "/" });
		} else {
			const folderSetting = new Setting(fields).setName("Folder to swipe");
			folderSetting.settingEl.addClass("st-folder-picker-setting");

			folderSetting.addText((text) => {
				this.folderInputEl = text.inputEl;
				text.inputEl.setAttribute("aria-label", "Folder to swipe");
				text
					.setPlaceholder("Inbox, Triage-Inbox, or /")
					.setValue(this.folderInput)
					.onChange((value) => {
						this.applyFolderPathChange(value);
					});
			});

			folderSetting.addButton((btn) => {
				btn
					.setButtonText("Browse")
					.setTooltip("Pick a folder from your vault")
					.onClick(() => {
						this.options.openModal(new FolderSuggestModal(this.app, this.vaultService, {
							placeholder: "Choose a folder",
							includeRoot: true,
							showNoteCounts: true,
							returnFocusTo: btn.buttonEl,
							onChoose: (chosen) => {
								this.applyFolderPathChange(chosen, true);
								if (this.folderInputEl) {
									this.folderInputEl.value = chosen;
								}
							},
						}));
					});
			});

			this.folderStatusEl = container.createDiv({ cls: "st-folder-status", attr: { role: "status" } });
			this.existingNoticeEl = container.createDiv({
				cls: "st-existing-deck-banner st-hidden",
			});
		}

		new Setting(fields)
			.setName("Deck name")
			.addText((text) => {
				this.nameInputEl = text.inputEl;
				text.inputEl.setAttribute("aria-label", "Deck name");
				text
					.setPlaceholder("Inbox triage")
					.setValue(this.deckName)
					.onChange((value) => {
						this.deckName = value;
						this.nameManuallyEdited = Boolean(value.trim());
					});
			});
	}

	private renderPresetPicker(container: HTMLElement): void {
		const wrap = container.createDiv({ cls: "st-template-section" });
		wrap.createDiv({ cls: "st-setup-heading", text: "Starter template" });
		const row = wrap.createDiv({
			cls: "st-template-pills",
			attr: { role: "group", "aria-label": "Starter template" },
		});

		const buttons = new Map<PresetId, HTMLButtonElement>();
		const syncActive = () => {
			for (const [id, btn] of buttons.entries()) {
				const active = id === this.preset;
				btn.toggleClass("is-active", active);
				btn.setAttribute("aria-pressed", String(active));
			}
		};

		for (const meta of PRESET_LIST) {
			const btn = row.createEl("button", {
				cls: "st-template-pill",
				attr: { type: "button" },
			});
			const icon = {
				inbox: "inbox",
				"reading-queue": "book-open",
				"ai-digest": "list-tree",
			}[meta.id];
			setIcon(btn.createSpan(), icon);
			btn.createSpan({ text: meta.name });
			btn.addEventListener("click", () => {
				this.applyPreset(meta.id);
				syncActive();
			});
			buttons.set(meta.id, btn);
		}
		syncActive();
	}

	private snapshotPreset() {
		return {
			mode: this.mode, defaultSort: this.defaultSort, headingLevel: this.headingLevel,
			verdictField: this.verdictField, pendingValue: this.pendingValue,
			reviewedStatus: this.reviewedStatus, filePattern: this.filePattern,
			excludePattern: this.excludePattern, directions: this.directions,
		};
	}

	private applyPreset(nextPreset: PresetId): void {
		if (this.preset === nextPreset) return;
		this.presetDrafts.set(this.preset, this.snapshotPreset());
		const prevMeta = PRESET_LIST.find((p) => p.id === this.preset);
		const nextMeta = PRESET_LIST.find((p) => p.id === nextPreset);
		this.preset = nextPreset;

		if (
			nextMeta &&
			!this.folderChosen && this.options.initialFolderPath === undefined &&
			(!prevMeta || this.folderInput === prevMeta.defaultFolder)
		) {
			this.folderInput = nextMeta.defaultFolder;
			if (this.folderInputEl) this.folderInputEl.value = this.folderInput;
		}
		if (
			nextMeta &&
			!this.nameManuallyEdited &&
			(!prevMeta || this.deckName === prevMeta.name)
		) {
			this.deckName = nextMeta.name;
			if (this.nameInputEl) this.nameInputEl.value = this.deckName;
		}

		const saved = this.presetDrafts.get(nextPreset);
		if (saved) {
			Object.assign(this, saved);
		} else {
			const sample = createDeckFromPreset(nextPreset, deckFolderPathFromInput(this.folderInput));
			this.mode = sample.mode;
			this.defaultSort = sample.defaultSort;
			this.headingLevel = sample.headingLevel;
			this.verdictField = sample.verdictField;
			this.pendingValue = sample.pendingValue;
			this.reviewedStatus = sample.reviewedStatus;
			this.filePattern = sample.filePattern;
			this.excludePattern = sample.excludePattern;
			this.directions = createDirectionDraftsFromDeck(sample, false);
		}
		this.overwriteExisting = false;
		this.updateSampleDefault();
		this.renderDirectionEditors();
		this.renderSummaryPreview();
		this.renderAdvancedOptions();
		this.updateFolderStatusAndExistingState();
	}

	private applyFolderPathChange(rawValue: string, fromPicker = false): void {
		this.folderChosen = true;
		const prevFolder = deckFolderPathFromInput(this.folderInput);
		const prevWasRoot = this.folderInput === "/";
		const normalized = normalizeFolderInput(rawValue);
		this.folderInput = normalized;
		this.overwriteExisting = false;

		const nextFolder = deckFolderPathFromInput(normalized);
		if (!this.nameManuallyEdited || fromPicker) {
			const prevDefaultName = prevWasRoot
				? "Vault root"
				: prevFolder.split("/").pop() || "";
			if (
				!this.nameManuallyEdited ||
				!this.deckName.trim() ||
				this.deckName === prevDefaultName
			) {
				if (normalized === "/") {
					this.deckName = "Vault root";
				} else if (nextFolder) {
					this.deckName = nextFolder.split("/").pop() || "Vault root";
				}
				if (this.nameInputEl) this.nameInputEl.value = this.deckName;
			}
		}

		this.updateSampleDefault();
		this.renderSummaryPreview();
		this.updateFolderStatusAndExistingState();
	}

	private onSamplesChanged(value: boolean): void {
		// Obsidian also calls onChange for programmatic setValue updates.
		if (value === this.includeSamples) return;
		this.includeSamples = value;
		this.samplesManuallyToggled = true;
	}

	private updateSampleDefault(): void {
		if (this.isEditing || this.samplesManuallyToggled) return;
		this.includeSamples = !this.folderInput || !this.vaultService.getFolderSummary(this.folderInput)?.noteCount;
		this.samplesToggle?.setValue(this.includeSamples);
	}

	private updateFolderStatusAndExistingState(): void {
		this.clearError();

		if (this.folderStatusEl) {
			this.folderStatusEl.empty();
			const input = this.folderInput;
			if (!input) {
				this.folderStatusEl.createSpan({
					cls: "st-folder-pill st-folder-pill--warn",
					text: "Choose a folder (or enter / for vault root)",
				});
			} else if (input.split(/[\\/]/).includes("..")) {
				this.folderStatusEl.createSpan({
					cls: "st-folder-pill st-folder-pill--warn",
					text: "Folder must be inside your vault",
				});
			} else {
				const summary = this.vaultService.getFolderSummary(input);
				if (summary) {
					const noteLabel =
						summary.noteCount === 1
							? "1 Markdown note"
							: `${summary.noteCount} Markdown notes`;
					this.folderStatusEl.createSpan({
						cls:
							summary.noteCount > 0
								? "st-folder-pill st-folder-pill--ready"
								: "st-folder-pill",
						text:
							summary.noteCount > 0
								? `${noteLabel} in this folder · Subfolders excluded`
								: "No Markdown notes directly in this folder",
					});
				} else {
					this.folderStatusEl.createSpan({
						cls: "st-folder-pill",
						text: "This folder will be created when you save.",
					});
				}
			}
		}

		if (!this.existingNoticeEl || !this.saveBtnEl || this.isSaving || this.folderLocked) {
			return;
		}

		this.existingNoticeEl.empty();
		const targetFolder = deckFolderPathFromInput(this.folderInput);
		const existingFile = this.folderInput
			? this.vaultService.getExistingDeckFile(targetFolder)
			: null;

		if (!existingFile) {
			this.existingNoticeEl.addClass("st-hidden");
			this.overwriteExisting = false;
			this.saveBtnEl.disabled = false;
			this.saveBtnEl.setText(this.defaultSubmitLabel());
			return;
		}

		this.existingNoticeEl.removeClass("st-hidden");
		const existingDeck = this.vaultService.getExistingDeckConfig(targetFolder);
		this.existingNoticeEl.createEl("p", {
			cls: "st-existing-deck-title",
			text: existingDeck
				? `This folder already has a deck (${existingFile.path}).`
				: `A note already exists at ${existingFile.path}.`,
		});

		const existingActions = this.existingNoticeEl.createDiv({
			cls: "st-existing-deck-actions",
		});

		if (existingDeck) {
			const openDeckBtn = existingActions.createEl("button", {
				text: "Open deck",
				cls: "mod-cta",
				attr: { type: "button" },
			});
			openDeckBtn.addEventListener("click", () => {
				this.close();
				void Promise.resolve(this.options.onSaved?.(existingDeck)).catch((err) => {
					console.error("Swipe Triage: failed to open existing deck", err);
					new Notice("Could not open the existing deck.");
				});
			});

			const editExistingBtn = existingActions.createEl("button", {
				text: "Edit existing deck",
				attr: { type: "button" },
			});
			editExistingBtn.addEventListener("click", () => {
				this.close();
				this.options.openModal(new DeckSetupModal(this.app, this.vaultService, {
					openModal: this.options.openModal,
					existingDeck,
					onSaved: this.options.onSaved,
				}));
			});
		} else {
			const openFileBtn = existingActions.createEl("button", {
				text: "Open _deck.md",
				attr: { type: "button" },
			});
			openFileBtn.addEventListener("click", () => {
				void this.vaultService
					.openFileByPath(existingFile.path)
					.then(() => this.close())
					.catch(() => new Notice("Could not open existing _deck.md."));
			});
		}

		new Setting(this.existingNoticeEl)
			.setName("Replace existing _deck.md")
			.setDesc("Overwrite the existing file with these deck settings.")
			.addToggle((toggle) => {
				toggle.setValue(this.overwriteExisting).onChange((value) => {
					this.overwriteExisting = value;
					if (this.saveBtnEl) {
						this.saveBtnEl.disabled = !value;
						this.saveBtnEl.setText(
							value ? "Replace & open deck" : this.defaultSubmitLabel()
						);
					}
				});
			});

		this.saveBtnEl.disabled = !this.overwriteExisting;
		this.saveBtnEl.setText(
			this.overwriteExisting ? "Replace & open deck" : this.defaultSubmitLabel()
		);
	}

	private renderDirectionEditors(): void {
		if (!this.directionsListEl) return;
		this.directionsListEl.empty();
		this.directionRows.clear();

		const actionOptions =
			this.mode === "cards" ? ACTION_OPTIONS_CARDS : ACTION_OPTIONS_NOTES;

		for (const { dir, title } of DIRECTION_ORDER) {
			const draft = this.directions[dir];
			const card = this.directionsListEl.createEl("details", {
				cls: `st-dir-card st-color--${draft.color}`,
				attr: { name: "st-direction" },
			});
			this.directionRows.set(dir, card);
			card.addEventListener("toggle", () => {
				if (card.open && card.isConnected) card.scrollIntoView({ block: "nearest" });
			});
			const summary = card.createEl("summary", { cls: "st-dir-summary" });
			setIcon(summary.createSpan({ cls: "st-dir-arrow" }), `arrow-${dir}`);
			summary.createSpan({ cls: "st-sr-only", text: title });
			summary.createSpan({ cls: "st-dir-name" });
			summary.createSpan({ cls: "st-dir-result" });
			setIcon(summary.createSpan({ cls: "st-how-chevron" }), "chevron-right");

			const editor = card.createDiv({ cls: "st-dir-editor" });
			const header = editor.createDiv({ cls: "st-dir-card-header" });
			const name = header.createEl("label", { cls: "st-dir-field" });
			name.createSpan({ cls: "st-dir-field-label", text: `${title} name` });
			let verdictInputEl: HTMLInputElement | null = null;

			const labelInput = name.createEl("input", {
				cls: "st-dir-label-input",
				type: "text",
				value: draft.label,
				attr: {
					placeholder: "Swipe name",
					"aria-label": `${title} name`,
				},
			});
			labelInput.addEventListener("input", () => {
				draft.label = labelInput.value;
				if (!draft.verdictCustom) {
					const derived = slugifyVerdict(draft.label, dir);
					draft.verdict = derived;
					if (verdictInputEl) {
						verdictInputEl.value = derived;
						verdictInputEl.placeholder = derived;
					}
				} else if (verdictInputEl) {
					verdictInputEl.placeholder = slugifyVerdict(draft.label, dir);
				}
				this.renderSummaryPreview();
			});

			const colors = header.createDiv({ cls: "st-dir-field" });
			colors.createSpan({ cls: "st-dir-field-label", text: "Color" });
			const swatches = colors.createDiv({
				cls: "st-color-swatches",
				attr: { role: "group", "aria-label": `${title} color` },
			});
			const swatchBtns: HTMLButtonElement[] = [];
			for (const colorOpt of COLOR_OPTIONS) {
				const dotBtn = swatches.createEl("button", {
					cls: `st-color-swatch st-color--${colorOpt.id}${
						draft.color === colorOpt.id ? " is-selected" : ""
					}`,
					attr: {
						type: "button",
						"aria-label": colorOpt.label,
						"aria-pressed": String(draft.color === colorOpt.id),
						title: colorOpt.label,
					},
				});
				dotBtn.addEventListener("click", () => {
					card.removeClass(`st-color--${draft.color}`);
					draft.color = colorOpt.id;
					card.addClass(`st-color--${draft.color}`);
					for (const b of swatchBtns) {
						const selected = b === dotBtn;
						b.toggleClass("is-selected", selected);
						b.setAttribute("aria-pressed", String(selected));
					}
					this.renderSummaryPreview();
				});
				swatchBtns.push(dotBtn);
			}

			// Controls row: Action selector + contextual destination field
			const controls = editor.createDiv({ cls: "st-dir-card-controls" });
			const actionWrap = controls.createDiv({ cls: "st-dir-field" });
			actionWrap.createEl("label", {
				cls: "st-dir-field-label",
				text: "Action",
			});
			const actionSelect = actionWrap.createEl("select", {
				cls: "dropdown st-dir-select",
				attr: { "aria-label": `${title} action` },
			});
			for (const opt of actionOptions) {
				const optEl = actionSelect.createEl("option", {
					value: opt.id,
					text: opt.label,
				});
				if (draft.action === opt.id) optEl.selected = true;
			}

			const destContainer = controls.createDiv({ cls: "st-dir-dest-wrap" });

			const hint = editor.createDiv({ cls: "st-dir-hint" });
			const renderDestination = () => {
				hint.setText(draft.action === "move" || draft.action === "append-note"
					? "Start with ./ for a path inside this deck. Other paths start at the vault root."
					: draft.action === "verdict" ? "The note stays in place and leaves the queue." : "");
				destContainer.empty();
				verdictInputEl = null;

				if (draft.action === "move") {
					const field = destContainer.createDiv({ cls: "st-dir-field" });
					field.createEl("label", {
						cls: "st-dir-field-label",
						text: "Destination folder",
					});
					const inputRow = field.createDiv({ cls: "st-input-with-btn" });
					const folderInput = inputRow.createEl("input", {
						type: "text",
						value: draft.targetFolder,
						attr: {
							placeholder: `./${draft.label.trim() || "Sorted"}`,
							"aria-label": `${title} destination folder`,
						},
					});
					folderInput.addEventListener("input", () => {
						draft.targetFolder = folderInput.value.trim();
						this.renderSummaryPreview();
					});

					const browseBtn = inputRow.createEl("button", {
						cls: "st-browse-btn",
						attr: {
							type: "button",
							"aria-label": `Browse folders for ${title}`,
						},
					});
					const icon = browseBtn.createSpan({ cls: "st-browse-btn-icon" });
					setIcon(icon, "folder");
					browseBtn.createSpan({ text: "Browse" });
					browseBtn.addEventListener("click", () => {
						const suggestedLeaf = draft.label.trim() || "Sorted";
						const quickPath = `./${suggestedLeaf}`;
						this.options.openModal(new FolderSuggestModal(this.app, this.vaultService, {
							placeholder: `Pick destination folder for "${draft.label || title}"...`,
							includeRoot: true,
							showNoteCounts: false,
							returnFocusTo: browseBtn,
							quickSuggestions: [
								{
									path: quickPath,
									label: "Subfolder inside this deck",
								},
							],
							onChoose: (chosen) => {
								const deckFolder = deckFolderPathFromInput(this.folderInput);
								const nextPath =
									chosen === "/" || chosen.startsWith("./")
										? chosen
										: toPortableDeckPath(deckFolder, chosen);
								draft.targetFolder = nextPath;
								folderInput.value = nextPath;
								this.renderSummaryPreview();
							},
						}));
					});
					return;
				}

				if (draft.action === "append-note") {
					const noteField = destContainer.createDiv({ cls: "st-dir-field" });
					noteField.createEl("label", {
						cls: "st-dir-field-label",
						text: "Target note",
					});
					const inputRow = noteField.createDiv({ cls: "st-input-with-btn" });
					const noteInput = inputRow.createEl("input", {
						type: "text",
						value: draft.targetNote,
						attr: {
							placeholder: "./saved.md",
							"aria-label": `${title} target note`,
						},
					});
					noteInput.addEventListener("input", () => {
						draft.targetNote = noteInput.value.trim();
						this.renderSummaryPreview();
					});

					const browseBtn = inputRow.createEl("button", {
						cls: "st-browse-btn",
						attr: {
							type: "button",
							"aria-label": `Browse notes for ${title}`,
						},
					});
					const icon = browseBtn.createSpan({ cls: "st-browse-btn-icon" });
					setIcon(icon, "file-text");
					browseBtn.createSpan({ text: "Browse" });
					browseBtn.addEventListener("click", () => {
						this.options.openModal(new NoteSuggestModal(
							this.app,
							this.vaultService,
							(chosen) => {
								const deckFolder = deckFolderPathFromInput(this.folderInput);
								const portable = toPortableDeckPath(deckFolder, chosen);
								draft.targetNote = portable;
								noteInput.value = portable;
								this.renderSummaryPreview();
							},
							browseBtn
						));
					});

					const headingField = destContainer.createDiv({ cls: "st-dir-field" });
					headingField.createEl("label", {
						cls: "st-dir-field-label",
						text: "Section heading",
					});
					const headingInput = headingField.createEl("input", {
						type: "text",
						value: draft.targetHeading,
						attr: {
							placeholder: "## Saved items",
							"aria-label": `${title} section heading`,
						},
					});
					headingInput.addEventListener("input", () => {
						draft.targetHeading = headingInput.value;
					});
					return;
				}

				if (draft.action === "trash") {
					destContainer.createDiv({
						cls: "st-dir-hint",
						text: "Moves the note to trash when you switch decks or close the view. Undo works until then.",
					});
					return;
				}

				// verdict-only
				const verdictField = destContainer.createDiv({ cls: "st-dir-field" });
				verdictField.createEl("label", {
					cls: "st-dir-field-label",
					text: "Status value saved on card",
				});
				verdictInputEl = verdictField.createEl("input", {
					type: "text",
					value: draft.verdict,
					attr: {
						placeholder: slugifyVerdict(draft.label, dir),
						"aria-label": `${title} status value`,
					},
				});
				verdictInputEl.addEventListener("input", () => {
					draft.verdict = verdictInputEl?.value.trim() ?? "";
					draft.verdictCustom = Boolean(draft.verdict);
					this.renderSummaryPreview();
				});
			};

			actionSelect.addEventListener("change", () => {
				const nextAction = actionSelect.value as DirectionActionType;
				draft.action = nextAction;
				if (this.mode === "notes") {
					draft.savedNotesAction = nextAction;
				}
				if (nextAction === "move" && !draft.targetFolder.trim()) {
					draft.targetFolder = `./${draft.label.trim() || "Sorted"}`;
				}
				if (nextAction === "append-note") {
					if (!draft.targetNote.trim()) draft.targetNote = "./saved.md";
					if (!draft.targetHeading.trim()) draft.targetHeading = "## Saved items";
				}
				renderDestination();
				this.renderSummaryPreview();
			});

			renderDestination();
		}
	}

	private renderAdvancedOptions(): void {
		if (!this.advancedEl) return;
		this.advancedEl.empty();

		new Setting(this.advancedEl)
			.setName("Card mode")
			.setDesc("Choose whether each note is one card, or each note contains multiple ## sections.")
			.addDropdown((dd) => {
				dd.addOption("notes", "One note per card");
				dd.addOption("cards", "Multiple cards per note");
				dd.setValue(this.mode).onChange((value) => {
					const nextMode = value as DeckMode;
					if (nextMode === this.mode) return;
					this.mode = nextMode;
					if (nextMode === "cards") {
						for (const { dir } of DIRECTION_ORDER) {
							const d = this.directions[dir];
							if (d.action === "move" || d.action === "trash") {
								d.savedNotesAction = d.action;
								d.action = "verdict";
							}
						}
						if (this.verdictField === "verdict") {
							this.verdictField = "Verdict";
						}
					} else {
						for (const { dir } of DIRECTION_ORDER) {
							const d = this.directions[dir];
							if (d.savedNotesAction && d.action === "verdict") {
								d.action = d.savedNotesAction;
							}
						}
						if (this.verdictField === "Verdict") {
							this.verdictField = "verdict";
						}
					}
					this.renderDirectionEditors();
					this.renderSummaryPreview();
					this.renderAdvancedOptions();
					this.advancedEl?.querySelector("select")?.focus();
				});
			});

		new Setting(this.advancedEl)
			.setName("Default sort")
			.addDropdown((dd) => {
				dd.addOption("newest", "Newest first");
				dd.addOption("oldest", "Oldest first");
				dd.addOption("score", "Highest score first");
				dd.setValue(this.defaultSort).onChange((value) => {
					this.defaultSort = value as SortMode;
				});
			});

		if (this.mode === "cards") {
			new Setting(this.advancedEl)
				.setName("Card heading level")
				.setDesc("Markdown heading level that splits cards inside each digest note.")
				.addDropdown((dd) => {
					dd.addOption("2", "## Heading 2");
					dd.addOption("3", "### Heading 3");
					dd.setValue(String(this.headingLevel)).onChange((value) => {
						this.headingLevel = value === "3" ? 3 : 2;
						this.renderSummaryPreview();
					});
				});
		}

		new Setting(this.advancedEl)
			.setName("Status property name")
			.setDesc(
				this.mode === "cards"
					? "Bold field label inside each card (for example, Verdict)."
					: "Frontmatter property written when you swipe (for example, verdict)."
			)
			.addText((text) => {
				text
					.setPlaceholder(this.mode === "cards" ? "Verdict" : "verdict")
					.setValue(this.verdictField)
					.onChange((value) => {
						this.verdictField = value.trim();
						this.renderSummaryPreview();
					});
			});

		new Setting(this.advancedEl)
			.setName("Pending value")
			.setDesc("Cards with this status (or blank) appear in the deck.")
			.addText((text) => {
				text
					.setPlaceholder("pending")
					.setValue(this.pendingValue)
					.onChange((value) => {
						this.pendingValue = value.trim();
						this.renderSummaryPreview();
					});
			});

		new Setting(this.advancedEl)
			.setName("Exclude filename regex")
			.setDesc("Optional regex for filenames to skip (for example, ^README\\.md$).")
			.addText((text) => {
				this.excludePatternEl = text.inputEl;
				text
					.setPlaceholder("(?:^_index\\.md$|^README\\.md$)")
					.setValue(this.excludePattern)
					.onChange((value) => {
						this.excludePattern = value.trim();
					});
			});

		new Setting(this.advancedEl)
			.setName("Include filename regex")
			.setDesc("Optional regex to include only matching filenames.")
			.addText((text) => {
				this.includePatternEl = text.inputEl;
				text
					.setPlaceholder("Leave blank for all Markdown files")
					.setValue(this.filePattern)
					.onChange((value) => {
						this.filePattern = value.trim();
					});
			});
	}

	private showError(message: string): void {
		if (!this.errorEl) return;
		this.errorEl.setText(message);
		this.errorEl.removeClass("st-hidden");
	}

	private clearError(): void {
		if (!this.errorEl) return;
		this.errorEl.setText("");
		this.errorEl.addClass("st-hidden");
	}

	private buildDirection(dir: SwipeDirection): { config: DirectionConfig } | { config?: never; error: string } {
		const title = `Swipe ${dir}`;
		const rawFolder = deckFolderPathFromInput(this.folderInput);
		const cleanedFolder = rawFolder ? normalizePath(rawFolder) : "";
		const pendingVal = (this.pendingValue.trim() || "pending").toLowerCase();
		const draft = this.directions[dir];
		const label = draft.label.trim();
		if (!label) {
			return {
				error: `Give "${title}" a short name first.`,
			};
		}

		const action: DirectionActionType =
			this.mode === "cards" && (draft.action === "move" || draft.action === "trash")
				? "verdict"
				: draft.action;

		const rawVerdict = draft.verdict.trim();
		let verdict =
			action === "move" && draft.verdictCustom && rawVerdict === ""
				? ""
				: rawVerdict || slugifyVerdict(label, dir);
		if (verdict && verdict.toLowerCase() === pendingVal) {
			verdict = `${verdict}-done`;
		}

		let targetFolder: string | undefined;
		let targetFolderSpec: string | undefined;
		let targetNote: string | undefined;
		let targetNoteSpec: string | undefined;
		let targetHeading: string | undefined;

		if (action === "move") {
			const rawSpec = draft.targetFolder.trim() || `./${label}`;
			const resolved = resolveDeckTargetPath(cleanedFolder, rawSpec);
			if (!resolved) {
				return {
					error: `"${label}" (${title}) needs a valid destination folder inside your vault.`,
				};
			}
			targetFolder = normalizePath(resolved);
			targetFolderSpec = rawSpec === "/" ? "/" : rawSpec.replace(/\/+$/, "");
		} else if (action === "append-note") {
			const rawSpec = draft.targetNote.trim() || "./saved.md";
			const resolved = resolveDeckTargetPath(cleanedFolder, rawSpec);
			if (!resolved || resolved === "/") {
				return {
					error: `"${label}" (${title}) needs a valid target note inside your vault.`,
				};
			}
			targetNote = normalizePath(resolved);
			targetNoteSpec = rawSpec;
			targetHeading = normalizeSinkHeading(draft.targetHeading);
		}

		return {
			config: {
				label,
				verdict,
				color: draft.color,
				action,
				...(targetFolder ? { targetFolder } : {}),
				...(targetFolderSpec ? { targetFolderSpec } : {}),
				...(targetNote ? { targetNote } : {}),
				...(targetNoteSpec ? { targetNoteSpec } : {}),
				...(targetHeading ? { targetHeading } : {}),
			},
		};
	}

	private buildDeckConfig(): {
		deck?: DeckConfig;
		error?: string;
		direction?: SwipeDirection;
		advanced?: boolean;
	} {
		if (!this.folderInput) {
			return {
				error: 'Choose a folder first, or enter "/" for your vault root.',
			};
		}
		if (this.folderInput.split(/[\\/]/).includes("..")) {
			return { error: "Folder path must be inside your vault." };
		}
		const rawFolder = deckFolderPathFromInput(this.folderInput);
		const cleanedFolder = rawFolder ? normalizePath(rawFolder) : "";
		const directions = {} as Record<SwipeDirection, DirectionConfig>;
		for (const { dir } of DIRECTION_ORDER) {
			const result = this.buildDirection(dir);
			if (!result.config) return { error: result.error, direction: dir };
			directions[dir] = result.config;
		}

		const deck: DeckConfig = {
			id: deckFileId(cleanedFolder),
			name: this.deckName.trim() || cleanedFolder.split("/").pop() || "Vault root",
			folderPath: cleanedFolder,
			mode: this.mode,
			filePattern: this.filePattern.trim(),
			excludePattern: this.excludePattern.trim(),
			headingLevel: this.headingLevel,
			verdictField:
				this.verdictField.trim() || (this.mode === "cards" ? "Verdict" : "verdict"),
			pendingValue: this.pendingValue.trim() || "pending",
			reviewedStatus: this.reviewedStatus.trim() || "reviewed",
			defaultSort: this.defaultSort,
			directions,
			source: "deck-file",
		};

		const patternErrors = validateDeckPatterns(deck);
		if (patternErrors.length > 0) {
			return { error: patternErrors[0], advanced: true };
		}

		return { deck };
	}

	private async handleSave(btn: HTMLButtonElement): Promise<void> {
		if (this.isSaving) return;
		this.clearError();

		const { deck, error, direction, advanced } = this.buildDeckConfig();
		if (error || !deck) {
			if (direction) {
				const row = this.directionRows.get(direction);
				if (row) {
					row.open = true;
					row.querySelector<HTMLInputElement>(this.directions[direction].label.trim()
						? ".st-dir-dest-wrap input" : ".st-dir-label-input")?.focus();
				}
			} else if (advanced) {
				const details = this.advancedEl?.closest("details");
				if (details) details.open = true;
				const field = error?.startsWith("Invalid file_pattern") ? this.includePatternEl : this.excludePatternEl;
				field?.focus();
			} else {
				this.folderInputEl?.focus();
			}
			this.showError(error || "Please check your deck settings.");
			return;
		}

		const existingFile = this.vaultService.getExistingDeckFile(deck.folderPath);
		if (this.folderLocked && (!this.originalDeckFile || existingFile !== this.originalDeckFile)) {
			this.showError("_deck.md moved or was replaced. Reopen the deck editor to continue.");
			return;
		}

		this.isSaving = true;
		btn.disabled = true;
		btn.setText(this.isEditing ? "Saving..." : "Setting up...");

		let saved: DeckConfig;
		try {
			saved = await this.vaultService.saveDeckConfig(deck, {
				overwriteDeckFile: this.folderLocked || this.overwriteExisting,
				patchExistingFile: this.folderLocked,
				expectedDeckFile: this.originalDeckFile ?? undefined,
				includeSamples: !this.isEditing && this.includeSamples,
				createTargets: true,
				onWarning: (msg) => new Notice(msg, 6000),
			});
		} catch (err) {
			this.isSaving = false;
			if (err instanceof DeckAlreadyExistsError) {
				if (this.folderLocked) {
					btn.disabled = false;
					btn.setText(this.defaultSubmitLabel());
				} else {
					this.updateFolderStatusAndExistingState();
				}
				this.showError(
					"This folder already has _deck.md. Choose an option above or turn on replace."
				);
				return;
			}
			console.error("Swipe Triage: failed to save deck", err);
			const detail =
				err instanceof Error && err.message ? err.message : "Could not save deck.";
			this.showError(detail);
			btn.disabled = false;
			btn.setText(
				this.overwriteExisting ? "Replace & open deck" : this.defaultSubmitLabel()
			);
			return;
		}

		try {
			await this.options.onSaved?.(saved, this.options.existingDeck?.id);
			new Notice(
				this.isEditing
					? `Saved "${saved.name}".`
					: `Swipe deck ready in "${saved.folderPath || "/"}".`
			);
		} catch (err) {
			console.error("Swipe Triage: saved deck but failed to open it", err);
			new Notice("Deck saved, but could not open it automatically.");
		} finally {
			this.isSaving = false;
			this.close();
		}
	}

	onClose(): void {
		this.contentEl.empty();
	}
}

export class AiPromptModal extends Modal {
	private deck: DeckConfig;

	constructor(app: App, deck: DeckConfig) {
		super(app);
		this.deck = deck;
	}

	onOpen(): void {
		this.setTitle(`AI prompt for ${this.deck.name}`);

		const { contentEl } = this;
		contentEl.empty();
		contentEl.addClass("st-modal");

		contentEl.createEl("p", {
			cls: "st-modal-desc",
			text: "Paste this into Claude, ChatGPT, Codex, or your own automation script so it writes cards in this deck's exact schema and learns from past verdicts.",
		});

		const prompt = generateAiPrompt(this.deck);
		const textarea = contentEl.createEl("textarea", {
			cls: "st-prompt-textarea",
		});
		textarea.value = prompt;
		textarea.readOnly = true;

		const actions = contentEl.createDiv({ cls: "st-modal-actions" });
		const closeBtn = actions.createEl("button", { text: "Close" });
		closeBtn.addEventListener("click", () => this.close());

		const copyBtn = actions.createEl("button", {
			text: "Copy prompt",
			cls: "mod-cta",
		});
		copyBtn.addEventListener("click", () => {
			void navigator.clipboard
				.writeText(prompt)
				.then(() => {
					new Notice("Copied AI prompt to clipboard.");
					this.close();
				})
				.catch(() => {
					textarea.select();
					new Notice("Select and copy the prompt text manually.");
				});
		});
	}

	onClose(): void {
		this.contentEl.empty();
	}
}

export class KeyboardShortcutsModal extends Modal {
	private deck: DeckConfig | null;

	constructor(app: App, deck: DeckConfig | null) {
		super(app);
		this.deck = deck;
	}

	onOpen(): void {
		this.setTitle("Keyboard shortcuts");

		const { contentEl } = this;
		contentEl.empty();
		contentEl.addClass("st-modal");

		const list = contentEl.createDiv({ cls: "st-shortcuts-list" });
		const addRow = (
			label: string,
			keys: string[],
			accentColor?: string
		) => {
			const row = list.createDiv({ cls: "st-shortcut-row" });
			const nameEl = row.createSpan({
				cls: accentColor
					? `st-shortcut-name st-color--${accentColor}`
					: "st-shortcut-name",
			});
			if (accentColor) {
				nameEl.createSpan({ cls: "st-shortcut-dot" });
			}
			nameEl.createSpan({ text: label });

			const keysEl = row.createSpan({ cls: "st-shortcut-keys" });
			for (const k of keys) {
				keysEl.createEl("kbd", { cls: "st-kbd", text: k });
			}
		};

		if (this.deck) {
			const dirs: { dir: SwipeDirection; keys: string[] }[] = [
				{ dir: "right", keys: ["→", "D"] },
				{ dir: "left", keys: ["←", "A"] },
				{ dir: "up", keys: ["↑", "W"] },
				{ dir: "down", keys: ["↓", "S"] },
			];
			for (const { dir, keys } of dirs) {
				const cfg = this.deck.directions[dir];
				addRow(
					`${cfg.label} (${describeAction(cfg)})`,
					keys,
					cfg.color
				);
			}
			list.createEl("hr", { cls: "st-shortcuts-divider" });
		}

		addRow("Skip to end of queue", ["Space"]);
		addRow("Undo last action", [Platform.isMacOS ? "⌘Z" : "Ctrl+Z", "Z"]);
		addRow("Open source note", ["O"]);
		addRow("Open external source link", ["V"]);
		addRow("Toggle steps drawer", ["E"]);
		addRow("Refresh deck", ["R"]);
		addRow("Show keyboard shortcuts", ["?"]);

		const actions = contentEl.createDiv({ cls: "st-modal-actions" });
		const closeBtn = actions.createEl("button", {
			text: "Done",
			cls: "mod-cta",
		});
		closeBtn.addEventListener("click", () => this.close());
	}

	onClose(): void {
		this.contentEl.empty();
	}
}

export class RemoveDeckModal extends Modal {
	constructor(
		app: App,
		private deck: DeckConfig,
		private onRemove: () => Promise<void>
	) {
		super(app);
	}

	onOpen(): void {
		this.setTitle("Remove deck?");
		const { contentEl } = this;
		contentEl.addClass("st-modal", "st-remove-deck-modal");
		contentEl.createEl("p", {
			text: `Remove “${this.deck.name}” (${this.deck.folderPath || "/"}) from Swipe Triage? Your folder and notes will stay in the vault.`,
		});
		const errorEl = contentEl.createDiv({ attr: { role: "alert" } });
		const actions = contentEl.createDiv({ cls: "st-modal-actions" });
		const cancelBtn = actions.createEl("button", { text: "Cancel" });
		cancelBtn.addEventListener("click", () => this.close());
		const removeBtn = actions.createEl("button", {
			text: "Remove deck",
			cls: "mod-warning",
		});
		removeBtn.addEventListener("click", () => {
			void this.confirmRemoval(cancelBtn, removeBtn, errorEl);
		});
	}

	private async confirmRemoval(
		cancelBtn: HTMLButtonElement,
		removeBtn: HTMLButtonElement,
		errorEl: HTMLElement
	): Promise<void> {
		errorEl.empty();
		errorEl.removeClass("st-settings-error");
		cancelBtn.disabled = true;
		removeBtn.disabled = true;
		removeBtn.setText("Removing...");
		try {
			await this.onRemove();
			this.close();
			new Notice(`Removed “${this.deck.name}”.`);
		} catch (err) {
			console.error("Swipe Triage: failed to remove deck", err);
			errorEl.addClass("st-settings-error");
			errorEl.setText("Could not remove the deck. Try again.");
			cancelBtn.disabled = false;
			removeBtn.disabled = false;
			removeBtn.setText("Remove deck");
			removeBtn.focus();
		}
	}

	onClose(): void {
		this.contentEl.empty();
	}
}

export class TrashEmptyFilesModal extends Modal {
	private files: TFile[];
	private deck: DeckConfig;
	private vaultService: SwipeTriageVaultService;
	private onComplete?: (trashedCount: number) => void;

	constructor(
		app: App,
		files: TFile[],
		deck: DeckConfig,
		vaultService: SwipeTriageVaultService,
		onComplete?: (trashedCount: number) => void
	) {
		super(app);
		this.files = files;
		this.deck = deck;
		this.vaultService = vaultService;
		this.onComplete = onComplete;
	}

	onOpen(): void {
		this.setTitle("Trash empty digest notes");

		const { contentEl } = this;
		contentEl.empty();
		contentEl.addClass("st-modal");

		if (this.files.length === 0) {
			contentEl.createEl("p", {
				text: "No 0-card digest notes were found in this deck.",
			});
			const row = contentEl.createDiv({ cls: "st-modal-actions" });
			const closeBtn = row.createEl("button", { text: "Close" });
			closeBtn.addEventListener("click", () => this.close());
			return;
		}

		contentEl.createEl("p", {
			text: `Move ${this.files.length} digest note${
				this.files.length === 1 ? "" : "s"
			} containing 0 cards to trash? Notes with cards are never touched.`,
		});

		const list = contentEl.createEl("ul", { cls: "st-trash-file-list" });
		for (const file of this.files) {
			list.createEl("li", { text: file.name });
		}

		const row = contentEl.createDiv({ cls: "st-modal-actions" });
		const cancelBtn = row.createEl("button", { text: "Cancel" });
		cancelBtn.addEventListener("click", () => this.close());

		const confirmBtn = row.createEl("button", {
			text: `Trash ${this.files.length} file${
				this.files.length === 1 ? "" : "s"
			}`,
			cls: "mod-warning",
		});

		confirmBtn.addEventListener("click", () => {
			void this.handleTrash(confirmBtn);
		});
	}

	private async handleTrash(btn: HTMLButtonElement): Promise<void> {
		btn.disabled = true;
		btn.setText("Trashing...");
		try {
			const count = await this.vaultService.trashFiles(this.files, this.deck);
			new Notice(
				`Moved ${count} empty digest note${count === 1 ? "" : "s"} to trash.`
			);
			this.close();
			this.onComplete?.(count);
		} catch (err) {
			console.error("Swipe Triage: failed to trash files", err);
			new Notice("Failed to trash some files. Check console for details.");
			btn.disabled = false;
			btn.setText("Retry");
		}
	}

	onClose(): void {
		this.contentEl.empty();
	}
}
