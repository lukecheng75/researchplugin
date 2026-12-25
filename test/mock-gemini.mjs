// In-memory imitation of the Gemini File Search REST API, following the v1beta discovery document.
import http from "node:http";
import { createHash } from "node:crypto";

export function startMock() {
	let stores = {}, docs = {}, ops = {}, sessions = {}, n = 0, inject = [], log = [];
	let server = http.createServer(async (req, res) => {
		let chunks = [];
		for await (let c of req) chunks.push(c);
		let body = Buffer.concat(chunks);
		let url = new URL(req.url, "http://x");
		let p = url.pathname;
		let send = (status, data, headers = {}) => {
			res.writeHead(status, { "Content-Type": "application/json", ...headers });
			res.end(JSON.stringify(data));
		};
		let fail = (status, message) => send(status, { error: { code: status, message } });

		if (p === "/_state") return send(200, { stores, docs, log });
		if (p === "/_inject") { inject.push(JSON.parse(body)); return send(200, {}); }
		if (p === "/_deleteDoc") { delete docs[JSON.parse(body).name]; return send(200, {}); }
		if (p === "/_clearInject") { inject = []; return send(200, {}); }
		if (p === "/_clearLog") { log = []; return send(200, {}); }

		log.push(`${req.method} ${req.url}`);
		let i = inject.findIndex(x => (req.method + " " + p).includes(x.match));
		let inj = i >= 0 ? inject[i] : null;
		if (inj && --inj.times <= 0) inject.splice(i, 1);
		if (inj?.status) return fail(inj.status, inj.message || "injected");

		if (p.startsWith("/session/")) {
			let s = sessions[p.slice(9)];
			if (req.headers["x-goog-upload-command"] !== "upload, finalize" || req.headers["x-goog-upload-offset"] !== "0") return fail(400, "bad upload headers");
			if (body.length !== s.length) return fail(400, `length ${body.length} != ${s.length}`);
			// A finished session answers a resent request with the same result
			if (s.op) return inj?.dropReply ? req.socket.destroy() : send(200, { name: s.op });
			let name = `${s.store}/documents/doc-${++n}`;
			let op = s.op = `${s.store}/upload/operations/op-${n}`;
			docs[name] = {
				name, displayName: s.meta.displayName, customMetadata: s.meta.customMetadata,
				state: inj?.indexError ? "STATE_FAILED" : "STATE_ACTIVE", createTime: new Date(Date.now() + n).toISOString(),
				_md5: createHash("md5").update(body).digest("hex")
			};
			ops[op] = { polls: 1, error: inj?.indexError, documentName: name };
			if (inj?.dropReply) return req.socket.destroy();
			return send(200, { name: op });
		}
		if (req.headers["x-goog-api-key"] !== "test-key") return fail(400, "API key not valid. Please pass a valid API key.");
		if (url.searchParams.has("key")) return fail(400, "key must not be in the URL");

		let m;
		if (p === "/v1beta/fileSearchStores") {
			if (req.method === "GET") return send(200, { fileSearchStores: Object.values(stores) });
			let { displayName, embeddingModel, ...rest } = JSON.parse(body);
			if (Object.keys(rest).length) return fail(400, "unknown field");
			let name = `fileSearchStores/zotero-library-${++n}`;
			return send(200, stores[name] = { name, displayName, embeddingModel });
		}
		if ((m = p.match(/^\/upload\/v1beta\/(fileSearchStores\/[^/:]+):uploadToFileSearchStore$/))) {
			if (!stores[m[1]]) return fail(404, "store not found");
			let meta = JSON.parse(body);
			for (let k of Object.keys(meta)) if (!["displayName", "customMetadata", "mimeType", "chunkingConfig"].includes(k)) return fail(400, "unknown field " + k);
			if (meta.customMetadata.length > 20) return fail(400, "too much metadata");
			if (req.headers["x-goog-upload-command"] !== "start" || req.headers["x-goog-upload-protocol"] !== "resumable") return fail(400, "bad start headers");
			let id = String(++n);
			sessions[id] = { store: m[1], meta, length: +req.headers["x-goog-upload-header-content-length"] };
			return send(200, {}, { "X-Goog-Upload-URL": `http://127.0.0.1:${server.address().port}/session/${id}` });
		}
		if ((m = p.match(/^\/v1beta\/(fileSearchStores\/[^/]+)$/))) return stores[m[1]] ? send(200, stores[m[1]]) : fail(404, "store not found");
		if ((m = p.match(/^\/v1beta\/(fileSearchStores\/[^/]+\/upload\/operations\/.+)$/))) {
			let op = ops[m[1]];
			if (!op) return fail(404, "no operation");
			if (op.polls-- > 0) return send(200, { name: m[1] });
			if (op.error) return send(200, { name: m[1], done: true, error: { code: 3, message: op.error } });
			return send(200, { name: m[1], done: true, response: { documentName: op.documentName } });
		}
		if ((m = p.match(/^\/v1beta\/(fileSearchStores\/[^/]+)\/documents$/))) {
			// Small pages, to exercise paging
			let all = Object.values(docs).filter(d => d.name.startsWith(m[1] + "/"));
			let from = +(url.searchParams.get("pageToken") || 0);
			let next = from + 2 < all.length ? String(from + 2) : undefined;
			return send(200, { documents: all.slice(from, from + 2), nextPageToken: next });
		}
		if ((m = p.match(/^\/v1beta\/(fileSearchStores\/[^/]+\/documents\/[^/]+)$/)) && req.method === "DELETE") {
			if (!docs[m[1]]) return fail(404, "no document");
			if (url.searchParams.get("force") !== "true") return fail(400, "FAILED_PRECONDITION");
			delete docs[m[1]];
			return send(200, {});
		}
		fail(404, "unhandled " + req.method + " " + p);
	});
	return new Promise(resolve => server.listen(0, "127.0.0.1", () => resolve({ server, port: server.address().port })));
}
