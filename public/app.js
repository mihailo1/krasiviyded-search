import {
  expandTermsViaBrowserModel,
  isBrowserModelReady,
  scheduleBrowserModelLoad,
  setStatusListener,
} from "./browser-synonyms.js?v=20260812k";

const form = document.getElementById("search-form");
const input = document.getElementById("q");
const qClear = document.getElementById("q-clear");
const goBtn = document.getElementById("go-btn");
const grid = document.getElementById("grid");
const statusEl = document.getElementById("status");
const meta = document.getElementById("meta");
const indexInfo = document.getElementById("index-info");
const hints = document.getElementById("hints");

const modelChip = document.getElementById("model-chip");
const modelChipBtn = document.getElementById("model-chip-btn");
const modelChipTitle = document.getElementById("model-chip-title");
const modelChipSub = document.getElementById("model-chip-sub");
const modelChipPct = document.getElementById("model-chip-pct");
const modelAbout = document.getElementById("model-about");
const modelAboutClose = document.getElementById("model-about-close");

function syncClearButton() {
  if (!qClear) return;
  qClear.hidden = !input.value.trim();
}

qClear?.addEventListener("click", () => {
  input.value = "";
  syncClearButton();
  searchGen += 1;
  grid.innerHTML = "";
  setStatus("");
  meta.textContent = "";
  lastResults = [];
  shownIds = [];
  const url = new URL(window.location.href);
  url.searchParams.delete("q");
  history.replaceState(null, "", url);
  input.focus();
});

const lightbox = document.getElementById("lightbox");
const lbMedia = document.getElementById("lb-media");
const lbImg = document.getElementById("lb-img");
const lbCaption = document.getElementById("lb-caption");
const lbDesc = document.getElementById("lb-desc");
const lbMore = document.getElementById("lb-more");
const lbTags = document.getElementById("lb-tags");
const lbLink = document.getElementById("lb-link");
const lbClose = document.getElementById("lb-close");
const lbBody = lightbox?.querySelector(".lb-body");

/** @type {object[]} */
let lastResults = [];
/** Shown card ids in order — never reshuffled on smart append */
let shownIds = [];
let debounceTimer = 0;
/** Bumps on every new search to drop stale smart responses */
let searchGen = 0;

/** Progressive image reveal: soft placeholder → blur-up → sharp */
function bindImageReveal(img, mediaEl) {
  if (!img) return;

  const markReady = () => {
    img.classList.add("is-loaded");
    mediaEl?.classList.add("is-ready");
  };

  const markError = () => {
    img.removeAttribute("src");
    img.classList.remove("is-loaded");
    mediaEl?.classList.remove("is-ready");
    mediaEl?.classList.add("no-img");
  };

  img.addEventListener("load", markReady, { once: true });
  img.addEventListener("error", markError, { once: true });

  if (img.complete && img.naturalWidth > 0) {
    markReady();
  } else if (img.complete && img.naturalWidth === 0 && img.getAttribute("src")) {
    markError();
  }
}

function showSearchSkeletons(count = 8) {
  grid.innerHTML = "";
  const frag = document.createDocumentFragment();
  for (let i = 0; i < count; i++) {
    const el = document.createElement("div");
    el.className = "card is-skeleton";
    el.style.animationDelay = `${i * 0.04}s`;
    el.setAttribute("aria-hidden", "true");
    el.innerHTML = `
      <div class="card-media"></div>
      <div class="card-body">
        <div class="skel-line w-full"></div>
        <div class="skel-line w-2-3"></div>
        <div class="skel-line w-1-2"></div>
      </div>
    `;
    frag.appendChild(el);
  }
  grid.appendChild(frag);
}

async function loadStats() {
  try {
    const res = await fetch("/api/stats");
    if (!res.ok) throw new Error("stats failed");
    const data = await res.json();
    const when = data.updatedAt
      ? new Date(data.updatedAt).toLocaleString("ru-RU", {
          day: "numeric",
          month: "short",
          year: "numeric",
        })
      : "—";
    indexInfo.textContent = `${data.photos || 0} фото · обновлён ${when}`;
  } catch {
    indexInfo.textContent = "индекс недоступен";
  }
}

function setStatus(text, isError = false) {
  if (!text) {
    statusEl.hidden = true;
    statusEl.textContent = "";
    return;
  }
  statusEl.hidden = false;
  statusEl.textContent = text;
  statusEl.classList.toggle("error", isError);
}

/**
 * @param {object} payload
 * @param {{ replace?: boolean, smart?: boolean, smartPending?: boolean, smartExtra?: number }} [opts]
 */
function updateMeta(payload, opts = {}) {
  const { terms, total, indexSize } = payload;
  const shown = shownIds.length;
  if (!shown && !total) {
    meta.textContent = indexSize
      ? `В индексе ${indexSize} фото`
      : "Индекс пуст — сначала запусти индексацию";
    return;
  }

  const parts = [
    `Найдено ${total ?? shown}`,
    `показано ${shown}`,
  ];
  if (terms?.length) parts.push(`«${terms.join(" + ")}»`);
  if (opts.smartPending) parts.push("уточняю синонимы…");
  else if (opts.smartExtra > 0) parts.push(`+${opts.smartExtra} по смыслу`);
  meta.textContent = parts.join(" · ");
}

function createCard(item, { smart = false, index = 0 } = {}) {
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = smart ? "card card-smart" : "card";
  btn.dataset.id = item.id;
  btn.style.animationDelay = smart
    ? `${Math.min(index, 10) * 0.05}s`
    : `${Math.min(index, 12) * 0.03}s`;
  const cardText = cardPreview(item);
  const src = item.imageUrl || "";
  const matchBits = (item.matched || []).join(" · ");
  btn.innerHTML = `
    <div class="card-media">
      <img alt="" loading="lazy" decoding="async" data-fallback="1" ${
        src ? `src="${escapeAttr(src)}"` : ""
      } />
      ${smart ? `<span class="card-smart-badge" title="Найдено через синонимы">≈</span>` : ""}
    </div>
    <div class="card-body">
      <p class="card-desc">${escapeHtml(cardText)}</p>
      <div class="card-match">${escapeHtml(matchBits)}</div>
    </div>
  `;
  const media = btn.querySelector(".card-media");
  const img = btn.querySelector("img");
  if (src) bindImageReveal(img, media);
  else media?.classList.add("no-img");
  btn.addEventListener("click", () => openLightbox(item));
  return btn;
}

/** Full replace (phase 1 hard results). */
function renderResults(payload) {
  const { results, terms } = payload;
  lastResults = results || [];
  shownIds = [];
  grid.innerHTML = "";

  if (!lastResults.length) {
    setStatus(
      terms?.length
        ? "Жёсткий поиск пуст — жду умные синонимы…"
        : "",
    );
    updateMeta(payload, { smartPending: true });
    return;
  }

  setStatus("");
  const frag = document.createDocumentFragment();
  lastResults.forEach((item, i) => {
    shownIds.push(item.id);
    frag.appendChild(createCard(item, { index: i }));
  });
  grid.appendChild(frag);
  updateMeta(payload, { smartPending: true });
}

/**
 * Append only new cards from smart phase — never reshuffle existing ones.
 * @param {object} payload
 * @param {number} maxExtra
 */
function appendSmartResults(payload, maxExtra = 24) {
  const existing = new Set(shownIds);
  const extras = (payload.results || []).filter((r) => !existing.has(r.id));
  if (!extras.length) {
    updateMeta(
      {
        ...payload,
        total: Math.max(payload.total || 0, shownIds.length),
      },
      { smartExtra: 0 },
    );
    if (!shownIds.length) {
      setStatus(
        "Ничего не нашлось. Попробуй другие слова или меньше условий через запятую.",
      );
    }
    return 0;
  }

  setStatus("");
  const toAdd = extras.slice(0, maxExtra);
  const frag = document.createDocumentFragment();
  toAdd.forEach((item, i) => {
    shownIds.push(item.id);
    lastResults.push(item);
    frag.appendChild(createCard(item, { smart: true, index: i }));
  });
  grid.appendChild(frag);

  updateMeta(
    {
      ...payload,
      // Prefer smart total if larger; otherwise hard+extras
      total: Math.max(payload.total || 0, shownIds.length),
    },
    { smartExtra: toAdd.length },
  );
  return toAdd.length;
}

function cardPreview(item) {
  const parts = [item.clothing, item.gait_pose, item.environment].filter(
    Boolean,
  );
  if (parts.length) return parts.join(" · ").slice(0, 160);
  return (item.description || item.caption || "—").slice(0, 160);
}

function formatDetail(item) {
  const blocks = [];
  if (item.clothing) blocks.push(`Одежда: ${item.clothing}`);
  if (item.gait_pose) blocks.push(`Походка / поза: ${item.gait_pose}`);
  if (item.environment) blocks.push(`Окружение: ${item.environment}`);
  if (blocks.length) return blocks.join("\n\n");
  return item.description || item.caption || "";
}

function setCaptionExpanded(expanded) {
  lbCaption?.classList.toggle("is-expanded", expanded);
  if (lbMore && !lbMore.hidden) {
    lbMore.textContent = expanded ? "свернуть" : "ещё";
    lbMore.setAttribute("aria-expanded", expanded ? "true" : "false");
  }
}

function syncCaptionOverflow() {
  if (!lbDesc || !lbMore || !lbCaption) return;
  // Measure clamp overflow while collapsed
  setCaptionExpanded(false);
  // force reflow for accurate scrollHeight
  void lbDesc.offsetHeight;
  const overflows = lbDesc.scrollHeight > lbDesc.clientHeight + 2;
  lbMore.hidden = !overflows;
  if (!overflows) setCaptionExpanded(false);
}

/**
 * Size dialog to image aspect ratio so the **entire** dialog (photo + tags + TG link)
 * fits on screen with no scroll.
 */
function fitLightboxToImage() {
  if (!lbImg || !lightbox) return;
  const nw = lbImg.naturalWidth;
  const nh = lbImg.naturalHeight;
  if (!nw || !nh) return;

  const pad = 16; // outer margin from viewport edges
  const maxW = Math.max(200, Math.min(window.innerWidth - pad, 1100));
  const maxDialogH = Math.max(220, window.innerHeight - pad);

  // Measure footer at target width (tags wrap depends on width)
  lightbox.style.width = `${maxW}px`;
  lightbox.style.maxWidth = `${maxW}px`;
  // temp image size so body can layout
  lbImg.style.width = `${maxW}px`;
  lbImg.style.height = "auto";
  lbImg.style.maxWidth = "none";
  lbImg.style.maxHeight = "none";
  void lightbox.offsetHeight;

  let bodyH = lbBody?.offsetHeight || 56;
  // safety: tags + link strip never claimed smaller than this
  bodyH = Math.max(bodyH, 48);

  let maxImgH = Math.max(120, maxDialogH - bodyH);
  let scale = Math.min(maxW / nw, maxImgH / nh);
  let w = Math.max(1, Math.round(nw * scale));
  let h = Math.max(1, Math.round(nh * scale));

  lbImg.style.width = `${w}px`;
  lbImg.style.height = `${h}px`;
  lightbox.style.width = `${w}px`;

  // Second pass: body height may change at final width; shrink photo if needed
  void lightbox.offsetHeight;
  bodyH = Math.max(lbBody?.offsetHeight || 56, 48);
  maxImgH = Math.max(120, maxDialogH - bodyH);
  if (h > maxImgH) {
    scale = Math.min(maxW / nw, maxImgH / nh);
    w = Math.max(1, Math.round(nw * scale));
    h = Math.max(1, Math.round(nh * scale));
    lbImg.style.width = `${w}px`;
    lbImg.style.height = `${h}px`;
    lightbox.style.width = `${w}px`;
  }

  // Final guard: if dialog still overflows, scale down proportionally
  void lightbox.offsetHeight;
  const dialogH = lightbox.offsetHeight;
  if (dialogH > maxDialogH && dialogH > 0) {
    const f = maxDialogH / dialogH;
    w = Math.max(1, Math.round(w * f));
    h = Math.max(1, Math.round(h * f));
    lbImg.style.width = `${w}px`;
    lbImg.style.height = `${h}px`;
    lightbox.style.width = `${w}px`;
  }
}

function resetLightboxSize() {
  if (lbImg) {
    lbImg.style.width = "";
    lbImg.style.height = "";
    lbImg.style.maxWidth = "";
    lbImg.style.maxHeight = "";
  }
  if (lightbox) {
    lightbox.style.width = "";
    lightbox.style.maxWidth = "";
  }
}

/** Page scroll lock while modal is open (iOS-friendly). */
let _lbScrollY = 0;
let _lbScrollLocked = false;

function lockPageScroll() {
  if (_lbScrollLocked) return;
  _lbScrollLocked = true;
  _lbScrollY = window.scrollY || document.documentElement.scrollTop || 0;
  document.documentElement.classList.add("lb-open");
  document.body.classList.add("lb-open");
  document.body.style.top = `-${_lbScrollY}px`;
}

function unlockPageScroll() {
  if (!_lbScrollLocked) return;
  _lbScrollLocked = false;
  document.documentElement.classList.remove("lb-open");
  document.body.classList.remove("lb-open");
  document.body.style.top = "";
  window.scrollTo(0, _lbScrollY);
}

function openLightbox(item) {
  lightbox?.classList.remove("is-closing", "is-photo-ready");
  lbImg.classList.remove("is-loaded");
  lbMedia?.classList.remove("is-ready", "no-img");
  // restart photo transition even if browser cached the decode
  void lbImg.offsetWidth;
  lbImg.removeAttribute("src");
  resetLightboxSize();
  setCaptionExpanded(false);
  if (lbMore) lbMore.hidden = true;

  const src = item.imageUrl || "";
  lbImg.alt = item.clothing || item.description || "";
  lbDesc.textContent = formatDetail(item);
  lbTags.innerHTML = (item.tags || [])
    .slice(0, 14)
    .map((t) => `<span>${escapeHtml(t)}</span>`)
    .join("");
  lbLink.href = item.messageLink || "#";

  const afterReady = () => {
    fitLightboxToImage();
    requestAnimationFrame(() => {
      fitLightboxToImage(); // remeasure body after width change
      syncCaptionOverflow();
    });
  };

  const revealPhoto = () => {
    // double-rAF so layout/size settles before transition starts
    requestAnimationFrame(() => {
      afterReady();
      requestAnimationFrame(() => {
        lbImg.classList.add("is-loaded");
        lbMedia?.classList.add("is-ready");
        lightbox?.classList.add("is-photo-ready");
        syncCaptionOverflow();
      });
    });
  };

  if (src) {
    const onLoad = () => revealPhoto();
    const onErr = () => {
      lbMedia?.classList.add("no-img");
      lightbox?.classList.add("is-photo-ready");
      resetLightboxSize();
      requestAnimationFrame(syncCaptionOverflow);
    };
    lbImg.addEventListener("load", onLoad, { once: true });
    lbImg.addEventListener("error", onErr, { once: true });
    lbImg.src = src;
    if (lbImg.complete && lbImg.naturalWidth > 0) onLoad();
  } else {
    lightbox?.classList.add("is-photo-ready");
    requestAnimationFrame(syncCaptionOverflow);
  }

  lockPageScroll();
  if (typeof lightbox.showModal === "function") lightbox.showModal();
  else lightbox.setAttribute("open", "");
}

function closeLightbox() {
  if (!lightbox || lightbox.classList.contains("is-closing")) return;
  setCaptionExpanded(false);

  let done = false;
  const finish = () => {
    if (done) return;
    done = true;
    resetLightboxSize();
    lightbox.classList.remove("is-closing", "is-photo-ready");
    lbImg.classList.remove("is-loaded");
    lbMedia?.classList.remove("is-ready");
    if (lightbox.open) lightbox.close();
    else lightbox.removeAttribute("open");
    unlockPageScroll();
  };

  // Skip exit anim if already closed or reduced motion
  const prefersReduce =
    typeof matchMedia === "function" &&
    matchMedia("(prefers-reduced-motion: reduce)").matches;
  if (!lightbox.open || prefersReduce) {
    finish();
    return;
  }

  lightbox.classList.add("is-closing");
  const onEnd = (e) => {
    if (e.target !== lightbox) return;
    lightbox.removeEventListener("animationend", onEnd);
    finish();
  };
  lightbox.addEventListener("animationend", onEnd);
  // safety if animationend doesn't fire
  setTimeout(finish, 280);
}

// Escape / cancel closes via native dialog — unlock scroll
lightbox?.addEventListener("close", () => {
  lightbox.classList.remove("is-closing", "is-photo-ready");
  unlockPageScroll();
});
lightbox?.addEventListener("cancel", (e) => {
  // use our animated close instead of instant native cancel when possible
  e.preventDefault();
  closeLightbox();
});

window.addEventListener("resize", () => {
  if (lightbox?.open && lbImg?.naturalWidth) fitLightboxToImage();
});

lbMore?.addEventListener("click", (e) => {
  e.stopPropagation();
  const open = !lbCaption?.classList.contains("is-expanded");
  setCaptionExpanded(open);
});

lbClose.addEventListener("click", closeLightbox);
lightbox.addEventListener("click", (e) => {
  if (e.target === lightbox) closeLightbox();
});
lightbox.addEventListener("close", () => setCaptionExpanded(false));

/** Re-search with client-provided synonym map (from on-device ONNX model). */
async function fetchSmartWithMap(query, expandMap) {
  const res = await fetch("/api/search", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ q: query, limit: 48, expandMap }),
  });
  if (!res.ok) return null;
  return res.json();
}

/**
 * Smart synonyms: only on-device browser model (no Ollama).
 * Append-only — never reshuffles hard results.
 */
async function runSmartPhase(query, gen, hardPayload) {
  const terms = hardPayload.terms || [];
  const expandMap = await expandTermsViaBrowserModel(terms);
  if (gen !== searchGen) return;

  if (!expandMap) {
    updateMeta(
      {
        terms: hardPayload.terms,
        total: hardPayload.total,
        indexSize: hardPayload.indexSize,
      },
      { smartExtra: 0 },
    );
    if (!shownIds.length) {
      setStatus(
        "Ничего не нашлось. Попробуй другие слова или меньше условий через запятую.",
      );
    }
    return;
  }

  const smart = await fetchSmartWithMap(query, expandMap);
  if (gen !== searchGen) return;
  if (!smart) {
    updateMeta(hardPayload, { smartExtra: 0 });
    return;
  }

  // If hard was empty, first paint smart as full replace (nothing to preserve)
  if (!shownIds.length) {
    lastResults = smart.results || [];
    shownIds = [];
    grid.innerHTML = "";
    if (!lastResults.length) {
      setStatus(
        "Ничего не нашлось. Попробуй другие слова или меньше условий через запятую.",
      );
      updateMeta(smart, { smartExtra: 0 });
      return;
    }
    setStatus("");
    const frag = document.createDocumentFragment();
    lastResults.forEach((item, i) => {
      shownIds.push(item.id);
      frag.appendChild(createCard(item, { smart: true, index: i }));
    });
    grid.appendChild(frag);
    updateMeta(smart, { smartExtra: lastResults.length });
    return;
  }

  appendSmartResults(smart);
}

function openModelAbout() {
  if (!modelAbout) return;
  lockPageScroll();
  if (typeof modelAbout.showModal === "function") modelAbout.showModal();
  else modelAbout.setAttribute("open", "");
}

function closeModelAbout() {
  if (!modelAbout) return;
  if (modelAbout.open) modelAbout.close();
  else modelAbout.removeAttribute("open");
  // only unlock if photo lightbox is not open
  if (!lightbox?.open) unlockPageScroll();
}

function updateModelChip(st, detail = "") {
  if (!modelChip) return;
  modelChip.hidden = false;
  modelChip.dataset.state = st;
  modelChip.classList.toggle("is-ready", st === "ready");
  modelChip.classList.toggle("is-error", st === "error");

  if (st === "idle") {
    modelChip.hidden = true;
    return;
  }

  if (st === "loading") {
    if (modelChipTitle) modelChipTitle.textContent = "Синонимы";
    if (modelChipSub) {
      modelChipSub.textContent =
        detail && !String(detail).includes("%") && detail.length < 28
          ? detail
          : "скачиваем on-device модель";
    }
    if (modelChipPct) {
      const m = String(detail).match(/(\d+)\s*%/);
      // only show digits when we have a real percent — no ellipsis filler
      if (m) {
        modelChipPct.textContent = `${m[1]}%`;
        modelChipPct.hidden = false;
      } else {
        modelChipPct.textContent = "";
        modelChipPct.hidden = true;
      }
    }
    return;
  }

  if (st === "ready") {
    if (modelChipTitle) modelChipTitle.textContent = "Синонимы готовы";
    if (modelChipSub) {
      modelChipSub.textContent = detail?.includes("кэш")
        ? "поиск расширен · кэш"
        : "поиск расширен";
    }
    if (modelChipPct) {
      modelChipPct.textContent = "✓";
      modelChipPct.hidden = false;
    }
    return;
  }

  if (st === "error") {
    if (modelChipTitle) modelChipTitle.textContent = "Синонимы offline";
    if (modelChipSub) modelChipSub.textContent = "жёсткий поиск всё ещё работает";
    if (modelChipPct) {
      modelChipPct.textContent = "!";
      modelChipPct.hidden = false;
    }
  }
}

async function runSearch(q) {
  const query = (q ?? input.value).trim();
  if (!query) {
    searchGen += 1;
    grid.innerHTML = "";
    setStatus("");
    meta.textContent = "";
    lastResults = [];
    shownIds = [];
    return;
  }

  const gen = ++searchGen;
  goBtn.disabled = true;
  setStatus("");
  meta.textContent = "Ищем…";
  showSearchSkeletons(8);

  try {
    // Phase 1 — hard / offline synonyms (fast)
    const url = `/api/search?q=${encodeURIComponent(query)}&limit=48`;
    const res = await fetch(url);
    const data = await res.json();
    if (gen !== searchGen) return;
    if (!res.ok) throw new Error(data.error || "Search failed");

    renderResults(data);
    goBtn.disabled = false;

    // Phase 2 — on-device ONNX synonyms; only append, never reshuffle
    runSmartPhase(query, gen, data).catch(() => {
      if (gen === searchGen) {
        updateMeta(data, { smartExtra: 0 });
        if (!shownIds.length) {
          setStatus(
            "Ничего не нашлось. Попробуй другие слова или меньше условий через запятую.",
          );
        }
      }
    });
  } catch (err) {
    if (gen !== searchGen) return;
    setStatus(err.message || "Ошибка поиска", true);
    grid.innerHTML = "";
    meta.textContent = "";
    goBtn.disabled = false;
  }
}

form.addEventListener("submit", (e) => {
  e.preventDefault();
  const q = input.value.trim();
  const url = new URL(window.location.href);
  if (q) url.searchParams.set("q", q);
  else url.searchParams.delete("q");
  history.replaceState(null, "", url);
  runSearch(q);
});

input.addEventListener("input", () => {
  syncClearButton();
  clearTimeout(debounceTimer);
  const v = input.value.trim();
  if (!v) {
    searchGen += 1;
    grid.innerHTML = "";
    setStatus("");
    meta.textContent = "";
    lastResults = [];
    shownIds = [];
    return;
  }
  if (v.length < 2) return;
  debounceTimer = setTimeout(() => runSearch(v), 280);
});

hints.addEventListener("click", (e) => {
  const btn = e.target.closest("button[data-q]");
  if (!btn) return;
  input.value = btn.dataset.q;
  form.requestSubmit();
});

function escapeHtml(s) {
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function escapeAttr(s) {
  return escapeHtml(s).replace(/'/g, "&#39;");
}

// Boot
loadStats();
setStatusListener((st, detail) => updateModelChip(st, detail));
modelChipBtn?.addEventListener("click", openModelAbout);
modelAboutClose?.addEventListener("click", closeModelAbout);
modelAbout?.addEventListener("click", (e) => {
  if (e.target === modelAbout) closeModelAbout();
});
modelAbout?.addEventListener("close", () => {
  if (!lightbox?.open) unlockPageScroll();
});
modelAbout?.addEventListener("cancel", (e) => {
  e.preventDefault();
  closeModelAbout();
});
// Heavy ONNX weights only after page load + idle
scheduleBrowserModelLoad();

const initial = new URLSearchParams(location.search).get("q");
if (initial) {
  input.value = initial;
  syncClearButton();
  runSearch(initial);
} else {
  syncClearButton();
  input.focus();
}
