export function normalizePath(p: string): string {
	const cleaned = p
		.replace(/\\/g, "/")
		.replace(/\/+/g, "/")
		.replace(/^\/+|\/+$/g, "");
	return cleaned || "/";
}

export class TAbstractFile {
	path: string;
	name: string;
	parent: TFolder | null = null;

	constructor(path: string) {
		this.path = normalizePath(path);
		const parts = this.path.split("/");
		this.name = parts[parts.length - 1] || "";
	}
}

export class TFolder extends TAbstractFile {
	children: TAbstractFile[] = [];

	isRoot(): boolean {
		return this.path === "/";
	}
}

export class TFile extends TAbstractFile {
	basename: string;
	extension: string;
	stat: { ctime: number; mtime: number; size: number };

	constructor(path: string, size = 0) {
		super(path);
		const dotIdx = this.name.lastIndexOf(".");
		if (dotIdx > 0) {
			this.basename = this.name.slice(0, dotIdx);
			this.extension = this.name.slice(dotIdx + 1);
		} else {
			this.basename = this.name;
			this.extension = "";
		}
		const now = Date.now();
		this.stat = { ctime: now, mtime: now, size };
	}
}

function parseYamlScalar(raw: string): unknown {
	const trimmed = raw.trim();
	if (
		(trimmed.startsWith('"') && trimmed.endsWith('"')) ||
		(trimmed.startsWith("'") && trimmed.endsWith("'"))
	) {
		if (trimmed.startsWith('"')) {
			try {
				return JSON.parse(trimmed);
			} catch {
				return trimmed.slice(1, -1);
			}
		}
		return trimmed.slice(1, -1);
	}
	const unCommented = trimmed.replace(/\s+#.*$/, "").trim();
	if (
		(unCommented.startsWith('"') && unCommented.endsWith('"')) ||
		(unCommented.startsWith("'") && unCommented.endsWith("'"))
	) {
		return unCommented.slice(1, -1);
	}
	if (unCommented === "true") return true;
	if (unCommented === "false") return false;
	if (unCommented === "null" || unCommented === "~") return null;
	if (/^-?\d+(?:\.\d+)?$/.test(unCommented)) return Number(unCommented);
	return unCommented;
}

function parseSimpleYamlFrontmatter(
	content: string
): Record<string, unknown> | undefined {
	const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(content);
	if (!match) return undefined;

	const root: Record<string, unknown> = {};
	const stack: { indent: number; obj: Record<string, unknown> }[] = [
		{ indent: -1, obj: root },
	];
	const lines = match[1].split(/\r?\n/);
	for (const line of lines) {
		if (!line.trim() || /^\s*#/.test(line)) continue;
		const kv = /^([ \t]*)(["']?)([A-Za-z0-9_-]+)\2:[ \t]*(.*)$/.exec(line);
		if (!kv) continue;
		const indent = kv[1].length;
		const key = kv[3];
		const rest = kv[4].trim();

		while (stack.length > 1 && stack[stack.length - 1].indent >= indent) {
			stack.pop();
		}
		const target = stack[stack.length - 1].obj;
		if (rest === "") {
			const child: Record<string, unknown> = {};
			target[key] = child;
			stack.push({ indent, obj: child });
		} else {
			target[key] = parseYamlScalar(rest);
		}
	}
	return root;
}

export function parseYaml(yaml: string): unknown {
	if (!yaml.includes(":")) return yaml.trim() || null;
	return parseSimpleYamlFrontmatter(`---\n${yaml.trimEnd()}\n---\n`);
}

export class Component {}
export class ItemView {}
export class Modal {}
export class FuzzySuggestModal {}
export class Plugin {}
export class PluginSettingTab {}
export class Scope {
	register(_modifiers: unknown, _key: unknown, handler: (event: KeyboardEvent) => unknown) {
		return handler;
	}
	unregister() {}
}
export class WorkspaceLeaf {}
export class Setting {}
export class Menu {}
export class MarkdownRenderer {}
export class Keymap {}
export function setIcon() {}
export function requireApiVersion() { return false; }
export class Notice {}
export const Platform = { isMacOS: true };

function serializeYamlEntries(
	obj: Record<string, unknown>,
	indent = ""
): string[] {
	const lines: string[] = [];
	for (const [k, v] of Object.entries(obj)) {
		if (v === undefined) continue;
		if (v && typeof v === "object" && !Array.isArray(v)) {
			lines.push(`${indent}${k}:`);
			lines.push(...serializeYamlEntries(v as Record<string, unknown>, `${indent}  `));
		} else if (typeof v === "string") {
			const needsQuotes =
				v === "" ||
				/^[\s/./]|[:#"'\\]|\s$/.test(v) ||
				v === "true" ||
				v === "false" ||
				v === "null";
			lines.push(`${indent}${k}: ${needsQuotes ? JSON.stringify(v) : v}`);
		} else {
			lines.push(`${indent}${k}: ${String(v)}`);
		}
	}
	return lines;
}

function applyFrontmatterObject(
	content: string,
	fm: Record<string, unknown>
): string {
	const match = /^---\r?\n([\s\S]*?)\r?\n---(\r?\n|$)/.exec(content);
	const body = match ? content.slice(match[0].length) : content;
	const yamlLines = serializeYamlEntries(fm);
	if (yamlLines.length === 0) {
		return body;
	}
	return `---\n${yamlLines.join("\n")}\n---\n${body}`;
}

export class FakeApp {
	private files = new Map<string, { file: TFile; content: string }>();
	private folders = new Map<string, TFolder>();
	private clock = Date.now();
	trashedPaths: string[] = [];
	failRename = false;
	failProcessForPath: string | null = null;
	failCreateForPath: string | null = null;

	constructor() {
		this.folders.set("/", new TFolder("/"));
	}

	private nextTick(): number {
		this.clock += 10;
		return this.clock;
	}

	private ensureParentFolder(folderPath: string): TFolder {
		const norm = normalizePath(folderPath);
		if (norm === "/") return this.folders.get("/")!;
		const existing = this.folders.get(norm);
		if (existing) return existing;

		const slash = norm.lastIndexOf("/");
		const parentPath = slash > 0 ? norm.slice(0, slash) : "/";
		const parent = this.ensureParentFolder(parentPath);

		const folder = new TFolder(norm);
		folder.parent = parent;
		parent.children.push(folder);
		this.folders.set(norm, folder);
		return folder;
	}

	seedFile(filePath: string, content: string): TFile {
		const norm = normalizePath(filePath);
		const slash = norm.lastIndexOf("/");
		const parentPath = slash > 0 ? norm.slice(0, slash) : "/";
		const parent = this.ensureParentFolder(parentPath);

		const existing = this.files.get(norm);
		if (existing) {
			existing.content = content;
			existing.file.stat.mtime = this.nextTick();
			return existing.file;
		}

		const file = new TFile(norm, content.length);
		file.stat.mtime = this.nextTick();
		file.parent = parent;
		parent.children.push(file);
		this.files.set(norm, { file, content });
		return file;
	}

	readRaw(filePath: string): string | undefined {
		return this.files.get(normalizePath(filePath))?.content;
	}

	deleteRaw(filePath: string): void {
		const norm = normalizePath(filePath);
		const entry = this.files.get(norm);
		if (!entry) return;
		if (entry.file.parent) {
			entry.file.parent.children = entry.file.parent.children.filter(
				(c) => c !== entry.file
			);
		}
		this.files.delete(norm);
	}

	vault = {
		getRoot: (): TFolder => this.folders.get("/")!,
		getMarkdownFiles: (): TFile[] =>
			Array.from(this.files.values())
				.map((e) => e.file)
				.filter((f) => f.extension === "md"),
		getAbstractFileByPath: (p: string): TAbstractFile | null => {
			const norm = normalizePath(p);
			return this.files.get(norm)?.file ?? this.folders.get(norm) ?? null;
		},
		cachedRead: async (file: TFile): Promise<string> => {
			const entry = this.files.get(file.path);
			if (!entry) throw new Error(`File not found: ${file.path}`);
			return entry.content;
		},
		process: async (
			file: TFile,
			fn: (data: string) => string
		): Promise<string> => {
			if (
				this.failProcessForPath &&
				normalizePath(this.failProcessForPath) === file.path
			) {
				throw new Error(`Simulated process failure on ${file.path}`);
			}
			const entry = this.files.get(file.path);
			if (!entry) throw new Error(`File not found: ${file.path}`);
			const next = fn(entry.content);
			entry.content = next;
			entry.file.stat.mtime = this.nextTick();
			return next;
		},
		read: async (file: TFile): Promise<string> => this.vault.cachedRead(file),
		modify: async (file: TFile, data: string): Promise<void> => {
			const entry = this.files.get(file.path);
			if (!entry) throw new Error(`File not found: ${file.path}`);
			entry.content = data;
			entry.file.stat.mtime = this.nextTick();
		},
		create: async (filePath: string, data: string): Promise<TFile> => {
			const norm = normalizePath(filePath);
			if (
				this.failCreateForPath &&
				normalizePath(this.failCreateForPath) === norm
			) {
				throw new Error(`Simulated create failure on ${norm}`);
			}
			return this.seedFile(norm, data);
		},
		createFolder: async (folderPath: string): Promise<void> => {
			this.ensureParentFolder(folderPath);
		},
	};

	metadataCache = {
		getFileCache: (file: TFile): { frontmatter?: Record<string, unknown> } | null => {
			const entry = this.files.get(file.path);
			if (!entry) return null;
			return { frontmatter: parseSimpleYamlFrontmatter(entry.content) };
		},
	};

	fileManager = {
		processFrontMatter: async (
			file: TFile,
			fn: (fm: Record<string, unknown>) => void
		): Promise<void> => {
			const entry = this.files.get(file.path);
			if (!entry) throw new Error(`File not found: ${file.path}`);
			const fm = parseSimpleYamlFrontmatter(entry.content) ?? {};
			fn(fm);
			entry.content = applyFrontmatterObject(entry.content, fm);
			entry.file.stat.mtime = this.nextTick();
		},
		renameFile: async (file: TFile, newPath: string): Promise<void> => {
			if (this.failRename) {
				throw new Error(`Simulated rename failure to ${newPath}`);
			}
			const oldNorm = file.path;
			const newNorm = normalizePath(newPath);
			const entry = this.files.get(oldNorm);
			if (!entry) throw new Error(`File not found: ${oldNorm}`);
			if (this.files.has(newNorm) || this.folders.has(newNorm)) {
				throw new Error(`Destination already exists: ${newNorm}`);
			}

			if (file.parent) {
				file.parent.children = file.parent.children.filter((c) => c !== file);
			}
			this.files.delete(oldNorm);

			const slash = newNorm.lastIndexOf("/");
			const parentPath = slash > 0 ? newNorm.slice(0, slash) : "/";
			const newParent = this.ensureParentFolder(parentPath);

			file.path = newNorm;
			const parts = newNorm.split("/");
			file.name = parts[parts.length - 1] || "";
			const dotIdx = file.name.lastIndexOf(".");
			file.basename = dotIdx > 0 ? file.name.slice(0, dotIdx) : file.name;
			file.parent = newParent;
			newParent.children.push(file);
			this.files.set(newNorm, { file, content: entry.content });
		},
		trashFile: async (file: TFile): Promise<void> => {
			this.trashedPaths.push(file.path);
			this.deleteRaw(file.path);
		},
	};

	workspace = {
		getLeaf: () => ({
			openFile: async () => {},
		}),
	};
}
