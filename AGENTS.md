# AGENTS.md — krasiviyded-search

Guidance for coding agents working in **this repo only**.

## Purpose

Visual search for photos from public Telegram **[@krasiviyded](https://t.me/krasiviyded)**.

User query → match structured vision fields + tags → results link to `https://t.me/krasiviyded/<messageId>`.

| Query | Meaning |
|-------|---------|
| `парк` | park / environment match |
| `парк, скамейка` | **AND** — both terms |

## Sibling project

**Do not implement search features inside the bot repo.**

| Project | Role |
|---------|------|
| **This app** (`krasiviyded-search`) | Index + search + UI + Vercel |
| **telegram-monthly-top** (sibling folder) | Monthly tops, queues, webhooks — unrelated runtime |

Optional: reuse Telegram session via `SESSION_PATH` pointing at the bot’s `data/user.session`. Never write search secrets or index dumps into the bot repo.

## Architecture

```
Telegram @krasiviyded
        │ GramJS user session
        ▼
  index-channel.js  ── vision ──► clothing, gait_pose, environment, tags
        │
        ▼
  data/index.json  (+ data/images/ and/or Firebase public URLs)
        │
        ▼
  api/search.js  ◄── public/ UI  (two-phase search, lightbox)
```

| Piece | Path | Notes |
|-------|------|--------|
| Indexer | `src/scripts/index-channel.js` | Resume-safe skip existing ids |
| Scrape | `src/lib/scrape.js` | Every photo + `messageLink` |
| Vision | `src/lib/vision.js` | `ollama` default \| `gemini` \| `xai` |
| Search | `src/lib/search.js` | Offline expand + optional LLM/custom map; dedupe |
| Dedupe | `src/lib/dedupe.js` | `contentHash` + clothing near-dupes |
| Store | `src/lib/store.js` | Local JSON; optional Blob; image + hash |
| Firebase | `src/lib/firebaseStorage.js`, `upload-images-to-firebase.js` | Production image host |
| API | `api/search.js`, `stats.js`, `media.js` | Serverless |
| UI | `public/` | Russian product copy; English code |

Index scale: **~1482 photos** after full Ollama reindex. Every row must keep `messageLink` and ideally Firebase `imageUrl` + `contentHash`.

## Models (source of truth)

Configured in `src/lib/config.js` / `.env.example`.

### Indexing (vision)

| Env | Default | Used for |
|-----|---------|----------|
| `VISION_PROVIDER` | **`ollama`** | Provider switch |
| `OLLAMA_VISION_MODEL` | **`qwen3-vl:8b`** | Describe each photo → structured JSON |
| `OLLAMA_HOST` | `http://127.0.0.1:11434` | Local Ollama |
| `GEMINI_MODEL` | `gemini-2.5-flash` | If `VISION_PROVIDER=gemini` |
| `XAI_VISION_MODEL` | `grok-4.5` | If `VISION_PROVIDER=xai` |

Schema fields: `clothing`, `gait_pose`, `environment`, `tags` (RU+EN). Ollama uses `format: DESCRIBE_SCHEMA` + `think: false`.

**History:** Gemini free tier was used first and hit quotas; full reindex used **Ollama `qwen3-vl:8b`**. Prefer Metal (Apple Silicon Ollama.app); avoid Intel Homebrew Rosetta Ollama.

### Synonym expansion (search)

| Phase | Implementation | Model |
|-------|----------------|-------|
| Hard | `offlineExpandTerm` / `OFFLINE_SYNONYMS` | none |
| Smart | `expandSearchTerms({ llm: true })` or browser → Ollama then `expandMap` POST | **`OLLAMA_TEXT_MODEL`** default **`qwen3-vl:8b`** |

UI flow (`public/app.js`):

1. `GET /api/search?q=` (offline expand) → render immediately  
2. Background: local Ollama expand **or** `expand=llm` if server can reach model  
3. Append **only new** result ids (no reshuffle)

On Vercel, server-side `expand=llm` with localhost Ollama is **disabled** (`canServerLlmExpand`). Browser CORS: set `OLLAMA_ORIGINS` for the site origin.

Do **not** re-enable default slow LLM expand on every search request — it made the UI feel stuck (~seconds–10s+).

## Agent do / don’t

**Do**

- Work only under `krasiviyded-search`
- Keep resume-safe indexing and `messageLink`
- Prefer Ollama for vision unless user asks otherwise
- Keep search fast by default (offline expand); smart phase additive only
- Never commit `.env`, sessions, `firebase-service-account.json`, `data/images`, full `data/index.json` if huge/sensitive

**Don’t**

- Edit `telegram-monthly-top` for search features
- Put secrets in README/AGENTS
- Set package.json `"dev": "vercel dev"` (recursive trap with some CLIs)
- Assume Vercel Blob for bulk images (Hobby advanced ops / suspended store — use Firebase)

## Commands

```bash
npm install
npm run login
npm run index
npm run index -- --limit 20
npm run search:cli -- "парк, скамейка"
npm run firebase:upload
npx vercel dev --listen 3456
npx vercel deploy --prod
```

## Deploy notes

- `vercel.json`: `outputDirectory: public`, `includeFiles: data/index.json` on search/stats APIs
- Production images: Firebase `storage.googleapis.com/...` URLs in index
- Cool aliases used: `dedushki.vercel.app`, `poisk-dedushki.vercel.app`
- Closed `<dialog>` must stay `display: none` unless `[open]` (bare `display:flex` leaks into page flow)

## Language

- **Code, this file, README:** English  
- **Product UI + vision text:** Russian  
- **Tags:** bilingual RU+EN for search  

## Env cheat sheet

See `.env.example`. Critical: Telegram API, `VISION_PROVIDER` + Ollama models, optional `FIREBASE_STORAGE_BUCKET` + service account path (local scripts only).
