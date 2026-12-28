/* global Zotero, IOUtils, PathUtils, NotebookClient, NotebookError, setTimeout, clearTimeout */
/* exported NotebookSync */

/**
 * One-way sync: Zotero -> Gemini Notebook.
 *
 * Each run works out which PDFs *should* be in which notebook, compares that
 * with the record of what was uploaded, then uploads or deletes the difference.
 * Nothing in Zotero is ever modified.
 *
 * Records are stored under "<notebook ID>|<PDF ID>", because one PDF can be in
 * several notebooks. A PDF ID is "user/KEY" or "group123/KEY".
 */
var NotebookSync = {
	PREF: "extensions.geminiNotebookSync.",
	MAX_FILE_SIZE: 200 * 1024 * 1024,
	// More removals than this need the user's confirmation
	MAX_UNCONFIRMED_DELETES: 25,
	// Likely a full notebook or a service problem, so do not keep trying
	MAX_CONSECUTIVE_FAILURES: 3,
	AUTO_DELAY: 30000,
	PROCESSING_POLL: 5000,
	PROCESSING_WAIT: 90000,

	status: "Not synced yet",
	running: null,
	confirmDeletes: null, // set by the UI: async (count) => boolean
	_listeners: new Set(),

	// ---- Lifecycle ----

	async init() {
		this._statePath = PathUtils.join(Zotero.DataDirectory.dir, "gemini-notebook-sync.json");
		await this._loadState();
		this._notifierID = Zotero.Notifier.registerObserver(
			{ notify: (event, type) => this._onNotify(event, type) },
			["item", "collection", "collection-item", "trash", "file"],
			"geminiNotebookSync"
		);
		this.scheduleAuto(60000);
	},

	async shutdown() {
		this._stopped = true;
		clearTimeout(this._timer);
		if (this._notifierID) Zotero.Notifier.unregisterObserver(this._notifierID);
		await this._client?.cancel();
		await this.running?.catch(() => {});
	},

	getPref(name) {
		return Zotero.Prefs.get(this.PREF + name, true);
	},

	setPref(name, value) {
		return Zotero.Prefs.set(this.PREF + name, value, true);
	},

	async _makeClient() {
		return new NotebookClient(await NotebookClient.findCommand(this.getPref("nlmPath")));
	},

	// ---- State ----

	async _loadState() {
		let empty = {
			version: 2, // 1: written by 0.2, see _dropOldTranslations()
			notebooks: [], // last known list, for menus
			collections: {}, // collection ID -> [notebook ID]
			pinned: [], // record keys chosen individually
			excluded: [], // record keys kept out of a synced collection
			docs: {},
			failed: {},
			uploading: null
		};
		// Set only once complete, so nothing can act on half-loaded records
		if (!await IOUtils.exists(this._statePath)) {
			this.state = empty;
			return;
		}
		try {
			this.state = { ...empty, ...await IOUtils.readJSON(this._statePath) };
		}
		catch (e) {
			// Keep the damaged file for inspection. Uploaded PDFs are found again
			// by the Zotero key in their titles.
			Zotero.logError(e);
			await IOUtils.move(this._statePath, this._statePath + ".damaged");
			this.state = empty;
		}
	},

	/** Writes are queued so they cannot overwrite each other. */
	saveState() {
		let write = () => IOUtils.writeJSON(this._statePath, this.state, { tmpPath: this._statePath + ".tmp" });
		this._saving = (this._saving || Promise.resolve()).then(write, write);
		return this._saving;
	},

	// ---- Notebooks ----

	async refreshNotebooks(client) {
		client ||= await this._makeClient();
		this.state.notebooks = await client.listNotebooks();
		await this.saveState();
		this._setStatus(this.status);
		return this.state.notebooks;
	},

	async createNotebook(title) {
		let notebook = await (await this._makeClient()).createNotebook(title);
		this.state.notebooks.unshift(notebook);
		await this.saveState();
		this._setStatus(this.status);
		return notebook;
	},

	notebookTitle(id) {
		return this.state.notebooks.find(n => n.id === id)?.title || "Unavailable notebook";
	},

	/** The known notebooks, plus any selected one that has since disappeared. */
	notebookChoices(selected = []) {
		let known = this.state.notebooks;
		let missing = selected.filter(id => id && !known.some(n => n.id === id));
		return [...known, ...missing.map(id => ({ id, title: this.notebookTitle(id) }))];
	},

	// ---- Identifiers ----

	idFor(obj) {
		let library = Zotero.Libraries.get(obj.libraryID);
		return (library.isGroup ? "group" + library.groupID : "user") + "/" + obj.key;
	},

	_parseID(id) {
		let [lib, key] = id.split("/");
		let libraryID = lib === "user"
			? Zotero.Libraries.userLibraryID
			: Zotero.Groups.getLibraryIDFromGroupID(parseInt(lib.slice(5)));
		return { libraryID, key };
	},

	_splitKey(recordKey) {
		let [notebook, id] = recordKey.split("|");
		return { notebook, id };
	},

	/** Part of every uploaded title; identifies the plugin's own uploads. */
	_marker(id) {
		return "[" + id.replace(/^user\//, "").replace("/", "-") + "]";
	},

	async _load(libraryID) {
		let library = libraryID && Zotero.Libraries.get(libraryID);
		if (!library) return false;
		await library.waitForDataLoad("collection");
		await library.waitForDataLoad("item");
		return true;
	},

	// ---- Choosing what to sync, and where ----

	_hasTranslationTag(attachment) {
		let tag = this.getPref("translationTag").trim().toLowerCase();
		return !!tag && attachment.getTags().some(t => t.tag.toLowerCase() === tag);
	},

	/** Names such as "…_zh-CN_dual.pdf" or "…_zh.pdf". */
	_hasTranslationName(attachment) {
		return [attachment.attachmentFilename, attachment.getField("title")].some(name =>
			/[_ .(-]zh([_-](cn|tw|hk|hans|hant))?(?![a-z])|[_ ](dual|mono)\)?(\.pdf)?$/i.test(name || ""));
	},

	/**
	 * Of one paper's PDFs, the oldest that is not a translation. A name is weaker
	 * evidence than the tag, so it only decides when there is another PDF to use.
	 */
	_originalOf(pdfs) {
		// Dates sort as text. PDFs added together differ by a "1" or a suffix, so prefer the shorter name.
		let order = (a, b) => a.dateAdded.localeCompare(b.dateAdded)
			|| (a.attachmentFilename || "").length - (b.attachmentFilename || "").length;
		let untagged = pdfs.filter(a => !this._hasTranslationTag(a)).sort(order);
		return [untagged.find(a => !this._hasTranslationName(a)) || untagged[0]].filter(Boolean);
	},

	/**
	 * PDF attachments among the given items and their children, ignoring the trash.
	 * For a paper, only its original counts, unless that option is off or `all` is
	 * set. A PDF that is itself among the items always counts.
	 */
	pdfsFromItems(items, { all = !this.getPref("originalsOnly") } = {}) {
		let pdfs = new Map();
		for (let item of items || []) {
			if (!item || item.deleted || !(item.isRegularItem() || item.isAttachment())) continue;
			let candidates = item.isAttachment() ? [item] : Zotero.Items.get(item.getAttachments());
			candidates = candidates.filter(a => a.isPDFAttachment() && !a.deleted && !a.parentItem?.deleted);
			if (!all && !item.isAttachment()) candidates = this._originalOf(candidates);
			for (let a of candidates) pdfs.set(a.id, a);
		}
		return [...pdfs.values()];
	},

	_keysFor(items, notebook, options) {
		return this.pdfsFromItems(items, options).map(pdf => notebook + "|" + this.idFor(pdf));
	},

	areItemsIn(items, notebook) {
		let keys = this._keysFor(items, notebook);
		let { pinned, excluded, docs } = this.state;
		return keys.length > 0
			&& keys.every(k => !excluded.includes(k) && (pinned.includes(k) || k in docs));
	},

	/** The notebooks that any of these items were individually chosen for. */
	itemNotebooks(items) {
		let ids = new Set(this.pdfsFromItems(items, { all: true }).map(pdf => this.idFor(pdf)));
		let chosen = this.state.pinned.map(k => this._splitKey(k)).filter(({ id }) => ids.has(id));
		return [...new Set(chosen.map(({ notebook }) => notebook))];
	},

	/** Turning off also keeps the PDFs out when a synced collection contains them. */
	async setItemsIn(items, notebook, on) {
		// Turning a paper off covers all its PDFs, including any chosen separately
		let keys = this._keysFor(items, notebook, on ? undefined : { all: true });
		let without = list => list.filter(k => !keys.includes(k));
		this.state.pinned = on ? [...without(this.state.pinned), ...keys] : without(this.state.pinned);
		this.state.excluded = on ? without(this.state.excluded) : [...without(this.state.excluded), ...keys];
		await this.saveState();
	},

	collectionNotebooks(collection) {
		return this.state.collections[this.idFor(collection)] || [];
	},

	async setCollectionIn(collection, notebook, on) {
		let id = this.idFor(collection);
		let notebooks = this.collectionNotebooks(collection).filter(n => n !== notebook);
		if (on) notebooks.push(notebook);
		if (notebooks.length) this.state.collections[id] = notebooks;
		else delete this.state.collections[id];
		await this.saveState();
	},

	/** For the settings pane: what syncs where, in words. */
	async describeSelection() {
		let lines = [];
		for (let [id, notebooks] of Object.entries(this.state.collections)) {
			let { libraryID, key } = this._parseID(id);
			let collection = await this._load(libraryID) && Zotero.Collections.getByLibraryAndKey(libraryID, key);
			if (collection && !collection.deleted) {
				lines.push(`${collection.name} → ${notebooks.map(n => this.notebookTitle(n)).join(", ")}`);
			}
		}
		if (this.state.pinned.length) lines.push(`${this.state.pinned.length} PDFs chosen individually`);
		return lines;
	},

	/**
	 * Version 0.2 chose every PDF of a paper. Drop the ones that are not the
	 * original, once; PDFs chosen separately after this are respected.
	 */
	async _dropOldTranslations() {
		if (this.state.version >= 2 || !this.getPref("originalsOnly")) return;
		let kept = [];
		for (let recordKey of this.state.pinned) {
			let { libraryID, key } = this._parseID(this._splitKey(recordKey).id);
			let item = await this._load(libraryID) && Zotero.Items.getByLibraryAndKey(libraryID, key);
			let parent = item && item.parentItem;
			if (!parent || this.pdfsFromItems([parent]).includes(item)) kept.push(recordKey);
		}
		this.state.pinned = kept;
		this.state.version = 2;
		await this.saveState();
	},

	/** Map of record key -> attachment for every PDF that belongs in a notebook. */
	async _collectDesired() {
		let desired = new Map();
		let add = (items, notebooks) => {
			for (let pdf of this.pdfsFromItems(items)) {
				for (let n of notebooks) desired.set(n + "|" + this.idFor(pdf), pdf);
			}
		};

		let libraryNotebook = this.getPref("wholeLibraryNotebook");
		if (this.getPref("wholeLibrary") && libraryNotebook) {
			let libraryID = Zotero.Libraries.userLibraryID;
			await this._load(libraryID);
			add(await Zotero.Items.getAll(libraryID, true), [libraryNotebook]);
		}
		for (let [id, notebooks] of Object.entries(this.state.collections)) {
			let { libraryID, key } = this._parseID(id);
			if (!await this._load(libraryID)) continue;
			let collection = Zotero.Collections.getByLibraryAndKey(libraryID, key);
			if (!collection || collection.deleted) continue;
			// Includes subcollections
			let itemIDs = new Set(collection.getDescendents(false, "item").map(d => d.id));
			add(await Zotero.Items.getAsync([...itemIDs]), notebooks);
		}
		for (let recordKey of this.state.pinned) {
			let { notebook, id } = this._splitKey(recordKey);
			let { libraryID, key } = this._parseID(id);
			if (!await this._load(libraryID)) continue;
			let item = Zotero.Items.getByLibraryAndKey(libraryID, key);
			if (item) add([item], [notebook]);
		}
		for (let recordKey of this.state.excluded) desired.delete(recordKey);
		return desired;
	},

	/** "Smith 2021 - Title [ABCD1234].pdf", which Gemini Notebook shows as the source's name. */
	titleFor(attachment) {
		let parent = attachment.parentItem;
		let title = (parent || attachment).getDisplayTitle() || attachment.attachmentFilename || "Untitled";
		let year = parent && parseInt(parent.getField("date", false, true));
		let prefix = [parent?.firstCreator, year].filter(Boolean).join(" ");
		let name = (prefix ? `${prefix} - ${title}` : title.replace(/\.pdf$/i, ""))
			// Not allowed in file names, or invisible
			.replace(/[\p{Cc}\p{Cf}]/gu, "")
			.replace(/[/\\:*?"<>|]/g, "_")
			.replace(/\s+/g, " ")
			.trim();
		// File names are limited to 255 bytes, and one character can take several
		let chars = [...name];
		while (new TextEncoder().encode(chars.join("")).length > 200) chars.pop();
		return `${chars.join("").trim()} ${this._marker(this.idFor(attachment))}.pdf`;
	},

	// ---- Syncing ----

	/**
	 * @param {Object} [options]
	 * @param {Boolean} [options.manual] - Started by the user, so questions may be asked
	 * @return {Promise<Object>} Counts for the run
	 */
	sync({ manual = false } = {}) {
		if (this.running) {
			// Pick up changes made since the current run read the library
			this._again ||= this.running.catch(() => {}).then(() => {
				this._again = null;
				return this.sync({ manual });
			});
			return this._again;
		}
		clearTimeout(this._timer);
		this.running = this._run(manual)
			.catch((e) => {
				Zotero.logError(e);
				this._setStatus("Stopped: " + e.message);
				throw e;
			})
			.finally(() => {
				this.running = null;
				this._client = null;
			});
		return this.running;
	},

	async _run(manual) {
		if (this._stopped) throw new NotebookError("Zotero is closing", { fatal: true });
		this._setStatus("Checking…");
		let result = { uploaded: 0, deleted: 0, renamed: 0, unchanged: 0, missing: 0, tooLarge: 0, processing: 0, heldDeletes: 0, errors: [] };
		await this._dropOldTranslations();
		let desired = await this._collectDesired();
		if (!desired.size && !Object.keys(this.state.docs).length && !this.state.uploading) {
			this._setStatus("Nothing selected to sync yet");
			return result;
		}
		let client = this._client = await this._makeClient();
		await this.refreshNotebooks(client);

		let keys = [...desired.keys(), ...Object.keys(this.state.docs), this.state.uploading].filter(Boolean);
		let notebooks = new Set(keys.map(k => this._splitKey(k).notebook));
		let usable = new Set();
		for (let notebook of notebooks) {
			await this._attempt(result, this.notebookTitle(notebook), async () => {
				if (await this._openNotebook(client, notebook, desired, result)) usable.add(notebook);
			});
		}

		let jobs = [];
		for (let [key, item] of desired) {
			if (!usable.has(this._splitKey(key).notebook)) continue;
			await this._attempt(result, item.getDisplayTitle(), async () => {
				let job = await this._plan(client, key, item, manual, result);
				if (job) jobs.push(job);
			});
		}

		let failures = 0;
		for (let [i, job] of jobs.entries()) {
			this._setStatus(`Uploading ${i + 1} of ${jobs.length}: ${job.title}`);
			let before = result.errors.length;
			await this._attempt(result, job.title, () => this._upload(client, job, result));
			failures = result.errors.length > before ? failures + 1 : 0;
			if (failures >= this.MAX_CONSECUTIVE_FAILURES && i + 1 < jobs.length) {
				throw new NotebookError(
					`${failures} uploads in a row failed, so the rest were not tried. The notebook may be full. ${result.errors.at(-1)}`,
					{ fatal: true }
				);
			}
		}

		await this._deleteRemoved(client, desired, usable, manual, result);
		await this._awaitProcessing(client, usable, result);
		this._setStatus(this.summarize(result));
		return result;
	},

	/** Record per-file failures and carry on; let fatal ones stop the run. */
	async _attempt(result, label, fn) {
		if (this._stopped) throw new NotebookError("Zotero is closing", { fatal: true });
		try {
			await fn();
		}
		catch (e) {
			if (e.fatal) throw e;
			Zotero.logError(e);
			result.errors.push(`${label}: ${e.message}`);
		}
	},

	_recordsIn(notebook) {
		return Object.entries(this.state.docs).filter(([key]) => this._splitKey(key).notebook === notebook);
	},

	/** Bring our records in line with what the notebook actually contains. */
	async _openNotebook(client, notebook, desired, result) {
		let wanted = [...desired.keys()].filter(k => this._splitKey(k).notebook === notebook);
		let sources;
		try {
			sources = await client.listSources(notebook);
		}
		catch (e) {
			if (!e.notFound) throw e;
			if (wanted.length) throw new NotebookError("This notebook no longer exists. Choose another one.");
			// The notebook was deleted and nothing should go there any more
			for (let [key] of this._recordsIn(notebook)) delete this.state.docs[key];
			await this.saveState();
			return false;
		}

		// Zotero closed during an upload, which may have left an incomplete source
		let interrupted = this.state.uploading;
		if (interrupted && this._splitKey(interrupted).notebook === notebook) {
			sources = await this._deleteUnrecorded(client, interrupted, sources);
			this.state.uploading = null;
		}

		await this._settle(client, notebook, sources, result);

		// Recognize earlier uploads when the records were lost
		for (let key of wanted) {
			if (this.state.docs[key]) continue;
			let marker = this._marker(this._splitKey(key).id);
			let source = sources.find(s => s.title?.includes(marker) && s.status !== NotebookClient.STATUS_FAILED);
			if (source) this.state.docs[key] = { source: source.id, title: source.title, md5: null };
		}
		await this.saveState();
		return true;
	},

	/** Delete copies of one PDF that an unsuccessful upload left behind. */
	async _deleteUnrecorded(client, key, sources) {
		let { notebook, id } = this._splitKey(key);
		sources ||= await client.listSources(notebook);
		let record = this.state.docs[key];
		let leftovers = sources.filter(s => s.title?.includes(this._marker(id))
			&& s.id !== record?.source && s.id !== record?.replaces);
		for (let source of leftovers) await client.deleteSource(source.id);
		return sources.filter(s => !leftovers.includes(s));
	},

	/** Act on the processing results of uploaded PDFs. */
	async _settle(client, notebook, sources, result) {
		let byID = new Map(sources.map(s => [s.id, s]));
		for (let [key, record] of this._recordsIn(notebook)) {
			let source = byID.get(record.source);
			let old = byID.has(record.replaces) ? record.replaces : null;
			// An empty md5 means the kept version is out of date
			let revert = () => {
				if (old) this.state.docs[key] = { source: old, title: byID.get(old).title, md5: "" };
				else delete this.state.docs[key];
			};
			if (!source) {
				revert();
			}
			else if (record.processing && source.status === NotebookClient.STATUS_FAILED) {
				await this._attempt(result, record.title, async () => {
					await client.deleteSource(record.source);
					let message = "Gemini Notebook could not read this PDF";
					this.state.failed[key] = { size: record.size, mtime: record.mtime, message };
					revert();
					throw new NotebookError(message);
				});
			}
			else if (record.processing && source.status === NotebookClient.STATUS_READY) {
				// Only now is it safe to drop the old version
				await this._attempt(result, record.title, async () => {
					if (old) await client.deleteSource(old);
					delete record.replaces;
					delete record.processing;
				});
			}
		}
		await this.saveState();
	},

	/** Decide whether a PDF needs uploading. Returns a job, or null. */
	async _plan(client, key, item, manual, result) {
		let path = await item.getFilePathAsync();
		if (!path) {
			// Not downloaded to this computer. An existing copy is kept.
			result.missing++;
			return null;
		}
		let { size, lastModified: mtime } = await IOUtils.stat(path);
		if (size > this.MAX_FILE_SIZE) {
			result.tooLarge++;
			return null;
		}
		let failure = this.state.failed[key];
		if (!manual && failure?.size === size && failure.mtime === mtime) {
			// This exact file was already refused; only "Sync Now" tries again
			throw new NotebookError(failure.message);
		}
		let record = this.state.docs[key];
		// Hash only when the file's size or date changed
		let md5 = record?.md5 && record.size === size && record.mtime === mtime
			? record.md5
			: await Zotero.Utilities.Internal.md5Async(path);
		let title = this.titleFor(item);

		// null: found in the notebook after our records were lost, so assume it is current
		if (record && (record.md5 === md5 || record.md5 === null)) {
			Object.assign(record, { md5, size, mtime });
			if (record.title !== title && !record.processing) {
				await client.renameSource(this._splitKey(key).notebook, record.source, title);
				record.title = title;
				result.renamed++;
			}
			else {
				result.unchanged++;
			}
			await this.saveState();
			return null;
		}
		return { key, path, size, mtime, md5, title };
	},

	async _upload(client, { key, path, size, mtime, md5, title }, result) {
		let record = this.state.docs[key];
		this.state.uploading = key;
		await this.saveState();

		// The file's name becomes the source's title, so upload a renamed copy
		let dir = PathUtils.join(PathUtils.tempDir, "gemini-notebook-sync-" + Zotero.Utilities.randomString());
		let source;
		try {
			await IOUtils.makeDirectory(dir, { permissions: 0o700 });
			let copy = PathUtils.join(dir, title);
			await IOUtils.copy(path, copy);
			source = await client.addFile(this._splitKey(key).notebook, copy);
		}
		catch (e) {
			// If this fails too, `uploading` stays set and the next run cleans up
			if (!e.fatal) {
				await this._deleteUnrecorded(client, key);
				this.state.uploading = null;
				await this.saveState();
			}
			throw e;
		}
		finally {
			await IOUtils.remove(dir, { recursive: true, ignoreAbsent: true });
		}

		// A version that never finished processing is replaced along with the older one
		if (record?.replaces) await client.deleteSource(record.source);
		this.state.docs[key] = {
			source, title, md5, size, mtime,
			processing: true,
			replaces: record?.replaces || record?.source
		};
		this.state.uploading = null;
		delete this.state.failed[key];
		await this.saveState();
		result.uploaded++;
	},

	/** Wait briefly so that unreadable PDFs are reported in the same run. */
	async _awaitProcessing(client, notebooks, result) {
		let waiting = () => [...notebooks].filter(n => this._recordsIn(n).some(([, r]) => r.processing));
		let deadline = Date.now() + this.PROCESSING_WAIT;
		while (waiting().length) {
			this._setStatus("Gemini Notebook is reading the new PDFs…");
			for (let notebook of waiting()) {
				await this._attempt(result, this.notebookTitle(notebook), async () => {
					await this._settle(client, notebook, await client.listSources(notebook), result);
				});
			}
			if (!waiting().length || Date.now() > deadline) break;
			await new Promise(resolve => setTimeout(resolve, this.PROCESSING_POLL));
			if (this._stopped) break;
		}
		result.processing = Object.values(this.state.docs).filter(r => r.processing).length;
	},

	/** Delete copies of PDFs that are no longer wanted. */
	async _deleteRemoved(client, desired, usable, manual, result) {
		let excluded = new Set(this.state.excluded);
		let mirror = this.getPref("removeDeleted");
		let keys = Object.keys(this.state.docs)
			.filter(key => !desired.has(key) && (mirror || excluded.has(key)))
			.filter((key) => {
				let { notebook, id } = this._splitKey(key);
				// A library that is not available here says nothing about its PDFs
				return usable.has(notebook) && this._parseID(id).libraryID;
			});
		if (keys.length > this.MAX_UNCONFIRMED_DELETES
				&& !(manual && await this.confirmDeletes?.(keys.length))) {
			result.heldDeletes = keys.length;
			return;
		}
		for (let key of keys) {
			let record = this.state.docs[key];
			await this._attempt(result, record.title, async () => {
				if (record.replaces) {
					await client.deleteSource(record.replaces);
					delete record.replaces;
				}
				await client.deleteSource(record.source);
				delete this.state.docs[key];
				await this.saveState();
				result.deleted++;
			});
		}
	},

	// ---- Automatic sync ----

	_onNotify(event, type) {
		if (type === "file" && event !== "download") return;
		if (event === "redraw" || event === "refresh") return;
		this.scheduleAuto();
	},

	/** Each change restarts the timer, so a burst of edits causes one sync. */
	scheduleAuto(delay = this.AUTO_DELAY) {
		if (this._stopped || !this.getPref("autoSync")) return;
		clearTimeout(this._timer);
		this._timer = setTimeout(() => {
			if (Zotero.Sync.Runner.syncInProgress) {
				this.scheduleAuto();
				return;
			}
			// Failures are shown in the status line
			this.sync().catch(() => {});
		}, delay);
	},

	// ---- Status ----

	summarize(r) {
		let parts = [`${r.uploaded} uploaded`, `${r.deleted} removed`, `${r.unchanged} unchanged`];
		if (r.renamed) parts.push(`${r.renamed} renamed`);
		if (r.processing) parts.push(`${r.processing} still being read`);
		if (r.missing) parts.push(`${r.missing} not on this computer`);
		if (r.tooLarge) parts.push(`${r.tooLarge} over 200 MB`);
		if (r.heldDeletes) parts.push(`${r.heldDeletes} removals waiting for “Sync Now”`);
		if (r.errors.length) parts.push(`${r.errors.length} failed (${r.errors[0]})`);
		return parts.join(", ");
	},

	onStatus(fn) {
		this._listeners.add(fn);
		return () => this._listeners.delete(fn);
	},

	_setStatus(text) {
		this.status = text;
		Zotero.debug("Gemini Notebook Sync: " + text);
		for (let fn of this._listeners) {
			try {
				fn(text);
			}
			catch {
				// The settings window was closed
				this._listeners.delete(fn);
			}
		}
	}
};
