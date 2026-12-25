/* global Zotero, File, setTimeout */
/* exported GeminiClient, GeminiError */

/**
 * `fatal` errors affect every file (bad key, missing store, quota), so the
 * whole run stops instead of failing once per PDF.
 */
var GeminiError = class extends Error {
	constructor(message, { status = 0, fatal = false } = {}) {
		super(message);
		this.name = "GeminiError";
		this.status = status;
		this.fatal = fatal;
	}
};

/** Minimal client for the Gemini File Search REST API (v1beta). */
var GeminiClient = class {
	constructor({ apiKey, baseURL, retryDelay = 4000, pollInterval = 3000 }) {
		this.apiKey = apiKey;
		this.baseURL = baseURL.replace(/\/+$/, "");
		this.retryDelay = retryDelay;
		this.pollInterval = pollInterval;
		this.cancelled = false;
		this._cancellers = new Set();
	}

	cancel() {
		this.cancelled = true;
		for (let cancel of this._cancellers) cancel();
	}

	// ---- Stores ----

	async findStore(displayName) {
		let pageToken = "";
		do {
			let page = await this._json("GET", `/v1beta/fileSearchStores?pageSize=20${this._page(pageToken)}`);
			let match = (page.fileSearchStores || []).find(s => s.displayName === displayName);
			if (match) return match;
			pageToken = page.nextPageToken;
		} while (pageToken);
		return null;
	}

	createStore(displayName) {
		return this._json("POST", "/v1beta/fileSearchStores", {
			displayName,
			embeddingModel: "models/gemini-embedding-2"
		});
	}

	getStore(name) {
		return this._json("GET", `/v1beta/${name}`);
	}

	// ---- Documents ----

	async listDocuments(storeName) {
		let docs = [];
		let pageToken = "";
		do {
			let page = await this._json("GET", `/v1beta/${storeName}/documents?pageSize=20${this._page(pageToken)}`);
			docs.push(...(page.documents || []));
			pageToken = page.nextPageToken;
		} while (pageToken);
		return docs;
	}

	/** Deleting something that is already gone counts as success. */
	async deleteDocument(name) {
		try {
			await this._json("DELETE", `/v1beta/${name}?force=true`);
		}
		catch (e) {
			if (e.status !== 404) throw e;
		}
	}

	/**
	 * Send a PDF with the resumable upload protocol. Returns the long-running
	 * indexing operation; pass it to waitForOperation().
	 */
	async startUpload(storeName, path, size, { displayName, customMetadata }) {
		let xhr = await this._request("POST", `${this.baseURL}/upload/v1beta/${storeName}:uploadToFileSearchStore`, {
			headers: {
				"x-goog-api-key": this.apiKey,
				"Content-Type": "application/json",
				"X-Goog-Upload-Protocol": "resumable",
				"X-Goog-Upload-Command": "start",
				"X-Goog-Upload-Header-Content-Length": String(size),
				"X-Goog-Upload-Header-Content-Type": "application/pdf"
			},
			body: JSON.stringify({ displayName, customMetadata, mimeType: "application/pdf" })
		});
		let uploadURL = xhr.getResponseHeader("X-Goog-Upload-URL");
		if (!uploadURL || new URL(uploadURL).origin !== new URL(this.baseURL).origin) {
			throw new GeminiError("Gemini did not return a valid upload address");
		}

		// A File is streamed from disk, so large PDFs are not read into memory.
		// Not retried: the server may have accepted the bytes even if the reply
		// was lost, and a blind retry would create a duplicate document.
		xhr = await this._request("POST", uploadURL, {
			headers: {
				"Content-Type": "application/pdf",
				"X-Goog-Upload-Offset": "0",
				"X-Goog-Upload-Command": "upload, finalize"
			},
			body: await File.createFromFileName(path),
			timeout: 30 * 60 * 1000,
			retry: false
		});
		return this._parse(xhr);
	}

	/** Resolves to the finished operation, or null if it is still running after maxWait. */
	async waitForOperation(operation, maxWait = 10 * 60 * 1000) {
		let deadline = Date.now() + maxWait;
		while (!operation.done) {
			if (Date.now() > deadline) return null;
			await this._sleep(this.pollInterval);
			operation = await this._json("GET", `/v1beta/${operation.name}`);
		}
		if (operation.error) {
			throw new GeminiError(`Gemini could not index the file: ${operation.error.message || "unknown error"}`);
		}
		return operation;
	}

	// ---- Internals ----

	_page(token) {
		return token ? `&pageToken=${encodeURIComponent(token)}` : "";
	}

	async _json(method, path, body) {
		let xhr = await this._request(method, this.baseURL + path, {
			// The key goes in a header, never in the URL, because URLs are logged
			headers: { "x-goog-api-key": this.apiKey, "Content-Type": "application/json" },
			body: body && JSON.stringify(body),
			// A repeated create could leave two stores behind
			retry: method !== "POST"
		});
		return this._parse(xhr);
	}

	_parse(xhr) {
		try {
			return JSON.parse(xhr.responseText || "{}");
		}
		catch {
			throw new GeminiError("Gemini returned an unreadable response", { status: xhr.status });
		}
	}

	async _request(method, url, { headers, body, timeout = 60000, retry = true }) {
		const MAX_RETRIES = 3;
		for (let attempt = 0; ; attempt++) {
			if (this.cancelled) throw new GeminiError("Sync was cancelled", { fatal: true });
			let xhr;
			let canceller;
			try {
				xhr = await Zotero.HTTP.request(method, url, {
					headers,
					body,
					timeout,
					successCodes: false,
					anon: true,
					errorDelayMax: 0,
					logBodyLength: 0,
					cancellerReceiver: (fn) => {
						canceller = fn;
						this._cancellers.add(fn);
					}
				});
			}
			catch (e) {
				if (this.cancelled) throw new GeminiError("Sync was cancelled", { fatal: true });
				if (retry && attempt < MAX_RETRIES) {
					await this._sleep(this.retryDelay * 2 ** attempt);
					continue;
				}
				throw new GeminiError(`Could not reach Gemini (${e.name || "network error"})`, { fatal: retry });
			}
			finally {
				this._cancellers.delete(canceller);
			}

			if (xhr.status >= 200 && xhr.status < 300) return xhr;

			// 429 was rejected outright, so it is always safe to repeat
			let retryable = xhr.status === 429 || (retry && (xhr.status >= 500 || xhr.status === 0));
			if (retryable && attempt < MAX_RETRIES) {
				let retryAfter = parseInt(xhr.getResponseHeader("Retry-After")) * 1000;
				await this._sleep(Math.min(retryAfter || this.retryDelay * 2 ** attempt, 120000));
				continue;
			}
			throw this._toError(xhr);
		}
	}

	_toError(xhr) {
		let status = xhr.status;
		let detail = "";
		try {
			detail = JSON.parse(xhr.responseText).error.message;
		}
		catch {}
		if (status === 401 || status === 403 || (status === 400 && /api key/i.test(detail))) {
			return new GeminiError(`Gemini rejected the API key or its permissions. ${detail}`.trim(), { status, fatal: true });
		}
		if (status === 429) {
			return new GeminiError(`Gemini quota or rate limit reached. ${detail}`.trim(), { status, fatal: true });
		}
		return new GeminiError(`Gemini error ${status}. ${detail}`.trim(), { status });
	}

	async _sleep(ms) {
		// Short slices so that cancelling takes effect quickly
		let end = Date.now() + ms;
		while (Date.now() < end) {
			if (this.cancelled) throw new GeminiError("Sync was cancelled", { fatal: true });
			await new Promise(resolve => setTimeout(resolve, Math.min(250, end - Date.now())));
		}
	}
};
