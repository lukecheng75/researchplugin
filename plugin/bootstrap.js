/* global Zotero, Services, GeminiSync, GeminiUI */

var pluginScope = this;

function install() {}

async function startup({ id, rootURI }) {
	await Zotero.initializationPromise;
	for (let file of ["gemini-client.js", "sync.js", "ui.js"]) {
		Services.scriptloader.loadSubScriptWithOptions(rootURI + "src/" + file, {
			target: pluginScope,
			ignoreCache: true
		});
	}
	// Used by the settings pane, which runs in its own window
	Zotero.GeminiSync = GeminiSync;
	await GeminiSync.init();
	await GeminiUI.init(id, rootURI);
}

async function shutdown() {
	GeminiUI.shutdown();
	await GeminiSync.shutdown();
	delete Zotero.GeminiSync;
}

function uninstall() {}
