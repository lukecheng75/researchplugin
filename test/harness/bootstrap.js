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
	let base = Services.env.get("GS_BASE"), dir = Services.env.get("GS_DIR");
	let results = [];
	// Written after every test, so a hang still shows how far it got
	let save = () => IOUtils.writeJSON(Services.env.get("GS_OUT"), { results, fatal: "did not finish" });
	let wait = ms => new Promise(r => setTimeout(r, ms));
	let until = async (fn, what) => {
		for (let i = 0; i < 100; i++) { if (await fn()) return; await wait(100); }
		throw new Error("timed out: " + what);
	};
	let http = async (path, body) => JSON.parse((await Zotero.HTTP.request(body ? "POST" : "GET", base + path,
		{ body: body && JSON.stringify(body), headers: { "Content-Type": "application/json" } })).responseText);
	let remote = async () => Object.values((await http("/_state")).docs);
	let eq = (a, b, msg = "") => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${msg} expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`); };
	let test = async (name, fn) => {
		try { await fn(); results.push({ name, ok: true }); }
		catch (e) { results.push({ name, ok: false, error: String(e) + "\n" + e.stack }); }
		await save();
	};
	let pdf = async (name, text) => { let p = PathUtils.join(dir, name + ".pdf"); await IOUtils.writeUTF8(p, "%PDF-1.4\n" + text); return p; };

	// Keep tests away from the real Keychain
	Zotero.OSKeyStore.encrypt = async s => "oskv1:" + btoa(s);
	Zotero.OSKeyStore.decrypt = async s => atob(s.slice(6));

	let { AddonManager } = ChromeUtils.importESModule("resource://gre/modules/AddonManager.sys.mjs");
	let GS;
	await test("the packaged .xpi installs and starts", async () => {
		let install = await AddonManager.getInstallForFile(Zotero.File.pathToFile(Services.env.get("GS_XPI")));
		if (install.error) throw new Error("install error " + install.error);
		await install.install();
		await until(() => Zotero.GeminiSync?.state && Zotero.PreferencePanes.pluginPanes.some(p => p.id === "gemini-sync-prefpane"), "plugin start");
		GS = Zotero.GeminiSync;
	});
	if (!GS) return { results };
	GS.setPref("apiBase", base); GS.setPref("retryDelay", 20); GS.setPref("pollInterval", 20); GS.setPref("autoSync", false);

	let lib = Zotero.Libraries.userLibraryID;
	let col = new Zotero.Collection({ libraryID: lib, name: "Papers" }); await col.saveTx();
	let sub = new Zotero.Collection({ libraryID: lib, name: "Sub", parentID: col.id }); await sub.saveTx();
	let make = async (title, collection) => {
		let item = new Zotero.Item("journalArticle"); item.libraryID = lib;
		item.setField("title", title); item.setField("date", "2021-03-04"); item.setField("DOI", "10.1/x");
		item.setCreators([{ firstName: "Ada", lastName: "Lóvelace 李", creatorType: "author" }]);
		item.addTag("math"); if (collection) item.setCollections([collection.id]);
		await item.saveTx();
		let att = await Zotero.Attachments.importFromFile({ file: await pdf(title, "body of " + title), parentItemID: item.id });
		return { item, att };
	};
	let a = await make("Alpha", col), b = await make("Beta", sub), c = await make("Gamma", null);
	let bytes = async att => Zotero.Utilities.Internal.md5Async(await att.getFilePathAsync());

	await test("missing API key gives a clear message", async () => {
		let msg; try { await GS.sync(); } catch (e) { msg = e.message; }
		if (!/API key/.test(msg)) throw new Error(msg);
	});
	await test("wrong API key stops the run", async () => {
		await GS.setKey("wrong"); let msg; try { await GS.testConnection(); } catch (e) { msg = e.message; }
		if (!/rejected the API key/.test(msg)) throw new Error(msg);
		await GS.setKey(" test-key ");
	});
	await test("nothing selected uploads nothing and creates no store", async () => {
		await GS.sync(); eq(Object.keys((await http("/_state")).stores).length, 0);
	});
	await test("a collection uploads with its subcollections, intact and with metadata", async () => {
		await GS.setCollectionSynced(col, true);
		let r = await GS.sync(); eq([r.uploaded, r.errors], [2, []]);
		let docs = await remote(); eq(docs.length, 2);
		let d = docs.find(x => x.displayName.includes("Alpha"));
		eq(d._md5, await bytes(a.att));
		eq(d.displayName, "Lóvelace 李 2021 - Alpha");
		let m = Object.fromEntries(d.customMetadata.map(x => [x.key, x.stringValue ?? x.numericValue ?? x.stringListValue.values]));
		eq([m.title, m.authors, m.year, m.doi, m.tags, m.zotero_id], ["Alpha", "Ada Lóvelace 李", 2021, "10.1/x", ["math"], "user/" + a.att.key]);
	});
	await test("a second run changes nothing", async () => {
		let r = await GS.sync(); eq([r.uploaded, r.deleted, r.unchanged], [0, 0, 2]);
	});
	await test("a single item can be added and removed", async () => {
		await GS.addItems([c.item]); eq((await GS.sync()).uploaded, 1);
		await GS.removeItems([c.item]); eq((await GS.sync()).deleted, 1); eq((await remote()).length, 2);
	});
	await test("removing an item overrides its synced collection", async () => {
		await GS.removeItems([b.item]); eq((await GS.sync()).deleted, 1);
		await GS.addItems([b.item]); eq((await GS.sync()).uploaded, 1);
	});
	await test("a changed PDF replaces the old copy", async () => {
		await IOUtils.writeUTF8(await a.att.getFilePathAsync(), "%PDF-1.4\nnew longer contents");
		eq((await GS.sync()).uploaded, 1);
		let docs = (await remote()).filter(d => d.displayName.includes("Alpha"));
		eq(docs.map(d => d._md5), [await bytes(a.att)]);
	});
	await test("title edits upload again only when that option is on", async () => {
		a.item.setField("title", "Alpha Two"); await a.item.saveTx();
		eq((await GS.sync()).uploaded, 0);
		GS.setPref("updateMetadata", true); eq((await GS.sync()).uploaded, 1);
		GS.setPref("updateMetadata", false); eq((await remote()).length, 2);
	});
	await test("temporary server errors and rate limits are retried", async () => {
		await http("/_inject", { match: ":uploadToFileSearchStore", status: 503, times: 1 });
		await http("/_inject", { match: "/session/", status: 429, times: 1 });
		await GS.addItems([c.item]); let r = await GS.sync(); eq([r.uploaded, r.errors], [1, []]);
	});
	await test("a lost upload reply does not leave a duplicate", async () => {
		await IOUtils.writeUTF8(await c.att.getFilePathAsync(), "%PDF-1.4\ngamma v2 is here");
		await http("/_inject", { match: "/session/", dropReply: true, times: 100 });
		eq((await GS.sync()).errors.length, 1);
		await http("/_clearInject", {});
		eq((await GS.sync()).uploaded, 0);
		eq((await remote()).filter(d => d.displayName.includes("Gamma")).map(d => d._md5), [await bytes(c.att)]);
	});
	await test("a PDF Gemini cannot index is reported, not retried automatically", async () => {
		await IOUtils.writeUTF8(await c.att.getFilePathAsync(), "%PDF-1.4\ngamma v3 is broken here");
		await http("/_inject", { match: "/session/", indexError: "corrupt PDF", times: 1 });
		eq((await GS.sync()).errors.length, 1);
		await http("/_clearLog", {});
		let r = await GS.sync(); if (!/corrupt PDF/.test(r.errors[0])) throw new Error(r.errors);
		eq((await http("/_state")).log.filter(l => l.includes("uploadTo")).length, 0);
		eq((await GS.sync({ manual: true })).uploaded, 1);
		await GS.sync(); eq((await remote()).length, 3);
	});
	await test("lost local records are rebuilt without uploading again", async () => {
		await GS.disconnectStore(); let r = await GS.sync(); eq([r.uploaded, r.unchanged], [0, 3]);
	});
	await test("records survive a plugin restart", async () => {
		let addon = await AddonManager.getAddonByID(ID);
		await addon.disable(); if (Zotero.GeminiSync) throw new Error("still loaded");
		await addon.enable(); await until(() => Zotero.GeminiSync?.state, "restart"); GS = Zotero.GeminiSync;
		eq((await GS.sync()).unchanged, 3);
	});
	await test("a copy deleted in Gemini is uploaded again next session", async () => {
		await http("/_deleteDoc", { name: GS.state.docs["user/" + b.att.key].doc });
		GS._reconciled = false; eq((await GS.sync()).uploaded, 1);
	});
	await test("documents this plugin did not upload are never deleted", async () => {
		let store = GS.state.storeName;
		await Zotero.HTTP.request("POST", `${base}/upload/v1beta/${store}:uploadToFileSearchStore`, { headers: { "x-goog-api-key": "test-key", "Content-Type": "application/json", "X-Goog-Upload-Command": "start", "X-Goog-Upload-Protocol": "resumable", "X-Goog-Upload-Header-Content-Length": "3" }, body: JSON.stringify({ displayName: "Mine", customMetadata: [] }) })
			.then(x => Zotero.HTTP.request("POST", x.getResponseHeader("X-Goog-Upload-URL"), { headers: { "X-Goog-Upload-Command": "upload, finalize", "X-Goog-Upload-Offset": "0" }, body: "abc" }));
		GS._reconciled = false; await GS.sync();
		eq((await remote()).filter(d => d.displayName === "Mine").length, 1);
	});
	await test("a PDF missing on disk keeps its Gemini copy", async () => {
		let p = await b.att.getFilePathAsync(); await IOUtils.move(p, p + ".away");
		let r = await GS.sync(); eq([r.missing, r.deleted], [1, 0]); await IOUtils.move(p + ".away", p);
	});
	await test("trashing an item removes it; restoring brings it back", async () => {
		a.item.deleted = true; await a.item.saveTx(); eq((await GS.sync()).deleted, 1);
		a.item.deleted = false; await a.item.saveTx(); eq((await GS.sync()).uploaded, 1);
	});
	await test("large removals wait for confirmation", async () => {
		let max = GS.MAX_UNCONFIRMED_DELETES, ask = GS.confirmDeletes; GS.MAX_UNCONFIRMED_DELETES = 1;
		await GS.setCollectionSynced(col, false); GS.state.pinned = [];
		let r = await GS.sync(); eq([r.deleted, r.heldDeletes], [0, 3]);
		GS.confirmDeletes = async () => false; eq((await GS.sync({ manual: true })).deleted, 0);
		GS.confirmDeletes = async () => true; eq((await GS.sync({ manual: true })).deleted, 3);
		GS.MAX_UNCONFIRMED_DELETES = max; GS.confirmDeletes = ask;
	});
	await test("files over the size limit are skipped", async () => {
		let max = GS.MAX_FILE_SIZE; GS.MAX_FILE_SIZE = 5; await GS.addItems([a.item]);
		eq((await GS.sync()).tooLarge, 1); GS.MAX_FILE_SIZE = max;
	});
	await test("whole-library option uploads every PDF", async () => {
		GS.setPref("wholeLibrary", true); let r = await GS.sync(); eq([r.uploaded, r.errors], [3, []]);
	});
	await test("a library change starts a sync by itself", async () => {
		GS.setPref("autoSync", true); GS.AUTO_DELAY = 200;
		await make("Delta", null);
		await until(async () => (await remote()).some(d => d.displayName.includes("Delta")), "automatic sync");
		GS.setPref("autoSync", false); await GS.running;
	});
	await test("menus appear with the right labels", async () => {
		let doc = Zotero.getMainWindow().document;
		let show = (target, ctx) => {
			let popup = doc.createXULElement("menupopup"); doc.documentElement.append(popup);
			Zotero.MenuManager.updateMenuPopup(popup, target, { getContext: () => ctx });
			popup.dispatchEvent(new (doc.defaultView.Event)("popupshowing"));
			let out = [...popup.querySelectorAll(".zotero-custom-menu-item")].filter(m => !m.hidden && m.localName !== "menuseparator").map(m => m.getAttribute("label")); popup.remove(); return out;
		};
		eq(show("main/library/item", { items: [a.item] }), ["Sync PDF to Gemini", "Remove PDF from Gemini"]);
		eq(show("main/library/item", { items: [] }), []);
		eq(show("main/library/collection", { collectionTreeRows: [{ isCollection: () => true, ref: col }] }), ["Keep Collection Synced to Gemini"]);
		eq(show("main/menubar/tools", {}), ["Gemini Sync"]);
	});
	await test("settings pane loads and shows live values", async () => {
		let win = Zotero.Utilities.Internal.openPreferences("gemini-sync-prefpane");
		let $ = id => win.document.getElementById("gemini-sync-" + id);
		await until(() => $("store-id")?.value.startsWith("fileSearchStores/"), "settings pane");
		$("key").value = "test-key"; $("save-key").doCommand();
		await until(() => /^Connected\. Store found/.test($("key-status").textContent), "Save and Test");
		eq($("key").value, "");
		let shot = await win.browsingContext.currentWindowGlobal.drawSnapshot(null, 1.5, "white");
		let canvas = win.document.createElementNS("http://www.w3.org/1999/xhtml", "canvas");
		canvas.width = shot.width; canvas.height = shot.height; canvas.getContext("2d").drawImage(shot, 0, 0);
		await IOUtils.write(Services.env.get("GS_OUT") + ".png", Uint8Array.from(atob(canvas.toDataURL().split(",")[1]), ch => ch.charCodeAt(0)));
		win.close();
	});
	await test("the API key never appears in a URL or in the records file", async () => {
		if ((await http("/_state")).log.some(l => l.includes("test-key"))) throw new Error("in URL");
		if ((await IOUtils.readUTF8(GS._statePath)).includes("test-key")) throw new Error("in file");
	});
	return { results };
}
