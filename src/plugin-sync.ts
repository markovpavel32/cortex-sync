import type { App } from "obsidian";
import { YaDiskApiError, YandexDiskClient } from "./yandex-client";

export const groups = ["main", "appearance", "themes", "hotkeys", "core", "coreData", "installed", "active"] as const;
export type Group = typeof groups[number];
export const defaultGroups: Record<Group, boolean> = {
	main: true, appearance: true, themes: true, hotkeys: true,
	core: true, coreData: true, installed: false, active: false,
};
const syncIds = new Set(["cortex-yadisk-sync", "yadisk-sync", "yandex-disk-sync"]);
const active = "community-plugins.json";
const limit = 50 * 1024 * 1024;
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", {fatal:true});
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const hex = (bytes: ArrayBuffer) => Array.from(new Uint8Array(bytes), x => x.toString(16).padStart(2, "0")).join("");
const digest = async (data: ArrayBuffer) => hex(await crypto.subtle.digest("SHA-256", data));

// Restrict both incoming and outgoing paths. Never walk arbitrary plugin subdirectories.
export function groupFor(path: string): Group | undefined {
	if (/[\\:\x00-\x1f]/.test(path) || path.split("/").some(part => !part || part.startsWith("."))) return;
	if (path === active) return "active";
	if (path === "app.json" || path === "types.json") return "main";
	if (path === "appearance.json") return "appearance";
	if (path === "hotkeys.json") return "hotkeys";
	if (path === "core-plugins.json") return "core";
	if (/^themes\/[^/]+\/(manifest\.json|theme\.css)$/.test(path) || /^snippets\/[^/]+\.css$/.test(path)) return "themes";
	const m = /^plugins\/([a-zA-Z0-9_-]+)\/(manifest\.json|main\.js|styles\.css|data\.json)$/.exec(path);
	if (m && !syncIds.has(m[1].toLowerCase())) return "installed";
	if (/^[a-z0-9_-]+\.json$/.test(path) && !/^(?:workspace|sync|secrets?|core-plugins-migration|community-plugins|plugins)/.test(path))
		return "coreData";
}

interface Change { path: string; parents: string[]; hash: string | null; blob?: string }
interface Head extends Change { key: string }
export interface PluginState {
	groups: Record<Group,boolean>;
	base: Record<string, { key: string; hash: string | null }>;
}
export type Choice = "share" | "accept";
export interface PluginRow { path: string; local: string | null; remote: Head[] }

function ids(bytes: ArrayBuffer): string[] {
	const value = JSON.parse(decoder.decode(bytes));
	if (!Array.isArray(value) || !value.every(id => typeof id === "string" && /^[\w-]+$/.test(id)))
		throw Error("Invalid community plugin list");
	return value;
}

export class PluginSync {
	private cache = new Map<string,Change[]>();
	private listed = false;
	private root: string;
	private secret: string;
	private files = new Map<string,{mtime:number;size:number;hash:string}>();
	private get adapter() { return this.app.vault.adapter; }
	private path(name:string) { return this.app.vault.configDir + "/" + name; }
	rows: PluginRow[] = [];
	reload = false;
	get pending(): boolean { return this.rows.length > 0; }
	get ready(): boolean { return !!this.app.secretStorage.getSecret(this.secret); }

	setGroup(group: Group, value: boolean): void {
		this.state.groups[group] = value;
		this.listed = false;
		this.rows = this.rows.filter(row => groupFor(row.path) !== group);
	}

	constructor(private app:App, private disk:YandexDiskClient, readonly state:PluginState, remote:string) {
		this.root = remote + "-Settings-v2";
		this.secret = remote === "/Cortex-Pilot" ? "cortex-pilot-config-key" : "cortex-config-key";
	}

	async setKey(value: string): Promise<void> {
		if (this.ready) throw Error("Configuration key already set");
		const existing = await this.inventory();
		if (!value && existing.length) throw Error("Use the existing configuration key");
		const key = value || hex(crypto.getRandomValues(new Uint8Array(32)).buffer);
		if (!/^[a-f0-9]{64}$/.test(key)) throw Error("Invalid configuration key");
		if (existing.length) await this.open(await this.key(key),existing[0]);
		this.app.secretStorage.setSecret(this.secret,key);
		this.listed = false;
	}

	async copyKey(): Promise<void> {
		const key = this.app.secretStorage.getSecret(this.secret);
		if (key) await navigator.clipboard.writeText(key);
	}

	private key(value: string) {
		if (!/^[a-f0-9]{64}$/.test(value)) throw Error("Invalid configuration key");
		const raw = Uint8Array.from(value.match(/../g)!, pair => parseInt(pair,16));
		return crypto.subtle.importKey("raw",raw,"AES-GCM",false,["encrypt","decrypt"]);
	}

	private async seal(key:CryptoKey,name:string,bytes:ArrayBuffer) {
		const iv = crypto.getRandomValues(new Uint8Array(12));
		const path = this.root + "/" + name;
		const encrypted = await crypto.subtle.encrypt({name:"AES-GCM",iv,additionalData:encoder.encode(path)},key,bytes);
		const payload = new Uint8Array(encrypted.byteLength+12);
		payload.set(iv);
		payload.set(new Uint8Array(encrypted),12);
		await this.disk.uploadFile(path,payload.buffer,false);
	}

	private async open(key:CryptoKey,name:string) {
		const path = this.root + "/" + name;
		const data = await this.disk.downloadFile(path);
		return crypto.subtle.decrypt({name:"AES-GCM",iv:data.slice(0,12),additionalData:encoder.encode(path)},key,data.slice(12));
	}

	// Separate encrypted batches so concurrent devices never overwrite approvals.
	// Older clients only enumerate .rev and ignore these files.
	async shareDeletionApproval(files: [string, string][]): Promise<void> {
		const secret = this.app.secretStorage.getSecret(this.secret);
		if (!secret || !files.length) return;
		const batch = { approvedAt: Date.now(), files };
		await this.seal(await this.key(secret), crypto.randomUUID() + ".approval",
			encoder.encode(JSON.stringify(batch)).buffer);
	}

	async approvedRemovals(since: number, candidates: Map<string, string>): Promise<Set<string>> {
		const approved = new Set<string>();
		const secret = this.app.secretStorage.getSecret(this.secret);
		if (!secret || !since || !candidates.size) return approved;
		const key = await this.key(secret);
		for (const name of await this.inventory(".approval")) {
			const batch = JSON.parse(decoder.decode(await this.open(key, name)));
			if (!Number.isSafeInteger(batch.approvedAt) || batch.approvedAt <= since ||
				batch.approvedAt > Date.now() || !Array.isArray(batch.files)) continue;
			for (const [path, hash] of batch.files) {
				if (hash && candidates.get(path) === hash) approved.add(path);
			}
		}
		return approved;
	}

	private async inventory(suffix = ".rev"): Promise<string[]> {
		const names:string[] = [];
		let offset = 0;
		try {
			for (;;) {
				const page = (await this.disk.getResource(this.root,{offset,limit:500}))._embedded;
				if (!page || !Number.isInteger(page.total) || (!page.items.length && offset<page.total))
					throw Error("Incomplete config listing");
				for (const item of page.items) {
					if (item.name.endsWith(suffix) && uuid.test(item.name.slice(0,-suffix.length))) names.push(item.name);
				}
				offset += page.items.length;
				if (offset >= page.total) break;
			}
		} catch(e) {
			if (!(e instanceof YaDiskApiError && e.status === 404 && offset === 0)) throw e;
		}
		return names;
	}

	// A revision becomes visible only after all referenced file uploads succeeded.
	private async heads(key:CryptoKey) {
		const all = new Map<string,Map<string,Head>>();
		for (const name of await this.inventory()) {
			const changes: Change[] = this.cache.get(name) ?? JSON.parse(decoder.decode(await this.open(key,name)));
			for (const c of changes) {
				if (!groupFor(c.path) || !Array.isArray(c.parents) || !c.parents.every(p=>uuid.test(p)) ||
					(c.hash !== null && (!/^[0-9a-f]{64}$/.test(c.hash) || !c.blob || !uuid.test(c.blob))))
					throw Error("Invalid configuration revision");
				const rev = name.slice(0,-4);
				if (!all.has(c.path)) all.set(c.path,new Map());
				all.get(c.path)!.set(rev,{...c,key:rev});
			}
			this.cache.set(name,changes);
		}
		const result = new Map<string,Head[]>();
		for (const [path,items] of all) {
			const older = new Set([...items.values()].flatMap(item=>item.parents));
			const heads = [...items.values()].filter(item=>!older.has(item.key)).sort((a,b)=>a.key.localeCompare(b.key));
			if (!heads.length || [...older].some(p=>!items.has(p))) throw Error("Incomplete configuration history");
			result.set(path,heads);
		}
		return result;
	}

	private async bytes(path:string): Promise<ArrayBuffer> {
		const raw = await this.adapter.readBinary(this.path(path));
		if (raw.byteLength > limit) throw Error("Config file exceeds 50 MB");
		if (path !== active) return raw;
		return encoder.encode(JSON.stringify(ids(raw).filter(id=>!syncIds.has(id)))).buffer;
	}

	private async local(): Promise<Map<string,string>> {
		const files = new Map<string,string>();
		const visit = async (dir:string) => {
			const listing = await this.adapter.list(dir);
			const prefix = this.app.vault.configDir + "/";
			for (const full of listing.files) {
				const path = full.slice(prefix.length);
				const group = groupFor(path);
				if (!group || !this.state.groups[group]) continue;
				const stat = await this.adapter.stat(full);
				if (!stat || stat.type !== "file") throw Error("Config changed during scan");
				const prev = this.files.get(path);
				const hash = prev && prev.mtime === stat.mtime && prev.size === stat.size ? prev.hash : await digest(await this.bytes(path));
				this.files.set(path,{mtime:stat.mtime,size:stat.size,hash});
				files.set(path,hash);
			}
			for (const folder of listing.folders) {
				const rel = folder.slice(prefix.length);
				if ((this.state.groups.installed && /^plugins(?:\/[\w-]+)?$/.test(rel) && !syncIds.has(rel.split("/")[1])) ||
					(this.state.groups.themes && /^(themes(?:\/[^/.][^/]*)?|snippets)$/.test(rel))) await visit(folder);
			}
		};
		await visit(this.app.vault.configDir);
		return files;
	}

	async dirty() {
		if (!this.ready) return false;
		if (!this.listed) return true;
		const local = await this.local();
		return [...new Set([...local.keys(),...Object.keys(this.state.base)])].some(path=>
			this.state.groups[groupFor(path)!] && !this.rows.some(r=>r.path===path) &&
			(local.get(path) ?? null) !== this.state.base[path]?.hash);
	}

	private async write(path:string,bytes:ArrayBuffer|null,expected:string|null) {
		const full = this.path(path);
		const exists = await this.adapter.exists(full);
		if ((exists ? await digest(await this.bytes(path)) : null) !== expected) throw Error("Concurrent configuration edit");
		if (path === active) {
			const localIds = exists ? ids(await this.adapter.readBinary(full)).filter(id=>syncIds.has(id)) : ["cortex-yadisk-sync"];
			const remoteIds = bytes ? ids(bytes).filter(id=>!syncIds.has(id)) : [];
			bytes = encoder.encode(JSON.stringify([...new Set([...remoteIds,...localIds])])).buffer;
		}
		if (bytes === null) {
			if (exists) await this.adapter.trashLocal(full);
		} else {
			const parts = path.split("/");
			let parent = this.app.vault.configDir;
			for (const part of parts.slice(0,-1)) {
				parent += "/" + part;
				if (!await this.adapter.exists(parent)) await this.adapter.mkdir(parent);
			}
			await this.adapter.writeBinary(full,bytes);
		}
		this.files.delete(path);
		this.reload = true;
	}

	async reconcile(choice?: {row:PluginRow;action:Choice;key?:string}) {
		if (!this.ready) return;
		this.listed = false;
		const key = await this.key(this.app.secretStorage.getSecret(this.secret)!);
		const remote = await this.heads(key);
		const local = await this.local();
		const changes:Change[] = [];
		const rows:PluginRow[] = [];
		const base = this.state.base;
		const paths = new Set([...local.keys(),...remote.keys(),...Object.keys(base)]);
		// Apply the activation list last so a partial download cannot activate a missing package.
		for (const path of [...paths].sort((a,b)=>Number(a===active)-Number(b===active))) {
			const group = groupFor(path);
			if (!group || !this.state.groups[group]) continue;
			const here = local.get(path) ?? null;
			const heads = remote.get(path) ?? [];
			const prev = base[path];
			const row = {path,local:here,remote:heads};
			const pick = choice?.row.path === path ? choice : undefined;
			if (pick && (pick.row.local !== here || pick.row.remote.map(h=>h.key).join() !== heads.map(h=>h.key).join()))
				throw Error("Configuration changed during review");
			const head = pick ? heads.find(h=>h.key===pick.key) : heads[0];
			if (!pick && heads.length === 1 && head?.hash === here) {
				base[path] = {key:head.key,hash:here};
				continue;
			}
			const push = pick ? pick.action==="share" : (!prev && !heads.length) ||
				(prev && heads.length===1 && head?.key===prev.key);
			const pull = pick ? pick.action==="accept" : heads.length===1 &&
				((!prev && here===null) || (prev && prev.hash===here));
			if (pull && head) {
				const bytes = head.hash === null ? null : await this.open(key,head.blob!+".bin");
				if (bytes && await digest(bytes)!==head.hash) throw Error("Configuration digest mismatch");
				await this.write(path,bytes,here);
				if (heads.length===1) {
					base[path] = {key:head.key,hash:head.hash};
					continue;
				}
				changes.push({path,hash:head.hash,blob:head.blob,parents:heads.map(h=>h.key)});
			} else if (push) {
				const change:Change = {path,hash:here,parents:heads.map(h=>h.key)};
				if (here!==null) {
					const bytes = await this.bytes(path);
					if (await digest(bytes)!==here) throw Error("Configuration changed during upload");
					change.blob = crypto.randomUUID();
					await this.seal(key,change.blob+".bin",bytes);
				}
				changes.push(change);
			} else rows.push(row);
		}
		if (changes.length) {
			const rev = crypto.randomUUID();
			await this.seal(key,rev+".rev",encoder.encode(JSON.stringify(changes)).buffer);
			this.cache.set(rev+".rev",changes);
			for (const c of changes) base[c.path]={key:rev,hash:c.hash};
		}
		this.rows = rows;
		this.listed = true;
	}
}
