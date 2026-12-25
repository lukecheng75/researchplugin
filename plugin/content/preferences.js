/* global Zotero, Services, document, window */

var ZoteroGeminiSyncPrefs = {
	init() {
		let sync = this.sync = Zotero.GeminiSync;
		this.$("save-key").addEventListener("command", () => this.saveKey());
		this.$("disconnect").addEventListener("command", () => this.disconnect());
		this.$("now").addEventListener("command", () => {
			// Errors appear in the status line
			sync.sync({ manual: true }).catch(() => {});
		});
		let stop = sync.onStatus(() => this.refresh());
		window.addEventListener("unload", stop, { once: true });
		this.refresh();
	},

	$(name) {
		return document.getElementById("gemini-sync-" + name);
	},

	refresh() {
		let { storeName } = this.sync.state;
		this.$("status").textContent = this.sync.status;
		this.$("store-id").value = storeName || "Created on the first sync";
		// The name is only used to find or create the store
		this.$("store-name").disabled = !!storeName;
		this.$("disconnect").disabled = !storeName;
		this.$("key").placeholder = this.sync.hasKey() ? "Saved. Enter a new key to replace it." : "";
	},

	async saveKey() {
		let status = this.$("key-status");
		let button = this.$("save-key");
		button.disabled = true;
		try {
			if (this.$("key").value.trim()) {
				await this.sync.setKey(this.$("key").value);
				this.$("key").value = "";
			}
			status.textContent = "Testing…";
			status.textContent = await this.sync.testConnection();
		}
		catch (e) {
			status.textContent = e.message;
		}
		button.disabled = false;
		this.refresh();
	},

	async disconnect() {
		if (!Services.prompt.confirm(window, "Gemini Sync",
			"Disconnect from this store?\n\nNothing is deleted from Gemini. If the store still exists, "
			+ "the next sync finds it again by name.")) return;
		try {
			await this.sync.disconnectStore();
		}
		catch (e) {
			this.$("status").textContent = e.message;
			return;
		}
		this.refresh();
	}
};

// This script runs in a sandbox that inline handlers cannot see, and before the
// pane exists, so wait for the load event Zotero sends to the pane
document.addEventListener("load", (event) => {
	if (event.target.id === "gemini-sync-prefs") ZoteroGeminiSyncPrefs.init();
}, true);
