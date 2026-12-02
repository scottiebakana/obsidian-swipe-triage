import {
	App,
	Notice,
	PluginSettingTab,
	Setting,
	requireApiVersion,
	type SettingDefinitionItem,
} from "obsidian";
import type SwipeTriagePlugin from "./main";
import { AiPromptModal, CreateTriageFolderModal, describeShortAction } from "./modals";
import { validateDeckPatterns } from "./parser";
import type { DeckConfig } from "./types";

interface Row {
	name: string;
	desc: string;
	render: (setting: Setting) => void;
}

/**
 * Decks are configured in each folder's `_deck.md`. This tab only toggles discovery,
 * scaffolds folders, and lists decks with shortcuts to their config.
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

	private async writeDeckFile(deck: DeckConfig): Promise<void> {
		try {
			const file = await this.plugin.vaultService.writeDeckFile(deck, false);
			const saved = this.plugin.settings.decks.find((item) => item.id === deck.id);
			if (saved) {
				saved.source = "deck-file";
				saved.deckFilePath = file.path;
			}
			new Notice(`Wrote ${file.path}. Edit it to change this deck.`);
			await this.saveAndRefresh();
		} catch (err) {
			console.error("Swipe Triage: failed to write _deck.md", err);
			new Notice("Could not write _deck.md.");
		}
	}

	private buildRows(): [Row[], Row[]] {
		const general: Row[] = [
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
			{
				name: "Create triage folder",
				desc: "Scaffold a folder with _deck.md, destination folders or saved note, and starter sample items.",
				render: (s) => {
					s.addButton((btn) => {
						btn
							.setButtonText("Create folder...")
							.setCta()
							.onClick(() => {
								new CreateTriageFolderModal(
									this.app,
									this.plugin.vaultService,
									(deck) => {
										void this.plugin.selectScaffoldedDeck(deck).then(() => {
											this.plugin.refreshOpenViews();
											this.rerender();
										});
									}
								).open();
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
							desc: "Create a triage folder above, or add a _deck.md note to any folder.",
							render: () => {},
						},
					]
				: allDecks.map((deck) => this.deckRow(deck));

		return [general, decks];
	}

	private deckRow(deck: DeckConfig): Row {
		const path = deck.deckFilePath ?? this.plugin.vaultService.getExistingDeckFile(deck.folderPath)?.path;
		const isExplicit = this.plugin.settings.decks.some((item) => item.id === deck.id);
		const mode = deck.mode === "cards" ? `Digest cards (H${deck.headingLevel})` : "One note per card";
		const sort = { newest: "Newest first", oldest: "Oldest first", score: "Highest score first" }[deck.defaultSort];
		const location = path ?? (deck.folderPath || "/");
		return {
			name: deck.name,
			desc: `${location} · ${mode} · ${sort}`,
			render: (s) => {
				const errors = validateDeckPatterns(deck);
				if (errors.length > 0) {
					s.descEl.createDiv({ cls: "st-settings-error", text: errors.join(" ") });
				}
				if (deck.source === "deck-file") {
					const preview = s.descEl.createDiv({ cls: "st-preset-preview st-deck-summary-directions" });
					for (const [dir, arrow] of [["left", "←"], ["down", "↓"], ["up", "↑"], ["right", "→"]] as const) {
						const config = deck.directions[dir];
						const chip = preview.createDiv({ cls: `st-preset-chip st-color--${config.color}` });
						chip.createSpan({ cls: "st-preset-chip-arrow", text: arrow });
						chip.createSpan({ cls: "st-preset-chip-label", text: config.label });
						chip.createSpan({ cls: "st-preset-chip-meta", text: describeShortAction(config) });
					}
				}

				s.addButton((btn) =>
					btn.setButtonText("Copy AI prompt").onClick(() => {
						new AiPromptModal(this.app, deck).open();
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
				} else {
					s.addButton((btn) =>
						btn
							.setButtonText("Write _deck.md")
							.setCta()
							.onClick(() => {
								void this.writeDeckFile(deck);
							})
					);
				}

				if (isExplicit && (deck.source !== "deck-file" || !this.plugin.settings.autoDiscoverDeckFiles)) {
					s.addButton((btn) => {
						btn.setButtonText("Remove").buttonEl.addClass("mod-warning");
						btn.onClick(() => {
							const settings = this.plugin.settings;
							settings.decks = settings.decks.filter((item) => item.id !== deck.id);
							if (settings.activeDeckId === deck.id) {
								settings.activeDeckId = this.plugin.vaultService.getAllDecks(settings)[0]?.id ?? "";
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
