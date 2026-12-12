# Swipe Triage

Turn any Obsidian folder into a swipe deck for sorting notes on your phone or desktop. Pick a folder, choose what each swipe direction does, and start swiping. Swipe Triage creates any destination folders and saves the setup in a plain-text `_deck.md` file inside that folder, so your decks sync across devices and can also be read or fed by AI tools.

---

## Getting Started (Phone & Desktop)

1. Enable **Swipe Triage** under *Settings → Community plugins*.
2. In the file explorer, **long-press** (phone) or **right-click** (desktop) a folder such as `Inbox` and choose **Set up Swipe Triage here**.
3. Keep **Inbox triage** to sort notes into subfolders. Each row under **Swipe actions** shows exactly where the note will go. Select any row to change its label, color, action or destination.
4. Tap **Set up & open deck**. The plugin creates `_deck.md` and any missing destinations. Your existing notes stay in place until you swipe or press an action button.

**Want to practice first?** Open Swipe Triage from the layers icon or run **Swipe Triage: Set up a swipe folder** from the command palette. Type a new folder name, leave **Add sample cards** on and tap **Set up & open deck**. Swipe a sample card, then tap **Undo**. Use **Skip** to review the next card without changing the current one.

### Setting up a folder by hand

- **Source folder** — Use **Browse** to pick an existing folder, type a path such as `Reading/Inbox` to create one, or use `/` for the vault root. The count includes Markdown notes directly in the folder. Subfolders, reviewed notes and excluded files stay out of the queue.
- **Template** — Choose **Inbox triage** for general notes, **Reading queue** for articles or **AI digest feed** for multiple cards per note. You can try different templates and return to your custom actions while the setup dialog stays open.
- **Destination** — For an `Inbox` deck, typing `./Keep` moves notes into `Inbox/Keep`. Typing `Keep` sends them to the vault-level `Keep` folder. Check the preview before saving. To leave notes in their original folder, choose **Mark status only**.

You can also start from **Settings → Swipe Triage → Set up folder...** or **Choose a folder** on the welcome screen. No AI tool or YAML editing is required.

### Syncing across desktop and phone

Every deck's setup lives in `_deck.md` inside its folder. When your vault syncs to another device with Swipe Triage installed, your decks show up in the deck switcher if **Auto-discover _deck.md folders** is enabled on that device.

### Changing swipe actions later

You never have to edit `_deck.md` by hand unless you want to (and saving edits in the UI only updates Swipe Triage's own properties, leaving any notes or other properties in `_deck.md` untouched):

- In the deck toolbar, tap the **sliders** icon or **⋯ → Edit this deck...**. Select any swipe row to edit it.
- In **Settings → Swipe Triage**, tap **Edit** next to any deck.
- Long-press (phone) or right-click (desktop) a deck folder in the file explorer and choose **Edit Swipe Triage deck**.

### Removing a deck

Select the deck in Swipe Triage, tap **⋯ → Remove this deck...**, and confirm the folder shown. You can also tap **Remove deck** under **Settings → Swipe Triage → Decks**.

Your folder and notes stay in the vault. For a deck stored in `_deck.md`, removal turns off its `swipe-triage` property. Turn that property back on to restore the deck.

---

## What Each Swipe Can Do

Each of the four directions (`→ Right`, `← Left`, `↑ Up`, `↓ Down`) can be configured independently:

| Action | What happens when you swipe |
| --- | --- |
| **Move to folder** | Moves the note to any folder in your vault (or a subfolder like `./Keep`). Created automatically if it doesn't exist yet. |
| **Save link to note** | Appends a `- [ ]` checklist entry to a target note (like `./saved.md` or `Lists/Favorites.md`) under a heading you choose, and marks the card's status. |
| **Mark status only** | Leaves the note in its folder and records a verdict property (`verdict: later` or `**Verdict:** meh`) so it leaves the pending queue. |
| **Move to trash** | Marks the note now and moves it to Obsidian's trash when you switch decks or close the view, so Undo still works until then. |

All three starter templates (**Inbox triage**, **Reading queue**, and **AI digest feed**) default to reversible actions so an accidental swipe can always be undone.

---

## Controls

| Action | Touch / Mouse | Keyboard |
| --- | --- | --- |
| **Right** (e.g. Keep / Star) | Swipe right or tap button | `→` or `D` |
| **Left** (e.g. Dismiss / Drop) | Swipe left or tap button | `←` or `A` |
| **Up** (e.g. Archive / Read) | Swipe up or tap button | `↑` or `W` |
| **Down** (e.g. Someday / Later) | Swipe down or tap button | `↓` or `S` |
| **Skip** (send to back of queue) | Tap Skip | `Space` |
| **Undo** (reverts moves, status & saved links*) | Tap Undo | `Cmd/Ctrl + Z` or `Z` |
| **Open source note** | Tap **Open note** | `O` |
| **Open external link** | Tap footer link | `V` |
| **Toggle "How to try it" steps** | Tap drawer | `E` |
| **Refresh deck** | `⋯` → Refresh deck | `R` |
| **Keyboard shortcuts** | `⋯` → Keyboard shortcuts | `?` |

*\*A `Move to trash` swipe waits to trash the file until you switch decks or close the Swipe Triage view, so Undo works until then. After that, restore it from your trash folder.*

---

## Two Ways to Organize Cards

You can choose the card mode in **Advanced options** when setting up or editing a deck:

- **One note per card (`notes` mode, default):** Each Markdown file in the folder is one card. Good for inboxes, fleeting notes, bookmarks, web clippings, or reading queues.
- **Multiple `## ` cards per note (`cards` mode):** Each `## ` (or `### `) heading containing a `**Verdict:** pending` line inside a digest note becomes its own card. Swiping updates only that single `**Verdict:**` line in place (preserving line endings and untouched lines byte-for-byte), marks the note's frontmatter `status` as `reviewed` once the last card is triaged, and can optionally append liked items to a saved note.

---

## Optional: Using Swipe Triage with AI Agents & Scripts

If you generate daily reading digests, research feeds, or inbox items with Claude, ChatGPT, Codex, n8n, or Python scripts, Swipe Triage gives you a built-in feedback loop:

1. Open **⋯ → Copy AI prompt** (or run **Swipe Triage: Copy AI prompt for active deck**).
2. Paste that prompt into your agent or script. It includes your exact folder path, card format, and verdict values so the agent knows what to write and how to read your past swipes back.
3. Whenever new notes land in the folder, the deck refreshes automatically.

### Example digest card (`cards` mode)

```markdown
## 1. Local semantic search for Markdown folders

_score 9.0_

**What it is:** A local index for searching private Markdown notes offline.

**Why it matters:** Answers questions across your vault without cloud uploads.

**Effort:** an evening

**Verdict:** pending

**Source:** [Project repository](https://example.com) _(via selfhosted)_
```

Structured fields (`_score X_`, `**What it is:**`, `**Why it matters:**`, `> quote`, `**How to try it:**`, `**Effort:**`, `**Source:**`) are styled automatically, and any extra Markdown renders natively inside the card. Minimal free-form cards work too—only a heading and `**Verdict:** pending` are required.

### Manual `_deck.md` reference (optional)

For a basic inbox, create a note named `_deck.md` inside the folder you want to sort. Paste this at the very top in Source mode.

```yaml
---
swipe-triage: true
preset: inbox
---
```

With **Auto-discover _deck.md folders** enabled, open or refresh Swipe Triage and select the folder name. The default destinations are `Keep`, `Dismissed`, `Archive` and `Someday` inside that folder. You can also use `preset: reading-queue` or `preset: ai-digest`.

For full control over a digest deck, use the following example in place of the short one.

```yaml
---
swipe-triage: true
name: "AI digest feed"
mode: cards # "notes" (one file per card) or "cards" (multiple ## cards per file)
heading_level: 2
verdict_field: "Verdict"
pending_value: "pending"
reviewed_status: "reviewed"
default_sort: newest # "newest", "oldest", or "score"
exclude_pattern: "(?:^_index\\.md$|^README\\.md$|week-)"
directions:
  left:
    label: "No"
    verdict: "no"
    color: red
    action: verdict
  down:
    label: "Meh"
    verdict: "meh"
    color: orange
    action: verdict
  up:
    label: "Tried"
    verdict: "tried"
    color: blue
    action: verdict
  right:
    label: "Keep"
    verdict: "more-like-this"
    color: green
    action: append-note
    target_note: "./saved.md"
    target_heading: "## Saved items"
---
```

**Path resolution in `_deck.md`:**
- Prefix with `./` for paths inside the deck folder (for example, `target_folder: "./Keep"` or `target_note: "./saved.md"`). These keep working even if you rename or move the deck folder.
- Omit `./` for paths relative to your vault root (for example, `target_folder: "Projects/Keep"` or `target_note: "Lists/saved.md"`).

---

## Privacy

Swipe Triage reads and writes vault files and collects no telemetry. It uses Obsidian’s Markdown renderer for card previews, so remote images embedded in your notes can load as they do in Obsidian. Source links open in your browser when you select them. **Copy AI prompt** puts text on your clipboard for you to paste into a tool of your choice.

---

## Installation

### From Community Plugins

[Swipe Triage in the official Obsidian Community Plugins directory](https://community.obsidian.md/plugins/swipe-triage)

1. Open *Settings → Community plugins → Browse* and search for **Swipe Triage**.
2. Select **Install**, then **Enable**.

### Other installation methods

#### Via BRAT

1. Install the **BRAT** community plugin in Obsidian.
2. Run **BRAT: Add a beta plugin for testing** and paste `scottiebakana/obsidian-swipe-triage`.
3. Enable **Swipe Triage** in *Settings → Community plugins*.

#### Manual installation

1. Download `main.js`, `manifest.json`, and `styles.css` from the latest [GitHub Release](https://github.com/scottiebakana/obsidian-swipe-triage/releases).
2. Copy them into `<your-vault>/.obsidian/plugins/swipe-triage/`.
3. Reload Obsidian and enable **Swipe Triage** in *Settings → Community plugins*.

---

## Development

```bash
npm install
npm test        # Run parser, vaultService & view tests
npm run lint    # Run eslint-plugin-obsidianmd checks
npm run build   # Type-check & bundle main.js
```

## License

[MIT](LICENSE)
