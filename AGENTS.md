# AGENTS.md — krasiviyded-search

Guidance for coding agents working in **this repo only**.

## Purpose

Visual search for photos from public Telegram **[@krasiviyded](https://t.me/krasiviyded)**.

| Query | Meaning |
|-------|---------|
| `парк` | park / environment match |
| `парк, скамейка` | **AND** — both terms |

## Sibling project

Do **not** implement search features in `telegram-monthly-top`. Optional: reuse Telegram session via `SESSION_PATH`.

## Architecture

```
Telegram → index-channel (vision) → index.json + images (Firebase)
                ↓
         Vercel UI + /api/search
                ↓
         browser ONNX synonym expand (after idle)
```

| Piece | Path | Notes |
|-------|------|--------|
| Indexer | `src/scripts/index-channel.js` | Resume-safe |
| Vision (index) | `src/lib/vision.js` | Ollama / Gemini / xAI |
| Search | `src/lib/search.js` | offline expand + `expandMap` from browser |
| Browser synonyms | `public/browser-synonyms.js` | Transformers.js ONNX MiniLM |
| UI | `public/app.js`, chip + about dialog | No Ollama for search |

## Models

### Indexing (vision)

| Env | Default |
|-----|---------|
| `VISION_PROVIDER` | `ollama` |
| `OLLAMA_VISION_MODEL` | `qwen3-vl:8b` |

Schema: `clothing`, `gait_pose`, `environment`, `tags`. Prefer Apple Silicon Metal Ollama for index runs.

### Search synonyms — **no Ollama**

| Phase | Implementation |
|-------|----------------|
| Hard | `OFFLINE_SYNONYMS` / `offlineExpandTerm` |
| Smart | `expandTermsViaBrowserModel` → `POST { expandMap }` → append-only results |

Model: **`Xenova/paraphrase-multilingual-MiniLM-L12-v2`** (q8 ONNX via `@huggingface/transformers`, ~100–120 MB once, browser cache).

Load: `scheduleBrowserModelLoad()` after `window.load` + idle. Fixed-width UI chip `#model-chip` + about `#model-about` (page scroll locked while open).

Caching: Transformers.js `env.useBrowserCache` for weights; lexicon vectors in IndexedDB (`krasiviyded-synonyms`). Bump `BANK_CACHE_VERSION` when lexicon/model changes. Progress UI must not look like a full re-download on cache hits.

**Do not** reintroduce local Ollama or server `expand=llm` for the product search UI.

## Agent do / don’t

**Do**

- Keep hard search instant; smart phase additive only
- Keep model load off the critical path
- Preserve `messageLink`, resume-safe index, Firebase URLs

**Don’t**

- Use Ollama for synonym expand in UI
- Commit `.env`, sessions, service accounts, `data/images`, full index if huge
- Set package.json `"dev": "vercel dev"` (recursive trap)

## Commands

```bash
npm install
npm run index
npm run search:cli -- "парк"
npx vercel dev --listen 3456
npx vercel deploy --prod
```

## Language

- Code / this file / README: English  
- Product UI + vision text: Russian  
- Tags: bilingual RU+EN  
