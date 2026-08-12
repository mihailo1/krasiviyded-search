# krasiviyded-search

Visual search over photos from the public Telegram channel **[@krasiviyded](https://t.me/krasiviyded)**.

Live: [dedushki.vercel.app](https://dedushki.vercel.app) · [poisk-dedushki.vercel.app](https://poisk-dedushki.vercel.app)

Type clothing, gait/pose, or place. **Comma = AND** (every term must match).

| Query | Meaning |
|-------|---------|
| `куртка` | jacket / coat-like clothing |
| `парк, скамейка` | park **and** bench |
| `кепка, идёт` | cap **and** walking |

## How it works

```
Telegram @krasiviyded
        │ GramJS (user session)
        ▼
  index-channel.js  ── vision model ──►  clothing / gait_pose / environment + tags
        │
        ▼
  data/index.json  +  images (Firebase Storage / local)
        │
        ▼
  Vercel UI + /api/search
        │
        └── browser ONNX model (synonyms, after page idle)
```

1. **Index (local script)** — download every photo, describe with a vision model, write structured fields + bilingual tags.
2. **Search** — fast offline RU↔EN map, then **on-device** synonym expand in the browser; extra hits are **appended** (no reshuffle).
3. **UI** — search grid, progressive images, lightbox, corner chip while the synonym model downloads.

## Models

### Indexing (vision — describe each photo)

| Setting | Default | Role |
|---------|---------|------|
| `VISION_PROVIDER` | **`ollama`** | Local by default |
| `OLLAMA_VISION_MODEL` | **`qwen3-vl:8b`** | Structured JSON: clothing, gait_pose, environment, tags |

Optional: Gemini (`gemini-2.5-flash`) or xAI (`grok-4.5`).

**In practice:** early Gemini free-tier trials; full reindex (~1482 photos) with **Ollama `qwen3-vl:8b`**.

Ollama is **only for indexing**, not for search synonyms.

### Search synonyms

| Phase | Mechanism | Model |
|-------|-----------|--------|
| **Hard** | Offline map `OFFLINE_SYNONYMS` in `src/lib/vision.js` | none |
| **Smart** | Transformers.js ONNX embeddings + domain lexicon (nearest neighbours) | **`Xenova/paraphrase-multilingual-MiniLM-L12-v2`** (q8, ~100–120 MB first download, then browser cache) |

- Loads **after** `window.load` + idle (does not block first paint).
- Fixed-width corner chip shows download progress / ready state; click opens an about dialog.
- **Caching:** ONNX weights via browser Cache API; lexicon embeddings in **IndexedDB** (so revisits skip re-download + re-embed).
- Server only receives an `expandMap` (list of synonym strings) — inference stays on the device.

No local Ollama / server LLM for synonym expand.

## Stack

- Node ≥ 20, ESM
- GramJS — Telegram scrape
- Ollama — **index vision only**
- Transformers.js + ONNX Runtime (WASM) — **browser synonyms**
- Firebase Storage — production images
- Vercel — static UI + serverless API

## Setup

```bash
git clone https://github.com/mihailo1/krasiviyded-search.git
cd krasiviyded-search
cp .env.example .env
# Telegram: API_ID, API_HASH, session via npm run login

# Vision for indexing only
ollama pull qwen3-vl:8b

npm install
```

### Index

```bash
npm run index -- --dry-run --limit 10
npm run index
npm run firebase:upload   # after Firebase service account
```

### Search locally

```bash
npm run search:cli -- "парк, скамейка"
npx vercel dev --listen 3456
```

## Deploy

1. `npx vercel --prod` with local `data/index.json` (gitignored; included via `vercel.json` `includeFiles`).
2. Image URLs in the index should be public (Firebase).

Do not commit secrets, sessions, service accounts, or image dumps.

## Layout

```
api/                 search, stats, media
public/              UI + browser-synonyms.js (ONNX expand)
src/lib/             vision (index), search, store, scrape, dedupe
src/scripts/         index-channel, login, firebase upload
AGENTS.md            notes for coding agents
```

## Env

See [`.env.example`](./.env.example).

| Variable | Role |
|----------|------|
| `API_ID` / `API_HASH` / session | Telegram scrape |
| `VISION_PROVIDER` | `ollama` \| `gemini` \| `xai` — **indexing** |
| `OLLAMA_HOST` / `OLLAMA_VISION_MODEL` | local vision for index |
| `FIREBASE_STORAGE_BUCKET` | production images |
| `CHANNEL_USERNAME` | default `krasiviyded` |

## License

MIT
