// Greek TV & Radio - grid, search, guide overlay and player.

// Module-relative, which resolves the same from a /c/<slug> deep link and from
// the GitHub Pages copy under /greektv/app/.
import { CHANNELS, CATEGORIES, CATEGORY_ORDER, RELAY_ONLY_HOSTS } from "./channels.js";
import { RESOLVERS, acceptableUrl } from "./resolvers.js";
import { logoFor } from "./logos.js";

const EPG_REFRESH_MS = 5 * 60 * 1000;
const TICK_MS = 30 * 1000;
// Tracks change far faster than programmes, but each poll reads a live stream
// server-side, so this is as tight as is polite to the stations.
const SONG_REFRESH_MS = 35 * 1000;

/* The GitHub Pages copy (built by .github/workflows/pages.yml) is plain files
   with no server behind it: no /api/*, so no programme guide, song titles,
   relay or server-side resolve, and no /c/<slug> rewrite, so channel links
   use #ch=<slug>. Everything that plays straight from the browser still does.
   That build marks index.html with <meta name="greektv-static">. */
const STATIC = Boolean(document.querySelector('meta[name="greektv-static"]'));
/** The app's own address: "/" on the server, /greektv/app/ on Pages. */
const HOME = STATIC ? new URL("./", import.meta.url).pathname : "/";

/* iPhone, iPad and iPod. iPadOS asks for desktop sites and reports itself as a
   Mac, so a touch screen is what gives it away. Every iOS browser is WebKit
   underneath, so this covers Chrome and Firefox there too. */
const IS_IOS = /iphone|ipad|ipod/i.test(navigator.userAgent) ||
  (/mac/i.test(navigator.platform || "") && navigator.maxTouchPoints > 1);
// Extra rounds a failing stream gets (after the direct try and the relay)
// before the player shows the channel's page instead. Public hosts drop the odd
// request, so one bad answer is not a verdict.
const STREAM_RETRIES = 2;
const STREAM_RETRY_DELAY_MS = 1500;

/* ---------------------------------------------------------------- storage */
// Any of these can throw (private windows, blocked site data), so every access
// is guarded and the page renders correctly when storage is unavailable.
const store = {
  get(key, fallback) {
    try {
      const raw = localStorage.getItem(key);
      return raw ? JSON.parse(raw) : fallback;
    } catch {
      return fallback;
    }
  },
  set(key, value) {
    try {
      localStorage.setItem(key, JSON.stringify(value));
    } catch {
      /* nothing to do - favourites are a convenience, not state we own */
    }
  },
};

const favs = new Set(Array.isArray(store.get("greektv.favs", [])) ? store.get("greektv.favs", []) : []);

/* Older versions remembered failed streams under greektv.deadStreams and sent
   the next visit straight to the embedded page. Every open now tries the direct
   stream first, so drop what they left behind. */
try {
  localStorage.removeItem("greektv.deadStreams");
} catch {
  // Storage blocked - nothing was saved there either.
}

/** True when we expect this channel to play video rather than an embed. */
const playsDirect = (ch) => Boolean(ch.stream);
const directCount = () => CHANNELS.filter(playsDirect).length;

/** Hostname of the page a channel links out to, for labels. */
const siteHost = (ch) => new URL(ch.watchUrl).hostname.replace(/^www./, "");

/** The card/switcher tag: LIVE, WEB (embedded page), or N/A (nothing works). */
const tagFor = (ch) =>
  playsDirect(ch) ? { cls: "live", text: "LIVE" }
  : ch.unavailable ? { cls: "na", text: "N/A" }
  : { cls: "web", text: "WEB" };

/* ------------------------------------------------------------ text utils */
// Greek keyboard -> Latin, so typing "σκαι" finds "Skai".
const GREEK_LATIN = {
  α: "a", β: "v", γ: "g", δ: "d", ε: "e", ζ: "z", η: "i", θ: "th", ι: "i",
  κ: "k", λ: "l", μ: "m", ν: "n", ξ: "x", ο: "o", π: "p", ρ: "r", σ: "s",
  ς: "s", τ: "t", υ: "y", φ: "f", χ: "ch", ψ: "ps", ω: "o",
};

const fold = (s) => s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();
const latinise = (s) => fold(s).replace(/[α-ως]/g, (c) => GREEK_LATIN[c] || c);

const STOPWORDS = new Set(["of", "the", "tv", "and", "la", "de", "channel"]);
function initials(name) {
  const words = name.replace(/[^\p{L}\p{N} ]/gu, " ").split(/\s+/).filter(Boolean);
  const meaty = words.filter((w) => !STOPWORDS.has(w.toLowerCase()));
  const use = meaty.length ? meaty : words;
  if (!use.length) return "TV";
  if (use.length === 1) return use[0].slice(0, 2).toUpperCase();
  return (use[0][0] + use[1][0]).toUpperCase();
}

const clock = (ms) =>
  new Date(ms).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false });

for (const ch of CHANNELS) {
  ch.searchKey = `${fold(ch.name)} ${ch.slug.replace(/-/g, " ")}`;
  ch.initials = initials(ch.name);
  ch.logo = logoFor(ch);
}

/**
 * Dress a plate with the channel's logo, falling back to its initials.
 *
 * The initials are written first and always, and the class that hides them goes
 * on only when the image has decoded, so a plate shows letters while the file
 * loads and keeps them if it never arrives. `plate` is the tile; `ini` is
 * whatever element holds the letters, which on a card is a child because the
 * plate also carries the play overlay.
 */
function paintPlate(plate, ch, ini = plate) {
  const stale = plate.querySelector("img.lg");
  if (stale) stale.remove();
  plate.classList.remove("has-logo");
  ini.textContent = ch.initials;
  if (!ch.logo) return;

  const img = document.createElement("img");
  img.className = ch.logo.wide ? "lg wide" : "lg";
  img.alt = "";
  img.loading = "lazy";
  img.decoding = "async";
  img.addEventListener("load", () => plate.classList.add("has-logo"));
  // A logo that will not load is not worth a broken-image glyph; the initials
  // are already underneath it.
  img.addEventListener("error", () => img.remove());
  img.src = ch.logo.url;
  plate.appendChild(img);
}

/* ------------------------------------------------------------------ state */
const state = {
  query: "",
  category: null,
  sort: "cat",
  onlyPlayable: false,
  onlyGuide: false,
};

/** channel id -> { now, next } from /api/epg */
let guide = new Map();
let guideMeta = null;

function visible() {
  const raw = state.query.trim();
  const terms = [];
  if (raw) {
    terms.push(fold(raw));
    const lat = latinise(raw);
    if (lat !== fold(raw)) terms.push(lat);
  }

  return CHANNELS.filter((ch) => {
    if (state.category !== null && ch.cat !== state.category) return false;
    if (state.onlyPlayable && !playsDirect(ch)) return false;
    if (state.onlyGuide && !guide.has(ch.id)) return false;
    if (!terms.length) return true;
    return terms.some((t) => ch.searchKey.includes(t));
  });
}

/* ------------------------------------------------------------------ cards */
const out = document.getElementById("out");
const countEl = document.getElementById("count");

function card(ch) {
  const cat = CATEGORIES[ch.cat];
  const el = document.createElement("article");
  el.className = "ch";
  el.style.setProperty("--h", cat.hue);
  el.dataset.id = ch.id;

  // The whole card opens the in-page player. The small ↗ is the only way out
  // to greektv.live, so an ordinary click never navigates the tab away.
  el.innerHTML =
    `<button class="hit" type="button"></button>` +
    `<span class="plate" aria-hidden="true">` +
      `<span class="ini"></span>` +
      `<span class="play"><svg><use href="#i-play"/></svg></span>` +
    `</span>` +
    `<span class="info">` +
      `<span class="nm"></span>` +
      `<span class="sub">` +
        `<span class="cn"></span><span>${cat.label}</span>` +
        `<span class="${tagFor(ch).cls}">${tagFor(ch).text}</span>` +
      `</span>` +
      `<span class="now none">—</span>` +
    `</span>` +
    `<span class="acts">` +
      `<a class="ext" target="_blank" rel="noopener"><svg aria-hidden="true"><use href="#i-ext"/></svg></a>` +
      `<button class="fav" type="button"><svg><use href="#i-star-o"/></svg></button>` +
    `</span>` +
    `<span class="prog" hidden><span class="track"><span class="fill"></span></span><span class="times"></span></span>`;

  paintPlate(el.querySelector(".plate"), ch, el.querySelector(".ini"));
  el.querySelector(".nm").textContent = ch.name;
  el.querySelector(".cn").textContent = String(ch.id).padStart(3, "0");

  const hit = el.querySelector(".hit");
  hit.setAttribute("aria-label", `Παρακολούθηση ${ch.name}`);
  hit.addEventListener("click", () => (player.hasAttribute("open") ? loadChannel(ch) : openPlayer(ch)));

  const ext = el.querySelector(".ext");
  ext.href = ch.watchUrl;
  ext.setAttribute("aria-label", `${ch.name} στο ${siteHost(ch)}`);
  ext.title = `Άνοιγμα στο ${siteHost(ch)}`;
  ext.addEventListener("click", (ev) => ev.stopPropagation());

  const star = el.querySelector(".fav");
  paintFav(star, favs.has(ch.id));
  star.addEventListener("click", (ev) => {
    ev.preventDefault();
    ev.stopPropagation();
    const on = !favs.has(ch.id);
    if (on) favs.add(ch.id);
    else favs.delete(ch.id);
    store.set("greektv.favs", [...favs]);
    paintFav(star, on);
    if (playing && playing.id === ch.id) paintPlayerFav();
    if (state.sort === "cat") render();
    // The reel puts favourites first, so a docked player's zapping follows.
    else if (playing) buildSwitcher();
  });

  paintNow(el, ch);
  return el;
}

function paintFav(btn, on) {
  btn.setAttribute("aria-pressed", on ? "true" : "false");
  btn.setAttribute("aria-label", on ? "Αφαίρεση από τα αγαπημένα" : "Προσθήκη στα αγαπημένα");
  btn.querySelector("use").setAttribute("href", on ? "#i-star" : "#i-star-o");
}

/** Write the now-playing line and progress bar into an existing card. */
function paintNow(el, ch) {
  const nowEl = el.querySelector(".now");
  const progEl = el.querySelector(".prog");

  // Radio is not in Digea's guide and never will be, so the song takes the slot
  // the programme title would occupy. There is no progress bar to draw.
  if (ch.audio) {
    const song = songs.get(ch.id);
    progEl.hidden = true;
    nowEl.className = song && song.text ? "now" : "now none";
    nowEl.textContent = song && song.text ? song.text : "—";
    nowEl.title = song && song.text ? song.text : "";
    return;
  }

  const entry = guide.get(ch.id);
  const now = entry && entry.now;

  if (!now) {
    nowEl.className = "now none";
    nowEl.textContent = guideMeta ? "Χωρίς πρόγραμμα" : "—";
    nowEl.title = guideMeta
      ? "Αυτό το κανάλι δεν καλύπτεται από τον οδηγό της Digea."
      : "";
    progEl.hidden = true;
    return;
  }

  nowEl.className = "now";
  nowEl.innerHTML = `<span class="t"></span>${now.rating ? '<span class="rating"></span>' : ""}`;
  nowEl.querySelector(".t").textContent = now.title;
  nowEl.title = now.title;
  if (now.rating) nowEl.querySelector(".rating").textContent = now.rating;

  progEl.hidden = false;
  const pct = typeof now.progress === "number" ? now.progress : 0;
  progEl.querySelector(".fill").style.width = `${pct}%`;
  progEl.querySelector(".times").textContent = `${clock(now.start)}–${clock(now.stop)}`;
}

function section(title, hue, list) {
  const sec = document.createElement("section");
  sec.className = "sec";
  const head = document.createElement("div");
  head.className = "sechead";
  if (hue !== null) head.style.setProperty("--h", hue);
  head.innerHTML =
    (hue !== null ? '<span class="dot"></span>' : "") +
    '<h2></h2><span class="rule"></span><span class="n"></span>';
  head.querySelector("h2").textContent = title;
  head.querySelector(".n").textContent = list.length;
  sec.appendChild(head);

  const grid = document.createElement("div");
  grid.className = "grid";
  for (const ch of list) grid.appendChild(card(ch));
  sec.appendChild(grid);
  return sec;
}

function render() {
  const list = visible();

  // Counts derive from the same data the cards do, so they are
  // refreshed here rather than by each caller - the two can't drift apart.
  // Before the early return below, so an empty result still updates them.
  refreshCounts();

  countEl.innerHTML = "";
  const strong = document.createElement("b");
  strong.textContent = list.length;
  countEl.append(
    strong,
    document.createTextNode(
      ` ${list.length === 1 ? "κανάλι" : "κανάλια"}` +
        (state.category !== null ? ` · ${CATEGORIES[state.category].label}` : "") +
        (state.query.trim() ? ` · "${state.query.trim()}"` : "")
    )
  );

  if (!list.length) {
    out.innerHTML = "";
    const empty = document.createElement("div");
    empty.className = "empty";
    empty.innerHTML = "<b>Κανένα κανάλι</b>Δοκιμάστε άλλη λέξη ή αφαιρέστε ένα φίλτρο.";
    out.appendChild(empty);
    return;
  }

  const frag = document.createDocumentFragment();

  if (state.sort === "az") {
    frag.appendChild(section("Αλφαβητικά", null, [...list].sort((a, b) => a.name.localeCompare(b.name, "el"))));
  } else if (state.sort === "num") {
    frag.appendChild(section("Κατά αριθμό καναλιού", null, [...list].sort((a, b) => a.id - b.id)));
  } else {
    const pinned = list.filter((ch) => favs.has(ch.id));
    if (pinned.length) frag.appendChild(section("Αγαπημένα", null, pinned));
    for (const index of CATEGORY_ORDER) {
      const cat = CATEGORIES[index];
      const group = list.filter((ch) => ch.cat === index && !favs.has(ch.id));
      if (group.length) frag.appendChild(section(cat.label, cat.hue, group));
    }
  }

  out.innerHTML = "";
  out.appendChild(frag);

  // Keep the player's reel in step with what the grid is showing.
  if (player.hasAttribute("open")) buildSwitcher();
}

/** Refresh just the guide lines, without rebuilding the grid. */
function repaintGuide() {
  for (const el of out.querySelectorAll(".ch")) {
    const ch = CHANNELS.find((c) => c.id === Number(el.dataset.id));
    if (ch) paintNow(el, ch);
  }
  if (playing) paintPlayerGuide(playing);

  // The switcher shows each channel's current programme too.
  for (const btn of switchList.querySelectorAll(".sw")) {
    const ch = CHANNELS.find((c) => c.id === Number(btn.dataset.id));
    if (!ch) continue;
    const entry = guide.get(ch.id);
    btn.querySelector(".g").textContent =
      entry && entry.now ? entry.now.title : CATEGORIES[ch.cat].label;
  }
}

/* ------------------------------------------------------------------- rail */
const catsEl = document.getElementById("cats");

function buildRail() {
  const rows = [
    { label: "Όλα τα κανάλια", hue: null, index: null, n: CHANNELS.length },
    ...CATEGORY_ORDER.map((index) => ({
      label: CATEGORIES[index].label,
      hue: CATEGORIES[index].hue,
      index,
      n: CHANNELS.filter((ch) => ch.cat === index).length,
    })),
  ];

  for (const row of rows) {
    const li = document.createElement("li");
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "cat";
    if (row.hue !== null) btn.style.setProperty("--h", row.hue);
    btn.setAttribute("aria-pressed", state.category === row.index ? "true" : "false");
    btn.innerHTML =
      `<span class="dot"${row.hue === null ? ' style="background:var(--muted)"' : ""}></span>` +
      '<span class="lbl"></span><span class="n"></span>';
    btn.querySelector(".lbl").textContent = row.label;
    btn.querySelector(".n").textContent = row.n;
    btn.addEventListener("click", () => {
      state.category = row.index;
      for (const other of catsEl.querySelectorAll(".cat")) other.setAttribute("aria-pressed", "false");
      btn.setAttribute("aria-pressed", "true");
      render();
      window.scrollTo({ top: 0, behavior: "smooth" });
    });
    li.appendChild(btn);
    catsEl.appendChild(li);
  }
}

/* ------------------------------------------------------------------ guide */
const statusEl = document.getElementById("guide-status");
const statusText = document.getElementById("guide-text");

async function loadGuide() {
  if (STATIC) {
    statusEl.className = "guide-status warn";
    statusText.textContent =
      "Χωρίς πρόγραμμα σε αυτή την έκδοση· τα κανάλια παίζουν κανονικά. " +
      "Το πρόγραμμα εμφανίζεται όταν το ανοίγετε από τον υπολογιστή σας.";
    return;
  }
  try {
    const res = await fetch(`/api/epg?at=${Date.now()}`, { headers: { accept: "application/json" } });

    // A misconfigured deployment serves an HTML error page here, so don't let a
    // JSON parse failure surface as a raw SyntaxError.
    let data;
    try {
      data = await res.json();
    } catch {
      throw new Error(
        res.ok
          ? "η απάντηση του /api/epg δεν ήταν JSON — τρέχει ο διακομιστής Node;"
          : `HTTP ${res.status} από το /api/epg`
      );
    }

    if (!res.ok || !data.channels || !Object.keys(data.channels).length) {
      guide = new Map();
      guideMeta = null;
      statusEl.className = "guide-status warn";
      statusText.textContent = res.ok
        ? "Ο οδηγός προγράμματος δεν επέστρεψε δεδομένα. Τα κανάλια λειτουργούν κανονικά."
        : `Ο οδηγός προγράμματος δεν είναι διαθέσιμος (${data.detail || res.status}).`;
      repaintGuide();
      return;
    }

    guide = new Map(Object.entries(data.channels).map(([id, v]) => [Number(id), v]));
    guideMeta = data;

    statusEl.className = "guide-status ok";
    statusText.innerHTML =
      `Πρόγραμμα για <b>${guide.size}</b> από ${CHANNELS.length} κανάλια · πηγή ` +
      `<a href="https://www.digea.gr" target="_blank" rel="noopener">digea.gr</a> · ` +
      `ανανέωση ${clock(data.fetchedAt)}`;
  } catch (err) {
    guide = new Map();
    guideMeta = null;
    statusEl.className = "guide-status warn";
    statusText.textContent = `Ο οδηγός προγράμματος δεν φορτώθηκε (${err}).`;
  }
  repaintGuide();
}

/* ----------------------------------------------------------------- player */
const player = document.getElementById("player");
const video = document.getElementById("p-video");
const frame = document.getElementById("p-frame");
const stage = document.querySelector(".stage");
const vindralBox = document.getElementById("p-vindral");
const note = document.getElementById("p-note");
const noteTitle = document.getElementById("p-note-title");
const noteBody = document.getElementById("p-note-body");
const spinner = document.getElementById("p-spin");
const embedNote = document.getElementById("p-embed-note");
const radio = document.getElementById("radio");
const radioStage = document.getElementById("p-radio");
const minibar = document.getElementById("minibar");
const switchList = document.getElementById("p-switch-list");
const switchCount = document.getElementById("p-switch-count");

let hls = null;
let playing = null;
/**
 * The station loaded into the persistent <audio>. It outlives the overlay on
 * purpose - closing the player leaves the radio running and the mini bar up -
 * so it is tracked separately from `playing`, which is only what the overlay is
 * currently showing.
 */
let radioCh = null;
/** channel id -> { artist, title, text } from /api/nowplaying */
let songs = new Map();
/** The URL actually attached, which for a resolved channel is not ch.stream. */
let playingUrl = null;
let usedRelay = false;
/** Retry rounds spent on the current channel, and the timer for the next one. */
let retries = 0;
let retryTimer = null;
let lastFocus = null;
/** The channels the prev/next buttons and the switcher walk through. */
let reel = [];

const relayUrl = (url) => `/api/stream?u=${encodeURIComponent(url)}`;

/** True when this host is known to refuse a fetch made from the page. */
function relayOnly(url) {
  if (!RELAY_ONLY_HOSTS.size) return false;
  try {
    return RELAY_ONLY_HOSTS.has(new URL(url).host.toLowerCase());
  } catch {
    return false;
  }
}

/** http on an https page never loads, and RELAY_ONLY_HOSTS refuse the page. */
const mustRelay = (url) =>
  Boolean(url) && ((url.startsWith("http://") && location.protocol === "https:") || relayOnly(url));

/* ---- routing ------------------------------------------------------------
   /c/<slug> is the canonical deep link. #ch=<id> is kept working because it
   was the first scheme shipped and may already be bookmarked. Both accept an
   id or a slug. */
const DEFAULT_EMBED_NOTE = embedNote.innerHTML;
const BASE_TITLE = document.title;
const channelPath = (ch) => (STATIC ? `${HOME}#ch=${ch.slug}` : `/c/${ch.slug}`);
const channelLink = (ch) => `${location.origin}${channelPath(ch)}`;
/** Whether the address bar already shows `ch`. */
const atChannel = (ch) => location.pathname + (STATIC ? location.hash : "") === channelPath(ch);

function lookup(key) {
  const k = decodeURIComponent(String(key)).toLowerCase();
  return CHANNELS.find((c) => c.slug === k) || CHANNELS.find((c) => String(c.id) === k) || null;
}

/** The channel the current URL points at, or null for the plain grid. */
function channelFromUrl() {
  const path = /^\/c\/([^/]+)\/?$/.exec(location.pathname);
  if (path) return lookup(path[1]);
  const hash = /^#ch=(.+)$/.exec(location.hash);
  if (hash) return lookup(hash[1]);
  return null;
}

function showNote(title, bodyHtml, { spin = false } = {}) {
  noteTitle.textContent = title;
  noteBody.innerHTML = bodyHtml;
  spinner.style.display = spin ? "" : "none";
  note.setAttribute("open", "");
}
const hideNote = () => note.removeAttribute("open");

function teardown() {
  if (hls) {
    hls.destroy();
    hls = null;
  }
  video.removeAttribute("src");
  video.load();
  document.getElementById("s-live").hidden = true;
  liveBase = null;
  // Blanking the iframe matters: an embedded channel page left with its src
  // intact keeps playing audio behind the next channel.
  if (frame.getAttribute("src")) frame.removeAttribute("src");
  frame.hidden = true;
  stage.classList.remove("framed");
  stopVindral();
  video.hidden = false;
  embedNote.hidden = true;
  // Deliberately does not stop `radio`: teardown clears the visual stage, and
  // the radio element is meant to survive both a channel switch and a close.
  radioStage.hidden = true;
}

function attach(url, { audio = false, here = false } = {}) {
  teardown();
  castSrc = url;

  // While casting, the TV plays it and this device stays quiet. castCurrent()
  // falls back to here = true when the channel can't go to the TV.
  if (!here && castSession() && castEligible(playing)) {
    if (audio && !radio.paused) radio.pause();
    castStoppedHere = true;
    return;
  }

  // Radio is a continuous Icecast stream, not a manifest - hls.js would reject
  // it outright. It also plays through its own element outside the overlay, so
  // that closing the player leaves the sound on.
  if (audio) {
    // Same reason: by the time an awaited attach lands, the viewer may have
    // moved to a TV channel.
    if (!playing || !playing.audio) return;
    radioCh = playing;
    // Re-attaching the same URL would restart the stream, which for live radio
    // is a pointless gap in the audio.
    if (radio.getAttribute("src") !== url) {
      radio.src = url;
      radio.play().catch(() => {});
    } else if (radio.paused) {
      radio.play().catch(() => {});
    }
    showRadioStage();
    paintMiniBar();
    return;
  }

  // iOS: the system player, not hls.js. Since iOS 17.1 hls.js also runs there
  // (ManagedMediaSource), but only native HLS gives AirPlay, the lock-screen
  // controls, sound in the background and the iPhone's own fullscreen. A signed
  // stream still needs hls.js, because only it can append the signature.
  if (IS_IOS && !signedQuery && video.canPlayType("application/vnd.apple.mpegurl")) {
    video.src = url;
    video.play().catch(() => {});
    return;
  }

  // hls.js first everywhere else. Chrome reports "maybe" for canPlayType of an
  // HLS manifest but cannot actually play one without MSE, so trusting that
  // check ahead of hls.js leaves the element erroring out on a stream that
  // would otherwise have worked.
  if (window.Hls && window.Hls.isSupported()) {
    // Short, shallow retries inside hls.js on purpose. retryOrFail() does the
    // real retrying, alternating direct and relay, which recovers more than
    // hls.js hammering the same URL for a minute.
    hls = new window.Hls({
      lowLatencyMode: false,
      enableWorker: true,
      backBufferLength: 30,
      manifestLoadingTimeOut: 6000,
      manifestLoadingMaxRetry: 1,
      manifestLoadingRetryDelay: 500,
      levelLoadingTimeOut: 6000,
      levelLoadingMaxRetry: 1,
      fragLoadingTimeOut: 12000,
      xhrSetup: signedQuery ? carrySignature(signedQuery) : undefined,
    });
    hls.loadSource(url);
    hls.attachMedia(video);
    hls.on(window.Hls.Events.MANIFEST_PARSED, () => {
      hideNote();
      video.play().catch(() => {});
    });
    hls.on(window.Hls.Events.ERROR, (_e, data) => {
      if (data.fatal) retryOrFail(data.details || "Η ροή δεν αποκρίνεται");
    });
    return;
  }

  // Safari: native HLS through the media element, no CORS preflight needed.
  if (video.canPlayType("application/vnd.apple.mpegurl")) {
    video.src = url;
    video.play().catch(() => {});
    return;
  }

  failed("Ο browser δεν υποστηρίζει HLS");
}

/* ------------------------------------------------------------- radio bar */
/** What a station is playing, or an em dash when nothing is published. */
const songText = (ch) => {
  const song = songs.get(ch.id);
  return song && song.text ? song.text : "—";
};

function showRadioStage() {
  // The stage covers the video, so showing it for anything but the station
  // being played leaves picture hidden behind a radio panel - sound with no
  // image. Refuse rather than trust the caller: a stale async attach must not
  // be able to paint over a TV channel that has since taken over.
  if (!playing || !playing.audio) return;
  video.hidden = true;
  frame.hidden = true;
  radioStage.hidden = false;
  paintPlate(document.getElementById("rs-plate"), playing);
  document.getElementById("rs-name").textContent = playing ? playing.name : "";
  document.getElementById("rs-now").textContent = playing ? songText(playing) : "—";
  paintSaveButtons();
  hideNote();
}

/**
 * The stage is a function of what is playing, not something toggled from two
 * places. Called wherever playback settles so the two can never disagree.
 */
function syncStage() {
  if (!playing || !playing.audio) radioStage.hidden = true;
}

/** The bar shows only when a station is loaded and the overlay is not up. */
function paintMiniBar() {
  if (!radioCh) {
    minibar.hidden = true;
    document.body.classList.remove("with-bar");
    return;
  }
  minibar.hidden = player.hasAttribute("open");
  document.body.classList.toggle("with-bar", !minibar.hidden);
  minibar.style.setProperty("--h", CATEGORIES[radioCh.cat].hue);
  paintPlate(document.getElementById("mb-plate"), radioCh);
  document.getElementById("mb-name").textContent = radioCh.name;
  document.getElementById("mb-now").textContent = songText(radioCh);

  const toggle = document.getElementById("mb-toggle");
  toggle.textContent = radio.paused ? "▶" : "⏸";
  toggle.setAttribute("aria-label", radio.paused ? "Αναπαραγωγή" : "Παύση");
}

/** Stop the radio outright - switching to another channel, or the ✕ button. */
function stopRadio() {
  if (!radioCh) return;
  radio.pause();
  radio.removeAttribute("src");
  radio.load();
  radioCh = null;
  minibar.hidden = true;
  document.body.classList.remove("with-bar");
}

document.getElementById("mb-toggle").addEventListener("click", () => {
  if (radio.paused) radio.play().catch(() => {});
  else radio.pause();
  paintMiniBar();
});
document.getElementById("mb-stop").addEventListener("click", stopRadio);
document.getElementById("mb-open").addEventListener("click", () => {
  if (radioCh) openPlayer(radioCh);
});
radio.addEventListener("play", paintMiniBar);
radio.addEventListener("pause", paintMiniBar);
radio.addEventListener("error", () => {
  // Only meaningful while a station is actually loaded; removeAttribute("src")
  // in stopRadio() raises a synthetic error we must ignore.
  if (!radioCh || !radio.getAttribute("src")) return;
  if (playing && playing.id === radioCh.id) retryOrFail("Η ροή δεν αποκρίνεται");
  else stopRadio();
});

/* ------------------------------------------------------------ saved songs */
// Kept in this browser only, like the favourites:
// no account, nothing leaves the device. /api/track turns the free text a
// station broadcasts into a real Deezer link; the YouTube Music link is built
// from the same text and always works.
let saved = store.get("greektv.songs", []);
if (!Array.isArray(saved)) saved = [];

const songsSheet = document.getElementById("songs");
const rsSave = document.getElementById("rs-save");
const songKey = (text) => text.trim().replace(/\s+/g, " ").toLowerCase();
const isSaved = (text) => Boolean(text) && saved.some((e) => e.key === songKey(text));

function persistSaved() {
  store.set("greektv.songs", saved);
  document.getElementById("songs-n").textContent = saved.length;
}

/** The stage button doubles as the status: it says what it will do, or did. */
function paintSaveButtons() {
  const text = playing && playing.audio ? songText(playing) : "";
  const real = Boolean(text) && text !== "—";
  rsSave.hidden = !real;
  if (real) {
    const done = isSaved(text);
    // Once saved the button stops being a dead end and becomes the way into the
    // list, so "where did it go?" is answered by the thing you just pressed.
    rsSave.textContent = done ? "✓ Αποθηκεύτηκε · Προβολή" : "♥ Αποθήκευση";
    rsSave.classList.toggle("done", done);
    rsSave.title = done ? "Άνοιγμα των αποθηκευμένων τραγουδιών" : "";
  }

  const mb = document.getElementById("mb-save");
  const barText = radioCh ? songText(radioCh) : "";
  const barReal = Boolean(barText) && barText !== "—";
  const barDone = barReal && isSaved(barText);
  mb.hidden = !barReal;
  mb.setAttribute("aria-pressed", barDone ? "true" : "false");
  mb.setAttribute(
    "aria-label",
    barDone ? "Άνοιγμα αποθηκευμένων" : "Αποθήκευση τραγουδιού"
  );
}

/**
 * Resolve and keep the track a station is playing right now.
 * @param {object} ch the station it is playing on
 */
async function saveSong(ch) {
  const text = songText(ch);
  if (!text || text === "—" || isSaved(text)) return;

  // Store it immediately with what we already know, so a slow or failed lookup
  // never loses the song - the link is an enrichment, not the point.
  const entry = {
    key: songKey(text),
    text,
    artist: "",
    title: text,
    deezer: "",
    youtube: `https://music.youtube.com/search?q=${encodeURIComponent(text)}`,
    station: ch.id,
    stationName: ch.name,
    at: Date.now(),
  };
  saved.unshift(entry);
  persistSaved();
  paintSaveButtons();

  if (STATIC) return;
  try {
    const res = await fetch(`/api/track?q=${encodeURIComponent(text)}`, {
      headers: { accept: "application/json" },
    });
    const data = await res.json();
    if (data.youtube) entry.youtube = data.youtube;
    if (data.track) {
      entry.artist = data.track.artist || "";
      entry.title = data.track.title || entry.title;
      entry.deezer = data.track.deezer || "";
      entry.cover = data.track.cover || "";
    }
    persistSaved();
    if (songsSheet.hasAttribute("open")) renderSaved();
  } catch {
    /* the entry is already saved; it just has no Deezer link */
  }
}

function renderSaved() {
  const list = document.getElementById("songs-list");
  document.getElementById("songs-empty").hidden = saved.length > 0;
  list.innerHTML = "";

  for (const e of saved) {
    const li = document.createElement("li");
    li.className = "song";
    li.innerHTML =
      `<span class="song-art"></span>` +
      `<span class="song-txt"><b></b><span></span></span>` +
      `<span class="song-acts">` +
        `<a class="song-link dz" target="_blank" rel="noopener">Deezer</a>` +
        `<a class="song-link yt" target="_blank" rel="noopener">YT Music</a>` +
        `<button class="song-del" type="button" aria-label="Αφαίρεση">✕</button>` +
      `</span>`;

    const art = li.querySelector(".song-art");
    if (e.cover) art.style.backgroundImage = `url("${e.cover}")`;
    else art.textContent = "♪";

    li.querySelector(".song-txt b").textContent = e.artist ? `${e.artist} – ${e.title}` : e.title;
    li.querySelector(".song-txt span").textContent =
      `${e.stationName} · ${new Date(e.at).toLocaleString([], { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" })}`;

    const dz = li.querySelector(".dz");
    // No Deezer match is a real outcome, not an error - say so rather than
    // offering a link that goes nowhere.
    if (e.deezer) dz.href = e.deezer;
    else dz.replaceWith(Object.assign(document.createElement("span"), { className: "song-link off", textContent: "Χωρίς Deezer" }));
    li.querySelector(".yt").href = e.youtube;

    li.querySelector(".song-del").addEventListener("click", () => {
      saved = saved.filter((x) => x.key !== e.key);
      persistSaved();
      renderSaved();
      paintSaveButtons();
    });
    list.appendChild(li);
  }
}

function openSongs() {
  renderSaved();
  // Reachable from inside the player, so it has to sit above that overlay.
  songsSheet.setAttribute("open", "");
  document.getElementById("songs-close").focus();
}
const closeSongs = () => songsSheet.removeAttribute("open");

document.getElementById("songs-btn").addEventListener("click", openSongs);
document.getElementById("songs-close").addEventListener("click", closeSongs);
songsSheet.addEventListener("click", (ev) => {
  if (ev.target === songsSheet) closeSongs();
});
rsSave.addEventListener("click", () => {
  if (!playing) return;
  if (isSaved(songText(playing))) openSongs();
  else saveSong(playing);
});
document.getElementById("mb-save").addEventListener("click", () => {
  if (!radioCh) return;
  if (isSaved(songText(radioCh))) openSongs();
  else saveSong(radioCh);
});

/* --------------------------------------------------------- what's playing */
async function loadSongs() {
  if (STATIC || !CHANNELS.some((ch) => ch.audio)) return;
  try {
    const res = await fetch("/api/nowplaying", { headers: { accept: "application/json" } });
    const data = await res.json();
    songs = new Map(
      Object.entries(data.stations || {}).map(([id, v]) => [Number(id), v]).filter(([, v]) => v)
    );
  } catch {
    // Leave the previous answer in place; a blip shouldn't blank every title.
    return;
  }
  repaintSongs();
}

/** Push fresh titles into the three places they appear. */
function repaintSongs() {
  for (const el of out.querySelectorAll(".ch")) {
    const ch = CHANNELS.find((c) => c.id === Number(el.dataset.id));
    if (ch && ch.audio) paintNow(el, ch);
  }
  if (playing && playing.audio) {
    document.getElementById("rs-now").textContent = songText(playing);
    paintPlayerGuide(playing);
  }
  if (radioCh) paintMiniBar();
  paintSaveButtons();
}

/**
 * A direct hit usually dies on CORS or mixed content; the relay fixes both.
 * After that come STREAM_RETRIES more rounds - direct first, then relay, unless
 * the URL can only go through the relay - before falling back to the page.
 */
function retryOrFail(reason) {
  const ch = playing;
  if (!ch || retryTimer) return;

  // No relay without a server: go straight to the plain retries.
  if (!usedRelay && !STATIC) {
    usedRelay = true;
    showNote("Δοκιμή μέσω διακομιστή…", "Η απευθείας σύνδεση απέτυχε.", { spin: true });
    attach(relayUrl(playingUrl), { audio: ch.audio });
    return;
  }

  if (retries < STREAM_RETRIES) {
    retries += 1;
    const n = retries;
    const direct = STATIC || (n % 2 === 1 && !mustRelay(playingUrl));
    teardown();
    showNote(`Νέα προσπάθεια ${n}/${STREAM_RETRIES}…`, "Η ροή δεν αποκρίθηκε, δοκιμάζουμε ξανά.", {
      spin: true,
    });
    retryTimer = setTimeout(() => {
      retryTimer = null;
      // The viewer may have zapped or closed the player during the pause.
      if (playing !== ch) return;
      attach(direct ? playingUrl : relayUrl(playingUrl), { audio: ch.audio });
    }, STREAM_RETRY_DELAY_MS);
    return;
  }

  failed(reason);
}

function cancelRetry() {
  clearTimeout(retryTimer);
  retryTimer = null;
}

/**
 * Public IPTV URLs rot, so a dead stream must not be a dead end. Fall back to
 * the channel's own page - the same thing WEB channels use - so the viewer
 * still gets picture without leaving the grid. Nothing is remembered: the next
 * open tries the stream again.
 */
function failed(reason) {
  const ch = playing;
  teardown();
  if (!ch) return;
  if (ch.noEmbed) {
    showNoEmbed(ch, reason);
    return;
  }
  showEmbed(ch, reason);
}

/**
 * Ant1's stream only plays through a relay on a Greek IP, and its embedded
 * page is dead, so a failure ends here: say why, offer another go, and link the
 * broadcaster's own live page.
 */
function showNoEmbed(ch, reason) {
  syncStage();
  showNote(
    "Η ροή δεν αποκρίθηκε",
    `Το ${ch.name} παίζει μόνο από ελληνική IP, μέσω του τοπικού διακομιστή ` +
      `(start.bat) ή VM στην Ελλάδα (${reason}).` +
      `<button type="button" class="retry">Δοκιμή ροής ξανά</button>` +
      `<a class="golive" href="${ch.watchUrl}" target="_blank" rel="noopener">` +
      `Ζωντανά στο ${siteHost(ch)} ↗</a>`
  );
  noteBody.querySelector(".retry").addEventListener("click", () => {
    loadChannel(ch, { push: false });
  });
}

function paintPlayerGuide(ch) {
  const entry = guide.get(ch.id);
  const nowEl = document.getElementById("p-now");
  const nextEl = document.getElementById("p-next");

  if (ch.audio) {
    const song = songs.get(ch.id);
    nowEl.className = song && song.text ? "v" : "v dim";
    nowEl.textContent = song && song.text ? song.text : "—";
    nextEl.className = "v dim";
    nextEl.textContent = song && song.artist ? song.artist : "—";
    return;
  }

  if (entry && entry.now) {
    nowEl.className = "v";
    nowEl.textContent =
      `${entry.now.title} · ${clock(entry.now.start)}–${clock(entry.now.stop)}` +
      (entry.now.rating ? ` · ${entry.now.rating}` : "");
  } else {
    nowEl.className = "v dim";
    nowEl.textContent = "Χωρίς πρόγραμμα";
  }

  if (entry && entry.next) {
    nextEl.className = "v";
    nextEl.textContent = `${entry.next.title} · ${clock(entry.next.start)}`;
  } else {
    nextEl.className = "v dim";
    nextEl.textContent = "—";
  }
}

/**
 * The switcher walks whatever the grid is currently showing, so a search or a
 * category filter carries into the player instead of being forgotten there.
 */
/**
 * The reel holds only what is the same kind as the channel playing: the six
 * stations while a station is on, the TV channels otherwise. Stepping from a
 * station straight into a TV channel is never what zapping means, and on radio
 * the list should be the other stations rather than all 71 playable channels.
 */
const reelFor = (ch) => {
  const kind = visible().filter((c) => Boolean(c.audio) === Boolean(ch && ch.audio));
  // Favourites lead, grouped, so they are the first stops on the reel too.
  return [...kind.filter((c) => favs.has(c.id)), ...kind.filter((c) => !favs.has(c.id))];
};

function buildSwitcher() {
  reel = reelFor(playing);
  const radio = playing && playing.audio;
  switchCount.textContent = `${radio ? "Σταθμοί" : "Κανάλια"} · ${reel.length}`;

  const frag = document.createDocumentFragment();
  const favCount = reel.filter((c) => favs.has(c.id)).length;
  const heading = (text) => {
    const li = document.createElement("li");
    li.className = "sw-group";
    li.textContent = text;
    frag.appendChild(li);
  };
  // With favourites, label the two groups; without, the list stays as it was.
  if (favCount) heading(`★ Αγαπημένα · ${favCount}`);
  for (const [i, ch] of reel.entries()) {
    if (favCount && i === favCount && i < reel.length) heading(radio ? "Όλοι οι σταθμοί" : "Όλα τα κανάλια");
    const entry = guide.get(ch.id);
    const li = document.createElement("li");
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "sw";
    btn.style.setProperty("--h", CATEGORIES[ch.cat].hue);
    btn.dataset.id = ch.id;
    btn.setAttribute("aria-current", playing && playing.id === ch.id ? "true" : "false");
    btn.innerHTML =
      '<span class="mini" aria-hidden="true"></span>' +
      '<span class="body"><span class="t"></span><span class="g"></span></span>' +
      `<span class="tag${playsDirect(ch) ? " on" : ch.unavailable ? " na" : ""}"></span>`;
    paintPlate(btn.querySelector(".mini"), ch);
    btn.querySelector(".t").textContent = ch.name;
    btn.querySelector(".g").textContent =
      entry && entry.now ? entry.now.title : CATEGORIES[ch.cat].label;
    btn.querySelector(".tag").textContent = tagFor(ch).text;
    btn.addEventListener("click", () => loadChannel(ch));
    li.appendChild(btn);
    frag.appendChild(li);
  }

  switchList.innerHTML = "";
  switchList.appendChild(frag);
  markCurrent();
}

function markCurrent() {
  for (const btn of switchList.querySelectorAll(".sw")) {
    const on = playing && Number(btn.dataset.id) === playing.id;
    btn.setAttribute("aria-current", on ? "true" : "false");
    if (on) btn.scrollIntoView({ block: "nearest" });
  }
  paintNav();
}

/** Every prev/next pair - head, stage edges, docked bar - follows the reel. */
function paintNav() {
  const at = playing ? reel.findIndex((c) => c.id === playing.id) : -1;
  const noPrev = at <= 0;
  const noNext = at < 0 || at >= reel.length - 1;
  document.getElementById("p-prev").disabled = noPrev;
  document.getElementById("p-next-ch").disabled = noNext;
  document.getElementById("dock-prev").disabled = noPrev;
  document.getElementById("dock-next").disabled = noNext;
  // Over the picture a dead arrow is just clutter, so it goes rather than greys.
  document.getElementById("s-prev").hidden = noPrev;
  document.getElementById("s-next").hidden = noNext;
}

const RESOLVE_TIMEOUT_MS = 6000;

// Whether this browser can reach the broadcaster cross-origin. Unknown until we
// try; once it has failed, stop paying for a request that won't work here, and
// let a reload find out again. Cloudflare sits in front of these endpoints and
// does not always answer a cross-origin fetch the way it answers the player's
// own same-origin one.
let canResolveHere = null;

/** Ask the broadcaster directly. Kept a simple CORS GET so it needs no preflight. */
async function resolveHere(resolver) {
  if (canResolveHere === false) return null;

  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), RESOLVE_TIMEOUT_MS);
  try {
    const res = await fetch(resolver.endpoint, { ...resolver.request, signal: abort.signal });
    if (!res.ok) return null;
    const url = acceptableUrl(resolver.pick(await res.json()), resolver);
    // A reachable endpoint that returned something we reject is not a reason to
    // stop asking - the next answer may be fine.
    canResolveHere = true;
    return url;
  } catch {
    canResolveHere = false;
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Current URL for a channel whose broadcaster rotates it.
 *
 * The page asks the broadcaster itself before asking our own route, because
 * these endpoints answer per region and the viewer is the one in the right
 * country - the same question from Vercel's Frankfurt region comes back with an
 * "out of Greece" placeholder. /api/resolve covers browsers that can't make the
 * cross-origin request. Either way a failure yields the catalogue URL rather
 * than nothing.
 */
async function resolveStream(ch) {
  signedQuery = null;
  const resolver = RESOLVERS[ch.id];
  if (!resolver) return ch.stream;
  const url = await resolveUrl(ch, resolver);
  if (resolver.carryQuery && url) {
    const u = new URL(url);
    if (u.search) signedQuery = { host: u.host, search: u.search.slice(1) };
  }
  return url;
}

/* A signed manifest (CloudFront) whose variant playlists and segments are
   listed unsigned: hls.js adds the manifest's query to every request on that
   host which lacks one. Set by resolveStream for resolvers with carryQuery. */
let signedQuery = null;

function carrySignature({ host, search }) {
  return (xhr, url) => {
    const u = new URL(url);
    if (u.host === host && !u.search) {
      u.search = search;
      xhr.open("GET", u.href, true);
    }
  };
}

async function resolveUrl(ch, resolver) {
  const here = await resolveHere(resolver);
  if (here || STATIC) return here || ch.stream;

  try {
    const res = await fetch(`/api/resolve?ch=${ch.id}`, { headers: { accept: "application/json" } });
    const data = await res.json();
    return data.stream || ch.stream;
  } catch {
    return ch.stream;
  }
}

/**
 * Swap the player over to `ch` without closing it.
 * @param {object} ch
 * @param {{push?: boolean}} opts push=false when replaying a history entry,
 *        so stepping back through channels doesn't append new ones.
 */
async function loadChannel(ch, { push = true } = {}) {
  teardown();
  // Anything other than the station already loaded takes over the audio.
  if (radioCh && (!ch.audio || ch.id !== radioCh.id)) stopRadio();
  playing = ch;

  // The reel is scoped by kind, so crossing between radio and TV - by deep
  // link, or by Back - has to rebuild it. Switching within a kind does not.
  if (player.hasAttribute("open") && reel.some((c) => Boolean(c.audio) !== Boolean(ch.audio))) {
    buildSwitcher();
  }
  playingUrl = ch.stream;
  usedRelay = false;
  retries = 0;
  cancelRetry();

  const cat = CATEGORIES[ch.cat];
  player.style.setProperty("--h", cat.hue);
  paintPlate(document.getElementById("p-plate"), ch);
  document.getElementById("p-name").textContent = ch.name;
  document.getElementById("p-meta").textContent = `${String(ch.id).padStart(3, "0")} · ${cat.label}`;
  document.getElementById("p-out").href = ch.watchUrl;
  paintPlayerGuide(ch);
  paintPlayerFav();
  markCurrent();
  document.getElementById("p-dock").hidden = Boolean(ch.audio || ch.unavailable);
  document.getElementById("dock-name").textContent = ch.name;

  showOsd(ch);
  paintMediaSession(ch);

  // Reflect the channel in the URL so it survives a reload, can be shared, and
  // gives the browser's Back button something to step through. Not while
  // docked: the page underneath is the grid, and its URL says so.
  if (!isDocked()) {
    document.title = `${ch.name} · Greek TV & Radio`;
    if (push && !atChannel(ch)) {
      history.pushState({ ch: ch.id }, "", channelPath(ch));
    }
  }

  if (playsDirect(ch)) {
    showNote("Σύνδεση…", "Φόρτωση ροής.", { spin: true });

    const url = await resolveStream(ch);
    // Zapping and Back both re-enter this while a resolve is in flight.
    if (playing !== ch) return;
    playingUrl = url;

    // Skip a direct attempt that cannot work: an http stream never loads on an
    // https page, and a host in RELAY_ONLY_HOSTS refuses the page outright.
    // Either way, going straight to the relay saves the viewer a timeout.
    const relayed = mustRelay(url);
    if (relayed && STATIC) {
      failed("Αυτό το κανάλι χρειάζεται τον διακομιστή: ανοίξτε το από τον υπολογιστή σας");
      syncStage();
      return;
    }
    if (relayed) usedRelay = true;
    attach(relayed ? relayUrl(url) : url, { audio: ch.audio });
    syncStage();
    castFollow();
    return;
  }

  // While casting, say that this one stays on the screen here.
  castFollow();

  // Its embedded page doesn't play either, so say so rather than load it.
  if (ch.unavailable) {
    syncStage();
    // watchUrl is the broadcaster's own live page for these (siteUrl in the
    // catalogue), so this hands the viewer to where it does play.
    showNote(
      "Μη διαθέσιμο εδώ",
      "Δεν υπάρχει ανοιχτή ροή και ο σταθμός μπλοκάρει την ενσωμάτωσή του." +
        `<a class="golive" href="${ch.watchUrl}" target="_blank" rel="noopener">` +
        `Ζωντανά στο ${siteHost(ch)} ↗</a>`
    );
    return;
  }

  // Played on the page through Vindral's SDK; its frame is the fallback.
  if (ch.vindral) {
    showVindral(ch);
    return;
  }

  // The channel has no open stream: straight to its embedded page.
  showEmbed(ch, null);
}

/* ---- Vindral ----
   Mega streams only through Vindral (low-latency WebRTC/MSE). Its embed
   player is a cross-origin frame whose volume and keys the page can't reach,
   so the SDK plays it here instead and Up/Down, M and Space work as on any
   other channel. Pinned to a version, loaded only when such a channel opens. */
const VINDRAL_SDK = "https://cdn.jsdelivr.net/npm/@vindral/web-sdk@4.6.0/core.js";
let vindral = null;
let vindralSdk = null;

function stopVindral() {
  if (vindral) {
    try {
      vindral.unload();
    } catch {
      // Already unloaded after a fatal error.
    }
    vindral = null;
  }
  vindralBox.replaceChildren();
  vindralBox.hidden = true;
}

async function showVindral(ch) {
  showNote("Σύνδεση…", "Φόρτωση ροής.", { spin: true });
  let Vindral;
  try {
    vindralSdk ||= import(VINDRAL_SDK);
    ({ Vindral } = await vindralSdk);
  } catch (err) {
    vindralSdk = null;
    if (playing === ch) showEmbed(ch, null);
    return;
  }
  if (playing !== ch) return;

  stopVindral();
  video.hidden = true;
  vindralBox.hidden = false;
  const inst = new Vindral({
    url: "https://lb.cdn.vindral.com",
    channelId: ch.vindral,
    minBufferTime: 2000,
    // The page keeps its own media session for the channel.
    mediaSessionEnabled: false,
  });
  vindral = inst;
  inst.volume = volume;
  inst.on("playback state", (state) => {
    if (vindral !== inst) return;
    if (state === "playing") hideNote();
  });
  // The browser wants a click before it plays sound.
  inst.on("needs user input", () => {
    if (vindral !== inst) return;
    showNote("Πατήστε για αναπαραγωγή", "Ο browser χρειάζεται ένα κλικ για να ξεκινήσει τον ήχο.");
    const resume = () => {
      if (vindral === inst) {
        hideNote();
        inst.play();
      }
    };
    note.addEventListener("click", resume, { once: true });
    stage.addEventListener("click", resume, { once: true });
  });
  // A fatal error unloads the instance: fall back to the official frame.
  inst.on("error", (err) => {
    if (vindral !== inst || !err.isFatal()) return;
    vindral = null;
    vindralBox.replaceChildren();
    vindralBox.hidden = true;
    showEmbed(ch, null);
  });
  inst.attach(vindralBox);
  inst.play();
}

/**
 * What Up/Down, M and Space act on: the radio, the page's video, or the
 * Vindral instance. Null for an embedded page or nothing loaded yet.
 */
function activeMedia() {
  if (!playing) return null;
  if (playing.audio) return radio;
  if (vindral) {
    const inst = vindral;
    return {
      get muted() { return inst.muted; },
      set muted(v) { inst.muted = v; },
      set volume(v) { inst.volume = v; },
      get paused() { return inst.playbackState === "paused"; },
      play: () => Promise.resolve(inst.play()),
      pause: () => inst.pause(),
    };
  }
  if (video.hidden || !video.currentSrc) return null;
  return video;
}

/**
 * Put the channel's own greektv.live page in the stage, which keeps the grid
 * one click away instead of navigating the tab off.
 * @param {object} ch
 * @param {string|null} reason null when the channel simply has no open stream,
 *        otherwise the detail of the failure.
 */
function showEmbed(ch, reason) {
  hideNote();
  syncStage();
  video.hidden = true;
  frame.hidden = false;
  stage.classList.add("framed");
  embedNote.hidden = false;

  if (reason === null && ch.ownPlayer) {
    embedNote.textContent = `Το ${ch.name} παίζει από τον επίσημο player του σταθμού.`;
  } else if (reason === null) {
    embedNote.innerHTML = DEFAULT_EMBED_NOTE;
  } else {
    embedNote.textContent = "";
    embedNote.append(
      `Η ροή δεν αποκρίθηκε (${reason}), γι' αυτό φορτώθηκε η σελίδα του καναλιού. Πατήστε `
    );
    const strong = document.createElement("b");
    strong.textContent = "Δείτε Τώρα";
    embedNote.append(strong, " εκεί για να ξεκινήσει. ");

    // Another go at the stream without leaving the channel.
    const retry = document.createElement("button");
    retry.type = "button";
    retry.className = "retry";
    retry.textContent = "Δοκιμή ροής ξανά";
    retry.addEventListener("click", () => {
      loadChannel(ch, { push: false });
    });
    embedNote.append(retry);
  }

  // Twitch frames only for the host named in its parent= parameter.
  frame.src = ch.embedUrl.replace("{host}", location.hostname);
}

/**
 * Step along the reel. Small windows skip what they cannot show: the docked
 * one has no room for an "unavailable" card, and the browser's own
 * picture-in-picture window holds only the video element, so an embedded
 * page would leave it black.
 */
function stepChannel(delta) {
  if (!playing) return;
  // The grid may have been filtered since the docked window was opened.
  if (isDocked()) {
    const fresh = reelFor(playing);
    if (fresh.some((c) => c.id === playing.id)) reel = fresh;
  }
  const at = reel.findIndex((c) => c.id === playing.id);
  if (at < 0) return;
  const skip = (c) => (nativePip() && !playsDirect(c)) || (isDocked() && c.unavailable);
  for (let i = at + delta; i >= 0 && i < reel.length; i += delta) {
    if (!skip(reel[i])) {
      zapTo(reel[i]);
      return;
    }
  }
}

const nativePip = () => document.pictureInPictureElement === video;

/** Switch channel from wherever the player is: full, docked, or closed. */
function zapTo(ch) {
  if (player.hasAttribute("open")) loadChannel(ch);
  // Radio and unavailable channels have nothing for the corner window to show.
  else if (isDocked() && canDockChannel(ch)) loadChannel(ch, { push: false });
  else openPlayer(ch);
}

/* ---- on-screen banner ---- */
const osd = document.getElementById("p-osd");
let osdTimer;

function showOsd(ch, { hold = 2600 } = {}) {
  const entry = guide.get(ch.id);
  document.getElementById("osd-num").textContent = String(ch.id).padStart(3, "0");
  document.getElementById("osd-name").textContent = ch.name;
  document.getElementById("osd-now").textContent = ch.audio
    ? songText(ch)
    : entry && entry.now
      ? entry.now.title
      : CATEGORIES[ch.cat].label;
  flashOsd(hold);
}

function flashOsd(hold) {
  osd.classList.add("show");
  clearTimeout(osdTimer);
  osdTimer = setTimeout(() => osd.classList.remove("show"), hold);
}

/* ---- media session ----
   Gives the browser's own picture-in-picture window, the OS media overlay and
   the keyboard's hardware media keys a previous/next track that zaps. */
function paintMediaSession(ch) {
  if (!("mediaSession" in navigator)) return;
  const entry = guide.get(ch.id);
  try {
    navigator.mediaSession.metadata = new MediaMetadata({
      title: ch.name,
      artist: ch.audio ? songText(ch) : entry && entry.now ? entry.now.title : CATEGORIES[ch.cat].label,
      album: "Greek TV & Radio",
    });
  } catch {
    // MediaMetadata is missing in a few embedded webviews; the actions still work.
  }
}

if ("mediaSession" in navigator) {
  for (const [action, delta] of [["previoustrack", -1], ["nexttrack", 1]]) {
    try {
      navigator.mediaSession.setActionHandler(action, () => stepChannel(delta));
    } catch {
      // An action this browser does not know - nothing to wire.
    }
  }
}

/* ---- stage: wake-on-move, fullscreen ---- */
let wakeTimer;

function wakeStage() {
  stage.classList.add("awake");
  clearTimeout(wakeTimer);
  wakeTimer = setTimeout(() => {
    // Keep the controls up while the pointer rests on one of them.
    if (stage.querySelector(".zap-edge:hover, .stage-fs:hover")) wakeStage();
    else stage.classList.remove("awake");
  }, 2400);
}
stage.addEventListener("pointermove", wakeStage);
stage.addEventListener("pointerdown", wakeStage);
stage.addEventListener("pointerleave", (ev) => {
  if (ev.pointerType === "mouse") {
    clearTimeout(wakeTimer);
    stage.classList.remove("awake");
  }
});

const fsSupported = Boolean(document.fullscreenEnabled && stage.requestFullscreen);
// The native fullscreen button takes the bare <video>, leaving the arrows and
// banner behind; where the stage itself can go fullscreen, use that instead.
// The iPhone has no element fullscreen at all, only the video's own, so the
// button stays and hands over to that.
if (fsSupported) video.setAttribute("controlslist", "nofullscreen");
else if (!video.webkitEnterFullscreen) document.getElementById("s-fs").hidden = true;

function toggleFullscreen() {
  if (document.fullscreenElement) {
    document.exitFullscreen().catch(() => {});
  } else if (fsSupported) {
    stage.requestFullscreen().catch(() => {});
  } else if (video.webkitEnterFullscreen && !video.hidden) {
    // iOS: only the video element can go fullscreen.
    video.webkitEnterFullscreen();
  }
}
document.getElementById("s-fs").addEventListener("click", toggleFullscreen);

/* ---- Chromecast ----
   The Cast button sends the channel's stream URL to the TV's Default Media
   Receiver, which fetches it itself. So only plain streams cast: not an
   embedded page, not Mega's Vindral player, not a signed stream whose
   signature the receiver can't carry, and not one that needs our relay when
   the relay is on localhost or plain http, which the TV can't use. While
   casting, zapping changes the channel on the TV and the picture here stays
   as a muted preview. */
const castBtn = document.getElementById("p-cast");
let castCtx = null;
// True while the TV has the channel and nothing plays on this device.
let castStoppedHere = false;

/** Whether a channel can go to the TV at all, before any URL is worked out. */
const castEligible = (ch) => Boolean(ch) && !ch.vindral && !signedQuery && (ch.audio || playsDirect(ch));

/** Stop this device's picture and sound; the TV has them now. */
function stopHere(ch, device) {
  if (ch.audio) radio.pause();
  else teardown();
  castStoppedHere = true;
  showNote(`Μετάδοση στο ${device}`, `Το ${ch.name} παίζει στην τηλεόραση.`);
}

/** Play the current channel on this device again, after a cast ends or fails. */
function resumeHere() {
  if (!castStoppedHere) return;
  castStoppedHere = false;
  hideNote();
  if (playing && castSrc) attach(castSrc, { audio: playing.audio, here: true });
}

// What the page is actually playing: the direct URL or its relay path.
let castSrc = null;
// This machine's home-network origin when the page runs on localhost, so the
// TV can reach the relay; null until asked, "" when there is none.
let lanOrigin = null;
const onLocalhost = /^(localhost|127\.|\[::1\])/.test(location.hostname);

async function lanBase() {
  if (lanOrigin === null) {
    try {
      lanOrigin = (await (await fetch("/api/lan")).json()).origin || "";
    } catch {
      lanOrigin = "";
    }
  }
  return lanOrigin;
}

async function castableUrl(ch) {
  if (!ch || !castSrc || ch.vindral || signedQuery) return null;
  if (!ch.audio && !playsDirect(ch)) return null;
  // The receiver accepts plain http, so only a host the TV can't reach is out.
  let base = location.href;
  if (castSrc.startsWith("/") && onLocalhost) base = await lanBase();
  if (!base) return null;
  const url = new URL(castSrc, base);
  if (/^(localhost|127\.|\[::1\])/.test(url.hostname)) return null;
  return url.href;
}

// The SDK still hands out the old session while it reports SESSION_ENDED, so
// the cast state decides whether one is live.
const castSession = () => {
  const s = castCtx && castCtx.getCurrentSession();
  if (!s) return null;
  // Not the cast state: it still reads CONNECTING when SESSION_STARTED fires,
  // which made castCurrent() find no session and leave the TV on the Cast logo
  // with nothing loaded. The session's own state also rules out the ended
  // session the SDK keeps handing out for a while.
  const S = cast.framework.SessionState;
  const st = s.getSessionState();
  return st === S.SESSION_STARTED || st === S.SESSION_RESUMED ? s : null;
};

function paintCast() {
  if (!castCtx) { castBtn.hidden = true; return; } // SDK not loaded (yet)
  const state = castCtx.getCastState();
  // Shown whenever the SDK is up - also in the installed app, which has no
  // browser toolbar. With no device found the click opens Chrome's own picker.
  castBtn.hidden = !castCtx;
  castBtn.classList.toggle("dim", state === cast.framework.CastState.NO_DEVICES_AVAILABLE);
  const on = Boolean(castSession());
  castBtn.setAttribute("aria-pressed", on ? "true" : "false");
  // A channel the TV can't play greys the button out up front. While casting
  // it stays clickable so the cast can still be stopped.
  const cannot = Boolean(playing) && !castEligible(playing);
  castBtn.disabled = cannot && !on;
  castBtn.classList.toggle("off", cannot);
  const stop = on ? " · Διακοπή μετάδοσης" : "";
  castBtn.title = cannot
    ? `Το ${playing.name} δεν μεταδίδεται σε Chromecast${stop}`
    : on ? "Διακοπή μετάδοσης" : "Μετάδοση σε Chromecast";
}

function castNote(title, text, hold = 2600) {
  document.getElementById("osd-num").textContent = "";
  document.getElementById("osd-name").textContent = title;
  document.getElementById("osd-now").textContent = text;
  flashOsd(hold);
}

async function castCurrent() {
  const session = castSession();
  if (!session || !playing) return;
  const asked = playing;
  const url = await castableUrl(playing);
  if (playing !== asked || castSession() !== session) return;
  const device = session.getCastDevice().friendlyName || "Chromecast";
  if (!url) {
    castNote(device, `Το ${playing.name} δεν μεταδίδεται· παίζει μόνο εδώ.`);
    resumeHere();
    return;
  }
  const info = new chrome.cast.media.MediaInfo(url, playing.audio ? "audio/mpeg" : "application/x-mpegurl");
  info.streamType = chrome.cast.media.StreamType.LIVE;
  const meta = new chrome.cast.media.GenericMediaMetadata();
  meta.title = playing.name;
  const entry = guide.get(playing.id);
  meta.subtitle = entry && entry.now ? entry.now.title : CATEGORIES[playing.cat].label;
  // Same story as the stream: "localhost" on the TV is the TV, so a local
  // logo has to come from this machine's home-network address.
  if (playing.logo) {
    const logoBase = onLocalhost && playing.logo.url.startsWith("/") ? await lanBase() : location.href;
    if (logoBase) meta.images = [new chrome.cast.Image(new URL(playing.logo.url, logoBase).href)];
  }
  info.metadata = meta;
  const req = new chrome.cast.media.LoadRequest(info);
  req.autoplay = true;
  const ch = playing;
  session.loadMedia(req).then(
    () => {
      if (playing !== ch) return;
      stopHere(ch, device);
      watchReceiver(session, ch, device, url);
    },
    (err) => {
      if (playing !== ch) return;
      castNote(device, `Η μετάδοση του ${ch.name} απέτυχε (${castErr(err)}).`, 7000);
      resumeHere();
    }
  );
}

const castErr = (err) => (err && (err.code || err.description)) || String(err || "άγνωστο σφάλμα");

/**
 * The receiver accepts a load before it has fetched a byte, so a TV that then
 * can't reach the stream - most often the relay on this device's LAN address,
 * blocked by Wi-Fi client isolation or a sleeping phone - just goes idle with
 * an error while this device has already gone quiet. Say so and play here.
 */
function watchReceiver(session, ch, device, url) {
  const media = session.getMediaSession && session.getMediaSession();
  if (!media) return;
  const { PlayerState, IdleReason } = chrome.cast.media;
  const onUpdate = (alive) => {
    if (!alive || playing !== ch) return media.removeUpdateListener(onUpdate);
    if (media.playerState === PlayerState.IDLE && media.idleReason === IdleReason.ERROR) {
      media.removeUpdateListener(onUpdate);
      const host = new URL(url).host;
      castNote(device, `Η τηλεόραση δεν μπόρεσε να φορτώσει το ${ch.name} από ${host}.`, 7000);
      resumeHere();
    }
  };
  media.addUpdateListener(onUpdate);
}

/** Keep the TV on the channel being watched; a no-op when not casting. */
function castFollow() {
  paintCast();
  if (castSession()) castCurrent();
}

function initCast() {
  if (castCtx || !window.cast || !window.cast.framework || !window.chrome || !chrome.cast) return;
  castCtx = cast.framework.CastContext.getInstance();
  castCtx.setOptions({
    receiverApplicationId: chrome.cast.media.DEFAULT_MEDIA_RECEIVER_APP_ID,
    autoJoinPolicy: chrome.cast.AutoJoinPolicy.ORIGIN_SCOPED,
  });
  const S = cast.framework.SessionState;
  castCtx.addEventListener(cast.framework.CastContextEventType.SESSION_STATE_CHANGED, (e) => {
    if (e.sessionState === S.SESSION_STARTED || e.sessionState === S.SESSION_RESUMED) castCurrent();
    if (e.sessionState === S.SESSION_ENDED) resumeHere();
    paintCast();
  });
  castCtx.addEventListener(cast.framework.CastContextEventType.CAST_STATE_CHANGED, paintCast);
  paintCast();
}

castBtn.addEventListener("click", () => {
  if (!castCtx) return;
  if (castSession()) castCtx.endCurrentSession(true);
  // "cancel" is the viewer closing the device list; anything else is worth showing.
  else castCtx.requestSession().catch((err) => {
    const code = castErr(err);
    if (code !== "cancel" && code !== chrome.cast.ErrorCode?.CANCEL) castNote("Chromecast", `Δεν συνδέθηκε (${code}).`, 7000);
  });
});
if (window.__castAvailable) initCast();
else window.addEventListener("cast-available", () => window.__castAvailable && initCast());

/* ---- live edge ----
   The pill shows for a live stream in the page's own video. A pause or a seek
   back leaves the picture behind live; the pill turns grey, stays up, and one
   click (or L) returns to the far right of the progress bar. */
const liveBtn = document.getElementById("s-live");
// Further behind than this counts as not live: a few segments of slack.
const LIVE_SLACK_S = 8;
// The smallest lag behind the edge seen while playing. Some streams start well
// back on purpose (Amagi's FAST channels send EXT-X-START:TIME-OFFSET=0), so
// "behind" means behind where this stream plays by itself, not behind the edge.
let liveBase = null;

/** Where "live" is right now, or null for no live stream in the video. */
function liveEdge() {
  if (video.hidden || !video.currentSrc) return null;
  if (hls) {
    const details = hls.levels[hls.currentLevel]?.details;
    if (details && !details.live) return null;
    if (Number.isFinite(hls.liveSyncPosition)) return hls.liveSyncPosition;
  } else if (video.duration !== Infinity) {
    return null;
  }
  const s = video.seekable;
  return s.length ? Math.max(s.start(s.length - 1), s.end(s.length - 1) - 3) : null;
}

function paintLive() {
  const edge = liveEdge();
  liveBtn.hidden = edge === null;
  if (edge === null) return;
  const lag = edge - video.currentTime;
  if (!video.paused && video.readyState >= 3 && (liveBase === null || lag < liveBase)) liveBase = lag;
  const behind = video.paused || lag - (liveBase ?? 0) > LIVE_SLACK_S;
  liveBtn.classList.toggle("behind", behind);
  liveBtn.title = behind ? "Μετάβαση στο ζωντανό (L)" : "Ζωντανά (L)";
}

function goLive() {
  const edge = liveEdge();
  if (edge === null) return;
  if (edge - video.currentTime > 1) video.currentTime = edge;
  liveBase = 0;
  video.play().catch(() => {});
  paintLive();
}

liveBtn.addEventListener("click", goLive);
for (const type of ["timeupdate", "pause", "play", "seeked", "emptied", "loadedmetadata"]) {
  video.addEventListener(type, paintLive);
}
document.getElementById("s-close").addEventListener("click", () => closePlayer({ stop: true }));
video.addEventListener("dblclick", (ev) => {
  ev.preventDefault();
  if (isDocked()) expandPlayer();
  else toggleFullscreen();
});
document.addEventListener("fullscreenchange", () => {
  const on = document.fullscreenElement === stage;
  const btn = document.getElementById("s-fs");
  btn.setAttribute("aria-label", on ? "Έξοδος από πλήρη οθόνη" : "Πλήρης οθόνη");
  btn.title = on ? "Έξοδος από πλήρη οθόνη (F)" : "Πλήρης οθόνη (F)";
});
document.getElementById("s-prev").addEventListener("click", () => stepChannel(-1));
document.getElementById("s-next").addEventListener("click", () => stepChannel(1));

function toggleMute() {
  const el = activeMedia() || video;
  el.muted = !el.muted;
  if (!playing) return;
  document.getElementById("osd-num").textContent = "";
  document.getElementById("osd-name").textContent = el.muted ? "Σίγαση" : "Ήχος";
  document.getElementById("osd-now").textContent = playing.name;
  flashOsd(1400);
}

/* ---- volume ----
   Up/Down step the volume of whatever is playing, video or radio, and the level
   is shared and remembered so the next channel starts where the last one was.
   An embedded page keeps its own volume, out of reach of the parent page;
   Mega's Vindral player runs on the page, so it follows the level too. */
const VOLUME_STEP = 0.1;
let volume = Number(store.get("greektv.volume", 1));
if (!Number.isFinite(volume) || volume < 0 || volume > 1) volume = 1;
video.volume = volume;
radio.volume = volume;

function stepVolume(dir) {
  const el = activeMedia();
  if (!el) {
    document.getElementById("osd-num").textContent = "";
    document.getElementById("osd-name").textContent = "Ένταση";
    document.getElementById("osd-now").textContent = "Ρυθμίζεται μέσα από τον ενσωματωμένο player";
    flashOsd(1600);
    return;
  }
  volume = Math.round(Math.min(1, Math.max(0, volume + dir * VOLUME_STEP)) * 10) / 10;
  video.volume = volume;
  radio.volume = volume;
  if (vindral) vindral.volume = volume;
  // Turning it up out of silence also lifts the mute.
  if (dir > 0 && el.muted) el.muted = false;
  store.set("greektv.volume", volume);
  document.getElementById("osd-num").textContent = "";
  document.getElementById("osd-name").textContent = el.muted || volume === 0 ? "Ένταση · σίγαση" : "Ένταση";
  document.getElementById("osd-now").textContent =
    "▮".repeat(Math.round(volume * 10)) + "▯".repeat(10 - Math.round(volume * 10)) + `  ${Math.round(volume * 100)}%`;
  flashOsd(1400);
}

// The native controls' slider is the other way in; keep the shared level in step.
for (const el of [video, radio]) {
  el.addEventListener("volumechange", () => {
    if (Math.abs(el.volume - volume) < 0.001) return;
    volume = el.volume;
    (el === video ? radio : video).volume = volume;
    store.set("greektv.volume", volume);
  });
}

function togglePause() {
  const el = activeMedia();
  // An embedded page or a channel that hasn't loaded has nothing to pause.
  if (!el) return;
  // Read before acting: Vindral's state changes a moment after the call.
  const wasPaused = el.paused;
  if (wasPaused) el.play().catch(() => {});
  else el.pause();
  document.getElementById("osd-num").textContent = "";
  document.getElementById("osd-name").textContent = wasPaused ? "Αναπαραγωγή" : "Παύση";
  document.getElementById("osd-now").textContent = playing.name;
  flashOsd(1400);
}

/* ---- typing a channel number ----
   As on a remote: digits collect in the banner and the channel tunes once
   three are in, or after a short pause. */
let dialed = "";
let dialTimer;

function dialDigit(d) {
  dialed = (dialed + d).slice(-3);
  document.getElementById("osd-num").textContent = dialed.padEnd(3, "_");
  document.getElementById("osd-name").textContent = "Κανάλι";
  document.getElementById("osd-now").textContent = "";
  flashOsd(1800);
  clearTimeout(dialTimer);
  if (dialed.length === 3) tuneDialed();
  else dialTimer = setTimeout(tuneDialed, 1300);
}

function tuneDialed() {
  clearTimeout(dialTimer);
  const id = Number(dialed);
  dialed = "";
  const ch = CHANNELS.find((c) => c.id === id);
  if (!ch) {
    document.getElementById("osd-name").textContent = "Δεν υπάρχει κανάλι";
    document.getElementById("osd-now").textContent = String(id).padStart(3, "0");
    document.getElementById("osd-num").textContent = "";
    flashOsd(1600);
    return;
  }
  if (playing && playing.id === ch.id) showOsd(ch);
  else zapTo(ch);
}

function paintPlayerFav() {
  if (!playing) return;
  const btn = document.getElementById("p-fav");
  const on = favs.has(playing.id);
  btn.setAttribute("aria-pressed", on ? "true" : "false");
  btn.setAttribute("aria-label", on ? "Αφαίρεση από τα αγαπημένα" : "Προσθήκη στα αγαπημένα");
  btn.querySelector("use").setAttribute("href", on ? "#i-star" : "#i-star-o");
}

function openPlayer(ch, { push = true } = {}) {
  // The docked window already plays this channel: grow it back rather than
  // restart the stream.
  if (isDocked() && playing && playing.id === ch.id) {
    expandPlayer({ push });
    return;
  }
  lastFocus = document.activeElement;
  undock();
  playing = ch;
  player.setAttribute("open", "");
  document.body.style.overflow = "hidden";
  minibar.hidden = true;
  document.body.classList.remove("with-bar");
  buildSwitcher();
  loadChannel(ch, { push });
  document.getElementById("p-close").focus();
}

/* ---- picture in picture ------------------------------------------------
   The PiP button (or P) does not stop a TV channel: the overlay shrinks into a window in
   a corner of the page, and the grid stays usable underneath. It is the same
   element, restyled - moving the video or iframe in the DOM would reload an
   embedded page and could interrupt the stream. Radio already has its bar,
   and a channel with nothing to show has nothing worth keeping on screen. */
const DOCK_CORNERS = ["br", "bl", "tr", "tl"];
const isDocked = () => player.hasAttribute("docked");
const canDockChannel = (ch) => Boolean(ch && !ch.audio && !ch.unavailable);
const canDock = () => canDockChannel(playing);

function undock() {
  player.removeAttribute("docked");
  player.setAttribute("aria-modal", "true");
}

function dockPlayer({ push = true } = {}) {
  if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
  player.removeAttribute("open");
  player.setAttribute("docked", "");
  player.setAttribute("aria-modal", "false");
  player.dataset.corner = DOCK_CORNERS.includes(store.get("greektv.dock")) ? store.get("greektv.dock") : "br";
  document.body.style.overflow = "";
  document.getElementById("dock-name").textContent = playing.name;
  document.title = BASE_TITLE;
  if (push && channelFromUrl()) history.pushState({}, "", HOME);
  if (lastFocus && lastFocus.isConnected) lastFocus.focus();
}

function expandPlayer({ push = true } = {}) {
  lastFocus = document.activeElement;
  undock();
  player.setAttribute("open", "");
  document.body.style.overflow = "hidden";
  buildSwitcher();
  document.title = `${playing.name} · Greek TV & Radio`;
  if (push && !atChannel(playing)) {
    history.pushState({ ch: playing.id }, "", channelPath(playing));
  }
  document.getElementById("p-close").focus();
}

/**
 * @param {{push?: boolean, stop?: boolean}} opts stop=true ends playback even
 *        for a TV channel that would otherwise carry on docked.
 */
function closePlayer({ push = true, stop = false } = {}) {
  if (!stop && player.hasAttribute("open") && canDock()) {
    dockPlayer({ push });
    return;
  }
  cancelRetry();
  if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
  teardown();
  undock();
  player.removeAttribute("open");
  document.body.style.overflow = "";
  playing = null;
  playingUrl = null;
  castSrc = null;
  castStoppedHere = false;
  hideNote();
  // teardown() left the radio running on purpose; the bar takes it from here.
  paintMiniBar();
  document.title = BASE_TITLE;
  if (push && channelFromUrl()) history.pushState({}, "", HOME);
  if (lastFocus && lastFocus.isConnected) lastFocus.focus();
}

// Back and Forward move through the channels visited, and back out of the
// player entirely at the start. Nothing here pushes new entries.
window.addEventListener("popstate", () => {
  const ch = channelFromUrl();
  if (!ch) {
    if (player.hasAttribute("open")) closePlayer({ push: false });
    return;
  }
  if (!player.hasAttribute("open")) openPlayer(ch, { push: false });
  else if (!playing || playing.id !== ch.id) loadChannel(ch, { push: false });
});

// X and Esc stop the channel; the PiP button (and P) keep it going in a corner.
document.getElementById("p-close").addEventListener("click", () => closePlayer({ stop: true }));
document.getElementById("p-dock").addEventListener("click", () => closePlayer());
document.getElementById("dock-expand").addEventListener("click", () => expandPlayer());
document.getElementById("dock-stop").addEventListener("click", () => closePlayer({ stop: true }));
document.getElementById("dock-prev").addEventListener("click", () => stepChannel(-1));
document.getElementById("dock-next").addEventListener("click", () => stepChannel(1));

// The docked window can be dragged to any corner; it snaps to the nearest one
// on release and remembers it for next time.
{
  const bar = document.getElementById("dock-bar");
  let drag = null;
  bar.addEventListener("pointerdown", (ev) => {
    if (!isDocked() || ev.button !== 0 || ev.target.closest("button")) return;
    drag = { x: ev.clientX, y: ev.clientY, moved: false };
    bar.setPointerCapture(ev.pointerId);
  });
  bar.addEventListener("pointermove", (ev) => {
    if (!drag) return;
    const dx = ev.clientX - drag.x;
    const dy = ev.clientY - drag.y;
    if (!drag.moved && Math.hypot(dx, dy) < 4) return;
    drag.moved = true;
    player.classList.add("dragging");
    player.style.transform = `translate(${dx}px, ${dy}px)`;
  });
  const drop = () => {
    if (!drag) return;
    const moved = drag.moved;
    drag = null;
    player.classList.remove("dragging");
    if (!moved) return;
    const box = player.getBoundingClientRect();
    const cx = box.left + box.width / 2;
    const cy = box.top + box.height / 2;
    const corner = (cy < innerHeight / 2 ? "t" : "b") + (cx < innerWidth / 2 ? "l" : "r");
    player.style.transform = "";
    player.dataset.corner = corner;
    store.set("greektv.dock", corner);
  };
  bar.addEventListener("pointerup", drop);
  bar.addEventListener("pointercancel", drop);
  bar.addEventListener("dblclick", (ev) => {
    if (isDocked() && !ev.target.closest("button")) expandPlayer();
  });
}
document.getElementById("p-prev").addEventListener("click", () => stepChannel(-1));
document.getElementById("p-next-ch").addEventListener("click", () => stepChannel(1));
document.getElementById("p-fav").addEventListener("click", () => {
  if (!playing) return;
  if (favs.has(playing.id)) favs.delete(playing.id);
  else favs.add(playing.id);
  store.set("greektv.favs", [...favs]);
  paintPlayerFav();
  render();
});

// Copy the deep link. Falls back to a hidden textarea because the async
// clipboard API needs a secure context, which plain http://localhost has but
// an http:// LAN address would not.
let copyTimer;
document.getElementById("p-copy").addEventListener("click", async () => {
  if (!playing) return;
  const btn = document.getElementById("p-copy");
  const link = channelLink(playing);
  let ok = true;

  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(link);
    } else {
      const ta = document.createElement("textarea");
      ta.value = link;
      ta.setAttribute("readonly", "");
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      ok = document.execCommand("copy");
      ta.remove();
    }
  } catch {
    ok = false;
  }

  btn.querySelector("use").setAttribute("href", ok ? "#i-check" : "#i-link");
  btn.title = ok ? "Ο σύνδεσμος αντιγράφηκε" : link;
  clearTimeout(copyTimer);
  copyTimer = setTimeout(() => {
    btn.querySelector("use").setAttribute("href", "#i-link");
    btn.title = "Αντιγραφή συνδέσμου";
  }, 1600);
});

player.addEventListener("click", (ev) => {
  if (ev.target === player && player.hasAttribute("open")) closePlayer();
});
// Native playback - radio, and HLS in Safari - never reaches the hls.js
// MANIFEST_PARSED handler, so this is where those streams drop the spinner.
video.addEventListener("playing", () => {
  hideNote();
  // Picture is up: nothing from the radio side may be covering it.
  syncStage();
});

// Covers the native-playback path: without this a stream the element cannot
// decode would sit on "Σύνδεση…" forever. Ignore the synthetic error that
// teardown() raises when it clears the source.
video.addEventListener("error", () => {
  if (!playing || !video.getAttribute("src")) return;
  retryOrFail("Το βίντεο δεν φορτώθηκε");
});

/* --------------------------------------------------------------- controls */
const input = document.getElementById("q");
const searchWrap = document.getElementById("searchwrap");
let debounce;

input.addEventListener("input", () => {
  searchWrap.classList.toggle("has", input.value.length > 0);
  clearTimeout(debounce);
  debounce = setTimeout(() => {
    state.query = input.value;
    render();
  }, 90);
});
input.addEventListener("keydown", (ev) => {
  if (ev.key === "Escape") {
    input.value = "";
    state.query = "";
    searchWrap.classList.remove("has");
    render();
  }
});

/**
 * Keys that work whenever a channel is on screen, full or docked. Returns true
 * when the key was taken. Text fields and modifier chords are left alone, so
 * typing a search while the corner window plays still types.
 */
function playerKey(ev) {
  if (ev.ctrlKey || ev.metaKey || ev.altKey) return false;
  if (ev.target.closest && ev.target.closest("input, textarea, select, [contenteditable]")) return false;
  const docked = isDocked();
  switch (ev.key) {
    // Space pauses. Taken even on a focused button (the player focuses X on
    // open, and Space would otherwise click it), but not on the video, whose
    // own controls already toggle, and not while docked, where it scrolls.
    case " ":
      if (docked || ev.target === video) return false;
      togglePause();
      return true;
    // While docked, Page Up/Down still scroll the grid underneath.
    case "PageUp":
      if (docked) return false;
    // falls through
    case "[":
      stepChannel(-1);
      return true;
    case "PageDown":
      if (docked) return false;
    // falls through
    case "]":
      stepChannel(1);
      return true;
    case "m":
    case "M":
      toggleMute();
      return true;
    case "f":
    case "F":
      if (docked) expandPlayer();
      else toggleFullscreen();
      return true;
    case "p":
    case "P":
      if (docked) expandPlayer();
      else if (canDock()) closePlayer();
      return true;
    case "i":
    case "I":
      showOsd(playing, { hold: 4000 });
      return true;
    case "l":
    case "L":
      goLive();
      return true;
  }
  if (/^[0-9]$/.test(ev.key)) {
    dialDigit(ev.key);
    return true;
  }
  return false;
}

// A framed player can take keyboard focus - Mega's Vindral player focuses
// itself as it starts - and keys pressed inside a cross-origin frame never
// reach this page, so Left/Right stopped zapping. Whenever focus lands in the
// frame, take it back: a click inside still reaches the frame (mouse events
// follow the pointer, not focus), and the reel keys keep working.
window.addEventListener("blur", () => {
  setTimeout(() => {
    if (document.activeElement === frame && !frame.hidden) {
      stage.focus({ preventScroll: true });
    }
  }, 0);
});

document.addEventListener("keydown", (ev) => {
  if ((player.hasAttribute("open") || isDocked()) && playing && playerKey(ev)) {
    ev.preventDefault();
    return;
  }
  if (player.hasAttribute("open")) {
    if (ev.key === "Escape") {
      // The browser leaves fullscreen on its own Escape; don't close too.
      if (document.fullscreenElement) return;
      closePlayer({ stop: true });
      return;
    }
    // Zap through the reel. Focus is kept out of embedded pages (see the
    // window blur handler above) so these reach us there too.
    if (ev.key === "ArrowLeft") {
      ev.preventDefault();
      stepChannel(-1);
      return;
    }
    if (ev.key === "ArrowRight") {
      ev.preventDefault();
      stepChannel(1);
      return;
    }
    if (ev.key === "ArrowUp" || ev.key === "ArrowDown") {
      ev.preventDefault();
      if (playing) stepVolume(ev.key === "ArrowUp" ? 1 : -1);
      return;
    }
    return;
  }
  if (ev.target === input) return;
  if (ev.key === "/" && !ev.metaKey && !ev.ctrlKey) {
    ev.preventDefault();
    input.focus();
    input.select();
  }
  if ((ev.key === "k" || ev.key === "K") && (ev.metaKey || ev.ctrlKey)) {
    ev.preventDefault();
    input.focus();
    input.select();
  }
});

for (const btn of document.querySelectorAll(".seg button")) {
  btn.addEventListener("click", () => {
    state.sort = btn.dataset.sort;
    for (const other of document.querySelectorAll(".seg button")) other.setAttribute("aria-pressed", "false");
    btn.setAttribute("aria-pressed", "true");
    render();
  });
}

// Every load opens on the whole catalogue. Browsers restore a checkbox's
// last state on reload and Back, which would leave the box disagreeing with
// the grid, so the boxes follow the state rather than the other way round.
document.getElementById("only-playable").checked = state.onlyPlayable;
document.getElementById("only-guide").checked = state.onlyGuide;

document.getElementById("only-playable").addEventListener("change", (ev) => {
  state.onlyPlayable = ev.target.checked;
  render();
});
document.getElementById("only-guide").addEventListener("change", (ev) => {
  state.onlyGuide = ev.target.checked;
  render();
});

// Zapping: a random channel from whatever is on screen, preferring one with an
// open stream so it lands on video rather than an embedded page.
document.getElementById("zap").addEventListener("click", () => {
  const pool = visible();
  if (!pool.length) return;
  const streamable = pool.filter((ch) => ch.stream);
  const from = streamable.length ? streamable : pool;
  const pick = from[Math.floor(Math.random() * from.length)];
  if (player.hasAttribute("open")) loadChannel(pick);
  else openPlayer(pick);
});

/* ------------------------------------------------------------------- boot */
/** The direct-stream count moves as streams die and recover, so it's derived. */
function refreshCounts() {
  const n = directCount();
  const note =
    `Όλα τα κανάλια ανοίγουν στη σελίδα. ${n} παίζουν απευθείας· ` +
    `τα υπόλοιπα φορτώνουν τη σελίδα τους από το ` +
    `<a href="https://www.greektv.live/tv" target="_blank" rel="noopener">greektv.live</a> ενσωματωμένη.`;
  document.getElementById("rail-note").innerHTML = note;
  document.getElementById("rail-note-mobile").innerHTML = note;
  document.getElementById("tagline").textContent =
    `${CHANNELS.filter((c) => !c.audio).length} κανάλια · ` +
    `${CHANNELS.filter((c) => c.audio).length} σταθμοί · ${n} με απευθείας ροή`;
}
refreshCounts();

/* -------------------------------------------------------------------- pwa */
// Paint the splash tiles from the same hues as the icon, dismiss it once the
// grid exists, register the worker, and surface an install button only when the
// browser actually offers one.
function splashDown() {
  const el = document.getElementById("splash");
  if (!el) return;
  el.classList.add("gone");
  // Match the CSS transition; removing the node keeps it out of the a11y tree.
  setTimeout(() => el.remove(), 420);
}

function paintSplash() {
  const grid = document.querySelector(".splash-grid");
  if (!grid) return;
  grid.innerHTML = CATEGORIES.slice(0, 9)
    .map((cat, i) => `<i style="background:hsl(${cat.hue} 62% ${i % 2 ? 52 : 44}%);animation-delay:${i * 90}ms"></i>`)
    .join("");
}

function initPwa() {
  paintSplash();

  if ("serviceWorker" in navigator) {
    // True only when a worker is already in charge, i.e. this is a repeat
    // visit. On a first install the page is already running what the new worker
    // would serve, so there is nothing to reload for.
    const hadController = Boolean(navigator.serviceWorker.controller);
    let reloading = false;

    navigator.serviceWorker.addEventListener("controllerchange", () => {
      if (!hadController || reloading) return;
      // Don't yank a running stream out from under the viewer; assets are
      // network-first now, so the next ordinary load picks the new build up
      // anyway. This only makes the current tab catch up sooner.
      if (radioCh || player.hasAttribute("open") || isDocked()) return;
      reloading = true;
      location.reload();
    });

    // After load, so the worker never competes with the first paint or the
    // guide request for bandwidth.
    window.addEventListener("load", () => {
      navigator.serviceWorker.register(`${HOME}sw.js`).catch(() => {
        /* an unregistered worker costs nothing - the app is fine without it */
      });
    });
  }

  const btn = document.getElementById("install");
  if (!btn) return;
  let prompt = null;

  // iOS never fires beforeinstallprompt: installing is Share → Add to Home
  // Screen, which no page can trigger. So in a browser tab the button opens a
  // short how-to instead, and once launched from the home screen it stays away.
  const standalone = navigator.standalone === true ||
    window.matchMedia("(display-mode: standalone)").matches;
  if (IS_IOS) {
    if (standalone) return;
    const sheet = document.getElementById("ios-install");
    const close = () => sheet.removeAttribute("open");
    btn.hidden = false;
    btn.addEventListener("click", () => {
      sheet.setAttribute("open", "");
      document.getElementById("ios-install-close").focus();
    });
    document.getElementById("ios-install-close").addEventListener("click", close);
    sheet.addEventListener("click", (ev) => {
      if (ev.target === sheet) close();
    });
    return;
  }

  window.addEventListener("beforeinstallprompt", (ev) => {
    // Chrome would otherwise show its own mini-infobar; we want the button.
    ev.preventDefault();
    prompt = ev;
    btn.hidden = false;
  });

  btn.addEventListener("click", async () => {
    if (!prompt) return;
    btn.hidden = true;
    prompt.prompt();
    await prompt.userChoice;
    // The event is single-use, so drop it either way and let a later
    // beforeinstallprompt bring the button back if the install was dismissed.
    prompt = null;
  });

  window.addEventListener("appinstalled", () => {
    btn.hidden = true;
    prompt = null;
  });
}

initPwa();

buildRail();
render();
splashDown();
loadGuide();
loadSongs();
persistSaved();

// A /c/<slug> path (or a legacy #ch=<id> hash) opens straight into that
// channel, so a reload or a shared link lands back on the same one.
const deepLinked = channelFromUrl();
if (deepLinked) {
  // Canonicalise to /c/<slug> and shed any legacy hash, without adding an
  // entry - Back should leave the site, not re-close the player.
  history.replaceState({ ch: deepLinked.id }, "", channelPath(deepLinked));
  openPlayer(deepLinked, { push: false });
} else if (location.pathname.startsWith("/c/") || (STATIC && location.hash.startsWith("#ch="))) {
  // A link to a channel that no longer exists shouldn't leave a dead URL up.
  history.replaceState({}, "", HOME);
}

setInterval(loadGuide, EPG_REFRESH_MS);
setInterval(loadSongs, SONG_REFRESH_MS);
// Progress bars creep forward between guide fetches.
setInterval(() => {
  if (!guide.size) return;
  const at = Date.now();
  for (const entry of guide.values()) {
    if (!entry.now) continue;
    const span = entry.now.stop - entry.now.start;
    if (span > 0) {
      entry.now.progress = Math.max(0, Math.min(100, Math.round(((at - entry.now.start) / span) * 100)));
    }
  }
  repaintGuide();
}, TICK_MS);
