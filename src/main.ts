import { type Modal, Notice, Plugin, TFolder, WorkspaceLeaf, normalizePath } from "obsidian";
import {
	AiPromptModal,
	DeckSetupModal,
	RemoveDeckModal,
	TrashEmptyFilesModal,
} from "./modals";
import { createDefaultSettings } from "./presets";
import { SwipeTriageSettingTab } from "./settings";
import type { DeckConfig, SwipeTriageSettings } from "./types";
import { SwipeTriageVaultService } from "./vaultService";
import { SwipeTriageView, VIEW_TYPE_SWIPE_TRIAGE } from "./view";

export default class SwipeTriagePlugin extends Plugin {
	settings: SwipeTriageSettings = createDefaultSettings();
	vaultService!: SwipeTriageVaultService;
	private openModals = new Set<Modal>();
	private unloaded = false;

	openModal = (modal: Modal): void => {
		if (this.unloaded) return;
		const onClose = modal.onClose.bind(modal);
		modal.onClose = () => {
			this.openModals.delete(modal);
			onClose();
		};
		this.openModals.add(modal);
		modal.open();
	};

	onunload(): void {
		this.unloaded = true;
		for (const modal of this.openModals) {
			modal.close();
		}
		this.openModals.clear();
	}

	async onload(): Promise<void> {
		await this.loadSettings();
		this.vaultService = new SwipeTriageVaultService(this.app);

		this.registerView(
			VIEW_TYPE_SWIPE_TRIAGE,
			(leaf) => new SwipeTriageView(leaf, this)
		);

		this.registerHoverLinkSource(VIEW_TYPE_SWIPE_TRIAGE, {
			display: "Swipe Triage",
			defaultMod: true,
		});

		this.addRibbonIcon("layers", "Open Swipe Triage", () => {
			void this.activateView();
		});

		this.addCommand({
			id: "open-swipe-deck",
			name: "Open swipe deck",
			callback: () => {
				void this.activateView();
			},
		});

		this.addCommand({
			id: "create-triage-folder",
			name: "Set up a swipe folder",
			callback: () => {
				this.openDeckSetupModal();
			},
		});

		this.addCommand({
			id: "edit-active-deck",
			name: "Edit active deck",
			callback: () => {
				const deck = this.resolveActiveDeck();
				if (!deck) {
					this.openDeckSetupModal();
					return;
				}
				this.openDeckSetupModal({ existingDeck: deck });
			},
		});

		this.addCommand({
			id: "copy-ai-prompt",
			name: "Copy AI prompt for active deck",
			callback: () => {
				const deck = this.resolveActiveDeck();
				if (!deck) {
					new Notice("No triage deck found. Set up a swipe folder first.");
					return;
				}
				this.openModal(new AiPromptModal(this.app, deck));
			},
		});

		this.addCommand({
			id: "trash-empty-digest-notes",
			name: "Trash empty digest notes",
			callback: async () => {
				const deck = this.resolveActiveDeck();
				if (!deck || deck.mode !== "cards") {
					new Notice(
						"Active deck is not a multi-card digest deck. Switch to a cards deck first."
					);
					return;
				}
				try {
					const scan = await this.vaultService.scanDeck(deck);
					this.openModal(new TrashEmptyFilesModal(
						this.app,
						scan.zeroCardFiles,
						deck,
						this.vaultService,
						() => this.refreshOpenViews()
					));
				} catch (err) {
					console.error("Swipe Triage: failed scanning empty digests", err);
					new Notice("Could not scan deck folder.");
				}
			},
		});

		this.registerEvent(
			this.app.workspace.on("file-menu", (menu, file) => {
				if (!(file instanceof TFolder)) return;
				const folderPath = file.isRoot() ? "" : normalizePath(file.path);
				const decks = this.vaultService.getAllDecks(this.settings);
				const matchingDeck = decks.find(
					(d) =>
						normalizePath(d.folderPath.trim()) ===
						(folderPath ? normalizePath(folderPath) : "/")
				);

				if (matchingDeck) {
					menu.addItem((item) =>
						item
							.setTitle("Open in Swipe Triage")
							.setIcon("layers")
							.onClick(() => {
								this.settings.activeDeckId = matchingDeck.id;
								void this.saveSettings().then(async () => {
									await this.activateView();
									this.refreshOpenViews();
								});
							})
					);
					menu.addItem((item) =>
						item
							.setTitle("Edit Swipe Triage deck")
							.setIcon("sliders-horizontal")
							.onClick(() => {
								this.openDeckSetupModal({ existingDeck: matchingDeck });
							})
					);
				} else if (!file.isRoot()) {
					menu.addItem((item) =>
						item
							.setTitle("Set up Swipe Triage here")
							.setIcon("layers")
							.onClick(() => {
								this.openDeckSetupModal({ initialFolderPath: folderPath });
							})
					);
				}
			})
		);

		this.addSettingTab(new SwipeTriageSettingTab(this.app, this));
	}

	openDeckSetupModal(options?: {
		existingDeck?: DeckConfig;
		initialFolderPath?: string;
	}): void {
		this.openModal(new DeckSetupModal(this.app, this.vaultService, {
			openModal: this.openModal,
			existingDeck: options?.existingDeck,
			initialFolderPath: options?.initialFolderPath,
			onSaved: async (deck, previousDeckId) => {
				await this.selectScaffoldedDeck(deck, previousDeckId);
				await this.activateView();
				this.refreshOpenViews();
			},
		}));
	}

	openRemoveDeckModal(deck: DeckConfig, onRemoved?: () => void): void {
		this.openModal(new RemoveDeckModal(this.app, deck, async () => {
			await this.removeDeck(deck);
			this.refreshOpenViews();
			onRemoved?.();
		}));
	}

	async removeDeck(deck: DeckConfig): Promise<void> {
		if (await this.vaultService.disableDeckFile(deck)) return;

		const settings = this.settings;
		const previousDecks = settings.decks;
		const remainingDecks = previousDecks.filter((item) => item.id !== deck.id);
		if (remainingDecks.length === previousDecks.length) return;

		const previousActiveId = settings.activeDeckId;
		settings.decks = remainingDecks;
		if (previousActiveId === deck.id) {
			settings.activeDeckId = this.resolveActiveDeck()?.id ?? "";
		}
		const nextActiveId = settings.activeDeckId;
		try {
			await this.saveSettings();
		} catch (err) {
			if (settings.decks === remainingDecks) settings.decks = previousDecks;
			if (settings.activeDeckId === nextActiveId) settings.activeDeckId = previousActiveId;
			throw err;
		}
	}

	async loadSettings(): Promise<void> {
		const defaults = createDefaultSettings();
		const loaded =
			(await this.loadData()) as Partial<SwipeTriageSettings> | null;
		if (!loaded) {
			this.settings = defaults;
			return;
		}
		this.settings = {
			activeDeckId: loaded.activeDeckId ?? defaults.activeDeckId,
			autoDiscoverDeckFiles:
				loaded.autoDiscoverDeckFiles ?? defaults.autoDiscoverDeckFiles,
			decks: Array.isArray(loaded.decks) ? loaded.decks : defaults.decks,
		};
	}

	async saveSettings(): Promise<void> {
		await this.saveData(this.settings);
	}

	async selectScaffoldedDeck(
		deck: DeckConfig,
		previousDeckId?: string
	): Promise<void> {
		if (previousDeckId) {
			const prevIdx = this.settings.decks.findIndex(
				(item) => item.id === previousDeckId
			);
			if (prevIdx !== -1) {
				// Preserve explicit registration and stable deck ID so editing never triggers a deck switch or hides the deck if discovery is turned off
				this.settings.decks[prevIdx] = {
					...deck,
					id: previousDeckId,
				};
				this.settings.activeDeckId = previousDeckId;
				await this.saveSettings();
				return;
			}
		}

		const normFolder = normalizePath(deck.folderPath.trim());
		const existing = this.vaultService.getAllDecks(this.settings).find(
			(item) => normalizePath(item.folderPath.trim()) === normFolder
		);
		const selected = existing?.id ?? deck.id;
		const savedIdx = this.settings.decks.findIndex(
			(item) => normalizePath(item.folderPath.trim()) === normFolder
		);
		if (savedIdx !== -1) {
			this.settings.decks[savedIdx] = {
				...deck,
				id: this.settings.decks[savedIdx].id,
			};
		} else if (!this.settings.autoDiscoverDeckFiles) {
			this.settings.decks.push(deck);
		}
		this.settings.activeDeckId = selected;
		await this.saveSettings();
	}

	resolveActiveDeck(): DeckConfig | null {
		const decks = this.vaultService.getAllDecks(this.settings);
		return (
			decks.find((d) => d.id === this.settings.activeDeckId) ?? decks[0] ?? null
		);
	}

	async activateView(): Promise<void> {
		if (this.unloaded) return;
		const { workspace } = this.app;
		let leaf: WorkspaceLeaf | null = null;
		const existingLeaves = workspace.getLeavesOfType(VIEW_TYPE_SWIPE_TRIAGE);

		if (existingLeaves.length > 0) {
			leaf = existingLeaves[0];
		} else {
			leaf = workspace.getLeaf("tab");
			await leaf.setViewState({
				type: VIEW_TYPE_SWIPE_TRIAGE,
				active: true,
			});
		}

		if (leaf) {
			await workspace.revealLeaf(leaf);
		}
	}

	refreshOpenViews(): void {
		if (this.unloaded) return;
		const leaves = this.app.workspace.getLeavesOfType(VIEW_TYPE_SWIPE_TRIAGE);
		for (const leaf of leaves) {
			if (leaf.view instanceof SwipeTriageView) {
				void leaf.view.reloadDeck();
			}
		}
	}
}
