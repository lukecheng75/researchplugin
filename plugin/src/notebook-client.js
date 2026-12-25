/* global Zotero, ChromeUtils, Services, IOUtils, PathUtils, setTimeout, clearTimeout */
/* exported NotebookClient, NotebookError */

/** `fatal` errors affect every file (signed out, rate limit), so the run stops. */
var NotebookError = class extends Error {
	constructor(message, { fatal = false, notFound = false } = {}) {
		super(message);
		this.name = "NotebookError";
		this.fatal = fatal;
		this.notFound = notFound;
	}
};

/**
 * Talks to a personal Gemini Notebook account through the unofficial `nlm`
 * command-line tool, which holds the Google sign-in. Google offers no API for
 * personal accounts.
 */
var NotebookClient = class {
	static STATUS_READY = 2;
	static STATUS_FAILED = 3;

	constructor(command) {
		this.command = command;
		this.cancelled = false;
	}

	/** Apps opened from the Dock do not get the Terminal's PATH, so look in the usual places. */
	static async findCommand(configured) {
		let { Subprocess } = ChromeUtils.importESModule("resource://gre/modules/Subprocess.sys.mjs");
		if (configured) {
			if (await IOUtils.exists(configured)) return configured;
			throw new NotebookError(`The nlm tool was not found at ${configured}`, { fatal: true });
		}
		let home = Services.dirsvc.get("Home", Components.interfaces.nsIFile).path;
		let name = Zotero.isWin ? "nlm.exe" : "nlm";
		let candidates = [PathUtils.join(home, ".local", "bin", name)];
		if (!Zotero.isWin) candidates.push("/opt/homebrew/bin/nlm", "/usr/local/bin/nlm");
		for (let path of candidates) {
			if (await IOUtils.exists(path)) return path;
		}
		try {
			return await Subprocess.pathSearch(name);
		}
		catch {
			throw new NotebookError(
				"The nlm tool is not installed. Install notebooklm-mcp-cli, then run “nlm login” in Terminal.",
				{ fatal: true }
			);
		}
	}

	async cancel() {
		this.cancelled = true;
		await this._process?.kill();
	}

	/** @return {Promise<{id: String, title: String}[]>} */
	async listNotebooks() {
		let list = await this._run(["notebook", "list", "--json"]);
		return list.map(({ id, title }) => ({ id, title: title || "Untitled notebook" }));
	}

	async createNotebook(title) {
		let result = await this._run(["notebook", "create", "--json", "--", title]);
		return { id: result.notebook_id, title: result.title || title };
	}

	/** @return {Promise<{id: String, title: String, status: Number}[]>} */
	listSources(notebookID) {
		return this._run(["source", "list", "--json", "--", notebookID]);
	}

	/** The file's name becomes the source's title. Returns the new source's ID. */
	async addFile(notebookID, path) {
		let result = await this._run(["source", "add", "--json", "--file=" + path, "--", notebookID], 30 * 60 * 1000);
		if (!result.source_id) throw new NotebookError("Gemini Notebook did not confirm the upload");
		return result.source_id;
	}

	deleteSource(sourceID) {
		return this._run(["source", "delete", "--confirm", "--json", "--", sourceID]);
	}

	renameSource(notebookID, sourceID, title) {
		return this._run(["source", "rename", "--notebook=" + notebookID, "--", sourceID, title], undefined, false);
	}

	async _run(args, timeout = 2 * 60 * 1000, json = true) {
		if (this.cancelled) throw new NotebookError("Sync was cancelled", { fatal: true });
		let { Subprocess } = ChromeUtils.importESModule("resource://gre/modules/Subprocess.sys.mjs");
		Zotero.debug(`Gemini Notebook Sync: nlm ${args.slice(0, 2).join(" ")}`);
		// Arguments are passed directly, without a shell, so titles need no escaping
		let process = this._process = await Subprocess.call({
			command: this.command,
			arguments: args,
			environmentAppend: true,
			environment: { NO_COLOR: "1", TERM: "dumb", PYTHONUTF8: "1", PYTHONIOENCODING: "utf-8" },
			stderr: "stdout"
		});
		await process.stdin.close();
		let timedOut = false;
		let timer = setTimeout(() => {
			timedOut = true;
			process.kill();
		}, timeout);
		let output = "";
		try {
			for (let chunk; (chunk = await process.stdout.readString());) output += chunk;
			var { exitCode } = await process.wait();
		}
		finally {
			clearTimeout(timer);
			this._process = null;
		}
		if (this.cancelled) throw new NotebookError("Sync was cancelled", { fatal: true });
		if (timedOut) throw new NotebookError("Gemini Notebook took too long to answer");

		let data = this._parse(output);
		if (exitCode !== 0 || data?.status === "error") throw this._toError(output, data);
		if (json && data === undefined) throw new NotebookError("The nlm tool gave an unexpected answer. It may need updating.", { fatal: true });
		return data;
	}

	/** The tool may print notices around its JSON. */
	_parse(output) {
		let start = output.search(/^[[{]/m);
		let end = Math.max(output.lastIndexOf("}"), output.lastIndexOf("]"));
		if (start < 0 || end < start) return undefined;
		try {
			return JSON.parse(output.slice(start, end + 1));
		}
		catch {
			return undefined;
		}
	}

	_toError(output, data) {
		let message = data?.error || output.replace(/\s+/g, " ").trim().slice(0, 300) || "unknown error";
		let all = `${message} ${data?.hint || ""}`;
		if (/nlm login|authenticat|expired|access denied/i.test(all)) {
			return new NotebookError("Google sign-in needed. Run “nlm login” in Terminal, then sync again.", { fatal: true });
		}
		if (/rate.?limit|quota|too many requests/i.test(all)) {
			return new NotebookError(`Gemini Notebook's usage limit was reached: ${message}`, { fatal: true });
		}
		return new NotebookError(message, { notFound: /NOT_FOUND|not found/i.test(message) });
	}
};
