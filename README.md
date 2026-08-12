# krasiviyded-search

Visual search over photos from the public Telegram channel **[@krasiviyded](https://t.me/krasiviyded)**.

Live example: [dedushki.vercel.app](https://dedushki.vercel.app) · [poisk-dedushki.vercel.app](https://poisk-dedushki.vercel.app)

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
  Vercel (public UI + /api/search)  ── optional local Ollama for smart synonyms
```

1. **Index (local script)** — download every photo (album slots included), describe with a vision model, write structured fields + bilingual tags into `data/index.json`.
2. **Search (API)** — offline RU↔EN synonym map first (fast), then optional **local model** expansion; results are scored on precomputed `searchText`.
3. **UI** — dark search grid, progressive image load, lightbox with caption overlay and Telegram deep-link.

## Models

### Indexing (vision / describe each photo)

| Setting | Default | Role |
|---------|---------|------|
| `VISION_PROVIDER` | **`ollama`** | Local by default |
| `OLLAMA_VISION_MODEL` | **`qwen3-vl:8b`** | Structured JSON: clothing, gait_pose, environment, tags |

Optional providers (same schema):

| Provider | Env | Typical model |
|----------|-----|----------------|
| Google Gemini | `VISION_PROVIDER=gemini` | `gemini-2.5-flash` |
| xAI / SpaceXAI | `VISION_PROVIDER=xai` | `grok-4.5` |

**What was used in practice**

- Early experiments: **Gemini 2.5 Flash** (hit free-tier quotas quickly).
- Full channel reindex (~1482 photos): local **Ollama `qwen3-vl:8b`** (Apple Silicon Metal recommended).

### Search synonyms

Search is **two-phase** so the UI never waits on the model:

| Phase | Mechanism | Model |
|-------|-----------|--------|
| **Hard (always)** | Offline RU↔EN map in `src/lib/vision.js` (`OFFLINE_SYNONYMS`) | none (~50–100 ms) |
| **Smart (optional)** | Expand terms via chat JSON, then re-search; **only new cards are appended** | local Ollama |

Default smart model:

| Env | Default |
|-----|---------|
| `OLLAMA_TEXT_MODEL` | **`qwen3-vl:8b`** (same install; can be a smaller text model) |

How the browser reaches the model:

1. Prefer **browser → `http://127.0.0.1:11434`** (works even when the site is on Vercel, if Ollama is on the user’s machine and CORS allows the site origin).
2. Fallback: server `?expand=llm` when Ollama is reachable from the Node process (e.g. `vercel dev`). On Vercel + localhost Ollama this is skipped on purpose.

Not used for search ranking: embeddings / vector DB. Matching is **substring over expanded variants** on `searchText`, plus near-duplicate suppression (file hash + clothing text).

## Stack

- Node ≥ 20, ESM
- [GramJS `telegram`](https://github.com/gram-js/gramjs) — channel history + download
- [Ollama](https://ollama.com) — default local vision + synonym expand
- Optional Gemini / xAI for vision
- [Firebase Storage](https://firebase.google.com/docs/storage) — production images (public URLs)
- Optional Vercel Blob / Cloudflare R2 (legacy / alternate)
- Static UI `public/` + Vercel serverless `api/`

## Setup

```bash
git clone https://github.com/mihailo1/krasiviyded-search.git
cd krasiviyded-search
cp .env.example .env
# fill API_ID, API_HASH; session via npm run login or SESSION_PATH

# Local vision (default)
# brew install ollama  OR use Ollama.app (Apple Silicon)
ollama pull qwen3-vl:8b

npm install
```

### Index the channel

```bash
npm run index -- --dry-run --limit 10   # no vision
npm run index -- --limit 30
npm run index                           # full; skips existing ids
npm run index:fresh                     # backup + reindex schema
```

Photos store **clothing**, **gait_pose**, **environment** + bilingual **tags**. Progress is checkpointed after every photo.

Upload images to Firebase (after service account + Blaze bucket):

```bash
npm run firebase:upload
```

### Search locally

```bash
npm run search:cli -- "парк, скамейка"
npx vercel dev --listen 3456
```

For smart synonyms from the **deployed** site, run Ollama locally and allow origins, e.g.:

```bash
OLLAMA_ORIGINS="https://dedushki.vercel.app,http://localhost:*" ollama serve
```

Optional UI overrides:

```js
localStorage.setItem("ollamaTextModel", "qwen3-vl:8b")
localStorage.setItem("ollamaHost", "http://127.0.0.1:11434")
```

## Deploy (Vercel)

1. `npx vercel` / link project.
2. Deploy with local `data/index.json` included via `vercel.json` `includeFiles` (index is gitignored — upload from the machine that built it).
3. Images should be public Firebase (or other) URLs inside the index — not `/api/media` on Hobby.

**Do not** commit secrets, Telegram sessions, service accounts, or raw image dumps.

## Project layout

```
api/                 search, stats, local media fallback
public/              UI (app.js, styles.css)
src/lib/             config, vision, search, store, scrape, dedupe, firebase
src/scripts/         index-channel, login, firebase upload, search-cli
data/                index + images (gitignored)
AGENTS.md            notes for coding agents
```

## Env reference

See [`.env.example`](./.env.example).

| Variable | Role |
|----------|------|
| `API_ID` / `API_HASH` | Telegram user API |
| `STRING_SESSION` / `SESSION_PATH` | User session for scrape |
| `VISION_PROVIDER` | `ollama` (default) \| `gemini` \| `xai` |
| `OLLAMA_HOST` | default `http://127.0.0.1:11434` |
| `OLLAMA_VISION_MODEL` | default `qwen3-vl:8b` — **indexing** |
| `OLLAMA_TEXT_MODEL` | default `qwen3-vl:8b` — **synonym expand** |
| `GEMINI_*` / `XAI_*` | optional cloud providers |
| `FIREBASE_STORAGE_BUCKET` | production image host |
| `CHANNEL_USERNAME` | default `krasiviyded` |

## Notes

- Albums: one index row per photo (`messageId_photoIndex`); `mediaGroupId` is kept for grouping.
- Dedupe: exact `contentHash` + near-identical clothing text in search results.
- Related automation bot lives in a separate repo (`telegram-monthly-top`); this app is **read-only search**.

## License

MIT
