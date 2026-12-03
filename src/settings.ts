import {
	App,
	Notice,
	PluginSettingTab,
	Setting,
	requireApiVersion,
	type SettingDefinitionItem,
} from "obsidian";
import type SwipeTriagePlugin from "./main";
import { AiPromptModal, DeckSetupModal, describeShortAction } from "./modals";
import { validateDeckPatterns } from "./parser";
import type { DeckConfig } from "./types";

interface Row {
	name: string;
	desc: string;
	render: (setting: Setting) => void;
}

/**
 * Decks are stored in each folder's `_deck.md` so they sync cleanly across devices.
 * This tab stays slim and opens the visual setup & editor modal for any deck.
 */
export class SwipeTriageSettingTab extends PluginSettingTab {
	plugin: SwipeTriagePlugin;

	constructor(app: App, plugin: SwipeTriagePlugin) {
		super(app, plugin);
		this.plugin = plugin;
	}

	getSettingDefinitions(): SettingDefinitionItem[] {
		const [general, decks] = this.buildRows();
		const toItems = (rows: Row[]) =>
			rows.map((r) => ({ name: r.name, desc: r.desc, render: r.render }));
		return [
			...toItems(general),
			{ type: "group", heading: "Decks", items: toItems(decks) },
		];
	}

	/** Fallback renderer for Obsidian versions before 1.13. */
	display(): void {
		const { containerEl } = this;
		containerEl.empty();
		const [general, decks] = this.buildRows();
		const add = (r: Row) =>
			r.render(new Setting(containerEl).setName(r.name).setDesc(r.desc));
		general.forEach(add);
		new Setting(containerEl).setName("Decks").setHeading();
		decks.forEach(add);
	}

	private rerender(): void {
		if (requireApiVersion("1.13.0")) {
			this.update();
		} else {
			this.display();
		}
	}

	private async saveAndRefresh(): Promise<void> {
		await this.plugin.saveSettings();
		this.plugin.refreshOpenViews();
		this.rerender();
	}

	private openDeckModal(options: { existingDeck?: DeckConfig }): void {
		this.plugin.openModal(new DeckSetupModal(this.app, this.plugin.vaultService, {
			openModal: this.plugin.openModal,
			existingDeck: options.existingDeck,
			onSaved: async (deck, previousDeckId) => {
				await this.plugin.selectScaffoldedDeck(deck, previousDeckId);
				if (!options.existingDeck) {
					await this.plugin.activateView();
				}
				this.plugin.refreshOpenViews();
				this.rerender();
			},
		}));
	}

	private buildRows(): [Row[], Row[]] {
		const general: Row[] = [
			{
				name: "Set up a swipe folder",
				desc: "Pick any folder in your vault (or create a new one) and choose what each swipe does and where items go.",
				render: (s) => {
					s.addButton((btn) => {
						btn
							.setButtonText("Set up folder...")
							.setCta()
							.onClick(() => {
								this.openDeckModal({});
							});
					});
				},
			},
			{
				name: "Auto-discover _deck.md folders",
				desc: "Include any folder containing a _deck.md note with swipe-triage: true in its properties.",
				render: (s) => {
					s.addToggle((t) => {
						t
							.setValue(this.plugin.settings.autoDiscoverDeckFiles)
							.onChange((value) => {
								this.plugin.settings.autoDiscoverDeckFiles = value;
								void this.saveAndRefresh().catch(() => {
									new Notice("Could not save Swipe Triage settings.");
								});
							});
					});
				},
			},
		];

		const allDecks = this.plugin.vaultService.getAllDecks(this.plugin.settings);
		const decks: Row[] =
			allDecks.length === 0
				? [
						{
							name: "No decks yet",
							desc: "Tap Set up folder above, or right-click / long-press any folder in your vault and choose Set up Swipe Triage here.",
							render: () => {},
						},
					]
				: allDecks.map((deck) => this.deckRow(deck));

		return [general, decks];
	}

	private deckRow(deck: DeckConfig): Row {
		const path =
			deck.deckFilePath ??
			this.plugin.vaultService.getExistingDeckFile(deck.folderPath)?.path;
		const isExplicit = this.plugin.settings.decks.some((item) => item.id === deck.id);
		const mode =
			deck.mode === "cards"
				? `Digest cards (H${deck.headingLevel})`
				: "One note per card";
		const sort = {
			newest: "Newest first",
			oldest: "Oldest first",
			score: "Highest score first",
		}[deck.defaultSort];
		const location = deck.folderPath || "/";
		return {
			name: deck.name,
			desc: `${location} · ${mode} · ${sort}`,
			render: (s) => {
				const errors = validateDeckPatterns(deck);
				if (errors.length > 0) {
					s.descEl.createDiv({
						cls: "st-settings-error",
						text: errors.join(" "),
					});
				}
				const preview = s.descEl.createDiv({
					cls: "st-preset-preview st-deck-summary-directions",
				});
				for (const [dir, arrow] of [
					["right", "→"],
					["left", "←"],
					["up", "↑"],
					["down", "↓"],
				] as const) {
					const config = deck.directions[dir];
					const chip = preview.createDiv({
						cls: `st-preset-chip st-color--${config.color}`,
					});
					chip.createSpan({ cls: "st-preset-chip-arrow", text: arrow });
					chip.createSpan({ cls: "st-preset-chip-label", text: config.label });
					chip.createSpan({
						cls: "st-preset-chip-meta",
						text: describeShortAction(config),
					});
				}

				s.addButton((btn) =>
					btn
						.setButtonText("Edit")
						.setCta()
						.onClick(() => {
							this.openDeckModal({ existingDeck: deck });
						})
				);

				if (path) {
					s.addButton((btn) =>
						btn.setButtonText("Open _deck.md").onClick(() => {
							void this.plugin.vaultService
								.openFileByPath(path)
								.catch(() => new Notice("Could not open _deck.md."));
						})
					);
				}

				s.addButton((btn) =>
					btn.setButtonText("Copy AI prompt").onClick(() => {
						this.plugin.openModal(new AiPromptModal(this.app, deck));
					})
				);

				if (
					isExplicit &&
					(deck.source !== "deck-file" ||
						!this.plugin.settings.autoDiscoverDeckFiles)
				) {
					s.addButton((btn) => {
						btn.setButtonText("Remove").buttonEl.addClass("mod-warning");
						btn.onClick(() => {
							const settings = this.plugin.settings;
							settings.decks = settings.decks.filter(
								(item) => item.id !== deck.id
							);
							if (settings.activeDeckId === deck.id) {
								settings.activeDeckId =
									this.plugin.vaultService.getAllDecks(settings)[0]?.id ?? "";
							}
							void this.saveAndRefresh().catch(() => {
								new Notice("Could not save Swipe Triage settings.");
							});
						});
					});
				}
			},
		};
	}
}
