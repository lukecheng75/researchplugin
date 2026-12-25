/* global Zotero, Services, GeminiSync */
/* exported GeminiUI */

var GeminiUI = {
	PANE_ID: "gemini-sync-prefpane",
	_menuIDs: [],

	async init(pluginID, rootURI) {
		GeminiSync.confirmDeletes = async count => this._confirm(
			`${count} PDFs are no longer selected for syncing. Remove their copies from Gemini?\n\n`
			+ "Your Zotero library is not changed."
		);

		await Zotero.PreferencePanes.register({
			pluginID,
			id: this.PANE_ID,
			label: "Gemini Sync",
			src: rootURI + "content/preferences.xhtml",
			scripts: [rootURI + "content/preferences.js"],
			image: rootURI + "icon.svg"
		});

		let hasPDF = items => items?.some(i => i.isPDFAttachment()
			|| (i.isRegularItem() && i.getAttachments().some(id => Zotero.Items.get(id)?.isPDFAttachment())));
		let forPDFs = label => (event, context) => {
			context.menuElem.setAttribute("label", label);
			context.setVisible(!!hasPDF(context.items));
		};
		let labelled = label => (event, context) => context.menuElem.setAttribute("label", label);
		let selectedCollection = (context) => {
			let rows = context.collectionTreeRows;
			return rows?.length === 1 && rows[0].isCollection() ? rows[0].ref : null;
		};

		this._register(pluginID, "item", "main/library/item", [
			{
				menuType: "menuitem",
				onShowing: forPDFs("Sync PDF to Gemini"),
				onCommand: (event, { items }) => this._do(async () => {
					await GeminiSync.addItems(items);
					return GeminiSync.sync({ manual: true });
				})
			},
			{
				menuType: "menuitem",
				onShowing: forPDFs("Remove PDF from Gemini"),
				onCommand: (event, { items }) => this._do(async () => {
					await GeminiSync.removeItems(items);
					return GeminiSync.sync({ manual: true });
				})
			}
		]);

		this._register(pluginID, "collection", "main/library/collection", [
			{
				menuType: "menuitem",
				onShowing: (event, context) => {
					let collection = selectedCollection(context);
					context.setVisible(!!collection);
					if (!collection) return;
					context.menuElem.setAttribute("label", GeminiSync.isCollectionSynced(collection)
						? "Stop Syncing Collection to Gemini"
						: "Keep Collection Synced to Gemini");
				},
				onCommand: (event, context) => {
					let collection = selectedCollection(context);
					if (collection) this._do(() => this._toggleCollection(collection));
				}
			}
		]);

		this._register(pluginID, "tools", "main/menubar/tools", [
			{
				menuType: "submenu",
				onShowing: labelled("Gemini Sync"),
				menus: [
					{
						menuType: "menuitem",
						onShowing: labelled("Sync Now"),
						onCommand: () => this._do(() => GeminiSync.sync({ manual: true }))
					},
					{
						menuType: "menuitem",
						onShowing: labelled("Settings…"),
						onCommand: () => Zotero.Utilities.Internal.openPreferences(this.PANE_ID)
					}
				]
			}
		]);
	},

	shutdown() {
		for (let id of this._menuIDs) Zotero.MenuManager.unregisterMenu(id);
		this._menuIDs = [];
	},

	_register(pluginID, name, target, menus) {
		let id = Zotero.MenuManager.registerMenu({ menuID: "gemini-sync-" + name, pluginID, target, menus });
		if (id) this._menuIDs.push(id);
	},

	async _toggleCollection(collection) {
		let stopping = GeminiSync.isCollectionSynced(collection);
		if (stopping && GeminiSync.getPref("removeDeleted") && !this._confirm(
			`Stop syncing “${collection.name}”?\n\nIts PDFs will be removed from Gemini unless they are `
			+ "also synced another way. Your Zotero library is not changed."
		)) {
			return null;
		}
		await GeminiSync.setCollectionSynced(collection, !stopping);
		return GeminiSync.sync({ manual: true });
	},

	_confirm(text) {
		return Services.prompt.confirm(Zotero.getMainWindow(), "Gemini Sync", text);
	},

	/** Run a user action while showing its progress in a pop-up. */
	async _do(action) {
		let popup = new Zotero.ProgressWindow({ closeOnClick: true });
		popup.changeHeadline("Gemini Sync");
		let line = new popup.ItemProgress(null, "Starting…");
		popup.show();
		let stop = GeminiSync.onStatus(text => line.setText(text));
		try {
			let result = await action();
			if (!result) {
				popup.close();
				return;
			}
			line.setText(GeminiSync.status);
			if (result.errors.length) line.setError();
			else line.setProgress(100);
		}
		catch (e) {
			line.setError();
			line.setText(e.message);
		}
		finally {
			stop();
			popup.startCloseTimer(8000);
		}
	}
};
