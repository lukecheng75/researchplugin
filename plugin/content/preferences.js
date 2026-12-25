/* global Zotero, Services, document, window */

var GeminiNotebookSyncPrefs = {
	init() {
		let sync = this.sync = Zotero.GeminiNotebookSync;
		this.$("refresh").addEventListener("command", () => this.checkConnection());
		this.$("new").addEventListener("command", () => this.newNotebook());
		this.$("notebook").addEventListener("command", () => {
			sync.setPref("wholeLibraryNotebook", this.$("notebook").value);
		});
		this.$("now").addEventListener("command", () => {
			// Errors appear in the status line
			sync.sync({ manual: true }).catch(() => {});
		});
		let stop = sync.onStatus(() => this.refresh());
		window.addEventListener("unload", stop, { once: true });
		this.refresh();
		this.checkConnection();
	},

	$(name) {
		return document.getElementById("gns-" + name);
	},

	refresh() {
		this.$("status").textContent = this.sync.status;
		this.fillNotebooks();
		this.fillSelection();
	},

	fillNotebooks() {
		let selected = this.sync.getPref("wholeLibraryNotebook");
		let list = this.$("notebook");
		let choices = this.sync.notebookChoices([selected]);
		// Refilling while the list is open would close it
		let signature = JSON.stringify([choices, selected]);
		if (signature === this._signature) return;
		this._signature = signature;
		list.removeAllItems();
		list.appendItem("Choose a notebook", "");
		for (let { id, title } of choices) list.appendItem(title, id);
		list.value = selected;
	},

	async fillSelection() {
		let lines = await this.sync.describeSelection();
		this.$("selection").replaceChildren(...(lines.length ? lines : ["Nothing yet"]).map((text) => {
			let li = document.createElementNS("http://www.w3.org/1999/xhtml", "li");
			li.textContent = text;
			return li;
		}));
	},

	async checkConnection() {
		let status = this.$("connection");
		let button = this.$("refresh");
		button.disabled = true;
		status.textContent = "Checking…";
		try {
			let list = await this.sync.refreshNotebooks();
			status.textContent = `Connected. ${list.length} notebooks found.`;
		}
		catch (e) {
			status.textContent = e.message;
		}
		button.disabled = false;
	},

	async newNotebook() {
		let input = { value: "" };
		if (!Services.prompt.prompt(window, "Gemini Notebook Sync", "Name of the new notebook:", input, null, {})
				|| !input.value.trim()) return;
		try {
			let { id } = await this.sync.createNotebook(input.value.trim());
			this.sync.setPref("wholeLibraryNotebook", id);
			this.refresh();
		}
		catch (e) {
			this.$("connection").textContent = e.message;
		}
	}
};

// This script runs in a sandbox that inline handlers cannot see, and before the
// pane exists, so wait for the load event Zotero sends to the pane
document.addEventListener("load", (event) => {
	if (event.target.id === "gemini-notebook-sync-prefs") GeminiNotebookSyncPrefs.init();
}, true);
