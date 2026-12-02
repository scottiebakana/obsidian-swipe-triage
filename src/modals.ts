import { App, Modal, Notice, Platform, Setting, TFile, TFolder, normalizePath } from "obsidian";
import { generateAiPrompt } from "./deckConfig";
import { PRESET_LIST, createDeckFromPreset } from "./presets";
import {
	DeckAlreadyExistsError,
	type DeckConfig,
	type DirectionConfig,
	type PresetId,
	type SwipeDirection,
} from "./types";
import type { SwipeTriageVaultService } from "./vaultService";

export function describeShortAction(cfg: DirectionConfig): string {
	if (cfg.action === "move" && cfg.targetFolder) {
		const leaf = cfg.targetFolder.split("/").pop() || cfg.targetFolder;
		return `→ ${leaf}/`;
	}
	if (cfg.action === "append-note" && cfg.targetNote) {
		const leaf = cfg.targetNote.split("/").pop() || cfg.targetNote;
		return `+ ${leaf}`;
	}
	if (cfg.action === "trash") {
		return "Trash";
	}
	return cfg.verdict || "verdict";
}

export class CreateTriageFolderModal extends Modal {
	private vaultService: SwipeTriageVaultService;
	private onCreated?: (deck: DeckConfig) => void;
	private preset: PresetId = "inbox";
	private folderPath = PRESET_LIST[0].defaultFolder;
	private deckName = PRESET_LIST[0].name;
	private includeSamples = true;
	private overwriteExisting = false;
	private hasCustomInitialFolder = false;
	private isCreating = false;

	constructor(
		app: App,
		vaultService: SwipeTriageVaultService,
		onCreated?: (deck: DeckConfig) => void,
		initialFolderPath?: string
	) {
		super(app);
		this.vaultService = vaultService;
		this.onCreated = onCreated;

		const cleaned = initialFolderPath?.trim().replace(/^\/+|\/+$/g, "");
		if (cleaned) {
			this.hasCustomInitialFolder = true;
			this.folderPath = cleaned;
			this.deckName = cleaned.split("/").pop() || PRESET_LIST[0].name;
			// If the folder already contains Markdown notes, default to not adding sample cards
			const existing = app.vault.getAbstractFileByPath(normalizePath(cleaned));
			if (
				existing instanceof TFolder &&
				existing.children.some((c) => c instanceof TFile && c.extension === "md")
			) {
				this.includeSamples = false;
			}
		}
	}

	onOpen(): void {
		const { contentEl } = this;
		contentEl.empty();
		contentEl.addClass("st-modal");

		new Setting(contentEl).setName("Create triage folder").setHeading();

		contentEl.createEl("p", {
			cls: "st-modal-desc",
			text: "Creates a plug-and-play folder with a _deck.md config, destination folders or saved note, and optional starter cards you can swipe immediately.",
		});

		let folderInputEl: HTMLInputElement | null = null;
		let nameInputEl: HTMLInputElement | null = null;
		let presetDescEl: HTMLElement | null = null;
		let presetPreviewEl: HTMLElement | null = null;
		let createBtnEl: HTMLButtonElement | null = null;
		let existingNoticeEl: HTMLElement | null = null;

		const renderPresetPreview = () => {
			if (!presetPreviewEl) return;
			presetPreviewEl.empty();
			const sampleDeck = createDeckFromPreset(
				this.preset,
				this.folderPath || PRESET_LIST[0].defaultFolder
			);
			const dirs: { dir: SwipeDirection; arrow: string }[] = [
				{ dir: "left", arrow: "←" },
				{ dir: "down", arrow: "↓" },
				{ dir: "up", arrow: "↑" },
				{ dir: "right", arrow: "→" },
			];
			for (const { dir, arrow } of dirs) {
				const cfg = sampleDeck.directions[dir];
				const chip = presetPreviewEl.createDiv({
					cls: `st-preset-chip st-color--${cfg.color}`,
				});
				chip.createSpan({ cls: "st-preset-chip-arrow", text: arrow });
				chip.createSpan({ cls: "st-preset-chip-label", text: cfg.label });
				chip.createSpan({
					cls: "st-preset-chip-meta",
					text: describeShortAction(cfg),
				});
			}
		};

		const updateExistingDeckState = () => {
			if (!existingNoticeEl || !createBtnEl || this.isCreating) return;
			existingNoticeEl.empty();
			const existingFile = this.vaultService.getExistingDeckFile(
				this.folderPath
			);

			if (!existingFile) {
				existingNoticeEl.addClass("st-hidden");
				this.overwriteExisting = false;
				createBtnEl.disabled = false;
				createBtnEl.setText("Create folder");
				return;
			}

			existingNoticeEl.removeClass("st-hidden");
			existingNoticeEl.createEl("p", {
				cls: "st-existing-deck-title",
				text: `Existing deck found at ${existingFile.path}.`,
			});

			const existingActions = existingNoticeEl.createDiv({
				cls: "st-existing-deck-actions",
			});

			const openBtn = existingActions.createEl("button", {
				text: "Open existing _deck.md",
			});
			openBtn.addEventListener("click", () => {
				void this.vaultService
					.openFileByPath(existingFile.path)
					.then(() => this.close())
					.catch(() => new Notice("Could not open existing _deck.md."));
			});

			const existingDeck = this.vaultService.getExistingDeckConfig(
				this.folderPath
			);
			if (existingDeck) {
				const useBtn = existingActions.createEl("button", {
					text: "Use existing deck",
					cls: "mod-cta",
				});
				useBtn.addEventListener("click", () => {
					this.close();
					this.onCreated?.(existingDeck);
				});
			}

			new Setting(existingNoticeEl)
				.setName("Overwrite existing _deck.md")
				.setDesc(
					"Replace the existing configuration file with the selected preset."
				)
				.addToggle((toggle) => {
					toggle.setValue(this.overwriteExisting).onChange((value) => {
						this.overwriteExisting = value;
						if (createBtnEl) {
							createBtnEl.disabled = !value;
							createBtnEl.setText(
								value ? "Overwrite _deck.md" : "Create folder"
							);
						}
					});
				});

			createBtnEl.disabled = !this.overwriteExisting;
			createBtnEl.setText(
				this.overwriteExisting ? "Overwrite _deck.md" : "Create folder"
			);
		};

		const presetSetting = new Setting(contentEl)
			.setName("Starter preset")
			.setDesc(PRESET_LIST[0].description)
			.addDropdown((dd) => {
				for (const item of PRESET_LIST) {
					dd.addOption(item.id, item.name);
				}
				dd.setValue(this.preset).onChange((value) => {
					const nextPreset = value as PresetId;
					const prevMeta = PRESET_LIST.find((p) => p.id === this.preset);
					const nextMeta = PRESET_LIST.find((p) => p.id === nextPreset);
					this.preset = nextPreset;

					if (nextMeta) {
						if (
							!this.hasCustomInitialFolder &&
							(!prevMeta || this.folderPath === prevMeta.defaultFolder)
						) {
							this.folderPath = nextMeta.defaultFolder;
							if (folderInputEl) folderInputEl.value = this.folderPath;
						}
						if (
							!this.hasCustomInitialFolder &&
							(!prevMeta || this.deckName === prevMeta.name)
						) {
							this.deckName = nextMeta.name;
							if (nameInputEl) nameInputEl.value = this.deckName;
						}
						if (presetDescEl) {
							presetDescEl.setText(nextMeta.description);
						}
					}
					this.overwriteExisting = false;
					renderPresetPreview();
					updateExistingDeckState();
				});
			});
		presetDescEl = presetSetting.descEl;

		presetPreviewEl = contentEl.createDiv({ cls: "st-preset-preview" });
		renderPresetPreview();

		new Setting(contentEl)
			.setName("Folder path")
			.setDesc("Vault path where items and _deck.md will be created.")
			.addText((text) => {
				folderInputEl = text.inputEl;
				text
					.setPlaceholder("Triage-Inbox")
					.setValue(this.folderPath)
					.onChange((value) => {
						this.folderPath = value.trim();
						this.overwriteExisting = false;
						updateExistingDeckState();
					});
			});

		existingNoticeEl = contentEl.createDiv({
			cls: "st-existing-deck-banner st-hidden",
		});

		new Setting(contentEl)
			.setName("Deck name")
			.setDesc("Label shown in the deck switcher.")
			.addText((text) => {
				nameInputEl = text.inputEl;
				text
					.setPlaceholder("Inbox triage")
					.setValue(this.deckName)
					.onChange((value) => {
						this.deckName = value.trim();
					});
			});

		new Setting(contentEl)
			.setName("Include sample cards")
			.setDesc("Add sample items so you can test swiping right away.")
			.addToggle((toggle) => {
				toggle.setValue(this.includeSamples).onChange((value) => {
					this.includeSamples = value;
				});
			});

		const actions = contentEl.createDiv({ cls: "st-modal-actions" });
		const cancelBtn = actions.createEl("button", { text: "Cancel" });
		cancelBtn.addEventListener("click", () => this.close());

		const createBtn = actions.createEl("button", {
			text: "Create folder",
			cls: "mod-cta",
		});
		createBtnEl = createBtn;
		createBtn.addEventListener("click", () => {
			void this.handleCreate(createBtn);
		});

		updateExistingDeckState();
	}

	private async handleCreate(btn: HTMLButtonElement): Promise<void> {
		if (this.isCreating) return;
		if (!this.folderPath.trim()) {
			new Notice("Enter a folder path first.");
			return;
		}
		this.isCreating = true;
		btn.disabled = true;
		btn.setText("Creating...");
		try {
			const deck = await this.vaultService.scaffoldTriageFolder(
				this.folderPath,
				this.preset,
				this.deckName,
				this.includeSamples,
				this.overwriteExisting
			);
			new Notice(`Created triage folder "${deck.folderPath}".`);
			this.close();
			this.onCreated?.(deck);
		} catch (err) {
			if (err instanceof DeckAlreadyExistsError) {
				new Notice(
					"This folder already has _deck.md. Enable overwrite to replace it."
				);
				btn.disabled = true;
				btn.setText("Create folder");
				return;
			}
			console.error("Swipe Triage: failed to scaffold folder", err);
			new Notice("Could not create triage folder. Check console for details.");
			btn.disabled = false;
			btn.setText("Create folder");
		} finally {
			this.isCreating = false;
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
		const { contentEl } = this;
		contentEl.empty();
		contentEl.addClass("st-modal");

		new Setting(contentEl)
			.setName(`AI prompt for ${this.deck.name}`)
			.setHeading();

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
		const { contentEl } = this;
		contentEl.empty();
		contentEl.addClass("st-modal");

		new Setting(contentEl).setName("Keyboard shortcuts").setHeading();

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
					`${cfg.label} (${describeShortAction(cfg)})`,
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
		const { contentEl } = this;
		contentEl.empty();
		contentEl.addClass("st-modal");

		new Setting(contentEl).setName("Trash empty digest notes").setHeading();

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
