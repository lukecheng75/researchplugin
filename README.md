# Gemini Notebook Sync for Zotero

One-way sync of PDFs from Zotero 10 to notebooks in a **personal Gemini Notebook** (formerly NotebookLM) account.
You choose which notebook each collection or item goes to. It runs inside Zotero, does not use Zotero's local REST API,
and never changes your Zotero library. No Gemini API key is needed.

> **Unofficial.** Google has no API for personal accounts, so this plugin uses the third-party
> [`nlm` tool](https://github.com/jacob-bd/gemini-notebook-mcp-cli), which reuses your browser sign-in. A change by Google can
> break it at any time. Check that Google's terms allow this for your use.

## Set up

1. Install the `nlm` tool (`uv tool install notebooklm-mcp-cli`) and sign in with `nlm login`.
2. Download the `.xpi` from [`dist/`](dist/), or build it (below). In Zotero, open **Tools → Plugins**, click the gear, choose **Install Plugin From File…** and pick that file.
3. Open **Zotero → Settings → Gemini Notebook** and check that it says *Connected*.

## Use

- **A collection:** right-click it → *Keep Collection Synced to Gemini Notebook* → pick a notebook. Subcollections are included.
- **Single items:** right-click → *Sync PDF to Gemini Notebook* → pick a notebook.
- **Everything in My Library:** choose a notebook in the settings.

A tick marks each notebook in use; pick it again to stop. You can pick more than one, or create a new notebook from the same menu.
Changes then sync after about 30 seconds. **Tools → Gemini Notebook Sync → Sync Now** runs it immediately.

## Good to know

- Sources are named like `Smith 2021 - Title [ABCD1234].pdf`. The code is the Zotero item key. Keep it when renaming: the plugin uses it to
  recognize its own uploads, and it leaves all other sources alone.
- Only the original PDF of each paper is sent. PDFs tagged `BabelDOC_translated` (the tag can be changed in the settings), or named like
  `…_zh-CN_dual.pdf` or `…_zh.pdf`, count as translations. If several others remain, the one added to Zotero first is used.
  A paper's only PDF is sent whatever its name, unless it has the tag. Markdown files are never sent.
  To send a different PDF, right-click that PDF itself instead of the paper.
- A changed PDF replaces the old copy once the new one has been read. An edited title or author only renames the source.
- A PDF you trash or stop syncing is removed from the notebook. This can be turned off. Removing more than 25 at once needs *Sync Now* and a confirmation.
- Notebooks have a source limit that depends on your Google plan. After three failed uploads in a row, the run stops.
- PDFs over 200 MB, or not downloaded to this computer, are skipped.
- Zotero highlights and notes are not included, because Zotero does not store them in the PDF file.

## Build the .xpi

An `.xpi` is a zip of the `plugin/` folder with `manifest.json` at its top level. On macOS or Linux, with Node.js and `zip` installed:

```bash
./build.sh
```

This writes `dist/gemini-notebook-sync-<version>.xpi`. The version comes from `plugin/manifest.json`; raise it there for each release, and commit the new `.xpi`.

## Develop

- `plugin/src/notebook-client.js`: calls the `nlm` tool; `sync.js`: sync logic; `ui.js`: menus and progress
- `node test/run.mjs` installs the plugin in a separate headless Zotero with a temporary library and a fake `nlm` tool.
  With `GS_REAL=1` it also lists your notebooks through the real tool, without changing anything.

Sync records are kept in `gemini-notebook-sync.json` in the Zotero data folder.
