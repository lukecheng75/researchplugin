/* global Zotero, IOUtils, PathUtils, GeminiClient, GeminiError, setTimeout, clearTimeout */
/* exported GeminiSync */

/**
 * One-way sync: Zotero -> Gemini File Search store.
 *
 * Each run works out which PDFs *should* be in Gemini, compares that with the
 * record of what was uploaded, then uploads or deletes the difference. Nothing
 * in Zotero is ever modified.
 */
var GeminiSync = {
	PREF: "extensions.geminiSync.",
	MAX_FILE_SIZE: 100 * 1024 * 1024,
	// More removals than this need the user's confirmation
	MAX_UNCONFIRMED_DELETES: 25,
	CONCURRENCY: 3,
	AUTO_DELAY: 30000,

	status: "Not synced yet",
	running: null,
	confirmDeletes: null, // set by the UI: async (count) => boolean
	_listeners: new Set(),

	// ---- Lifecycle ----

	async init() {
		this._statePath = PathUtils.join(Zotero.DataDirectory.dir, "gemini-sync.json");
		await this._loadState();
		this._notifierID = Zotero.Notifier.registerObserver(
			{ notify: (event, type) => this._onNotify(event, type) },
			["item", "collection", "collection-item", "trash", "file"],
			"geminiSync"
		);
		this.scheduleAuto(60000);
	},

	async shutdown() {
		this._stopped = true;
		clearTimeout(this._timer);
		if (this._notifierID) Zotero.Notifier.unregisterObserver(this._notifierID);
		this._client?.cancel();
		await this.running?.catch(() => {});
	},

	getPref(name) {
		return Zotero.Prefs.get(this.PREF + name, true);
	},

	setPref(name, value) {
		return Zotero.Prefs.set(this.PREF + name, value, true);
	},

	// ---- API key (encrypted with the operating system's key store) ----

	hasKey() {
		return !!this.getPref("apiKeyEncrypted");
	},

	async setKey(key) {
		key = key.trim();
		this.setPref("apiKeyEncrypted", key ? await Zotero.OSKeyStore.encrypt(key) : "");
	},

	async _makeClient() {
		let stored = this.getPref("apiKeyEncrypted");
		if (!stored) {
			throw new GeminiError("Add your Gemini API key in Settings → Gemini Sync first", { fatal: true });
		}
		return new GeminiClient({
			apiKey: await Zotero.OSKeyStore.decrypt(stored),
			baseURL: this.getPref("apiBase"),
			retryDelay: this.getPref("retryDelay"),
			pollInterval: this.getPref("pollInterval")
		});
	},

	/** Check the key by looking for the store. Does not create anything. */
	async testConnection() {
		let client = await this._makeClient();
		let store = await client.findStore(this.getPref("storeDisplayName"));
		return store
			? `Connected. Store found: ${store.name}`
			: "Connected. The store will be created on the first sync.";
	},

	// ---- State ----

	async _loadState() {
		let empty = { version: 1, storeName: "", docs: {}, failed: {}, stale: [], pinned: [], excluded: [], collections: [] };
		// Set only once complete, so nothing can act on half-loaded records
		if (!await IOUtils.exists(this._statePath)) {
			this.state = empty;
			return;
		}
		try {
			this.state = { ...empty, ...await IOUtils.readJSON(this._statePath) };
		}
		catch (e) {
			// Keep the damaged file for inspection. Uploaded documents are found
			// again through their zotero_id metadata.
			Zotero.logError(e);
			await IOUtils.move(this._statePath, this._statePath + ".damaged");
			this.state = empty;
		}
	},

	/** Writes are queued so parallel uploads cannot overwrite each other. */
	saveState() {
		let write = () => IOUtils.writeJSON(this._statePath, this.state, { tmpPath: this._statePath + ".tmp" });
		this._saving = (this._saving || Promise.resolve()).then(write, write);
		return this._saving;
	},

	/** Forget the store, e.g. after deleting it in Gemini. Deletes nothing remotely. */
	async disconnectStore() {
		if (this.running) throw new Error("Wait for the current sync to finish");
		Object.assign(this.state, { storeName: "", docs: {}, failed: {}, stale: [] });
		this._reconciled = false;
		await this.saveState();
		this._setStatus("Store disconnected");
	},

	// ---- Identifiers: "user/KEY" or "group123/KEY" ----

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

	async _load(libraryID) {
		let library = libraryID && Zotero.Libraries.get(libraryID);
		if (!library) return false;
		await library.waitForDataLoad("collection");
		await library.waitForDataLoad("item");
		return true;
	},

	// ---- Choosing what to sync ----

	/** PDF attachments among the given items and their children, ignoring the trash. */
	async pdfsFromItems(items) {
		let pdfs = new Map();
		for (let item of items) {
			if (!item || item.deleted || !(item.isRegularItem() || item.isAttachment())) continue;
			let candidates = item.isAttachment()
				? [item]
				: await Zotero.Items.getAsync(item.getAttachments());
			for (let a of candidates) {
				if (a.isPDFAttachment() && !a.deleted && !a.parentItem?.deleted) pdfs.set(a.id, a);
			}
		}
		return [...pdfs.values()];
	},

	async addItems(items) {
		let ids = (await this.pdfsFromItems(items)).map(i => this.idFor(i));
		this.state.pinned = [...new Set([...this.state.pinned, ...ids])];
		this.state.excluded = this.state.excluded.filter(id => !ids.includes(id));
		await this.saveState();
		return ids.length;
	},

	/** Remove from Gemini, and keep out even if a synced collection contains it. */
	async removeItems(items) {
		let ids = (await this.pdfsFromItems(items)).map(i => this.idFor(i));
		this.state.pinned = this.state.pinned.filter(id => !ids.includes(id));
		this.state.excluded = [...new Set([...this.state.excluded, ...ids])];
		await this.saveState();
		return ids.length;
	},

	isCollectionSynced(collection) {
		return this.state.collections.includes(this.idFor(collection));
	},

	async setCollectionSynced(collection, synced) {
		let id = this.idFor(collection);
		let others = this.state.collections.filter(c => c !== id);
		this.state.collections = synced ? [...others, id] : others;
		await this.saveState();
	},

	/** Map of id -> attachment for every PDF that belongs in Gemini. */
	async _collectDesired() {
		let desired = new Map();
		let add = async (items) => {
			for (let pdf of await this.pdfsFromItems(items)) desired.set(this.idFor(pdf), pdf);
		};

		if (this.getPref("wholeLibrary")) {
			let libraryID = Zotero.Libraries.userLibraryID;
			await this._load(libraryID);
			await add(await Zotero.Items.getAll(libraryID, true));
		}
		for (let id of this.state.collections) {
			let { libraryID, key } = this._parseID(id);
			if (!await this._load(libraryID)) continue;
			let collection = Zotero.Collections.getByLibraryAndKey(libraryID, key);
			if (!collection || collection.deleted) continue;
			// Includes subcollections
			let itemIDs = new Set(collection.getDescendents(false, "item").map(d => d.id));
			await add(await Zotero.Items.getAsync([...itemIDs]));
		}
		for (let id of this.state.pinned) {
			let { libraryID, key } = this._parseID(id);
			if (!await this._load(libraryID)) continue;
			let item = Zotero.Items.getByLibraryAndKey(libraryID, key);
			if (item) await add([item]);
		}
		for (let id of this.state.excluded) desired.delete(id);
		return desired;
	},

	// ---- Metadata ----

	describe(attachment) {
		let parent = attachment.parentItem;
		let source = parent || attachment;
		let clip = s => String(s).slice(0, 250);
		let title = source.getDisplayTitle() || attachment.attachmentFilename || attachment.key;
		let field = name => (parent ? parent.getField(name, false, true) : "");
		let creators = parent
			? parent.getCreators().map(c => [c.firstName, c.lastName].filter(Boolean).join(" "))
			: [];
		let year = parseInt(field("date"));
		let id = this.idFor(attachment);

		let metadata = [
			{ key: "zotero_id", stringValue: id },
			{ key: "title", stringValue: clip(title) }
		];
		if (creators.length) metadata.push({ key: "authors", stringValue: clip(creators.join("; ")) });
		if (year) metadata.push({ key: "year", numericValue: year });
		if (field("DOI")) metadata.push({ key: "doi", stringValue: clip(field("DOI")) });
		if (parent) metadata.push({ key: "item_type", stringValue: Zotero.ItemTypes.getName(parent.itemTypeID) });
		let tags = source.getTags().map(t => clip(t.tag)).sort().slice(0, 20);
		if (tags.length) metadata.push({ key: "tags", stringListValue: { values: tags } });

		let prefix = [creators.length && parent.firstCreator, year].filter(Boolean).join(" ");
		return {
			displayName: (prefix ? `${prefix} - ${title}` : title).slice(0, 500),
			customMetadata: metadata
		};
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
		if (this._stopped) throw new GeminiError("Zotero is closing", { fatal: true });
		this._setStatus("Checking…");
		let result = { uploaded: 0, deleted: 0, unchanged: 0, missing: 0, tooLarge: 0, indexing: 0, heldDeletes: 0, errors: [] };
		let client = this._client = await this._makeClient();
		let desired = await this._collectDesired();
		let hasRecords = Object.keys(this.state.docs).length || this.state.stale.length;
		if (!desired.size && !hasRecords) {
			this._setStatus("Nothing selected to sync yet");
			return result;
		}

		let store = await this._ensureStore(client);
		if (!this._reconciled) await this._reconcile(client, store, desired);

		// Old versions whose replacement is already in place
		for (let name of [...this.state.stale]) {
			await this._attempt(result, name, async () => {
				await client.deleteDocument(name);
				this.state.stale = this.state.stale.filter(n => n !== name);
				await this.saveState();
			});
		}

		let queue = [];
		for (let [id, item] of desired) {
			await this._attempt(result, item.getDisplayTitle(), async () => {
				let job = await this._plan(id, item, manual, result);
				if (job) queue.push(job);
			});
		}

		let total = queue.length;
		let finished = 0;
		let fatal = null;
		let worker = async () => {
			while (queue.length && !fatal) {
				let job = queue.shift();
				this._setStatus(`Uploading ${finished + 1} of ${total}: ${job.info.displayName}`);
				try {
					await this._attempt(result, job.info.displayName, () => this._upload(client, store, job, result));
				}
				catch (e) {
					fatal ||= e;
				}
				finished++;
			}
		};
		await Promise.all(Array.from({ length: this.CONCURRENCY }, worker));
		if (fatal) throw fatal;

		await this._deleteRemoved(client, desired, manual, result);
		this._setStatus(this.summarize(result));
		return result;
	},

	/** Record per-file failures and carry on; let fatal ones stop the run. */
	async _attempt(result, label, fn) {
		if (this._stopped) throw new GeminiError("Zotero is closing", { fatal: true });
		try {
			await fn();
		}
		catch (e) {
			if (e.fatal) throw e;
			Zotero.logError(e);
			result.errors.push(`${label}: ${e.message}`);
		}
	},

	async _ensureStore(client) {
		if (this.state.storeName) {
			if (this._reconciled) return this.state.storeName;
			try {
				await client.getStore(this.state.storeName);
				return this.state.storeName;
			}
			catch (e) {
				if (e.status !== 404 && e.status !== 403) throw e;
				throw new GeminiError(
					"The Gemini store is missing or belongs to another API key. "
					+ "Use “Disconnect store” in Settings → Gemini Sync to start again.",
					{ status: e.status, fatal: true }
				);
			}
		}
		let displayName = this.getPref("storeDisplayName") || "Zotero Library";
		let store = await client.findStore(displayName) || await client.createStore(displayName);
		this.state.storeName = store.name;
		await this.saveState();
		return store.name;
	},

	/**
	 * Once per session, compare our records with the store. Finds documents that
	 * were removed in Gemini, and adopts matching ones uploaded by an interrupted
	 * run or by another computer, so they are not uploaded (and billed) twice.
	 * Documents this plugin did not upload are left alone.
	 */
	async _reconcile(client, store, desired) {
		this._setStatus("Comparing with Gemini…");
		let remote = await client.listDocuments(store);
		let names = new Set(remote.map(d => d.name));
		for (let [id, record] of Object.entries(this.state.docs)) {
			if (record.doc && !names.has(record.doc)) {
				delete record.doc;
				if (!record.operation) delete this.state.docs[id];
			}
		}
		let meta = (doc, key) => doc.customMetadata?.find(m => m.key === key)?.stringValue;
		let seen = new Set();
		// Newest first, so the latest version of each PDF is the one kept
		remote.sort((a, b) => String(b.createTime).localeCompare(String(a.createTime)));
		for (let doc of remote) {
			let id = meta(doc, "zotero_id");
			// Leave alone anything we did not upload, or whose upload is in progress
			if (!id || !desired.has(id) || this.state.docs[id]?.operation) continue;
			if (seen.has(id) || doc.state === "STATE_FAILED") {
				// An older or unusable copy of the same PDF
				if (!this.state.stale.includes(doc.name)) this.state.stale.push(doc.name);
				if (this.state.docs[id]?.doc === doc.name) delete this.state.docs[id];
				continue;
			}
			seen.add(id);
			if (this.state.docs[id]?.doc !== doc.name) {
				this.state.docs[id] = { doc: doc.name, md5: meta(doc, "md5"), metadata: meta(doc, "metadata_hash") };
			}
		}
		await this.saveState();
		this._reconciled = true;
	},

	/** Decide whether a PDF needs uploading. Returns a job, or null. */
	async _plan(id, item, manual, result) {
		let path = await item.getFilePathAsync();
		if (!path) {
			// Not downloaded to this computer. An existing Gemini copy is kept.
			result.missing++;
			return null;
		}
		let { size, lastModified: mtime } = await IOUtils.stat(path);
		if (size > this.MAX_FILE_SIZE) {
			result.tooLarge++;
			return null;
		}
		let record = this.state.docs[id];
		let failure = this.state.failed[id];
		if (!manual && failure?.size === size && failure.mtime === mtime) {
			// Gemini already refused this exact file; only "Sync Now" tries again
			throw new GeminiError(failure.message);
		}
		// Hash only when the file's size or date changed
		let md5 = record?.md5 && record.size === size && record.mtime === mtime
			? record.md5
			: await Zotero.Utilities.Internal.md5Async(path);
		let info = this.describe(item);
		let metadata = Zotero.Utilities.Internal.md5(JSON.stringify(info));

		if (record?.md5 === md5) {
			Object.assign(record, { size, mtime });
			let metadataChanged = this.getPref("updateMetadata") && record.metadata !== metadata;
			if (record.doc && !metadataChanged) {
				result.unchanged++;
				return null;
			}
			if (record.operation) return { id, size, mtime, info, resume: true };
		}
		info.customMetadata.push(
			{ key: "md5", stringValue: md5 },
			{ key: "metadata_hash", stringValue: metadata }
		);
		return { id, path, size, mtime, md5, metadata, info };
	},

	async _upload(client, store, job, result) {
		let record = this.state.docs[job.id];
		let operation;
		if (job.resume) {
			operation = { name: record.operation };
		}
		else {
			try {
				operation = await client.startUpload(store, job.path, job.size, job.info);
			}
			catch (e) {
				if (e.status === 404) {
					e.fatal = true;
					e.message = "The Gemini store no longer exists. Use “Disconnect store” in Settings → Gemini Sync.";
				}
				// The document may exist even though the reply was lost, so look
				// for it before trying this file again
				this._reconciled = false;
				if (e.status === 400) await this._recordFailure(job, e);
				throw e;
			}
			// Saved before waiting, so a restart resumes instead of uploading again
			let { size, mtime, md5, metadata } = job;
			record = this.state.docs[job.id] = {
				size, mtime, md5, metadata,
				operation: operation.name,
				replaces: record?.doc || record?.replaces
			};
			await this.saveState();
		}

		let done;
		try {
			done = await client.waitForOperation(operation);
		}
		catch (e) {
			if (!e.fatal && (e.status === 0 || e.status === 404)) {
				// Indexing failed or the operation expired: upload again next time,
				// keeping the previous version if there was one
				if (record.replaces) this.state.docs[job.id] = { doc: record.replaces };
				else delete this.state.docs[job.id];
				this._reconciled = false;
				await this._recordFailure(job, e);
			}
			throw e;
		}
		if (!done) {
			result.indexing++;
			return;
		}

		let doc = done.response?.documentName;
		if (!doc) {
			let match = (await client.listDocuments(store)).find(d =>
				d.name !== record.replaces
				&& d.customMetadata?.some(m => m.key === "zotero_id" && m.stringValue === job.id)
				&& d.customMetadata?.some(m => m.key === "md5" && m.stringValue === record.md5));
			if (!match) throw new GeminiError("Gemini did not report the uploaded document");
			doc = match.name;
		}
		// Only now is it safe to drop the old version
		if (record.replaces) this.state.stale.push(record.replaces);
		delete record.operation;
		delete record.replaces;
		record.doc = doc;
		delete this.state.failed[job.id];
		await this.saveState();
		result.uploaded++;

		for (let name of this.state.stale.slice()) {
			if (name === doc) continue;
			await client.deleteDocument(name);
			this.state.stale = this.state.stale.filter(n => n !== name);
			await this.saveState();
		}
	},

	_recordFailure({ id, size, mtime }, e) {
		this.state.failed[id] = { size, mtime, message: e.message };
		return this.saveState();
	},

	/** Delete Gemini copies of PDFs that are no longer wanted. */
	async _deleteRemoved(client, desired, manual, result) {
		let excluded = new Set(this.state.excluded);
		let mirror = this.getPref("removeDeleted");
		let ids = Object.keys(this.state.docs)
			.filter(id => !desired.has(id) && (mirror || excluded.has(id)))
			// A library that is not available here says nothing about its PDFs
			.filter(id => this._parseID(id).libraryID);
		if (ids.length > this.MAX_UNCONFIRMED_DELETES
				&& !(manual && await this.confirmDeletes?.(ids.length))) {
			result.heldDeletes = ids.length;
			return;
		}
		for (let id of ids) {
			await this._attempt(result, id, async () => {
				let record = this.state.docs[id];
				if (record.operation) {
					// Still being indexed; its document name is not known yet
					let done = await client.waitForOperation({ name: record.operation }, 60000);
					if (!done) return;
					record.doc = done.response?.documentName;
					delete record.operation;
				}
				for (let name of [record.doc, record.replaces]) {
					if (name) await client.deleteDocument(name);
				}
				delete this.state.docs[id];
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
		if (this._stopped || !this.getPref("autoSync") || !this.hasKey()) return;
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
		if (r.indexing) parts.push(`${r.indexing} still being indexed`);
		if (r.missing) parts.push(`${r.missing} not on this computer`);
		if (r.tooLarge) parts.push(`${r.tooLarge} over 100 MB`);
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
		Zotero.debug("Gemini Sync: " + text);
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
