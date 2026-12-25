# Gemini Sync for Zotero

One-way sync of PDFs from Zotero 10 to a Gemini **File Search store**, using the Gemini API.
It runs inside Zotero and does not use Zotero's local REST API. It never changes your Zotero library.

## Build the .xpi

An `.xpi` is a zip of the `plugin/` folder with `manifest.json` at its top level. On macOS or Linux, with Node.js and `zip` installed:

```bash
./build.sh
```

This writes `dist/gemini-sync-<version>.xpi`. The version comes from `plugin/manifest.json`; raise it there for each release.

## Install

1. In Zotero, open **Tools → Plugins**, click the gear, choose **Install Plugin From File…** and pick the `.xpi` you built in `dist/`.
2. Create an API key at <https://aistudio.google.com/apikey>.
3. In **Zotero → Settings → Gemini Sync**, paste the key and click **Save and Test**.

## Use

- **A collection:** right-click it → *Keep Collection Synced to Gemini* (includes subcollections).
- **Single items:** right-click → *Sync PDF to Gemini* or *Remove PDF from Gemini*.
- **Everything:** tick *Sync every PDF in My Library* in the settings.

After that, changes sync about 30 seconds after you make them. **Tools → Gemini Sync → Sync Now** runs it immediately.

## Good to know

- Synced PDFs are reachable **only through the Gemini API**. They do not appear in the Gemini app or in NotebookLM.
- PDFs leave your computer and go to Google. Google's API terms for free and paid projects differ on how content may be used.
- Google charges once to index each PDF; storage is free. Google's limits are 100 MB per file, and 1 GB total on the free tier (index data counts, so roughly 330 MB of PDFs).
- PDFs not downloaded to this computer are skipped, and any copy already in Gemini is kept.
- Automatic sync never removes more than 25 PDFs at once; *Sync Now* asks first.
- The plugin deletes only documents that it uploaded.
- Zotero highlights and notes are not included, because Zotero does not store them in the PDF file.

## Ask questions about the PDFs

Copy the Store ID from the settings, then:

```bash
curl "https://generativelanguage.googleapis.com/v1beta/interactions" \
  -H "x-goog-api-key: $GEMINI_API_KEY" -H "Content-Type: application/json" \
  -d '{"model": "gemini-helium", "input": "What do my papers say about X?",
       "tools": [{"type": "file_search", "file_search_store_names": ["fileSearchStores/YOUR-STORE-ID"]}]}'
```

Each document carries `title`, `authors`, `year`, `doi`, `tags`, `item_type` and `zotero_id`, usable in
`metadata_filter` (for example `"year > 2015"`).

## Develop

- `plugin/src/gemini-client.js`: Gemini REST calls; `sync.js`: sync logic; `ui.js`: menus and progress
- `node test/run.mjs` installs it in a separate headless Zotero with a temporary library and tests it against a mock Gemini server

Sync records are kept in `gemini-sync.json` in the Zotero data folder.
