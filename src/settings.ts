import {
	App,
	Notice,
	PluginSettingTab,
	Setting,
	requireApiVersion,
	type SettingDefinitionItem,
} from "obsidian";
import type SwipeTriagePlugin from "./main";
import { AiPromptModal, CreateTriageFolderModal } from "./modals";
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

	private buildRows(): [Row[], Row[]] {
		const general: Row[] = [
			{
				name: "Auto-discover _deck.md folders",
				desc: "Include any folder containing a _deck.md note with swipe-triage: true in its properties.",
				render: (s) =>
					s.addToggle((t) =>
						t
							.setValue(this.plugin.settings.autoDiscoverDeckFiles)
							.onChange(async (value) => {
								this.plugin.settings.autoDiscoverDeckFiles = value;
								await this.saveAndRefresh();
							})
					),
			},
			{
				name: "Create triage folder",
				desc: "Scaffold a folder with _deck.md, destination folders or saved note, and starter sample items.",
				render: (s) =>
					s.addButton((btn) =>
						btn
							.setButtonText("Create folder...")
							.setCta()
							.onClick(() => {
								new CreateTriageFolderModal(
									this.app,
									this.plugin.vaultService,
									(deck) => {
										this.plugin.settings.activeDeckId = deck.id;
										void this.saveAndRefresh();
									}
								).open();
							})
					),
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
		const fromFile = deck.source === "deck-file" && deck.deckFilePath;
		return {
			name: deck.name,
			desc: fromFile
				? `${deck.folderPath || "/"} — configured in ${deck.deckFilePath}`
				: `${deck.folderPath || "/"} — stored in plugin settings. Write a _deck.md to edit it.`,
			render: (s) => {
				s.addButton((btn) =>
					btn.setButtonText("Copy AI prompt").onClick(() => {
						new AiPromptModal(this.app, deck).open();
					})
				);

				if (fromFile) {
					const path = deck.deckFilePath as string;
					s.addButton((btn) =>
						btn.setButtonText("Open _deck.md").onClick(() => {
							void this.plugin.vaultService
								.openFileByPath(path)
								.catch(() => new Notice("Could not open _deck.md."));
						})
					);
					return;
				}

				s.addButton((btn) =>
					btn
						.setButtonText("Write _deck.md")
						.setCta()
						.onClick(async () => {
							try {
								const file = await this.plugin.vaultService.writeDeckFile(deck);
								new Notice(`Wrote ${file.path}. Edit it to change this deck.`);
								this.plugin.refreshOpenViews();
								this.rerender();
							} catch (err) {
								console.error("Swipe Triage: failed to write _deck.md", err);
								new Notice("Could not write _deck.md.");
							}
						})
				);
				s.addButton((btn) => {
					// mod-warning, not setDestructive(): that needs Obsidian 1.13, minAppVersion is 1.6.6
					btn.setButtonText("Remove").buttonEl.addClass("mod-warning");
					btn.onClick(async () => {
						const settings = this.plugin.settings;
						settings.decks = settings.decks.filter((d) => d.id !== deck.id);
						if (settings.activeDeckId === deck.id) {
							settings.activeDeckId = settings.decks[0]?.id ?? "";
						}
						await this.saveAndRefresh();
					});
				});
			},
		};
	}
}
