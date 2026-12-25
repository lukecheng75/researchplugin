#!/usr/bin/env node
// Stands in for the `nlm` tool, keeping its "account" in the JSON file named by
// $FAKE_NLM_STATE. Options and output follow notebooklm-mcp-cli 0.21.0.
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";

const file = process.env.FAKE_NLM_STATE;
const db = JSON.parse(fs.readFileSync(file, "utf8"));
const save = () => fs.writeFileSync(file, JSON.stringify(db));
const [group, action, ...rest] = process.argv.slice(2);
const split = rest.indexOf("--");
const opts = Object.fromEntries(rest.slice(0, split < 0 ? undefined : split).map(o => {
	let i = o.indexOf("=");
	return i < 0 ? [o, true] : [o.slice(0, i), o.slice(i + 1)];
}));
const args = split < 0 ? [] : rest.slice(split + 1);
const print = data => console.log(JSON.stringify(data, null, 2));
const fail = (error, hint) => { print({ status: "error", error, hint }); process.exit(1); };
const command = `${group} ${action}`;
db.log.push([command, ...args].join(" "));
save();

const inject = db.inject.find(i => i.command === command);
if (inject) {
	if (--inject.times <= 0) db.inject.splice(db.inject.indexOf(inject), 1);
	save();
}
if (db.signedOut) fail("Authentication failed", "Run 'nlm login' to authenticate.");
if (inject?.error && !inject.after) fail(inject.error);
const notebook = id => db.notebooks.find(n => n.id === id) || fail("API error (code 5): NOT_FOUND");

if (command === "notebook list") {
	print(db.notebooks.map(n => ({ id: n.id, title: n.title, source_count: n.sources.length })));
	console.log("Update available: nlm 9.9.9");
}
else if (command === "notebook create") {
	let n = { id: "nb-" + ++db.n, title: args[0], sources: [] };
	db.notebooks.unshift(n); save();
	print({ notebook_id: n.id, title: n.title, url: "x", message: "Created" });
}
else if (command === "source list") {
	let n = notebook(args[0]);
	print(n.sources.map(({ id, title, status }) => ({ id, title, type: "pdf", url: "", status })));
	// Processing finishes by the next look
	for (let s of n.sources) if (s.status === 1) s.status = s.willFail ? 3 : 2;
	save();
}
else if (command === "source add") {
	let n = notebook(args[0]);
	let s = {
		id: "src-" + ++db.n, title: path.basename(opts["--file"]), status: 1, willFail: !!inject?.unreadable,
		md5: createHash("md5").update(fs.readFileSync(opts["--file"])).digest("hex")
	};
	n.sources.push(s); save();
	if (inject?.after) { s.status = 5; save(); fail(inject.error); }
	print({ source_type: "file", source_id: s.id, title: s.title });
}
else if (command === "source delete") {
	if (!opts["--confirm"]) fail("needs confirmation");
	let n = db.notebooks.find(x => x.sources.some(s => s.id === args[0])) || fail("no such source");
	n.sources = n.sources.filter(s => s.id !== args[0]); save();
	print({ status: "success", deleted_source_ids: args, deleted_count: 1 });
}
else if (command === "source rename") {
	notebook(opts["--notebook"]).sources.find(s => s.id === args[0]).title = args[1]; save();
	console.log("✓ Renamed source to: " + args[1]);
}
else fail("unknown command " + command);
