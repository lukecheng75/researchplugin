/* Runs inside a throwaway Zotero started by test/run.mjs */
/* global Zotero, Services, IOUtils, PathUtils, ChromeUtils, setTimeout */
var ID = "gemini-sync@zotero-plugin.local";
function install() {} function uninstall() {} function shutdown() {}

async function startup() {
	// Not awaited: Zotero waits for startup() before finishing its own launch
	run().catch(e => ({ fatal: String(e) + "\n" + e.stack })).then(async (out) => {
		await IOUtils.writeJSON(Services.env.get("GS_OUT"), out);
		Services.startup.quit(Services.startup.eForceQuit);
	});
}

async function run() {
	await Zotero.uiReadyPromise;
	let dir = Services.env.get("GS_DIR");
	let results = [];
	// Written after every test, so a hang still shows how far it got
	let save = () => IOUtils.writeJSON(Services.env.get("GS_OUT"), { results, fatal: "did not finish" });
	let wait = ms => new Promise(r => setTimeout(r, ms));
	let until = async (fn, what) => {
		for (let i = 0; i < 100; i++) { if (await fn()) return; await wait(100); }
		throw new Error("timed out: " + what);
	};
	// The fake nlm tool keeps its "account" in this file
	let accountPath = Services.env.get("FAKE_NLM_STATE");
	let account = () => IOUtils.readJSON(accountPath);
	let editAccount = async (fn) => { let db = await account(); fn(db); await IOUtils.writeJSON(accountPath, db); };
	let inject = x => editAccount(db => db.inject.push({ times: 1, ...x }));
	let sources = async nb => (await account()).notebooks.find(n => n.id === nb).sources;
	let eq = (a, b, msg = "") => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${msg} expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`); };
	let test = async (name, fn) => {
		try { await fn(); results.push({ name, ok: true }); }
		catch (e) { results.push({ name, ok: false, error: String(e) + "\n" + e.stack }); }
		await save();
	};
	let pdf = async (name, text) => { let p = PathUtils.join(dir, name + ".pdf"); await IOUtils.writeUTF8(p, "%PDF-1.4\n" + text); return p; };

	let { AddonManager } = ChromeUtils.importESModule("resource://gre/modules/AddonManager.sys.mjs");
	let NS;
	await test("the packaged .xpi installs and starts", async () => {
		// Set first, so the plugin never looks for the real tool
		Zotero.Prefs.set("extensions.geminiNotebookSync.nlmPath", Services.env.get("GS_NLM"), true);
		let install = await AddonManager.getInstallForFile(Zotero.File.pathToFile(Services.env.get("GS_XPI")));
		if (install.error) throw new Error("install error " + install.error);
		await install.install();
		await until(() => Zotero.GeminiNotebookSync?.state?.notebooks.length, "plugin start and notebook list");
		NS = Zotero.GeminiNotebookSync;
	});
	if (!NS) return { results };
	NS.PROCESSING_POLL = 50;
	NS.setPref("autoSync", false);

	let lib = Zotero.Libraries.userLibraryID;
	let col = new Zotero.Collection({ libraryID: lib, name: "Papers" }); await col.saveTx();
	let sub = new Zotero.Collection({ libraryID: lib, name: "Sub", parentID: col.id }); await sub.saveTx();
	let make = async (title, collection) => {
		let item = new Zotero.Item("journalArticle"); item.libraryID = lib;
		item.setField("title", title); item.setField("date", "2021-03-04");
		item.setCreators([{ firstName: "Ada", lastName: "Lóvelace 李", creatorType: "author" }]);
		if (collection) item.setCollections([collection.id]);
		await item.saveTx();
		let att = await Zotero.Attachments.importFromFile({ file: await pdf("f" + item.id, "body of " + title), parentItemID: item.id });
		return { item, att };
	};
	let a = await make("Alpha: a/b?", col), b = await make("Beta", sub), c = await make("Gamma", null);
	let bytes = async att => Zotero.Utilities.Internal.md5Async(await att.getFilePathAsync());
	let sync = o => NS.sync(o);
	let key = (nb, x) => nb + "|user/" + x.att.key;

	await test("being signed out gives a clear message", async () => {
		await NS.setCollectionIn(col, "A", true);
		await editAccount((db) => { db.signedOut = true; });
		let msg; try { await sync(); } catch (e) { msg = e.message; }
		await editAccount((db) => { db.signedOut = false; });
		if (!/nlm login/.test(msg)) throw new Error(msg);
	});
	await test("a collection goes to the chosen notebook only, with subcollections", async () => {
		let r = await sync(); eq([r.uploaded, r.errors, r.processing], [2, [], 0]);
		let s = await sources("A");
		eq(s.map(x => x.title).sort(), [`Lóvelace 李 2021 - Alpha_ a_b_ [${a.att.key}].pdf`, `Lóvelace 李 2021 - Beta [${b.att.key}].pdf`]);
		eq(s.find(x => x.title.includes("Alpha")).md5, await bytes(a.att));
		eq((await sources("B")).map(x => x.id), ["mine"]);
	});
	await test("a second run changes nothing", async () => {
		let r = await sync(); eq([r.uploaded, r.deleted, r.unchanged], [0, 0, 2]);
	});
	await test("the same collection can also go to a second notebook, then leave it", async () => {
		await NS.setCollectionIn(col, "B", true); eq((await sync()).uploaded, 2); eq((await sources("B")).length, 3);
		await NS.setCollectionIn(col, "B", false); eq((await sync()).deleted, 2);
		eq((await sources("B")).map(x => x.id), ["mine"]); eq((await sources("A")).length, 2);
	});
	await test("single items can go to a chosen notebook and be removed", async () => {
		await NS.setItemsIn([c.item], "B", true); eq((await sync()).uploaded, 1);
		eq([NS.areItemsIn([c.item], "B"), NS.areItemsIn([c.item], "A")], [true, false]);
		await NS.setItemsIn([c.item], "B", false); eq((await sync()).deleted, 1);
	});
	await test("removing an item overrides its synced collection", async () => {
		await NS.setItemsIn([b.item], "A", false); eq((await sync()).deleted, 1);
		await NS.setItemsIn([b.item], "A", true); eq((await sync()).uploaded, 1);
	});
	await test("a changed PDF replaces the old copy", async () => {
		await IOUtils.writeUTF8(await a.att.getFilePathAsync(), "%PDF-1.4\nnew longer contents");
		eq((await sync()).uploaded, 1);
		eq((await sources("A")).filter(s => s.title.includes("Alpha")).map(s => s.md5), [await bytes(a.att)]);
	});
	await test("a title edit renames without uploading", async () => {
		a.item.setField("title", "--Alpha Two"); await a.item.saveTx();
		let r = await sync(); eq([r.uploaded, r.renamed], [0, 1]);
		eq((await sources("A")).filter(s => s.title.includes("--Alpha Two [")).length, 1);
	});
	await test("a failed upload leaves no incomplete copy and is retried", async () => {
		await NS.setItemsIn([c.item], "A", true);
		await inject({ command: "source add", error: "connection lost", after: true });
		eq((await sync()).errors.length, 1); eq((await sources("A")).length, 2);
		eq((await sync()).uploaded, 1); eq((await sources("A")).length, 3);
	});
	await test("an upload cut off by quitting is cleaned up next time", async () => {
		await editAccount(db => db.notebooks.find(n => n.id === "A").sources.push({ id: "partial", title: `x [${c.att.key}].pdf`, status: 5 }));
		NS.state.uploading = key("A", c); await sync();
		eq((await sources("A")).filter(s => s.id === "partial").length, 0); eq((await sources("A")).length, 3);
	});
	await test("an unreadable new version is reported once and the old one kept", async () => {
		let old = NS.state.docs[key("A", c)].source;
		await IOUtils.writeUTF8(await c.att.getFilePathAsync(), "%PDF-1.4\nbroken version here");
		await inject({ command: "source add", unreadable: true });
		let r = await sync(); if (!/could not read/.test(r.errors[0])) throw new Error(JSON.stringify(r));
		eq((await sources("A")).filter(s => s.title.includes("Gamma")).map(s => s.id), [old]);
		await editAccount((db) => { db.log = []; });
		eq((await sync()).errors.length, 1);
		eq((await account()).log.filter(l => l.startsWith("source add")).length, 0);
		eq((await sync({ manual: true })).uploaded, 1); eq((await sources("A")).length, 3);
	});
	await test("a full notebook stops the run instead of trying every file", async () => {
		let extra = []; for (let i = 0; i < 5; i++) extra.push((await make("Extra " + i)).item);
		await NS.setItemsIn(extra, "B", true);
		await inject({ command: "source add", error: "source limit", times: 99 });
		await editAccount((db) => { db.log = []; });
		let msg; try { await sync(); } catch (e) { msg = e.message; }
		if (!/may be full/.test(msg)) throw new Error(msg);
		eq((await account()).log.filter(l => l.startsWith("source add")).length, 3);
		await editAccount((db) => { db.inject = []; });
		await NS.setItemsIn(extra, "B", false);
		for (let i of extra) { i.deleted = true; await i.saveTx(); }
		await sync();
	});
	await test("lost records are rebuilt without uploading again", async () => {
		NS.state.docs = {}; let r = await sync(); eq([r.uploaded, r.unchanged], [0, 3]);
	});
	await test("records survive a plugin restart", async () => {
		let addon = await AddonManager.getAddonByID("gemini-sync@zotero-plugin.local");
		await addon.disable(); if (Zotero.GeminiNotebookSync) throw new Error("still loaded");
		await addon.enable(); await until(() => Zotero.GeminiNotebookSync?.state, "restart"); NS = Zotero.GeminiNotebookSync;
		NS.PROCESSING_POLL = 50; eq((await sync()).unchanged, 3);
	});
	await test("a PDF missing on disk keeps its notebook copy", async () => {
		let p = await b.att.getFilePathAsync(); await IOUtils.move(p, p + ".away");
		let r = await sync(); eq([r.missing, r.deleted], [1, 0]); await IOUtils.move(p + ".away", p);
	});
	await test("trashing an item removes it; restoring brings it back", async () => {
		a.item.deleted = true; await a.item.saveTx(); eq((await sync()).deleted, 1);
		a.item.deleted = false; await a.item.saveTx(); eq((await sync()).uploaded, 1);
	});
	await test("files over the size limit are skipped", async () => {
		let max = NS.MAX_FILE_SIZE; NS.MAX_FILE_SIZE = 5; eq((await sync()).tooLarge, 3); NS.MAX_FILE_SIZE = max;
	});
	await test("large removals wait for confirmation", async () => {
		let ask = NS.confirmDeletes, max = NS.MAX_UNCONFIRMED_DELETES; NS.MAX_UNCONFIRMED_DELETES = 1;
		await NS.setCollectionIn(col, "A", false); NS.state.pinned = [];
		let r = await sync(); eq([r.deleted, r.heldDeletes], [0, 3]);
		NS.confirmDeletes = async () => false; eq((await sync({ manual: true })).deleted, 0);
		NS.confirmDeletes = async () => true; eq((await sync({ manual: true })).deleted, 3);
		NS.MAX_UNCONFIRMED_DELETES = max; NS.confirmDeletes = ask;
	});
	await test("a new notebook can be created and used; deleting it is reported", async () => {
		let nb = await NS.createNotebook("--Fresh 新"); eq(NS.notebookTitle(nb.id), "--Fresh 新");
		await NS.setCollectionIn(col, nb.id, true); eq((await sync()).uploaded, 2);
		await editAccount((db) => { db.notebooks = db.notebooks.filter(n => n.id !== nb.id); });
		if (!/no longer exists/.test((await sync()).errors[0])) throw new Error("not reported");
		eq(NS.notebookChoices([nb.id]).length, 3);
		await NS.setCollectionIn(col, nb.id, false); eq((await sync()).errors, []); eq(NS.state.docs, {});
	});
	await test("the whole library can go to one notebook", async () => {
		NS.setPref("wholeLibraryNotebook", "A"); NS.setPref("wholeLibrary", true);
		eq((await sync()).uploaded, 3); eq((await sources("A")).length, 3);
	});
	await test("a library change starts a sync by itself", async () => {
		NS.setPref("autoSync", true); NS.AUTO_DELAY = 200; await make("Delta", null);
		await until(async () => (await sources("A")).some(s => s.title.includes("Delta")), "automatic sync");
		NS.setPref("autoSync", false); await NS.running;
	});
	await test("only a paper's original PDF is sent", async () => {
		let p = await make("Paper", null);
		let attach = async (name, tag, type) => {
			let path = PathUtils.join(dir, name); await IOUtils.writeUTF8(path, "%PDF-1.4\n" + name);
			let att = await Zotero.Attachments.importFromFile({ file: path, parentItemID: p.item.id, contentType: type });
			if (tag) { att.addTag(tag); await att.saveTx(); }
			return att;
		};
		let tagged = await attach("Paper 1.pdf", "BabelDOC_translated");
		let chosen = await attach("Paper 2.pdf"); // untagged extra copy
		await attach("notes.md", null, "text/markdown");
		// Even when a translation is older than the original
		for (let n of ["Paper_zh.pdf", "Paper_zh-CN_dual.pdf", "Paper (English and zh-TW dual).pdf"]) {
			let t = await attach(n); eq(NS._hasTranslationName(t), true, n);
			t.dateAdded = "2001-01-01 00:00:00"; await t.saveTx();
		}
		for (let n of ["Zhang 2024 - Zhuangzi.pdf", "Smith - Dual process theory.pdf", "Li-Zhao.pdf"]) {
			let t = await attach(n); eq(NS._hasTranslationName(t), false, n);
		}
		eq(NS.pdfsFromItems([p.item]).map(x => x.key), [p.att.key]);
		await NS.setItemsIn([p.item], "B", true); await sync();
		let mine = async nb => (await sources(nb)).filter(s => s.title.includes("- Paper [")).length;
		eq([await mine("A"), await mine("B")], [1, 1]);
		// A paper's only PDF is sent despite its name, but not if tagged as a translation
		let only = await make("Only", null); only.att.setField("title", "Only_zh.pdf"); await only.att.saveTx();
		eq(NS.pdfsFromItems([only.item]).length, 1);
		only.att.addTag("BabelDOC_translated"); await only.att.saveTx(); eq(NS.pdfsFromItems([only.item]).length, 0);
		// Choosing a PDF directly is respected
		await NS.setItemsIn([chosen], "B", true); await sync(); eq(await mine("B"), 2);
		// Choices saved by 0.2 included translations; the update removes them
		NS.state.pinned.push("B|user/" + tagged.key); await sync(); eq(await mine("B"), 3);
		NS.state.version = 1; await sync(); eq([await mine("B"), NS.state.version], [1, 2]);
		await NS.setItemsIn([chosen], "B", true); await sync(); eq(await mine("B"), 2);
		await NS.setItemsIn([p.item], "B", false); await sync(); eq(await mine("B"), 0);
		NS.setPref("originalsOnly", false); eq(NS.pdfsFromItems([p.item]).length, 9); NS.setPref("originalsOnly", true);
	});
	await test("the notebook menus list notebooks and tick the chosen ones", async () => {
		await NS.setCollectionIn(col, "B", true);
		let doc = Zotero.getMainWindow().document, PopupEvent = doc.defaultView.Event;
		let open = (target, ctx) => {
			let popup = doc.createXULElement("menupopup"); doc.documentElement.append(popup);
			Zotero.MenuManager.updateMenuPopup(popup, target, { getContext: () => ctx });
			popup.dispatchEvent(new PopupEvent("popupshowing"));
			let menus = [...popup.querySelectorAll("menu")].filter(m => !m.hidden);
			return { popup, menus };
		};
		let entries = (menu) => {
			let p = menu.querySelector("menupopup"); p.dispatchEvent(new PopupEvent("popupshowing"));
			return [...p.querySelectorAll("menuitem")].map(m => (m.getAttribute("checked") ? "✓" : "") + m.getAttribute("label"));
		};
		let m = open("main/library/collection", { collectionTreeRows: [{ isCollection: () => true, ref: col }] });
		eq(m.menus.map(x => x.getAttribute("label")), ["Keep Collection Synced to Gemini Notebook"]);
		eq(entries(m.menus[0]), ["Thesis", "✓Reading list", "New Notebook…", "Refresh Notebook List"]);
		// Clicking a notebook really syncs to it
		m.popup.querySelector("menupopup menuitem").doCommand();
		await until(() => NS.collectionNotebooks(col).length === 2, "click"); await NS.running; m.popup.remove();
		m = open("main/library/item", { items: [c.item] });
		eq(entries(m.menus[0]), ["✓Thesis", "Reading list", "New Notebook…", "Refresh Notebook List"]); m.popup.remove();
		// A deleted notebook can still be unticked
		await NS.setItemsIn([c.item], "gone", true);
		m = open("main/library/item", { items: [c.item] });
		eq(entries(m.menus[0]).slice(0, 3), ["✓Thesis", "Reading list", "✓Unavailable notebook"]); m.popup.remove();
		await NS.setItemsIn([c.item], "gone", false);
		m = open("main/library/item", { items: [] }); eq(m.menus.length, 0); m.popup.remove();
	});
	await test("the settings pane shows the connection, selection and notebook choice", async () => {
		let win = Zotero.Utilities.Internal.openPreferences("gemini-notebook-sync-prefpane");
		let $ = id => win.document.getElementById("gns-" + id);
		await until(() => $("connection")?.textContent === "Connected. 2 notebooks found.", "settings pane");
		await until(() => $("selection").textContent.includes("Papers → Reading list, Thesis"), "selection list");
		eq([$("notebook").value, $("notebook").label], ["A", "Thesis"]);
		$("notebook").value = "B"; $("notebook").dispatchEvent(new win.Event("command")); eq(NS.getPref("wholeLibraryNotebook"), "B");
		$("notebook").value = "A"; $("notebook").dispatchEvent(new win.Event("command"));
		let shot = await win.browsingContext.currentWindowGlobal.drawSnapshot(null, 1.5, "white");
		let canvas = win.document.createElementNS("http://www.w3.org/1999/xhtml", "canvas");
		canvas.width = shot.width; canvas.height = shot.height; canvas.getContext("2d").drawImage(shot, 0, 0);
		await IOUtils.write(Services.env.get("GS_OUT") + ".png", Uint8Array.from(atob(canvas.toDataURL().split(",")[1]), ch => ch.charCodeAt(0)));
		win.close();
	});
	await test("sources the plugin did not add are untouched", async () => {
		eq((await sources("B")).filter(s => s.id === "mine").length, 1);
	});
	if (Services.env.get("GS_REAL")) await test("REAL nlm: found by itself and lists notebooks (read-only)", async () => {
		NS.setPref("nlmPath", ""); let list = await NS.refreshNotebooks();
		if (!list.length || !list.every(n => n.id && n.title)) throw new Error("no notebooks");
		results.push({ name: `(real account has ${list.length} notebooks)`, ok: true });
	});
	return { results };
}
