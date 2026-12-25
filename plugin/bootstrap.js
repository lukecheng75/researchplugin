/* global Zotero, Services, NotebookSync, NotebookUI */

var pluginScope = this;

function install() {}

async function startup({ id, rootURI }) {
	await Zotero.initializationPromise;
	for (let file of ["notebook-client.js", "sync.js", "ui.js"]) {
		Services.scriptloader.loadSubScriptWithOptions(rootURI + "src/" + file, {
			target: pluginScope,
			ignoreCache: true
		});
	}
	// Used by the settings pane, which runs in its own window
	Zotero.GeminiNotebookSync = NotebookSync;
	await NotebookSync.init();
	await NotebookUI.init(id, rootURI);
}

async function shutdown() {
	NotebookUI.shutdown();
	await NotebookSync.shutdown();
	delete Zotero.GeminiNotebookSync;
}

function uninstall() {}
