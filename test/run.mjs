// Installs the built .xpi into a separate, headless Zotero with a temporary
// profile and library, and runs test/harness with a fake `nlm` tool.
// Usage: node test/run.mjs [path to the Zotero executable]
// Set GS_REAL=1 to also list your notebooks through the real tool (read-only).
import { spawn, execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const here = import.meta.dirname;
const zotero = process.argv[2] || "/Applications/Zotero.app/Contents/MacOS/zotero";
const xpi = execFileSync(path.join(here, "../build.sh"), { encoding: "utf8" }).trim();
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "gemini-notebook-test-"));
const profile = path.join(tmp, "profile"), data = path.join(tmp, "data"), files = path.join(tmp, "files");
for (let d of [path.join(profile, "extensions"), data, files]) fs.mkdirSync(d, { recursive: true });
fs.writeFileSync(path.join(profile, "extensions", "gemini-sync-tests@local"), path.join(here, "harness"));
const prefs = {
	"extensions.autoDisableScopes": 0, "extensions.enabledScopes": 15,
	"extensions.zotero.dataDir": data, "extensions.zotero.useDataDir": true,
	"extensions.zotero.httpServer.enabled": false, "extensions.zotero.firstRun2": false,
	"extensions.zotero.firstRunGuidance": false, "extensions.zotero.automaticScraperUpdates": false,
	"extensions.zotero.sync.autoSync": false, "app.update.enabled": false, "app.update.auto": false
};
fs.writeFileSync(path.join(profile, "user.js"), Object.entries(prefs).map(([k, v]) => `user_pref(${JSON.stringify(k)}, ${JSON.stringify(v)});`).join("\n"));

const account = path.join(tmp, "account.json");
fs.writeFileSync(account, JSON.stringify({
	n: 0, log: [], inject: [], signedOut: false,
	notebooks: [
		{ id: "A", title: "Thesis", sources: [] },
		{ id: "B", title: "Reading list", sources: [{ id: "mine", title: "My own upload.pdf", status: 2 }] }
	]
}));
// Zotero's minimal PATH would not find Node, so give the fake tool its full path
const nlm = path.join(tmp, "nlm");
fs.writeFileSync(nlm, `#!/bin/sh\nexec "${process.execPath}" "${path.join(here, "fake-nlm.mjs")}" "$@"\n`, { mode: 0o755 });
const out = path.join(tmp, "results.json");
const child = spawn(zotero, ["--headless", "-no-remote", "-profile", profile, "-ZoteroDebugText"], {
	env: { ...process.env, GS_NLM: nlm, FAKE_NLM_STATE: account, GS_DIR: files, GS_OUT: out, GS_XPI: xpi, MOZ_HEADLESS: "1" },
	stdio: ["ignore", fs.openSync(path.join(tmp, "zotero.log"), "w"), "inherit"].map((s, i) => i === 2 ? "ignore" : s)
});
const timer = setTimeout(() => child.kill(), 50000);
await new Promise(r => child.on("exit", r));
clearTimeout(timer);

console.log("Logs:", tmp);
if (!fs.existsSync(out)) { console.error("Zotero exited without results"); process.exit(1); }
const { results = [], fatal } = JSON.parse(fs.readFileSync(out, "utf8"));
for (let r of results) console.log(r.ok ? "  ok  " : " FAIL ", r.name, r.ok ? "" : "\n" + r.error);
if (fatal) console.log("FATAL", fatal);
const failed = results.filter(r => !r.ok).length;
console.log(`${results.length - failed} passed, ${failed} failed`);
process.exit(failed || fatal || !results.length ? 1 : 0);
