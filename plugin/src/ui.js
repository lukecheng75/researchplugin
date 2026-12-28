/* global Zotero, Services, NotebookSync */
/* exported NotebookUI */

var NotebookUI = {
	PANE_ID: "gemini-notebook-sync-prefpane",
	_menuIDs: [],

	async init(pluginID, rootURI) {
		NotebookSync.confirmDeletes = async count => this._confirm(
			`${count} PDFs are no longer selected for syncing. Remove their copies from Gemini Notebook?\n\n`
			+ "Your Zotero library is not changed."
		);

		await Zotero.PreferencePanes.register({
			pluginID,
			id: this.PANE_ID,
			label: "Gemini Notebook",
			src: rootURI + "content/preferences.xhtml",
			scripts: [rootURI + "content/preferences.js"],
			image: rootURI + "icon.svg"
		});

		// ---- Items ----
		this._register(pluginID, "item", "main/library/item", [this._notebookMenu({
			label: "Sync PDF to Gemini Notebook",
			getTarget: ({ items }) => (NotebookSync.pdfsFromItems(items, { all: true }).length ? items : null),
			// Includes deleted notebooks, so that they can be unticked
			getSelected: items => NotebookSync.itemNotebooks(items),
			isOn: (items, notebook) => NotebookSync.areItemsIn(items, notebook),
			set: async (items, notebook, on) => {
				await NotebookSync.setItemsIn(items, notebook, on);
				return true;
			}
		})]);

		// ---- Collections ----
		this._register(pluginID, "collection", "main/library/collection", [this._notebookMenu({
			label: "Keep Collection Synced to Gemini Notebook",
			getTarget: ({ collectionTreeRows: rows }) =>
				(rows?.length === 1 && rows[0].isCollection() ? rows[0].ref : null),
			getSelected: collection => NotebookSync.collectionNotebooks(collection),
			isOn: (collection, notebook) => NotebookSync.collectionNotebooks(collection).includes(notebook),
			set: async (collection, notebook, on) => {
				if (!on && NotebookSync.getPref("removeDeleted") && !this._confirm(
					`Stop syncing “${collection.name}” to “${NotebookSync.notebookTitle(notebook)}”?\n\n`
					+ "Its PDFs will be removed from that notebook unless they are also synced to it another way. "
					+ "Your Zotero library is not changed."
				)) {
					return false;
				}
				await NotebookSync.setCollectionIn(collection, notebook, on);
				return true;
			}
		})]);

		// ---- Tools ----
		let labelled = label => (event, context) => context.menuElem.setAttribute("label", label);
		this._register(pluginID, "tools", "main/menubar/tools", [{
			menuType: "submenu",
			onShowing: labelled("Gemini Notebook Sync"),
			menus: [
				{
					menuType: "menuitem",
					onShowing: labelled("Sync Now"),
					onCommand: () => this._do(() => NotebookSync.sync({ manual: true }))
				},
				{
					menuType: "menuitem",
					onShowing: labelled("Settings…"),
					onCommand: () => Zotero.Utilities.Internal.openPreferences(this.PANE_ID)
				}
			]
		}]);

		// Fill the notebook menus. If signed out, the menus offer to try again.
		NotebookSync.refreshNotebooks().catch(e => Zotero.logError(e));
	},

	shutdown() {
		for (let id of this._menuIDs) Zotero.MenuManager.unregisterMenu(id);
		this._menuIDs = [];
	},

	_register(pluginID, name, target, menus) {
		let id = Zotero.MenuManager.registerMenu({ menuID: "gemini-notebook-sync-" + name, pluginID, target, menus });
		if (id) this._menuIDs.push(id);
	},

	/**
	 * A submenu with one checkable entry per notebook. The menu API only takes
	 * fixed entries, so the real ones are filled in each time it opens.
	 */
	_notebookMenu({ label, getTarget, getSelected, isOn, set }) {
		return {
			menuType: "submenu",
			menus: [{ menuType: "menuitem" }],
			onShowing: (event, context) => {
				let target = getTarget(context);
				context.setVisible(!!target);
				if (!target) return;
				context.menuElem.setAttribute("label", label);
				let popup = context.menuElem.querySelector("menupopup");
				popup.addEventListener("popupshowing", (e) => {
					if (e.target === popup) this._fillNotebooks(popup, target, { getSelected, isOn, set });
				});
			}
		};
	},

	_fillNotebooks(popup, target, { getSelected, isOn, set }) {
		let doc = popup.ownerDocument;
		let add = (label, onCommand, checked) => {
			let item = doc.createXULElement("menuitem");
			item.setAttribute("label", label);
			if (checked !== undefined) {
				item.setAttribute("type", "checkbox");
				if (checked) item.setAttribute("checked", "true");
			}
			item.addEventListener("command", onCommand);
			popup.append(item);
		};
		let choose = (notebook, on) => this._do(async () =>
			(await set(target, notebook, on) ? NotebookSync.sync({ manual: true }) : null));

		popup.replaceChildren();
		let choices = NotebookSync.notebookChoices(getSelected?.(target));
		for (let { id, title } of choices) {
			let on = isOn(target, id);
			add(title, () => choose(id, !on), on);
		}
		if (choices.length) popup.append(doc.createXULElement("menuseparator"));
		add("New Notebook…", () => {
			let title = this.askNotebookTitle();
			if (title) this._do(async () => {
				let { id } = await NotebookSync.createNotebook(title);
				await set(target, id, true);
				return NotebookSync.sync({ manual: true });
			});
		});
		add("Refresh Notebook List", () => this._do(async () => {
			let list = await NotebookSync.refreshNotebooks();
			return { message: `${list.length} notebooks found` };
		}));
	},

	askNotebookTitle() {
		let input = { value: "" };
		let ok = Services.prompt.prompt(Zotero.getMainWindow(), "Gemini Notebook Sync", "Name of the new notebook:", input, null, {});
		return ok ? input.value.trim() : "";
	},

	_confirm(text) {
		return Services.prompt.confirm(Zotero.getMainWindow(), "Gemini Notebook Sync", text);
	},

	/** Run a user action while showing its progress in a pop-up. */
	async _do(action) {
		let popup = new Zotero.ProgressWindow({ closeOnClick: true });
		popup.changeHeadline("Gemini Notebook Sync");
		let line = new popup.ItemProgress(null, "Starting…");
		popup.show();
		let stop = NotebookSync.onStatus(text => line.setText(text));
		try {
			let result = await action();
			if (!result) {
				popup.close();
				return;
			}
			line.setText(result.message || NotebookSync.status);
			if (result.errors?.length) line.setError();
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
