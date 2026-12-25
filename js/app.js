import { SupabaseStore, LocalStore, latestByQuestion } from "./store.js";
import { t, getLang, setLang, locale } from "./i18n.js";
import { offlineEnabled, registerSW, unregisterSW, autonomous, setAutonomous } from "./offline.js";
import { REVISION } from "./revision.js";   // fiches « Révision CEH » (chapitres 601-614)
import { REVAUDIO } from "./revision-audio.js";
import { DESTINATION } from "./destination.js";
import { EXPRESS } from "./express-audio.js";
import { DETAIL } from "./detail-audio.js";
import { BOOK } from "./book-audio.js";
import { COURS } from "./cours-audio.js";
import { EXPERT } from "./expert.js";
REVISION.forEach(r => { if (REVAUDIO[r.id]) r.audio = REVAUDIO[r.id]; });   // volet « Version audio » des chapitres

/** Vrai dans l'application Android (pont vocal AndroidTTS fourni par l'APK). */
const IN_APP = !!window.AndroidTTS;

const CFG = window.CEH_CONFIG || {};
const PASS = CFG.PASS_MARK || 70;
const DOMAIN_IDS = [1, 2, 3, 4, 5, 6, 7, 8];
/* Site CEH : QCM par chapitre (601-614, rédigés d'après le CEH Study Guide de Matt Walker) et Practice Exam du livre (701), dans la même base
   Supabase que le site CISSP. Les chapitres CISSP (1-112, 401-408) ne sont pas chargés. */
const SECTIONS = ["revision", "ceh-guide", "ceh-practice", "ceh-isc2", "improve", "search", "settings"];
// Onglet « QCM » (1.6, demande HB) : QCM par chapitre, Practice et Examen blanc regroupés, avec un choix en haut de l'onglet
const QCM_SECS = ["ceh-guide", "ceh-practice", "ceh-isc2"];
const DEF_SEC = "revision";
const CEH_DOMS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14];   // CEH : un « domaine » = un chapitre du livre
// Révision express (3.32) : introduction (0), 6 domaines (1-6), dernier quart d'heure (7), volet unique « audio »
const XP = EXPRESS.map(r => ({ ...r, x: true }));
// Révision détaillée (CEH 1.2, environ 3 h) : même format que l'express, identifiants 100-115, en tête de l'onglet Révision
const DX = DETAIL.map(r => ({ ...r, x: true, dx: true }));
// Résumé du livre (1.6) : un résumé par chapitre (ids 201-214), tout en haut de l'onglet Révision
const BK = BOOK.map(r => ({ ...r, x: true, bk: true }));
// Cours EC-Council (2.5, demande HB) : modules 1 à 20 traduits et reformulés en français, puis le glossaire (ids 301-321)
const CO = COURS.map(r => ({ ...r, x: true, co: true }));
const XPALL = [...XP, ...DX, ...BK, ...CO];
/* Section « Expert CEH » (2.1, demande HB) : pièges et questions probables, à la fin de chaque chapitre de chaque version
   de révision (Résumé du livre, Dernier jour, Express) et en volet dans la Révision détaillée. */
const EXPERT_H = { fr: "🎯 Expert CEH : pièges et questions probables", en: "🎯 CEH expert: traps and likely questions" };
const EXPERT_INTRO = { fr: "Écoute bien, ce sont les points qui tombent le plus souvent.", en: "Listen carefully, these are the points that come up most often." };
for (const [list, base] of [[XP, 0], [DX, 100], [BK, 200]]) for (const r of list) {
  const e = EXPERT[r.id - base]; if (!e || r.id - base < 1 || r.id - base > 14) continue;
  for (const L of Object.keys(r.audio)) if (e[L] && r.audio[L] && r.audio[L].length) r.audio[L] = [...r.audio[L], "## " + EXPERT_H[L], EXPERT_INTRO[L], ...e[L]];
}
REVISION.forEach(r => { const e = EXPERT[r.id - 600]; if (e) r.expert = e; });
const XDOMS = ["X", "Y", "B", "C"];
const xpKey = dom => dom === "Y" ? "xd" : dom === "B" ? "bk" : dom === "C" ? "co" : "xp";
const xpTitle = (r, lang) => r.title ? (r.title[lang] || r.title.fr) : t("cehDomain." + r.id, {}, lang);
const xpNum = () => "";   // CEH : le titre dit déjà « Chapitre n »
/** Chapitres de ce site. */
const isOwnChapter = id => id > 600 && id < 800;

const app = document.getElementById("app");
const state = {
  store: null, session: null,
  chapters: [], questions: [], byId: new Map(), notes: new Map(),
  attempts: [], latest: new Map(),
  quiz: null, timer: null, lastResult: null,
  view: "boot", authMode: "login",
  section: (() => { try { const v = localStorage.getItem("ceh-section"); return SECTIONS.includes(v) ? v : DEF_SEC; } catch { return DEF_SEC; } })(),
};

// ------------------------------------------------------------------ utils
const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const pad = n => String(n).padStart(2, "0");
const letter = i => String.fromCharCode(65 + i);
const pct = (a, b) => (b ? Math.round((a / b) * 100) : 0);
const fmtTime = s => `${pad(Math.floor(s / 60))}:${pad(s % 60)}`;
const fmtDate = d => new Date(d).toLocaleString(locale(), { dateStyle: "short", timeStyle: "short" });
function shuffle(a) { a = [...a]; for (let i = a.length - 1; i > 0; i--) { const j = (Math.random() * (i + 1)) | 0; [a[i], a[j]] = [a[j], a[i]]; } return a; }
const sameSet = (a, b) => a.length === b.length && [...a].sort().join() === [...b].sort().join();

/* Mise en forme des listes collées dans le texte du livre (« 1. … 2. … 3. … », « I. … II. … III. … ») :
   on passe à la ligne avant chaque élément, seulement si au moins 3 éléments se suivent dans l'ordre
   (évite les faux positifs comme « Type I. » isolé). Affichage via CSS white-space: pre-line. */
const SEQS = [
  ["1.", "2.", "3.", "4.", "5.", "6.", "7.", "8.", "9."],
  ["I.", "II.", "III.", "IV.", "V.", "VI.", "VII.", "VIII."],
];
function breakSeq(t, labels) {
  const at = []; let pos = 0;
  for (const lab of labels) {
    const i = t.indexOf(" " + lab + " ", pos);
    if (i < 0) break;
    at.push(i); pos = i + lab.length + 1;
  }
  if (at.length < 3) return t;
  let out = t;
  for (const i of at.reverse()) out = out.slice(0, i) + "\n" + out.slice(i + 1);
  return out;
}
function listBreaks(t) {
  if (!t) return t;
  for (const s of SEQS) t = breakSeq(t, s);
  return t;
}

/** Texte d'une question dans la langue voulue (repli sur l'anglais si pas de traduction). */
function qText(q, lang = getLang()) {
  const f = o => ({ ...o, question: listBreaks(o.question), explanation: listBreaks(o.explanation) });
  if (lang === "fr" && q.question_fr) {
    return f({ question: q.question_fr, options: q.options_fr || q.options, explanation: q.explanation_fr || q.explanation,
      scenario: q.scenario_fr || q.scenario, lang: "fr" });
  }
  return f({ question: q.question, options: q.options, explanation: q.explanation, scenario: q.scenario, lang: "en" });
}
const hasFr = q => !!q.question_fr;

/* Lecture à voix haute (anglais, et français quand la question est affichée en français) via l'API Web Speech. */
// Dans l'application Android, la WebView ne parle pas : on passe par le moteur vocal du téléphone (pont AndroidTTS).
const nativeTTS = window.AndroidTTS || null;
const canSpeak = !!nativeTTS || ("speechSynthesis" in window && "SpeechSynthesisUtterance" in window);
let speakingId = null, speakSeq = 0, speakEnd = null;
/* Lecteur : lecture en cours (pour pause / reprise / vitesse depuis la barre du haut). */
let player = null;   // { key, units, lang, btn, idx, paused }
const RATES = [0.6, 0.75, 0.9, 1, 1.15, 1.3, 1.5, 1.75, 2];
let ttsRate = (() => { try { const v = parseFloat(localStorage.getItem("ceh-tts-rate")); return RATES.includes(v) ? v : 1; } catch { return 1; } })();
let lastCancel = 0;
function haltEngine() {
  speakSeq++;   // invalide les événements de la lecture en cours
  if (nativeTTS) nativeTTS.stop(); else if (canSpeak) { speechSynthesis.cancel(); lastCancel = Date.now(); }
}
function stopSpeak() {
  if (player && player.rd) rdUpdate(player, false, true);
  haltEngine();
  speakingId = null; player = null; hlClear(); keepAwake(false);
  const f = speakEnd; speakEnd = null; if (f) f();
  document.querySelectorAll(".btn-speak.on").forEach(b => b.classList.remove("on"));
  renderPlayer();
}
function pauseSpeak() {
  if (!player || player.paused) return;
  if (player.rd) rdUpdate(player, false, true);
  haltEngine(); player.paused = true; keepAwake(false); renderPlayer();
}
function resumeSpeak() {
  if (!player || !player.paused) return;
  player.paused = false; playFrom(player.idx);
}
/* Temps de lecture estimé affiché devant les boutons « Lire » (3.25) : ≈ 62 ms par caractère à vitesse 1, divisé par la
   vitesse choisie, + un petit blanc par phrase. Le libellé est recalculé quand la vitesse change. */
const READ_MS_PER_CHAR = 62;
function readEstText(chars, units = 0) {
  const ms = chars * READ_MS_PER_CHAR / (ttsRate || 1) + units * 250, min = Math.round(ms / 60000);
  if (ms < 60000) return "< 1 min";
  return min >= 60 ? `${Math.floor(min / 60)} h ${String(min % 60).padStart(2, "0")}` : `${min} min`;
}
const textSize = lines => ({ chars: lines.reduce((n, l) => n + String(l).length, 0), units: lines.length });
/** Pose (ou met à jour) le badge « ⏱ 12 min » juste avant un bouton de lecture. */
function setReadEst(btn, size) {
  if (!btn || !size) return;
  let sp = btn.previousElementSibling;
  if (!sp || !sp.classList.contains("read-est")) { sp = document.createElement("span"); sp.className = "read-est mono"; btn.before(sp); }
  sp.dataset.chars = size.chars; sp.dataset.units = size.units;
  sp.textContent = "⏱ " + readEstText(size.chars, size.units);
  sp.title = getLang() === "fr" ? "Temps de lecture estimé à la vitesse choisie" : "Estimated reading time at the chosen speed";
}
function refreshReadEst() {
  document.querySelectorAll(".read-est").forEach(sp => { sp.textContent = "⏱ " + readEstText(+sp.dataset.chars || 0, +sp.dataset.units || 0); });
  document.querySelectorAll(".xp-total").forEach(sp => { sp.textContent = readEstText(+sp.dataset.chars || 0, +sp.dataset.units || 0); });
}
function setRate(dir) {
  const i = RATES.indexOf(ttsRate);
  ttsRate = RATES[Math.max(0, Math.min(RATES.length - 1, i + dir))];
  try { localStorage.setItem("ceh-tts-rate", String(ttsRate)); } catch { /* ignore */ }
  refreshReadEst(); rdRenderBox();
  if (player && !player.paused) { haltEngine(); playFrom(player.idx); } else renderPlayer();
}
/* Choix de la voix, par langue (appli Android : voix du téléphone ; navigateur : voix du navigateur). */
const VOICE_KEY = l => `ceh-voice-${l}`;
const voicePref = l => { try { return localStorage.getItem(VOICE_KEY(l)) || ""; } catch { return ""; } };
/** Voix disponibles pour une langue : [{ name, label }]. */
/** Appli : aucune voix installée pour cette langue (fréquent sur Android TV, qui n'a souvent que la voix française) :
 *  Android lirait alors l'anglais avec la voix française. On le signale une fois, avec le moyen d'installer la voix. */
const noVoiceWarned = new Set();
function warnNoVoice(lang) {
  if (noVoiceWarned.has(lang) || typeof nativeTTS.voices !== "function") return;
  if (voiceList(lang).length) { noVoiceWarned.add(lang); return; }   // voix présente : plus besoin de vérifier
  if (!voiceList(lang === "fr" ? "en" : "fr").length) return;   // moteur pas prêt   // voix présente, ou moteur pas prêt
  noVoiceWarned.add(lang);
  const fr = getLang() === "fr";
  toast(lang === "en"
    ? (fr ? "Aucune voix anglaise n'est installée sur cet appareil : l'anglais est lu avec une voix française. Choisis « Installer d'autres voix… » dans le menu des voix, puis télécharge Anglais (États-Unis)."
          : "No English voice is installed on this device: English is read with a French voice. Pick \"Install more voices…\" in the voice menu, then download English (United States).")
    : (fr ? "Aucune voix française n'est installée sur cet appareil. Choisis « Installer d'autres voix… » dans le menu des voix."
          : "No French voice is installed on this device. Pick \"Install more voices…\" in the voice menu."), "warn", 10000);
}
const nativeVoiceCache = {};
document.addEventListener("visibilitychange", () => { if (!document.hidden) for (const k in nativeVoiceCache) delete nativeVoiceCache[k]; });   // retour des réglages de voix
function voiceList(lang) {
  if (nativeTTS) {
    if (typeof nativeTTS.voices !== "function") return [];
    // la liste des voix d'Android est lente à obtenir : gardée 60 s (sinon chaque phrase lue retardait la lecture)
    const c = nativeVoiceCache[lang];
    let vs = [];
    if (c && Date.now() - c.at < 60000) vs = c.vs;
    else { try { vs = JSON.parse(nativeTTS.voices(lang)); } catch { return []; } if (vs.length) nativeVoiceCache[lang] = { vs, at: Date.now() }; }
    // déjà triées par l'appli (les plus naturelles d'abord) ; ★ = qualité « élevée » d'Android, 🌐 = demande Internet
    const country = { "fr-FR": "France", "en-US": "US", "en-GB": "UK" };
    return vs.slice(0, 12).map((v, i) => {
      const code = ((/-x-([a-z0-9]+)-/i.exec(v.name) || [])[1] || v.name).toUpperCase();
      return { name: v.name, label: `${country[v.locale] || v.locale} ${code}${v.q >= 400 ? " ★" : ""}${v.net ? " 🌐" : ""}` };
    });
  }
  if (!canSpeak) return [];
  // français de France, anglais US et UK ; voix neuronales (« Natural », « Online », « Neural ») d'abord
  const ok = lang === "fr" ? /^fr[-_]FR$/i : /^en[-_](US|GB)$/i, natural = v => /Natural|Online|Neural|Premium|Enhanced/i.test(v.name);
  return speechSynthesis.getVoices().filter(v => ok.test(v.lang))
    .sort((a, b) => natural(b) - natural(a))
    .map(v => ({ name: v.name, label: `${v.name.replace(/^Microsoft |^Google /, "").replace(/ - .*$/, "")}${natural(v) ? " ★" : ""} (${v.lang.slice(3)})` }));
}
function setVoicePref(lang, name) {
  try { if (name) localStorage.setItem(VOICE_KEY(lang), name); else localStorage.removeItem(VOICE_KEY(lang)); } catch { /* ignore */ }
  if (nativeTTS && typeof nativeTTS.setVoiceName === "function") nativeTTS.setVoiceName(lang, name || "");
}
// l'appli reçoit les voix choisies au démarrage
if (nativeTTS && typeof nativeTTS.setVoiceName === "function") for (const l of ["fr", "en"]) { const v = voicePref(l); if (v) nativeTTS.setVoiceName(l, v); }
const canInstallVoices = !!nativeTTS && typeof nativeTTS.openVoiceSettings === "function";
// retour dans l'appli (après l'installation de voix) : la liste des voix est relue
document.addEventListener("visibilitychange", () => { if (!document.hidden && player) renderPlayer(); });
/** Va à la phrase n° i (boutons précédent / suivant). */
function gotoUnit(i) {
  if (!player) return;
  i = Math.max(0, Math.min(player.units.length - 1, i));
  player.idx = i;
  if (player.paused) { hlShow(player.units[i]); renderPlayer(); return; }
  haltEngine(); playFrom(i);
}
/* Barre de lecture fixée en haut de l'écran (visible pendant une lecture, utile en mode paysage). */
/** Télé : fine barre de progression de la lecture en bas de l'écran. */
function renderTvProgress() {
  if (!IS_TV) return;
  let el = document.getElementById("tv-progress");
  if (!player) { if (el) el.hidden = true; return; }
  if (!el) {
    el = document.createElement("div"); el.id = "tv-progress"; el.className = "tv-progress";
    el.innerHTML = `<span class="tv-progress-fill"></span><span class="tv-progress-txt mono"></span>`;
    document.body.appendChild(el);
  }
  const n = player.units.length, i = Math.min(player.idx + 1, n), p = n ? Math.round(i * 100 / n) : 0;
  el.hidden = false;
  el.querySelector(".tv-progress-fill").style.width = p + "%";
  el.querySelector(".tv-progress-txt").textContent = `${i}/${n} · ${p} %`;
}
/* Appli Android : notification de lecture (lecture en arrière-plan et écran verrouillé, comme un lecteur de musique).
   L'appli reçoit l'état du lecteur et renvoie les commandes de la notification, du casque ou de l'écran verrouillé. */
let mediaSig = "";
function notifyMedia() {
  if (!nativeTTS || typeof nativeTTS.mediaState !== "function") return;
  const P = player, u = P && P.units[P.idx];
  const o = P ? { state: P.paused ? "pause" : "play", title: P.title || "", text: (u && u.text || "").slice(0, 160), idx: P.idx, n: P.units.length }
              : { state: "stop" };
  const sig = JSON.stringify(o);
  if (sig === mediaSig) return;
  mediaSig = sig;
  try { nativeTTS.mediaState(sig); } catch { /* ignore */ }
}
window.__media = act => {
  if (act === "stop") { if (player) stopSpeak(); else notifyMedia(); return; }
  if (!player) return;
  if (act === "play") resumeSpeak();
  else if (act === "pause") pauseSpeak();
  else if (act === "next") gotoUnit(player.idx + 1);
  else if (act === "prev") gotoUnit(player.idx - 1);
  else if (/^seek:\d+$/.test(act)) gotoUnit(parseInt(act.slice(5), 10));
};
/** Titre affiché dans la notification : le titre le plus proche du bouton de lecture, sinon le début du texte lu. */
function mediaTitle(btn, units) {
  let t = "";
  try {
    const sum = btn && btn.closest("details") && btn.closest("details").querySelector("summary");   // fiche : « D1 Security and Risk Management »
    if (sum) t = sum.textContent.trim();
    for (const sel of ["h1, h2, h3", "h4"])   // titre de la fiche (domaine, chapitre) avant celui d une section
      for (let el = btn; el && el !== document.body && !t; el = el.parentElement) {
        const h = el.querySelector(sel);
        if (h && h.textContent.trim()) t = h.textContent.trim();
      }
  } catch { /* ignore */ }
  if (!t) { const u = units.find(x => x.text); t = u ? u.text : ""; }
  t = t.replace(/\s+/g, " ");
  return t.length > 70 ? t.slice(0, 68) + "…" : t;
}
/* PC (souris, écran large) : la barre de lecture est rangée dans l'en-tête, en haut de la page,
   au lieu de flotter par-dessus le contenu. Téléphone, tablette, appli et télé : barre flottante d'avant. */
const DESK_BAR = window.matchMedia ? matchMedia("(hover: hover) and (pointer: fine) and (min-width: 900px)") : { matches: false };
/* Hauteur réelle de l'en-tête (une ou deux lignes selon la largeur) : la barre de lecture se place juste dessous sur téléphone. */
(function watchTopbar() {
  const top = document.querySelector(".topbar");
  if (!top) return;
  const set = () => document.documentElement.style.setProperty("--topbar-h", Math.round(top.getBoundingClientRect().height) + "px");
  set();
  if (window.ResizeObserver) new ResizeObserver(set).observe(top); else window.addEventListener("resize", set);
})();
function placeTtsBar(bar) {
  const top = document.querySelector(".topbar");
  const inTop = !!(DESK_BAR.matches && top && !document.body.classList.contains("tv-mode"));
  const want = inTop ? top : document.body;
  if (bar.parentNode !== want) { if (inTop) top.insertBefore(bar, top.querySelector(".topbar-right")); else document.body.appendChild(bar); }
  bar.classList.toggle("in-topbar", inTop);
}
/* 3.10 (demande HB) : temps écoulé et temps restant de la lecture en cours, sous le compteur de phrases.
   Estimation : même base que les badges « ⏱ » (READ_MS_PER_CHAR, vitesse choisie, 250 ms par phrase, silences réels),
   corrigée par la vitesse réelle de la voix mesurée sur les phrases lues en entier (facteur gardé par voix). */
const TTS_CAL_KEY = "ceh-tts-cal";
const ttsCalKey = P => P.lang + "|" + (voicePref(P.lang) || "auto") + "|" + (nativeTTS ? "app" : "web");
function ttsCalGet(P) { try { const f = +(JSON.parse(localStorage.getItem(TTS_CAL_KEY) || "{}")[ttsCalKey(P)]); return f >= 0.4 && f <= 2.5 ? f : 1; } catch { return 1; } }
function ttsCalSet(P, f) { try { const o = JSON.parse(localStorage.getItem(TTS_CAL_KEY) || "{}"); o[ttsCalKey(P)] = Math.round(f * 1000) / 1000; localStorage.setItem(TTS_CAL_KEY, JSON.stringify(o)); } catch { /* ignore */ } }
function ttsPrep(P) {   // sommes cumulées (caractères, phrases, silences) : temps d'un passage en O(1)
  if (P._pc && P._pc.length === P.units.length + 1) return;
  const pc = [0], pn = [0], pp = [0];
  P.units.forEach((u, k) => { pc.push(pc[k] + (u.text ? u.text.length : 0)); pn.push(pn[k] + (u.text ? 1 : 0)); pp.push(pp[k] + (u.pause || 0)); });
  Object.assign(P, { _pc: pc, _pn: pn, _pp: pp, _f: ttsCalGet(P), _rMs: 0, _eMs: 0 });
}
function ttsEst(P, a, b, f = P._f) {   // durée estimée (ms) des phrases a (incluse) à b (exclue)
  return ((P._pc[b] - P._pc[a]) * READ_MS_PER_CHAR / (ttsRate || 1) + (P._pn[b] - P._pn[a]) * 250) * f + (P._pp[b] - P._pp[a]);
}
/** Suit le début de chaque phrase pour mesurer la vitesse réelle de la voix (appelé à chaque rafraîchissement du lecteur). */
function ttsClock(P) {
  ttsPrep(P);
  const now = Date.now();
  if (P._rate !== ttsRate || P._voice !== voicePref(P.lang)) { P._rate = ttsRate; P._voice = voicePref(P.lang); P._rMs = P._eMs = 0; P._ok = false; P._f = ttsCalGet(P); }
  if (P.paused) { P._t = null; P._li = P.idx; return; }
  if (P._li !== P.idx) {
    const k = P._li, u = P.units[k];
    if (P._t != null && P._ok && P.idx === k + 1 && u && u.text) {   // phrase k lue en entier, sans pause ni saut
      const est = ttsEst(P, k, k + 1, 1), real = now - P._t;
      if (real > 300 && real < est * 4) {
        P._rMs += real; P._eMs += est;
        if (P._eMs >= 15000) { P._f = Math.max(0.4, Math.min(2.5, P._rMs / P._eMs)); ttsCalSet(P, P._f); }
      }
    }
    P._li = P.idx; P._t = now; P._ok = true;
  } else if (P._t == null) { P._t = now; P._ok = false; }   // reprise au milieu d'une phrase : pas de mesure
}
const fmtClock = ms => {
  const s = Math.max(0, Math.round(ms / 1000)), h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60, x = String(s % 60).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${x}` : `${m}:${x}`;
};
function ttsTimeText(P) {
  ttsPrep(P);
  const n = P.units.length, i = Math.min(P.idx, n - 1);
  const cur = ttsEst(P, i, i + 1), inCur = !P.paused && P._t != null ? Math.min(Date.now() - P._t, cur) : 0;
  const el = ttsEst(P, 0, i) + inCur, total = ttsEst(P, 0, n);
  return `${fmtClock(el)} · −${fmtClock(total - el)}`;
}
// le temps avance chaque seconde pendant la lecture (seul le texte du temps est mis à jour)
setInterval(() => {
  if (!player || player.paused || document.hidden) return;
  const els = document.querySelectorAll("#tts-bar .tts-time"); if (els.length) { const x = ttsTimeText(player); els.forEach(el => { el.textContent = x; }); }
}, 1000);
function renderPlayer() {
  notifyMedia();
  renderTvProgress();
  let bar = document.getElementById("tts-bar");
  if (!player) {   // mode Speed : le lecteur reste affiché entre deux lectures (chrono, question suivante)
    if (bar) { if (state.view === "quiz" && speedActive(state.quiz)) bar.classList.add("idle"); else bar.hidden = true; }
    return;
  }
  if (bar) bar.classList.remove("idle");
  if (!bar) {
    bar = document.createElement("div"); bar.id = "tts-bar"; bar.className = "tts-bar"; bar.setAttribute("role", "toolbar");
    bar.innerHTML = `<div class="tts-ctl"></div><span class="tts-time tts-time-row"></span><select class="tts-voice"></select>`;
    document.body.appendChild(bar);
    bar.addEventListener("click", e => {
      const b = e.target.closest("button[data-tts-act]"); if (!b || !player) return;
      const act = b.dataset.ttsAct;
      if (act === "toggle") (player.paused ? resumeSpeak : pauseSpeak)();
      else if (act === "slower") setRate(-1);
      else if (act === "faster") setRate(1);
      else if (act === "prev") gotoUnit(player.idx - 1);
      else if (act === "next") gotoUnit(player.idx + 1);
      else if (act === "stop") stopSpeak();
    });
    bar.querySelector(".tts-voice").addEventListener("change", e => {
      if (!player) return;
      if (e.target.value === "__install") {   // appli : écran Android de téléchargement des voix
        e.target.value = voicePref(player.lang); e.target.dataset.sig = "";
        pauseSpeak(); nativeTTS.openVoiceSettings(); return;
      }
      setVoicePref(player.lang, e.target.value);
      if (!player.paused) { haltEngine(); playFrom(player.idx); }   // reprend la phrase avec la nouvelle voix
    });
  }
  placeTtsBar(bar);
  ttsClock(player);
  const fr = getLang() === "fr", paused = player.paused, P = player;
  const btn = (act, label, body, cls = "") => `<button class="tts-btn${cls}" data-tts-act="${act}" title="${label}" aria-label="${label}">${body}</button>`;
  const svg = (d, s = 16) => `<svg viewBox="0 0 24 24" width="${s}" height="${s}" aria-hidden="true"><path d="${d}" fill="currentColor"/></svg>`;
  bar.setAttribute("aria-label", fr ? "Lecture à voix haute" : "Read aloud");
  bar.querySelector(".tts-ctl").innerHTML =
    btn("slower", fr ? "Ralentir" : "Slower", "−") +
    `<span class="tts-rate">${String(ttsRate).replace(".", fr ? "," : ".")}×</span>` +
    btn("faster", fr ? "Accélérer" : "Faster", "+") +
    btn("prev", fr ? "Phrase précédente" : "Previous sentence", svg("M6 5h2v14H6zM20 5v14L9 12z")) +
    btn("toggle", paused ? (fr ? "Reprendre" : "Play") : "Pause",
      paused ? svg("M8 5v14l11-7z", 18) : svg("M7 5h4v14H7zM13 5h4v14h-4z", 18), " tts-main") +
    btn("next", fr ? "Phrase suivante" : "Next sentence", svg("M16 5h2v14h-2zM4 5v14l11-7z")) +
    `<span class="tts-pos"><span class="tts-num">${Math.min(P.idx + 1, P.units.length)}/${P.units.length}</span><span class="tts-time" title="${fr ? "Temps écoulé · temps restant (estimés)" : "Elapsed · remaining time (estimated)"}">${ttsTimeText(P)}</span></span>` +
    btn("stop", fr ? "Arrêter" : "Stop", svg("M6 6h12v12H6z"));
  const row = bar.querySelector(".tts-time-row");   // téléphone en portrait : le temps passe sur la ligne de la voix
  if (row) { row.textContent = ttsTimeText(P); row.title = fr ? "Temps écoulé · temps restant (estimés)" : "Elapsed · remaining time (estimated)"; }
  const sel = bar.querySelector(".tts-voice");
  const vs = voiceList(P.lang), cur = voicePref(P.lang);
  const sig = P.lang + "|" + fr + "|" + vs.map(v => v.name).join(",");
  if (sel.dataset.sig !== sig) {   // la liste n'est refaite que si elle change (sinon le menu ouvert se fermerait)
    sel.dataset.sig = sig;
    sel.innerHTML = `<option value="">${fr ? "🗣 Voix : automatique" : "🗣 Voice: automatic"}</option>` +
      vs.map(v => `<option value="${esc(v.name)}">🗣 ${esc(v.label)}</option>`).join("") +
      (canInstallVoices ? `<option value="__install">${fr ? "➕ Installer d'autres voix…" : "➕ Install more voices…"}</option>` : "");
    sel.title = sel.ariaLabel = fr ? "Choisir la voix" : "Choose the voice";
  }
  sel.value = vs.some(v => v.name === cur) ? cur : "";
  sel.hidden = vs.length < 2 && !canInstallVoices;
  bar.hidden = false;
}
/**
 * Texte lu à voix haute (voir quizParts) :
 *  - mode "answer"   : la bonne réponse puis l'explication ;
 *  - mode "question" : la question et ses propositions (avant validation : rien n'est dévoilé) ;
 *  - mode "all"      : la question, ses propositions, la bonne réponse et l'explication.
 */
/** Assemble des morceaux de texte avec un point entre eux, sauf s'ils finissent déjà par une ponctuation. */
const joinSpeech = parts => parts.filter(Boolean).map(x => String(x).trim()).filter(Boolean)
  .map(x => /[.?!:;…]$/.test(x) ? x : x + ".").join(" ");
/* Voix française : de préférence « Microsoft Denise Online (Natural) - French (France) » sur Edge,
   sinon une autre voix neuronale fr-FR, puis toute voix fr-FR, puis toute voix française. */
function pickVoiceFr() {
  const vs = speechSynthesis.getVoices();
  const chosen = voicePref("fr") && vs.find(v => v.name === voicePref("fr")); if (chosen) return chosen;
  const fr = vs.filter(v => /^fr[-_]FR$/i.test(v.lang));
  return fr.find(v => /\bDenise\b/i.test(v.name) && /Natural/i.test(v.name))
    || fr.find(v => /Natural|Online/i.test(v.name))
    || fr[0] || vs.find(v => /^fr/i.test(v.lang)) || null;
}
/* Voix préférée : « Microsoft Aria Online (Natural) - English (United States) » (voix neuronale native d'Edge),
   sinon n'importe quelle voix Aria en-US, puis une voix « Natural » en-US, puis toute voix en-US, puis anglais. */
function pickVoice() {
  const vs = speechSynthesis.getVoices();
  const chosen = voicePref("en") && vs.find(v => v.name === voicePref("en")); if (chosen) return chosen;
  const us = vs.filter(v => /^en[-_]US$/i.test(v.lang));
  return us.find(v => /\bAria\b/i.test(v.name) && /Natural/i.test(v.name))
    || us.find(v => /\bAria\b/i.test(v.name))
    || us.find(v => /Natural|Online/i.test(v.name))
    || us[0] || vs.find(v => /^en/i.test(v.lang)) || null;
}
if (canSpeak && !nativeTTS) speechSynthesis.getVoices();
try { if ("caches" in window) caches.delete("piper-v1").catch(() => {}); } catch { /* ignore */ }   // anciennes voix Piper (abandonnées) // précharge la liste des voix (chargée en asynchrone par Edge/Chrome)
// Lecture en français : navigateur, ou application Android 2.3+ (pont speakLang).
const canSpeakFr = canSpeak && (!nativeTTS || typeof nativeTTS.speakLang === "function");
/* ---- Surlignage de la phrase en cours de lecture ----
   Le texte lu est pris dans la page elle-même (éléments marqués), découpé en phrases ; chaque phrase est envoyée
   au moteur vocal séparément et surlignée quand sa lecture commence. Surlignage : API CSS Custom Highlight
   (sans toucher au HTML) ; à défaut, tout le paragraphe est surligné. */
/* Écran allumé pendant la lecture (navigateur : API Screen Wake Lock ; l'appli Android s'en charge elle-même). */
let wakeLock = null;
function keepAwake(on) {
  if (nativeTTS || !("wakeLock" in navigator)) return;
  if (on) {
    if (!wakeLock) navigator.wakeLock.request("screen").then(l => { if (speakingId && !wakeLock) wakeLock = l; else l.release().catch(() => {}); }).catch(() => {});
  } else if (wakeLock) { wakeLock.release().catch(() => {}); wakeLock = null; }
}
const HL_API = typeof CSS !== "undefined" && !!CSS.highlights && typeof Highlight === "function";
let hlEl = null;
function hlClear() {
  if (HL_API) CSS.highlights.delete("tts");
  if (hlEl) { hlEl.classList.remove("tts-on"); hlEl = null; }
}
function hlShow(u) {
  hlClear();
  if (!u || !u.el || !u.el.isConnected) return;
  let rect;
  if (HL_API && u.range) { CSS.highlights.set("tts", new Highlight(u.range)); rect = u.range.getBoundingClientRect(); }
  else { hlEl = u.el; hlEl.classList.add("tts-on"); rect = hlEl.getBoundingClientRect(); }
  hlKeepVisible(u.el, rect);
}
/** Garde le paragraphe lu entièrement visible (3.1) : entre l'en-tête / la barre de lecture en haut et les onglets du bas.
    Si le paragraphe est plus haut que la zone visible, c'est au moins la phrase lue qui reste entièrement visible. */
function hlKeepVisible(el, sent) {
  if (!el || !el.isConnected) return;
  const vh = window.innerHeight || 600, bar = document.getElementById("tts-bar"), head = document.querySelector(".topbar"), nav = document.getElementById("bottom-nav");
  const vis = x => x && !x.hidden && getComputedStyle(x).display !== "none" && getComputedStyle(x).visibility !== "hidden";
  let top = 8;
  if (vis(head) && getComputedStyle(head).position !== "static") top = Math.max(top, head.getBoundingClientRect().bottom);
  if (vis(bar)) top = Math.max(top, bar.getBoundingClientRect().bottom);
  top += 10;
  let bottom = vh - 10;
  if (vis(nav)) bottom = Math.min(bottom, nav.getBoundingClientRect().top - 10);
  if (bottom - top < 80) bottom = top + 80;
  const p = el.getBoundingClientRect(), s = sent && sent.height ? sent : p, room = bottom - top;
  // 3.3 (demande HB) : on garde de l'avance. La phrase lue doit rester dans le haut de la zone visible (au-dessus de 55 %),
  // pour qu'une ou deux phrases suivantes soient déjà visibles en dessous. Dès qu'elle passe plus bas, la page remonte
  // et la remet vers le quart haut de la zone. Avant, la page ne bougeait qu'une fois la dernière ligne visible atteinte.
  const low = top + room * 0.55, aim = top + room * 0.25;
  let dy = 0;
  if (s.top < top) dy = s.top - aim;                                        // phrase cachée en haut (retour en arrière)
  else if (s.bottom > low) dy = s.height > room * 0.7 ? s.top - top : s.top - aim;   // phrase trop basse : on remonte
  if (Math.abs(dy) > 2) window.scrollBy({ top: dy, behavior: "smooth" });
}
/** Découpe un texte en phrases : liste de [début, fin] (espaces exclus). */
function sentenceSpans(text, lang) {
  const out = [];
  if (typeof Intl !== "undefined" && Intl.Segmenter) {
    for (const x of new Intl.Segmenter(lang, { granularity: "sentence" }).segment(text)) out.push([x.index, x.index + x.segment.length]);
  } else {
    const re = /[^.!?…]+(?:[.!?…]+["'»”)\]]*|$)\s*/g; let m;
    while ((m = re.exec(text)) && m[0]) out.push([m.index, m.index + m[0].length]);
  }
  return out.map(([a, b]) => { while (a < b && /\s/.test(text[a])) a++; while (b > a && /\s/.test(text[b - 1])) b--; return [a, b]; })
    .filter(([a, b]) => /[\p{L}\p{N}]/u.test(text.slice(a, b)));
}
/** Plage DOM couvrant les caractères [a, b[ du texte d'un élément. */
function textRange(el, a, b) {
  const w = document.createTreeWalker(el, NodeFilter.SHOW_TEXT), r = document.createRange();
  let pos = 0, n, started = false;
  while ((n = w.nextNode())) {
    const len = n.data.length;
    if (!started && a < pos + len) { r.setStart(n, a - pos); started = true; }
    if (started && b <= pos + len) { r.setEnd(n, b - pos); return r; }
    pos += len;
  }
  return null;
}
/**
 * Morceaux à lire -> phrases : une chaîne est lue sans surlignage (« Question », « Bonne réponse »…) ;
 * { el, prefix } lit le texte de l'élément phrase par phrase en le surlignant (prefix : « A : » devant une proposition).
 */
function speechUnits(parts, lang) {
  const units = [];
  for (const p of parts) {
    if (!p) continue;
    if (p.pause) { units.push({ pause: p.pause, text: "" }); continue; }   // silence (mode Speed : 1 s entre les propositions)
    if (typeof p === "string") { const x = joinSpeech([p]); if (x) units.push({ text: x }); continue; }
    if (!p.el) continue;
    if (typeof p.say === "string") {   // libellé d'interface remplacé par une formule naturelle (ou passé si vide)
      if (p.say) units.push({ text: p.say, el: p.el, range: HL_API ? textRange(p.el, 0, p.el.textContent.length) : null });
      continue;
    }
    const text = p.el.textContent, spans = sentenceSpans(text, lang);
    spans.forEach(([a, b], i) => {
      let x = text.slice(a, b);
      if (i === spans.length - 1 && !/[.?!:;…]["'»”)\]]*$/.test(x)) x += ".";
      if (i === 0 && p.prefix) x = p.prefix + " " + x;
      units.push({ text: x, el: p.el, a, b, range: HL_API ? textRange(p.el, a, b) : null });
    });
  }
  return units;
}
/** Lit des phrases (anglais ou français) en surlignant celle en cours ; un second clic sur le même bouton arrête. */
/* ---- Texte adapté à l'écoute ----
   Le texte affiché ne change pas ; seul le texte envoyé à la voix est réécrit comme on le dirait à l'oral :
   « TCP/IP » -> « TCP IP », « lecture/écriture » -> « lecture ou écriture », « → » -> une pause, « ≠ » -> « différent de »,
   « i.e. » -> « c'est-à-dire », « utilisateur(s) » -> « utilisateurs »… (sinon la voix dit « slash », « point », « flèche »). */
const SAY = {
  fr: { ie: "c'est-à-dire", eg: "par exemple", vs: "contre", or: "ou", and: "et", ne: "différent de", le: "inférieur ou égal à",
        ge: "supérieur ou égal à", approx: "environ", times: "fois", minus: "moins", per: "sur", pow: "puissance" },
  en: { ie: "that is", eg: "for example", vs: "versus", or: "or", and: "and", ne: "not equal to", le: "at most",
        ge: "at least", approx: "about", times: "times", minus: "minus", per: "per", pow: "to the power of" },
};
function audioText(x, lang) {
  if (typeof x !== "string" || !x) return x;
  const L = SAY[lang === "fr" || lang === "en" ? lang : /[àâçéèêëîïôûùœ]/i.test(x) ? "fr" : "en"];
  let s = x
    .replace(/\bi\.\s?e\.,?/gi, L.ie + ",").replace(/\be\.\s?g\.,?/gi, L.eg + ",").replace(/\bp\.\s?ex\./gi, L.eg).replace(/\bc\.-à-d\./gi, "c'est-à-dire")
    .replace(/\bvs\.?(?=\s)/gi, L.vs)
    .replace(/\b(et|and)\s*\/\s*(ou|or)\b/gi, L.or)
    .replace(/(\p{L})\((s|e|es|x|nt)\)/gu, "$1$2");   // utilisateur(s), protégé(e)
  if (!/:\/\//.test(s)) {
    s = s.replace(/(\d)\s*\/\s*(\d)/g, `$1 ${L.per} $2`);
    for (let k = 0; k < 4; k++) {   // A/B/C : plusieurs barres de suite
      const t2 = s.replace(/([\p{L}\p{N}][\p{L}\p{N}.+-]*)\s*\/\s*([\p{L}\p{N}][\p{L}\p{N}+-]*)/gu,
        (m, a, b) => /^[A-Z0-9.+-]+$/.test(a) && /^[A-Z0-9+-]+$/.test(b) ? `${a}, ${b}` : `${a} ${L.or} ${b}`);
      if (t2 === s) break; s = t2;
    }
    s = s.replace(/\s\/\s/g, ", ").replace(/\//g, " ");
  }
  s = s
    .replace(/\s*[→⇒⟶➔➜←⇐↔⇔]\s*/g, ", ")
    .replace(/\s*≠\s*/g, ` ${L.ne} `).replace(/\s*≤\s*/g, ` ${L.le} `).replace(/\s*≥\s*/g, ` ${L.ge} `)
    .replace(/\s*≈\s*/g, ` ${L.approx} `).replace(/~\s?(?=\d)/g, `${L.approx} `)
    .replace(/\s*×\s*/g, ` ${L.times} `).replace(/(\d)\s+x\s+(?=\d)/g, `$1 ${L.times} `).replace(/(\w)\^(\w)/g, `$1 ${L.pow} $2`)
    .replace(/[−-](?=\d)(?<=(?:^|\s)[−-])/g, `${L.minus} `).replace(/\s[−–—]\s/g, ", ").replace(/[−–—]/g, " ")
    .replace(/\s&\s/g, ` ${L.and} `)
    .replace(/[•▪◦#*_|~^`]/g, " ")
    .replace(/\s+([,.;:!?])/g, "$1").replace(/([,;])\s*[,;]+/g, "$1").replace(/\s{2,}/g, " ").trim();
  return s;
}
/* Sigles lus lettre par lettre : « TCP » devient « T.C.P » (sinon certaines voix disent « tcep »).
   Les sigles qui se prononcent comme un mot restent tels quels. Le texte affiché ne change pas. */
const ACR_WORDS = new Set(("HOME NET LOCAL MACHINE CURRENT USER CLASSES ROOT CONFIG OR AND FROM UNION DROP TABLE INSERT INTO VALUES WAITFOR DELAY EXEC NULL ANY NAT WEP SAML PASTA STRIDE DREAD VAST TRIKE OCTAVE OWASP SCADA RAID CASB SASE SABSA TOGAF COBIT ITIL COSO NIST FAIR ISACA CERT " +
  "LAND KRACK SPIT PIN HIPAA SOX COPPA FERPA FISMA ITAR EAR SCAP SHA REST SOAP JSON TOCTOU SAMM BSIMM IDEAL COTS RAD SAST DAST IAST SIEM SOAR " +
  "CSIRT CIRT SOC SCIM LDAP LDAPS RADIUS TACACS FIDO XACML PAM ABAC RBAC MAC DAC ISO MITRE ATTACK POP IMAP ARP IKE DNSSEC PAP CHAP EAP PEAP " +
  "JPEG ASCII SIP NAC WAF VXLAN VLAN LAN WAN TKIP IMSI SIM MIME IDEA CISO PUF SYN ACK NATO UNIX BEST MOST PLUS MIEUX FIRST PRIMARY MAIN PREMIER PREMI SURTOUT MOINS VRAIE FAUSSE TRUE FALSE NOT PAS SAUF LEAST FEWEST HIGHEST MAINLY AVOIDED BEFORE MUST AVANT MINIMUM UPDATE SELECT WHERE BEGIN COMMIT FORTE VITER TEMPEST LEAP ACID COPE OVAL FAST SENTRY CAST POODLE BEAST GHOST SOCKS OASIS OAKLEY WORM PATRIOT CARROT HOSTS LAPS BIOS DARPA FEMA CNIL OSINT INERGEN SONET STAR ENISA FIPS SAN NAS GAAP CAIQ STIG CRIME LOIC RUDY HUNT NIKTO SNORT WIRESHARK YAGI ZIGBEE DROWN HEIST FREAK ZAP BURP SHODAN").split(" "));
/* Sigles épelés lettre par lettre, séparées par des espaces (avec des points, certaines voix disaient « point »). */
/* Termes à casse mixte ou noms d'outils que les voix lisent mal (« DoS » lu « dos », « nmap » lu « némap »). */
const SAY_TERMS = [[/\bDRDoS\b/g, "D R D O S"], [/\bDDoS\b/g, "D D O S"], [/\bDoS\b/g, "D O S"], [/\bIP[sS]ec\b/g, "I P sec"],
  [/\bSQLi\b/g, "S Q L i"], [/\b[Nn]map\b/g, "N map"], [/\b[Hh]ping(\d?)\b/g, "H ping $1"], [/\bZenmap\b/g, "Zen map"],
  [/\bmacOS\b/g, "mac O S"], [/\biOS\b/g, "i O S"], [/\bLoRaWAN\b/g, "Lora WAN"], [/\bOAuth\b/g, "O auth"],
  // 3.2 (A15) : outils et commandes du CEH que les voix lisent comme un seul mot
  [/\b[Ss][Qq][Ll]map\b/g, "S Q L map"], [/\bmsfvenom\b/gi, "M S F venom"], [/\bmsfconsole\b/gi, "M S F console"],
  [/\b([A-Za-z]+)-ng\b/g, "$1 N G"], [/\btheHarvester\b/g, "the Harvester"], [/\b[Tt]cpdump\b/g, "T C P dump"],
  [/\b[Nn]slookup\b/g, "N S lookup"], [/\b[Nn]etstat\b/g, "net stat"], [/\b[Ii]pconfig\b/g, "I P config"],
  [/\b[Ii]fconfig\b/g, "I F config"], [/\b[Ww]hois\b/g, "who is"], [/\b[Dd]nsenum\b/g, "D N S enum"],
  [/\benum4linux\b/gi, "enum for linux"], [/\b[Aa]rpspoof\b/g, "arp spoof"], [/\bNetBIOS\b/g, "Net BIOS"],
  [/\bPowerShell\b/g, "Power Shell"], [/\bOpenVAS\b/g, "Open VAS"], [/\bWi-?Fi\b/gi, "Wifi"], [/\bBeEF\b/g, "beef"],
  [/\bWannaCry\b/g, "Wanna Cry"], [/\bJtR\b/g, "John the Ripper"], [/\bsnmpwalk\b/gi, "S N M P walk"], [/\bsmbclient\b/gi, "S M B client"],
  // 3.14 : commandes du CEH lues comme un seul mot par les voix
  [/\bwhoami\b/g, "who am I"], [/\bchmod\b/g, "C H mod"], [/\bchown\b/g, "C H own"], [/\bwget\b/g, "W get"],
  [/\bauditpol\b/gi, "audit pol"], [/\bwevtutil\b/gi, "W E V T util"], [/\bclearev\b/gi, "clear E V"], [/\btimestomp\b/gi, "time stomp"],
  [/\bnbtstat\b/gi, "N B T stat"], [/\bfping\b/gi, "F ping"], [/\bnetdiscover\b/gi, "net discover"], [/\baxfr\b/gi, "A X F R"],
  [/\bregedit\b/gi, "reg edit"], [/\btcptraceroute\b/gi, "T C P traceroute"], [/\btracert\b/gi, "trace R T"], [/\bHTTrack\b/gi, "H T track"],
  [/\bPsExec\b/gi, "P S exec"], [/\bhashcat\b/gi, "hash cat"], [/\bsearchsploit\b/gi, "search sploit"], [/\bdnsrecon\b/gi, "D N S recon"],
  [/\bgobuster\b/gi, "go buster"], [/\bwpscan\b/gi, "W P scan"], [/\bmacof\b/g, "mac of"], [/\bcrackmapexec\b/gi, "crack map exec"],
  [/\brpcclient\b/gi, "R P C client"], [/\bshowmount\b/gi, "show mount"], [/\bsmbmap\b/gi, "S M B map"], [/\bldapsearch\b/gi, "L D A P search"],
  [/\bcmdshell\b/g, "C M D shell"], [/\bpasswd\b/g, "pass W D"], [/\bLHOST\b/g, "L host"], [/\bLPORT\b/g, "L port"], [/\bRHOSTS?\b/g, m => m.length > 5 ? "R hosts" : "R host"],
  [/\bgpedit\b/g, "G P edit"], [/\bsecpol\b/g, "sec pol"], [/\bcompmgmt\b/g, "comp M G M T"], [/\beventvwr\b/g, "event viewer"], [/\bunshadow\b/g, "un shadow"],
  [/\b(snmp|smtp|smb|ldap|dns|ftp|ssh|nfs|rpc|http)(?=-\w)/g, m => m.toUpperCase().split("").join(" ")], [/\bHKEY\b/g, "H key"],
  [/\bwindump\b/gi, "win dump"], [/\bnetcat\b/gi, "net cat"], [/\bncat\b/gi, "N cat"], [/\bmeterpreter\b/gi, "meter preter"]];
/* 3.14 (demande HB) : les commandes sont lues comme on les dit à voix haute. « nmap -sS -p 80 » devient
   « nmap tiret s S tiret p 80 », « /etc/shadow » « slash E T C slash shadow », « --flood » « double tiret flood ».
   Le texte affiché ne change pas : seule la voix (téléphone, site, voiture) reçoit cette version. */
const CMD_SAY = {
  fr: { pe: true, dash: "tiret", ddash: "double tiret", cap: c => `${c} majuscule`, slash: "slash", bslash: "antislash", dot: "point",
    colon: "deux points", eq: "égal", eqeq: "double égal", neq: "différent de", pipe: "pipe", pipe2: "double pipe",
    amp: "et commercial", amp2: "double et commercial", dollar: "dollar", pct: "pour cent", at: "arobase", star: "étoile",
    tilde: "tilde", under: "underscore", q: "point d'interrogation", excl: "point d'exclamation", gt: "chevron", quote: "apostrophe" },
  en: { dash: "dash", ddash: "double dash", cap: c => `capital ${c}`, slash: "slash", bslash: "backslash", dot: "dot",
    colon: "colon", eq: "equals", eqeq: "double equals", neq: "not equal", pipe: "pipe", pipe2: "double pipe",
    amp: "ampersand", amp2: "double ampersand", dollar: "dollar", pct: "percent", at: "at", star: "star",
    tilde: "tilde", under: "underscore", q: "question mark", excl: "exclamation mark", gt: "greater than", quote: "quote" }
};
// noms courts que les voix lisent comme un mot (« etc » devient « et cetera », « tcp » « técépé ») : épelés en majuscules
const CMD_UP = new Set("etc ip tcp udp dns http https icmp mtu arp smb ftp ssh smtp snmp ldap sql php asp aspx html xml msc exe dll sh txt pdf xls sys ini cfg conf jsp cgi".split(" "));
const CMD_CTX = /(?:^|[\s(\["'«=])(?:--?[A-Za-z]|~?\.{0,2}\/\w|[A-Z]:\\)|:\/\/|\b(?:nmap|hping3?|nslookup|netstat|nbtstat|tcpdump|sqlmap|hashcat|hydra|wget|curl|chmod|chown|auditpol|wevtutil|unshadow|sudo|msfvenom|msfconsole|traceroute|tracert|ncat|netcat|fping|whoami)\b/i;
function cmdWord(w, long) {
  if (!w) return "";
  if (/^\d+$/.test(w)) return w;
  if (CMD_UP.has(w.toLowerCase())) return w.toUpperCase();
  if (long || /^[a-z]{4,}$/.test(w)) return /[aeiouy]/i.test(w) ? w : w.toUpperCase().split("").join(" ");
  return w;
}
/** Un morceau de commande sans espace (chemin, URL, nom de fichier, identifiant) : chaque séparateur est dit en toutes lettres. */
function cmdToken(t, L) {
  const SEP = { "/": L.slash, "\\": L.bslash, ".": L.dot, ":": L.colon, "=": L.eq, "?": L.q, "&": L.amp, "_": L.under, "*": L.star, "~": L.tilde, "-": L.dash, "$": L.dollar, "@": L.at };
  return t.split(/([\/\\.:=?&_*~$@-])/).filter(x => x !== "").map(x => SEP[x] || cmdWord(x)).join(" ");
}
function sayCmd(x, lang) {
  const L = CMD_SAY[/^fr/i.test(lang || "") ? "fr" : /^en/i.test(lang || "") ? "en" : /[àâçéèêëîïôûùœ]/i.test(x) ? "fr" : "en"];
  const ctx = CMD_CTX.test(x);
  let s = x
    // URL : http://site/page?id=1
    .replace(/\b(https?|ftp):\/\/([^\s"'<>()]*[^\s"'<>().,;])/g, (m, sc, r) => `${sc.toUpperCase()} ${L.colon} ${L.slash} ${L.slash} ${cmdToken(r, L)}`)
    // chemin Windows : C:\Windows\System32\config\SAM
    .replace(/\b([A-Z]):\\([\w.\\$-]*[\w$])/g, (m, d, r) => `${d} ${L.colon} ${L.bslash} ${cmdToken(r, L)}`)
    // chemin Unix ou option Windows : /etc/shadow, ~/.bash_history, ../../, dir /r, auditpol /get /category:*
    .replace(/(^|[\s(\["'«=])((?:~|\.\.?)?\/(?:[\w.*~$-]+\/?)*)(?=$|[\s,;:)\]"'»]|\.(?:\s|$))/g, (m, pre, p) =>
      p === "/" ? m : pre + cmdToken(p, L))
    // « find / » : la racine ; payload Metasploit windows/meterpreter/reverse_tcp (pas « et/ou »)
    .replace(/\bfind \/(?=\s)/g, `find ${L.slash}`)
    .replace(/(^|[\s(])([a-z][\w-]*(?:\/[a-z][\w-]*)+)(?=$|[\s,;:)])/g, (m, pre, t) =>
      ctx && !/^(?:et|ou|and|or)$/.test(t.split("/")[1]) ? pre + cmdToken(t, L) : m)
    .replace(/(^|\s)\.\.(?=%)/g, `$1${L.dot} ${L.dot} `).replace(/(^|\s)\?(?=\w)/g, `$1${L.q} `)
    // options : -sS, -p-, -T0, --flood, --top-ports, -perm (les nombres négatifs hors commande restent « moins »)
    .replace(/(^|[\s(\["'«=,])(--?)([A-Za-z0-9][\w-]*)(?=$|[\s,;:.)\]"'»=])/g, (m, pre, d, body) => {
      if (d === "-" && /^\d/.test(body) && !ctx) return m;
      const long = d === "--" || /^[a-z]{4,}(?:-|$)/.test(body);
      const words = [d === "--" ? L.ddash : L.dash];
      body.split("-").forEach((p, i) => {
        if (i) words.push(L.dash);
        if (!p) return;
        if (long) { words.push(cmdWord(p, true)); return; }
        // 3.17 : un « p » seul est lu « page » par certaines voix françaises (France FRD) : on écrit « pé »
        const pe = c => L.pe && /^[pP]$/.test(c) ? c + "é" : c;
        if (/^[A-Z]$/.test(p)) { words.push(L.cap(pe(p))); return; }
        words.push((p.match(/\d+|[A-Za-z]/g) || [p]).map(pe).join(" "));
      });
      return pre + words.join(" ");
    })
    // commentaire SQL « -- » et apostrophe isolée : ' OR 1=1 --
    .replace(/(^|\s)--(?=\s|$|['"])/g, `$1${L.ddash}`)
    .replace(/(^|\s)'(?=\s)/g, `$1${L.quote}`).replace(/(?<=\w)'(?=\s+(?:--|double tiret|double dash))/g, ` ${L.quote}`)
    // fichiers cachés et identifiants pointés : .htaccess, rockyou.txt, ip.addr, tcp.flags.syn, NTDS.dit, crt.sh
    .replace(/(^|\s)@(?=\w)/g, `$1${L.at} `)
    .replace(/(^|[\s(\["'«=:])\.([A-Za-z][\w-]+)/g, (m, pre, w) => `${pre}${L.dot} ${cmdToken(w, L)}`)
    .replace(/(^|[^\w.\/\\@-])([A-Za-z][\w-]+(?:\.[a-z][\w-]+)+)(?![\w])/g, (m, pre, t) =>
      t.split(".").some(p => p.length < 2) ? m : pre + cmdToken(t, L))
    // opérateurs et caractères spéciaux
    .replace(/==/g, ` ${L.eqeq} `).replace(/!=/g, ` ${L.neq} `).replace(/&&/g, ` ${L.amp2} `).replace(/\|\|/g, ` ${L.pipe2} `)
    .replace(/(?<=[\w'"])=(?=[\w'"<.…-])/g, ` ${L.eq} `)
    .replace(/\*(?=\.)|(?<=[-:]\s?)\*|(?<=\bSELECT\s)\*/g, ` ${L.star} `)
    .replace(/(?<=\b[a-z][A-Za-z]+):(?=[A-Za-z]| (?:étoile|star)\b)/g, ` ${L.colon} `)
    .replace(/%(u[0-9a-fA-F]{4}|[0-9a-fA-F]{2})(?![g-zG-Z])/g, (m, h) => ` ${L.pct} ${h.split("").join(" ")} `)
    .replace(/!(?=[$\w])/g, ` ${L.excl} `).replace(/(^|\s)!(?=\s+[a-z$])/g, `$1${L.excl}`)
    .replace(/\$(?=[A-Za-z_$]|\d+\$)|(?<=[\w$])\$/g, ` ${L.dollar} `)
    .replace(/\s>\s(?=[A-Z])/g, ", ")   // menus : Statistics > Conversations
    .replace(/(?<=[\p{Ll}\p{N}])_(?=[\p{L}\p{N}])|(?<=[\p{L}\p{N}])_(?=[\p{Ll}\p{N}])/gu, ` ${L.under} `);   // xp_cmdshell (pas HKEY_LOCAL_MACHINE)
  // dans une commande seulement : pipe, redirection, « ! » seul, « $1 », mots courts sans voyelle épelés (ls, rm, nc, cd)
  if (ctx) s = s.replace(/(^|\s)\|(?=\s)/g, `$1${L.pipe}`).replace(/(?<=\w) > (?=[a-z])/g, ` ${L.gt} `)
    .replace(/(^|\s)!(?=[\s,])/g, `$1${L.excl}`).replace(/\$(?=\d)/g, `${L.dollar} `)
    .replace(/(?<![\p{L}\p{N}'-])[b-df-hj-np-tv-xz]{2,4}(?![\p{L}\p{N}'-])/gu, w => w.toUpperCase().split("").join(" "));
  return s.replace(/ {2,}/g, " ");
}
const spellW = w => ACR_WORDS.has(w) ? w : w.split("").join(" ");
function spellAcr(x, lang) {
  if (typeof x !== "string") return x;
  let s = sayCmd(x.replace(/^\s*[-*•]\s+/, ""), lang);   // puce en début de ligne, puis commandes (3.14)
  for (const [re, to] of SAY_TERMS) s = s.replace(re, to);
  const fr = /^fr/i.test(lang || "");
  const out = audioText(s, lang)
    .replace(/\b([A-Z]{2,7})v(\d+)\b/g, (m, w, d) => `${spellW(w)} v ${d}`)    // SMBv1, SNMPv3, IPv6
    .replace(/\b([A-Z]{2,7})(\d+)\b/g, (m, w, d) => `${spellW(w)} ${d}`)       // WPA2, MD5, POP3
    .replace(/\b([A-Z]{2,7})s\b/g, (m, w) => ACR_WORDS.has(w) ? m : `${spellW(w)}s`)   // APIs, IDSs
    .replace(/\b[A-Z]{2,7}\b/g, spellW);
  // 3.4-3.6 (demande HB, photo Android Auto) : en français, « F T P; » était lu « F T page ». Le « pé » (3.4) est retiré :
  // le point-virgule devient une virgule, et la voiture réaffiche les sigles en entier (« FTP », AutoService.showLine).
  // 3.15 (demande HB, capture « UDP 137 » lu « U D page 137 ») : une lettre seule suivie d'un nombre est lue comme une
  // abréviation (p 137 → « page 137 », s → « secondes », m → « mètres »). Une virgule entre les deux évite ça :
  // « U D P, 137 », « tiret p, 80 ». Lettre minuscule : seulement après une autre lettre épelée ou « tiret » (pas « il a 3 »).
  // 3.17 (HB, Android Auto : « UDP 5355 » encore lu « U D page ») : la voix lit un P isolé « page », même sans nombre
  // derrière (« F T P; » en 3.4). On ne laisse plus jamais un P seul dans un sigle épelé : il est collé à sa voisine,
  // « U DP », « T CP », « PGP », « H T TP » (deux lettres collées sont épelées). La voiture réaffiche « UDP ».
  const glued = out.replace(/(?<![\p{L}\p{N}])P (?=[A-Z](?![\p{L}\p{N}]))/gu, "P")
    .replace(/(?<=(?<![\p{L}\p{N}])[A-Z]{1,3}) P(?![\p{L}\p{N}])/gu, "P")
    // un P vraiment seul (« flags S, A, F, R, P, U », « les options en P ») : écrit « Pé » en français
    .replace(/(?<![\p{L}\p{N}@])P(?![\p{L}\p{N}@])/gu, fr ? "Pé" : "P");
  const sep = glued.replace(/(?<![\p{L}\p{N}'’-])([A-Z]) (?=\d)/gu, "$1, ")
    .replace(/(?<=(?:^|\s)(?:[A-Z]{1,3}|[a-z]|tiret|dash) )([a-z]) (?=\d)/g, "$1, ");
  return fr ? sep.replace(/\s*;/g, ",") : sep;
}
/* Les émojis des libellés (« 📚 Tout le chapitre », « 📘 Livre ») ne sont pas lus à voix haute. */
const noEmoji = x => String(x).replace(/[\p{Extended_Pictographic}\u{1F1E6}-\u{1F1FF}\uFE0F\u200D]/gu, "").replace(/\s{2,}/g, " ").trim();
function speakUnits(key, units, lang, btn, onEnd) {
  if (!canSpeak) return;
  if (speakingId === key) { stopSpeak(); return; }
  stopSpeak();
  units = units.filter(u => u.text || u.pause).map(u => u.text ? { ...u, text: spellAcr(noEmoji(u.text), lang) } : u).filter(u => u.text || u.pause);
  while (units.length && units[units.length - 1].pause) units.pop();
  if (!units.some(u => u.text)) units = [];
  if (!units.length) { if (onEnd) onEnd(); return; }
  speakingId = key; speakEnd = onEnd || null; btn.classList.add("on");
  player = { key, units, lang, btn, idx: 0, paused: false, title: mediaTitle(btn, units), rd: rdNext };
  // reprise venue de la voiture (3.5) : position en fraction, ramenée à la phrase juste AVANT (jamais après)
  const fromFrac = rdStartFrac != null && rdStartFrac < 1 ? Math.max(0, Math.floor(rdStartFrac * units.length) - 1) : null;
  const start = Math.max(0, Math.min(units.length - 1, fromFrac != null ? fromFrac : (rdStartIdx || 0)));
  rdNext = null; rdStartIdx = 0; rdStartFrac = null;
  player.idx = start;
  if (player.rd) rdUpdate(player, false, true);
  playFrom(start);
}
/** Lit les phrases du lecteur à partir de la n° « from », à la vitesse choisie. */
function playFrom(from) {
  const P = player; if (!P) return;
  const units = P.units.slice(from), lang = P.lang;
  const seq = ++speakSeq, alive = () => seq === speakSeq && player === P;
  keepAwake(true);
  let mark = i => { if (alive()) { P.idx = from + i; hlShow(units[i]); renderPlayer(); if (P.rd) rdUpdate(P); } };
  const done = () => {
    if (!alive()) return;
    if (P.rd) rdUpdate(P, true, true);
    speakSeq++; speakingId = null; player = null; P.btn.classList.remove("on"); hlClear(); keepAwake(false);
    const f = speakEnd; speakEnd = null; if (f) f();
    renderPlayer();
  };
  renderPlayer();
  const L = lang === "fr" ? "fr-FR" : "en-US";
  if (nativeTTS) warnNoVoice(lang);
  if (nativeTTS) {
    if (typeof nativeTTS.setRate === "function") nativeTTS.setRate(ttsRate);
    if (typeof nativeTTS.speakParts === "function") {   // appli récente : toutes les phrases d'un coup, repère à chaque phrase
      // L'appli renvoie l'identifiant de cette lecture : une marque ou une fin d'une lecture précédente, arrivée en
      // retard, est ignorée (sinon elle coupait cette lecture : dernière proposition sautée, enchaînement trop rapide).
      let sid = null, heard = false;
      window.__ttsMark = (i, x) => { if (sid && typeof x === "string" && x !== sid) return; heard = true; mark(i); };
      window.__ttsDone = x => { if (sid && typeof x === "string" && x !== sid) return; heard = true; done(); };
      // silences : envoyés à l'appli si elle sait les jouer, sinon ignorés (les repères restent alignés sur les phrases)
      const canPause = typeof nativeTTS.canPause === "function";
      const sent = [], at = [];
      units.forEach((u, k) => { if (u.pause && !canPause) return; sent.push(u.pause ? `##PAUSE:${u.pause}##` : u.text); at.push(k); });
      const markRaw = mark; mark = i => markRaw(at[i] ?? i);
      const go = () => { sid = nativeTTS.speakParts(JSON.stringify(sent), L) || null; };
      go();
      // Le moteur vocal d'Android ne démarre parfois pas (souvent la toute première lecture, moteur endormi) :
      // si rien n'a commencé au bout de 2,5 s, on relance une fois.
      // (Depuis la version 3.28, l'appli a son propre chien de garde de 7 s qui reprend avec Google : pas de relance ici,
      // sinon une voix lente à démarrer, comme sur la télé, repartait au début au bout de 2,5 s.)
      const native7s = typeof nativeTTS.appVersion === "function" && nativeTTS.appVersion() >= 49;
      if (!native7s) setTimeout(() => { if (!heard && alive() && !P.paused && !P.retried) { P.retried = true; go(); } }, 2500);
    } else {   // appli plus ancienne : une phrase après l'autre
      let i = 0;
      const next = () => {
        if (!alive()) return;
        if (i >= units.length) { done(); return; }
        if (units[i].pause) { mark(i); setTimeout(next, units[i++].pause); return; }
        mark(i); const x = units[i++].text;
        window.__ttsDone = next;
        if (lang === "fr" && nativeTTS.speakLang) nativeTTS.speakLang(x, L); else nativeTTS.speak(x);
      };
      next();
    }
    return;
  }
  // Navigateur : une phrase après l'autre (les silences sont de vraies pauses), avec la même voix tout du long.
  const v = lang === "fr" ? pickVoiceFr() : pickVoice();
  let i = 0;
  const next = () => {
    if (!alive()) return;
    if (i >= units.length) { done(); return; }
    const k = i++, x = units[k];
    if (x.pause) { mark(k); setTimeout(next, x.pause); return; }
    let started = false, tries = 0;
    const say = () => {
      const u = new SpeechSynthesisUtterance(x.text);
      u.lang = L; u.rate = ttsRate;
      if (v) u.voice = v;
      const t0 = Date.now();
      u.onstart = () => { started = true; mark(k); };
      u.onend = () => {
        if (!alive()) return;
        // Chrome « avale » parfois une phrase juste après un arrêt (fin immédiate sans début) : on la redit une fois
        if (!started && Date.now() - t0 < 250 && tries++ < 1) { setTimeout(say, 150); return; }
        next();
      };
      u.onerror = e => { if (!alive() || e.error === "interrupted" || e.error === "canceled") return; next(); };
      speechSynthesis.speak(u);
    };
    say();
  };
  // juste après un arrêt, Chrome ignore parfois la lecture suivante : on lui laisse un instant
  const wait = Date.now() - lastCancel < 200 ? 150 : 0;
  renderPlayer();
  if (wait) setTimeout(next, wait); else next();
}
/** Lecture d'une question (page du quiz ou correction) : le texte lu est celui affiché dans la boîte de la question. */
function quizParts(q, box, lang, mode) {
  const fr = lang === "fr", el = k => box.querySelector(`[data-tts="${k}"]`);
  const opts = [...box.querySelectorAll('[data-tts="opt"]')];
  const opt = i => ({ el: opts[i], prefix: String.fromCharCode(65 + i) + (fr ? " :" : ":") });
  const question = ["Question", { el: el("scenario") }, { el: el("q") }, ...opts.map((_, i) => opt(i))];
  // Correction affichée : réponse fausse (ou pas de réponse) -> « Mauvaise réponse, la bonne réponse est… »
  const ex = box.querySelector(".explain"), wrong = !!(ex && ex.classList.contains("ko")), none = wrong && !box.querySelector(".opt.selected");
  const many = q.correct.length > 1;
  const head = wrong
    ? (fr ? `${none ? "Pas de réponse" : "Mauvaise réponse"}. ${many ? "Les bonnes réponses sont" : "La bonne réponse est"} :`
      : `${none ? "No answer" : "Wrong answer"}. The correct answer${many ? "s are" : " is"}:`)
    : (fr ? (many ? "Bonnes réponses" : "Bonne réponse") : `Correct answer${many ? "s" : ""}`);
  const answer = [head, ...q.correct.map(L => opt(L.charCodeAt(0) - 65)), { el: el("exp") }];
  return mode === "question" ? question : mode === "answer" ? answer : [...question, ...answer];
}
function speakAnswer(q, btn, lang = "en", mode = "all") {
  const box = btn.closest(".question-panel, .review") || app;
  speakUnits(q.id + ":" + lang + ":" + mode, speechUnits(quizParts(q, box, lang, mode), lang), lang, btn);
}
/**
 * Bouton de lecture, dans la langue affichée (français : « Lire… », anglais : « Listen… »).
 *  kind "all"    : « Lire la question » à côté de la question : question + propositions seulement ;
 *  kind "answer" : « Lire la correction » à côté de l'explication : bonne réponse + explication.
 */
const SPEAK_LABEL = {
  fr: { all: ["Lire la question", "Lire la question et les propositions, sans dévoiler la réponse"],
        answer: ["Lire la correction", "Lire la bonne réponse et l'explication"] },
  en: { all: ["Listen to question", "Read the question and the options aloud, without revealing the answer"],
        answer: ["Listen to explanation", "Read the correct answer and the explanation"] },
};
const speakBtn = (q, shown = "en", kind = "answer", revealed = true) => {
  if (!canSpeak) return "";
  const lang = shown === "fr" && hasFr(q) && canSpeakFr ? "fr" : "en";
  const mode = kind === "all" ? "question" : "answer";   // « Lire la question » ne dévoile jamais la réponse
  const [label, title] = SPEAK_LABEL[lang][kind];
  return `<button class="btn btn-ghost btn-xs btn-speak" data-speak="${q.id}" data-speaklang="${lang}" data-speakmode="${mode}" lang="${lang}"
    title="${esc(title)} (${lang === "fr" ? "cliquer à nouveau pour arrêter" : "click again to stop"})">🔊 ${esc(label)}</button>`;
};
/* Lecture automatique de la correction après chaque réponse (activée par défaut, interrupteur « Auto »). */
const AUTOREAD_KEY = "ceh-autoread";
const autoRead = () => { try { return canSpeak && localStorage.getItem(AUTOREAD_KEY) !== "off"; } catch { return canSpeak; } };
/** Bouton 🔊 / 🔇 dans l'en-tête : coupe la lecture automatique (et la lecture en cours). */
function renderMute() {
  if (!canSpeak) return;
  let b = document.getElementById("btn-mute");
  if (!b) {
    b = document.createElement("button"); b.id = "btn-mute"; b.type = "button"; b.className = "icon-btn mute-btn";
    const right = document.querySelector(".topbar-right"), ex = document.getElementById("btn-exam");
    right.insertBefore(b, ex ? ex.nextSibling : right.firstChild);
    b.addEventListener("click", () => {
      const on = !autoRead();
      try { localStorage.setItem(AUTOREAD_KEY, on ? "on" : "off"); } catch { /* ignore */ }
      if (!on) stopSpeak();
      renderMute();
      toast(getLang() === "fr" ? (on ? "🔊 Lecture automatique de la correction activée" : "🔇 Lecture automatique coupée")
        : (on ? "🔊 Automatic reading of the explanation on" : "🔇 Automatic reading off"), "info");
    });
  }
  const on = autoRead(), fr = getLang() === "fr";
  b.textContent = on ? "🔊" : "🔇";
  b.classList.toggle("muted", !on);
  b.setAttribute("aria-pressed", String(!on));
  b.title = fr ? (on ? "Son activé : la correction est lue après chaque réponse (cliquer pour couper)" : "Son coupé : pas de lecture automatique (cliquer pour activer)")
    : (on ? "Sound on: the explanation is read after each answer (click to mute)" : "Muted: no automatic reading (click to unmute)");
  b.setAttribute("aria-label", b.title);
}
/* Mode Speed (icône ⚡ en haut) : dans un quiz avec correction, la question est lue toute seule, puis 30 s pour répondre.
   Sans réponse : la bonne réponse s'affiche et est lue, la question compte comme fausse. Après la correction, question
   suivante 3 s plus tard. Une question à une seule réponse est validée dès qu'on la touche. */
const SPEED_KEY = "ceh-speed", SPEED_S = 30, SPEED_NEXT_S = 3;
const speedOn = () => { try { return localStorage.getItem(SPEED_KEY) === "on"; } catch { return false; } };
function renderSpeedBtn() {
  if (IS_TV) return;
  let b = document.getElementById("btn-speed");
  if (!b) {
    b = document.createElement("button"); b.id = "btn-speed"; b.type = "button"; b.className = "icon-btn speed-btn";
    const right = document.querySelector(".topbar-right"), m = document.getElementById("btn-mute");
    right.insertBefore(b, m ? m.nextSibling : right.firstChild);
    b.addEventListener("click", () => {
      const on = !speedOn();
      try { localStorage.setItem(SPEED_KEY, on ? "on" : "off"); } catch { /* ignore */ }
      renderSpeedBtn();
      const fr = getLang() === "fr";
      toast(on ? (fr ? `⚡ Mode Speed activé : lecture automatique, ${SPEED_S} s par question` : `⚡ Speed mode on: automatic reading, ${SPEED_S} s per question`)
        : (fr ? "Mode Speed désactivé" : "Speed mode off"), "info");
      if (state.view === "quiz" && state.quiz) { speedReset(); renderQuiz(); }
    });
  }
  const on = speedOn(), fr = getLang() === "fr";
  b.textContent = "⚡";
  b.classList.toggle("on", on);
  b.setAttribute("aria-pressed", String(on));
  b.title = fr ? (on ? `Mode Speed activé : question lue, ${SPEED_S} s pour répondre, passage automatique (cliquer pour désactiver)` : "Mode Speed désactivé (cliquer pour activer)")
    : (on ? `Speed mode on: question read aloud, ${SPEED_S} s to answer, automatic next (click to turn off)` : "Speed mode off (click to turn on)");
  b.setAttribute("aria-label", b.title);
}
let speedClock = null, speedNextT = null;
function speedReset() {
  tvClock("");
  clearInterval(speedClock); speedClock = null; clearTimeout(speedNextT); speedNextT = null;
  if (state.quiz) state.quiz.sp = null;
}
const speedActive = z => !!(z && z.feedback && speedOn() && !IS_TV);
/** Affichage du chrono Speed (lecture / secondes restantes / question suivante dans…). */
function speedShow() {
  const z = state.quiz, el = document.getElementById("speed-clock"); if (!el || !z || !z.sp) return;
  const sp = z.sp, fr = getLang() === "fr";
  el.classList.toggle("danger", sp.phase === "count" && sp.left <= 10);
  el.textContent = sp.phase === "reading" ? "⚡ 🔊" : sp.phase === "count" ? `⏱ ${sp.left}` : sp.phase === "next" ? `⏭ ${sp.left}` : "⚡";
  tvClock(el.textContent, el.classList.contains("danger"));
  el.title = sp.phase === "count" ? (fr ? "Temps restant pour répondre" : "Time left to answer") : sp.phase === "next" ? (fr ? "Question suivante dans…" : "Next question in…") : (fr ? "Lecture de la question" : "Reading the question");
}
/** Télé connectée : le chrono Speed s'affiche aussi sur la télé (message « clock », texte vide = masqué). */
let tvClockLast = "";
function tvClock(txt, danger) {
  if (!tv || !tv.ok) return;
  const k = txt + "|" + !!danger; if (k === tvClockLast) return; tvClockLast = k;
  tv.link.send({ t: "clock", txt, danger: !!danger });
}
/** Télé : affiche le chrono reçu du téléphone, en bas à gauche. */
function tvShowClock(txt, danger) {
  let el = document.getElementById("speed-clock");
  if (!txt) { if (el) el.remove(); return; }
  if (!el) { el = document.createElement("span"); el.id = "speed-clock"; el.className = "speed-clock mono"; document.body.appendChild(el); }
  el.textContent = txt; el.classList.toggle("danger", !!danger);
}
/** Durée approximative d'une lecture faite sur la télé (le téléphone n'en voit pas la fin). */
const tvReadMs = box => Math.max(4000, (box ? box.textContent.split(/\s+/).length : 40) / 2.6 / ttsRate * 1000);
/** Appelé à la fin de renderQuiz : démarre ou reprend le déroulé Speed de la question affichée. */
function speedStep() {
  const z = state.quiz; if (!speedActive(z)) return;
  const i = z.i, q = z.questions[i], alive = () => state.quiz === z && z.i === i && state.view === "quiz";
  if (z.sp && z.sp.i !== i) speedReset();
  if (!z.sp) z.sp = { i, phase: z.checked[i] ? "done" : "reading", left: SPEED_S };
  const sp = z.sp;
  const box = app.querySelector(".question-panel");
  if (sp.phase === "reading" && !sp.started) {
    sp.started = true;
    const startCount = () => {
      if (!alive() || z.sp !== sp || sp.phase !== "reading" || z.checked[i]) return;
      sp.phase = "count"; sp.left = SPEED_S; speedShow();
      clearInterval(speedClock);
      speedClock = setInterval(() => {
        if (!alive() || z.sp !== sp || sp.phase !== "count") { clearInterval(speedClock); return; }
        sp.left--; speedShow();
        if (sp.left <= 0) { clearInterval(speedClock); speedTimeout(); }
      }, 1000);
    };
    // Question puis chaque proposition, 1 s de pause entre chaque, le tout lu deux fois ; le chrono démarre ensuite.
    sp.startCount = startCount;
    if (tv && tv.ok) {   // télé : c'est elle qui lit, et elle prévient quand elle a fini (repli : durée estimée)
      tvDoneCb = m => { if (m.mode === "speedq" && m.n === i + 1) startCount(); };
      tvSpeak("speedq"); tvAwait(i + 1, 2 * tvReadMs(box) + 15000, startCount);
    } else if (canSpeak && box) {
      readTwice("speed:" + q.id + ":" + i, () => !alive() || z.sp !== sp || sp.phase !== "reading" || z.checked[i] ? "abort"
        : sp.touched || z.picks[i].length ? "done" : true, startCount);
    } else startCount();
  }
  speedShow();
}
/**
 * Lecture Speed de la question affichée : la question puis chaque proposition, 1 s de pause entre chaque, le tout deux fois.
 * cont() avant chaque morceau : true = continuer, "done" = arrêter et appeler onDone, "abort" = tout arrêter.
 */
function readTwice(key, cont, onDone) {
  const bx = app.querySelector(".question-panel"); if (!bx) { onDone(); return; }
  const lang = bx.lang || getLang(), fr = lang === "fr", el = x => bx.querySelector(`[data-tts="${x}"]`);
  const opts = [...bx.querySelectorAll('[data-tts="opt"]')], parts = [];
  // une seule lecture continue (même voix, lecteur stable) : silences d'1 s entre la question et chaque proposition
  for (const pass of [0, 1]) {
    parts.push(pass ? (fr ? "Je répète." : "Once again.") : "Question", { el: el("scenario") }, { el: el("q") });
    opts.forEach((o, j) => parts.push({ pause: 1000 }, { el: o, prefix: String.fromCharCode(65 + j) + (fr ? " :" : ":") }));
    if (!pass) parts.push({ pause: 1000 });
  }
  const btn = bx.querySelector('[data-speakmode="question"]') || document.getElementById("tv-speak-dummy") || document.createElement("button");
  speakUnits(key, speechUnits(parts, lang), lang, btn, () => { if (cont() !== "abort") onDone(); });
}
let tvDoneCb = null;   // téléphone : fin de lecture annoncée par la télé (mode Speed)
/** Temps écoulé : bonne réponse affichée et lue, question comptée fausse. */
function speedTimeout() {
  const z = state.quiz; if (!z || z.checked[z.i]) return;
  (z.timeouts ||= {})[z.i] = true;
  toast(getLang() === "fr" ? "⏱ Temps écoulé : question comptée fausse" : "⏱ Time's up: question counted as wrong", "warn", 2500);
  z.checked[z.i] = true; autoSave(); renderQuiz();
  speedAfterCheck();
}
/** Après la correction (réponse donnée ou temps écoulé) : lecture de la correction, puis question suivante 3 s après. */
function speedAfterCheck() {
  const z = state.quiz; if (!speedActive(z)) return false;
  const i = z.i, alive = () => state.quiz === z && z.i === i && state.view === "quiz";
  clearInterval(speedClock);
  const sp = z.sp = { i, phase: "answer", left: SPEED_NEXT_S, started: true };
  speedShow();
  const goNext = () => {
    if (!alive() || z.sp !== sp || sp.phase !== "answer") return;
    sp.phase = "next"; sp.left = SPEED_NEXT_S; speedShow();
    clearInterval(speedClock);
    speedClock = setInterval(() => {
      if (!alive() || z.sp !== sp) { clearInterval(speedClock); return; }
      sp.left--; speedShow();
      if (sp.left <= 0) {
        clearInterval(speedClock);
        if (z.i >= z.questions.length - 1) finishQuiz(); else move(1);
      }
    }, 1000);
  };
  const box = app.querySelector(".question-panel"), q = z.questions[i];
  if (tv && tv.ok) {
    tvDoneCb = m => { if (m.mode === "answer" && m.n === i + 1) goNext(); };
    tvSpeak("answer"); tvAwait(i + 1, tvReadMs(box) + 12000, goNext);
  }
  else if (canSpeak && box) {
    const lang = box.lang || getLang();
    const btn = box.querySelector('.speak-row [data-speakmode="answer"]') || document.createElement("button");
    speakUnits("speed-a:" + q.id + ":" + i, speechUnits(quizParts(q, box, lang, "answer"), lang), lang, btn, goNext);
  } else goNext();
  return true;
}
function bindSpeak(list) {
  app.querySelectorAll("[data-speak]").forEach(b => b.onclick = e => {
    e.preventDefault(); e.stopPropagation();
    const q = list.find(x => String(x.id) === b.dataset.speak);
    if (q && tv && tv.ok && state.view === "quiz") { tvSpeak(b.dataset.speakmode || "answer"); return; }
    if (q) speakAnswer(q, b, b.dataset.speaklang || "en", b.dataset.speakmode || "answer");
  });
}
const chTitle = c => (c ? (getLang() === "fr" && c.title_fr ? c.title_fr : c.title) : "");
const chById = id => state.chapters.find(c => c.id === id);

/* Téléphone, mode Speed : on attend la fin annoncée par la télé. Le délai de secours (si la télé ne répond plus) est
   repoussé tant que la télé signale qu'elle lit encore (message « busy »), pour ne jamais couper une lecture lente. */
let tvWait = null;
function tvAwait(n, ms, fn) {
  if (tvWait) clearTimeout(tvWait.t);
  const w = tvWait = { n, fn, t: 0 };
  w.t = setTimeout(() => { if (tvWait === w) tvWait = null; fn(); }, ms);
}
function tvBusy(n) {
  const w = tvWait; if (!w || w.n !== n) return;
  clearTimeout(w.t); w.t = setTimeout(() => { if (tvWait === w) tvWait = null; w.fn(); }, 6000);
}
// ---- Sections : « guide » = Study Guide CISSP (chapitres 1-21), « practice » = Official Practice Tests CISSP (101-112),
// « ceh-guide » = QCM par chapitre (601-614), « ceh-practice » = Practice Exam du livre et QCM complémentaires (701-702), « ceh-isc2 » = examen blanc (791).
// « lastmile » = QCM originaux rédigés d'après « CISSP: The Last Mile » (401-408 = domaines 1-8).
const secOf = chId => (chId > 800 ? "other" : chId > 790 ? "ceh-isc2" : chId > 700 ? "ceh-practice" : chId > 600 ? "ceh-guide" : chId > 100 ? "practice" : "guide");
const certOf = sec => (String(sec).startsWith("ceh") ? "ceh" : "cissp");
const secCert = () => certOf(state.section);
const secChapters = () => state.chapters.filter(c => secOf(c.id) === state.section);
const secQuestions = () => state.questions.filter(q => secOf(q.chapter_id) === state.section);
// « revision » : fiches « Révision CEH » (js/revision.js), sans questions ; visible dès que le Study Guide CEH est chargé.
const hasSection = sec => sec === "settings" ? true : (sec === "improve" || sec === "search") ? state.questions.length > 0 : sec === "revision" ? state.chapters.some(c => c.id > 600 && c.id < 700) : state.chapters.some(c => secOf(c.id) === sec);
const hasCeh = () => hasSection("ceh-guide") || hasSection("ceh-practice");
/** Nom d'un domaine, selon la certification (8 domaines CISSP, 6 domaines CEH). */
const domainName = (d, cert = secCert()) => t((cert === "ceh" ? "cehDomain." : "domain.") + d);
/** Étiquette courte d'un chapitre : CH_07, PT_D3 (practice, domaine 3), TEST_2 (test complet) ; préfixe CEH pour le CEH. */
function chLabel(id) {
  if (id > 790) return `ECC_${pad(id - 790)}`;
  if (id > 600) {
    if (id < 700) return `CEH CH_${pad(id - 600)}`;
    return `CEH PRACTICE_${id - 700}`;
  }
  if (id <= 100) return `CH_${pad(id)}`;
  const c = chById(id);
  return c && c.domain ? `PT_D${c.domain}` : `TEST_${id - 108}`;
}
/** Identifiant unique et stable d'une question, calculé depuis (chapitre, numéro) : jamais stocké, donc identique
 *  sur le site, dans l'APK, hors ligne et dans toutes les copies de la base.
 *  BK_xxxx = question d'une source externe : 6001-6061 Practice Exam du livre Walker (701),
 *            6201-6335 QCM complémentaires fournis par HB (702).
 *  CL_xxxxx = question rédigée par Claude : 6xxxx QCM par chapitre (601-614), 7xxxx Examen blanc CEH (791+). */
function qRef(q) {
  const c = q.chapter_id, n = q.number;
  const bk = v => "BK_" + String(v).padStart(4, "0"), cl = v => "CL_" + String(v).padStart(5, "0");
  if (c > 790) return cl(70000 + (c - 791) * 200 + n);   // examen blanc CEH (original)
  if (c > 700) return bk(6000 + (c - 701) * 200 + n);     // 701 Practice Exam du livre, 702 QCM complémentaires
  if (c > 600) return cl(60000 + (c - 601) * 100 + n);    // QCM par chapitre (originaux)
  if (c > 500) return cl(20000 + (c - 501) * 100 + n);
  if (c > 100) return bk(1000 + (c - 101) * 130 + n);
  return bk((c - 1) * 20 + n);
}
const qSrc = q => (q.chapter_id > 700 && q.chapter_id < 790 ? "BK" : "CL");
const refTag = q => `<span class="qref mono" title="${esc(getLang() === "fr" ? (qSrc(q) === "BK" ? "Identifiant de la question (issue du livre)" : "Identifiant de la question") : (qSrc(q) === "BK" ? "Question ID (from the book)" : "Question ID"))}">${qRef(q)}</span>`;
function setSection(sec) {
  if (!hasSection(sec)) sec = certOf(sec) === "ceh" ? (hasSection("ceh-guide") ? "ceh-guide" : "ceh-practice") : DEF_SEC;
  state.section = sec;
  try { localStorage.setItem("ceh-section", sec); if (QCM_SECS.includes(sec)) localStorage.setItem("ceh-qcm-sub", sec); } catch { /* ignore */ }
  if (/^#\/?(history|results)/.test(location.hash)) history.replaceState(null, "", "#/");
  renderHome(); tvSync(); window.scrollTo(0, 0);
}
/** Passe d'une certification à l'autre en gardant le même type de banque (Study Guide / Practice Tests). */
function setCert(cert) {
  const kind = state.section.endsWith("practice") ? "practice" : "guide";
  setSection(cert === "ceh" ? "ceh-" + kind : kind);
}

function toast(msg, kind = "info", ms = 3800) {
  const el = document.createElement("div");
  el.className = `toast toast-${kind}`;
  el.textContent = msg;
  document.body.appendChild(el);
  setTimeout(() => el.classList.add("show"), 10);
  setTimeout(() => { el.classList.remove("show"); setTimeout(() => el.remove(), 300); }, ms);
}
function stopTimer() { if (state.timer) { clearInterval(state.timer); state.timer = null; } }
function errorPanel(title, msg, hint) {
  app.innerHTML = `<section class="panel error-panel"><h2 class="mono">${esc(title)}</h2><p>${esc(msg)}</p>
    ${hint ? `<p class="muted">${esc(hint)}</p>` : ""}</section>`;
}

// Numéro de version affiché discrètement à côté du logo (même numéro que l'APK : à changer à chaque version).
const ESL_KEY = "ceh-esl";
const eslOn = () => { try { return localStorage.getItem(ESL_KEY) === "1"; } catch { return false; } };
const APP_VERSION = "3.18";
function renderVersion() {
  if (document.getElementById("app-ver")) return;
  const brand = document.querySelector(".brand"); if (!brand) return;
  const v = document.createElement("span"); v.id = "app-ver"; v.className = "app-ver"; v.textContent = "v" + APP_VERSION;
  if (nativeTTS && typeof nativeTTS.appVersion === "function") {   // appli : toucher le numéro = chercher une mise à jour
    v.title = getLang() === "fr" ? "Chercher une mise à jour" : "Check for updates";
    v.addEventListener("click", e => { e.preventDefault(); e.stopPropagation(); checkUpdate(true); });
  }
  brand.appendChild(v);
}
// ------------------------------------------------------------------ date d'examen (compte à rebours J-x)
const EXAM_KEY = "ceh-exam-date", EXAM_PEND = EXAM_KEY + "-pending", EXAM_FIELD = "ceh_exam_date";
const lsExam = v => { try { if (v) localStorage.setItem(EXAM_KEY, v); else localStorage.removeItem(EXAM_KEY); } catch { /* ignore */ } };
const lsExamPend = on => { try { if (on) localStorage.setItem(EXAM_PEND, "1"); else localStorage.removeItem(EXAM_PEND); } catch { /* ignore */ } };
const examDate = () => { try { const v = localStorage.getItem(EXAM_KEY) || ""; return /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : ""; } catch { return ""; } };
/** Jours restants avant l'examen (0 = aujourd'hui, négatif = passé), ou null si pas de date. */
function examDaysLeft() {
  const d = examDate(); if (!d) return null;
  const [y, m, j] = d.split("-").map(Number), now = new Date();
  return Math.round((Date.UTC(y, m - 1, j) - Date.UTC(now.getFullYear(), now.getMonth(), now.getDate())) / 86400000);
}
function renderExam() {
  let b = document.getElementById("btn-exam");
  if (!b) {
    b = document.createElement("button"); b.id = "btn-exam"; b.type = "button"; b.className = "exam-pill";
    const right = document.querySelector(".topbar-right"); right.insertBefore(b, right.firstChild);
    b.addEventListener("click", e => { e.stopPropagation(); toggleExamPop(); });
  }
  const fr = getLang() === "fr", n = examDaysLeft(), d = examDate();
  const when = d ? new Date(d + "T12:00:00").toLocaleDateString(fr ? "fr-FR" : "en-GB", { weekday: "long", day: "numeric", month: "long", year: "numeric" }) : "";
  b.classList.remove("soon", "today", "unset");
  if (n === null || n < 0) {
    b.classList.add("unset");
    b.innerHTML = `📅<span class="exam-txt">${fr ? " Date d'examen" : " Exam date"}</span>`;
    b.title = n === null ? (fr ? "Indiquer le jour de l'examen pour afficher le compte à rebours" : "Set your exam day to show the countdown")
      : (fr ? `Examen passé (${when}) : indiquer une nouvelle date` : `Exam passed (${when}): set a new date`);
  } else {
    if (n === 0) b.classList.add("today"); else if (n <= 7) b.classList.add("soon");
    b.innerHTML = n === 0 ? (fr ? "🍀 Jour J" : "🍀 Exam day") : `📅 J-${n}`;
    b.title = (fr ? `Examen le ${when}` : `Exam on ${when}`) + (n ? (fr ? ` : encore ${n} jour${n > 1 ? "s" : ""}` : `: ${n} day${n > 1 ? "s" : ""} left`) : "");
  }
  b.setAttribute("aria-label", b.title);
}
function toggleExamPop(force) {
  let pop = document.getElementById("exam-pop");
  const open = force ?? !(pop && !pop.hidden);
  if (!open) { if (pop) pop.hidden = true; return; }
  const fr = getLang() === "fr", today = new Date(), iso = x => x.toISOString().slice(0, 10);
  if (!pop) {
    pop = document.createElement("div"); pop.id = "exam-pop"; pop.className = "exam-pop panel"; document.body.appendChild(pop);
    pop.addEventListener("click", e => e.stopPropagation());
    document.addEventListener("click", () => toggleExamPop(false));
    document.addEventListener("keydown", e => { if (e.key === "Escape") toggleExamPop(false); });
  }
  const minD = new Date(today.getTime() - today.getTimezoneOffset() * 60000);
  pop.innerHTML = `<label class="exam-lbl" for="exam-input">${fr ? "📅 Jour de l'examen" : "📅 Exam day"}</label>
    <input type="date" id="exam-input" value="${examDate()}" min="${iso(minD)}">
    <div class="exam-actions">
      <button class="btn btn-primary btn-sm" id="exam-ok">${fr ? "Enregistrer" : "Save"}</button>
      ${examDate() ? `<button class="btn btn-ghost btn-sm" id="exam-clear">${fr ? "Effacer" : "Clear"}</button>` : ""}
    </div>`;
  pop.hidden = false;
  const inp = pop.querySelector("#exam-input");
  const save = v => { lsExam(v); renderExam(); toggleExamPop(false); pushExamDate(v); if (state.view === "home" && state.section === "settings") renderSettings(); };
  pop.querySelector("#exam-ok").onclick = () => { if (inp.value) save(inp.value); else inp.focus(); };
  const clr = pop.querySelector("#exam-clear"); if (clr) clr.onclick = () => save("");
  inp.addEventListener("keydown", e => { if (e.key === "Enter" && inp.value) save(inp.value); });
  setTimeout(() => inp.focus(), 50);
}
// le compte à rebours change à minuit : on le recalcule quand l'appli revient au premier plan
document.addEventListener("visibilitychange", () => { if (!document.hidden) { renderExam(); syncExamDate(); rdSync(); } else rdPushNow(); });
/** Envoie la date au compte ; en cas d'échec (hors ligne...), elle sera renvoyée à la prochaine synchro. */
function pushExamDate(v) {
  const st = state.store; if (!st || typeof st.setExamDate !== "function" || !state.session) return;
  lsExamPend(true);
  st.setExamDate(EXAM_FIELD, v).then(ok => { if (ok) lsExamPend(false); });
}
/** Date d'examen partagée entre appareils : celle du compte fait foi ; une date gardée seulement ici y est envoyée. */
let examSyncAt = 0;
async function syncExamDate(force = false) {
  const st = state.store; if (!st || typeof st.getExamDate !== "function" || !state.session) return;
  if (!force && Date.now() - examSyncAt < 60000) return;
  examSyncAt = Date.now();
  let pend = false; try { pend = localStorage.getItem(EXAM_PEND) === "1"; } catch { /* ignore */ }
  if (pend) { if (await st.setExamDate(EXAM_FIELD, examDate())) lsExamPend(false); return; }
  const r = await st.getExamDate(EXAM_FIELD);
  if (r === undefined) return;
  if (r === null) { if (examDate()) await st.setExamDate(EXAM_FIELD, examDate()); return; }
  if (r !== examDate() && (r === "" || /^\d{4}-\d{2}-\d{2}$/.test(r))) { lsExam(r); renderExam(); }
}

// ------------------------------------------------------------------ reprise de lecture (3.0, demande HB)
// Chaque lecture d'une fiche ou d'un domaine de Révision est mémorisée (phrase atteinte) : les 3 dernières
// s'affichent en haut de Révision pour reprendre d'un geste, les autres sont rangées dans « Historique ».
// Gardé sur l'appareil et dans le compte (user_metadata, comme la date d'examen) pour suivre l'utilisateur.
const RD_KEY = "ceh-reading", RD_PEND = RD_KEY + "-pending", RD_FIELD = "ceh_reading", RD_MAX = 30, RD_SYNC_MAX = 12;
let rdNext = null, rdStartIdx = 0, rdStartFrac = null, rdBoxAt = 0, rdPushT = null, rdSyncAt = 0, rdHistOpen = false;
const rdTitle = el => { if (!el) return ""; const c = el.cloneNode(true); c.querySelectorAll(".xp-total, button").forEach(x => x.remove());
  return c.textContent.replace(/\s+/g, " ").replace(/\s*·\s*$/, "").trim().slice(0, 80); };
function rdList() {
  try { const a = JSON.parse(localStorage.getItem(RD_KEY) || "[]"); return Array.isArray(a) ? a.filter(x => x && typeof x.k === "string" && x.t) : []; }
  catch { return []; }
}
function rdStore(a) {
  a = [...a].sort((x, y) => y.t - x.t).slice(0, RD_MAX);
  try { localStorage.setItem(RD_KEY, JSON.stringify(a)); } catch { /* stockage indisponible */ }
  return a;
}
const rdPend = v => { try { if (v) localStorage.setItem(RD_PEND, "1"); else localStorage.removeItem(RD_PEND); } catch { /* */ } };
/** Enregistre la position du lecteur (phrase n° idx sur n). */
function rdUpdate(P, finished = false, now = false) {
  const m = P.rd; if (!m) return;
  const n = P.units.length, e = { ...m, i: finished ? n : Math.min(P.idx, n), n, t: Date.now() };
  delete e.f;
  // 3.10 : temps estimé (secondes, ramenées à la vitesse 1) déjà lu et total, pour « Reprendre la lecture »
  ttsPrep(P); const r1 = (ttsRate || 1) / 1000;
  e.te = Math.round(ttsEst(P, 0, e.i) * r1); e.tt = Math.round(ttsEst(P, 0, n) * r1);
  rdStore([e, ...rdList().filter(x => x.k !== m.k)]);
  rdPend(true);
  carSetPos(e);
  if (now || Date.now() - rdBoxAt > 5000) { rdBoxAt = Date.now(); rdRenderBox(); }
  rdPushSoon(now ? 1500 : 30000);
}
function rdPushSoon(ms) { if (rdPushT) { if (ms > 2000) return; clearTimeout(rdPushT); } rdPushT = setTimeout(rdPushNow, ms); }
/** Envoie les lectures récentes au compte (les plus récentes seulement, pour garder la session légère). */
async function rdPushNow() {
  if (rdPushT) { clearTimeout(rdPushT); rdPushT = null; }
  const st = state.store; if (!st || typeof st.setExamDate !== "function" || !state.session) return;
  let pend = false; try { pend = localStorage.getItem(RD_PEND) === "1"; } catch { /* */ } if (!pend) return;
  const a = rdList().slice(0, RD_SYNC_MAX);
  if (await st.setExamDate(RD_FIELD, JSON.stringify(a))) rdPend(false);
}
/** Fusionne avec le compte : pour chaque lecture, la plus récente gagne (une suppression est gardée comme « del »). */
async function rdSync(force = false) {
  const st = state.store; if (!st || typeof st.getExamDate !== "function" || !state.session) return;
  if (!force && Date.now() - rdSyncAt < 60000) return;
  rdSyncAt = Date.now();
  const r = await st.getExamDate(RD_FIELD); if (r === undefined) return;
  let remote = []; try { remote = r ? JSON.parse(r) : []; } catch { remote = []; }
  if (!Array.isArray(remote)) remote = [];
  const local = rdList(), by = new Map();
  [...local, ...remote].forEach(x => { if (x && typeof x.k === "string" && x.t) { const o = by.get(x.k); if (!o || x.t > o.t) by.set(x.k, x); } });
  const merged = rdStore([...by.values()]);
  const sig = a => JSON.stringify(a.slice(0, RD_SYNC_MAX).map(x => [x.k, x.t]));
  if (sig(merged) !== sig(remote.filter(x => x && x.k).sort((a, b) => b.t - a.t))) { rdPend(true); rdPushNow(); }
  if (sig(merged) !== sig(local)) rdRenderBox();
}
function rdAgo(t) {
  const fr = getLang() === "fr", m = Math.round((Date.now() - t) / 60000);
  if (m < 1) return fr ? "à l'instant" : "just now";
  if (m < 60) return fr ? `il y a ${m} min` : `${m} min ago`;
  const h = Math.round(m / 60); if (h < 24) return fr ? `il y a ${h} h` : `${h} h ago`;
  const d = Math.round(h / 24); return fr ? `il y a ${d} j` : `${d} d ago`;
}
/** 3.10 (demande HB) : « 12 min lues · reste 4 min » (estimé à la vitesse de lecture choisie). Rien pour une ancienne entrée. */
function fmtMin(sec) {
  const m = Math.round(sec / 60);
  return sec < 60 ? "< 1 min" : m >= 60 ? `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, "0")}` : `${m} min`;
}
function rdTimes(e, done) {
  if (!(e.tt > 0)) return "";
  const fr = getLang() === "fr", k = 1 / (ttsRate || 1), te = Math.min(e.te || 0, e.tt) * k, tt = e.tt * k;
  if (done) return ` · ${fmtMin(tt)}`;
  return ` · <span class="rd-time" title="${fr ? "Temps écoulé · temps restant (estimés à la vitesse choisie)" : "Elapsed · remaining time (estimated at the chosen speed)"}">⏱ ${fmtMin(te)} ${fr ? "lues" : "read"} · ${fr ? "reste" : "left"} ${fmtMin(tt - te)}</span>`;
}
function rdRow(e) {
  const fr = getLang() === "fr", done = e.i >= e.n, pct = e.n ? Math.round(100 * Math.min(e.i, e.n) / e.n) : 0;
  const what = e.d ? (fr ? "domaine entier" : "whole domain") : "";
  return `<div class="rd-row" data-rdk="${esc(e.k)}">
    <div class="rd-info"><div class="rd-title">${esc(e.ti || e.k)}</div>
      <div class="rd-meta"><span class="rd-bar"><span style="width:${pct}%"></span></span>
        <span>${done ? (fr ? "terminé" : "finished") : `${pct} %`}${rdTimes(e, done)}${what ? " · " + what : ""} · ${e.l === "fr" ? "FR" : "EN"}${e.car ? (fr ? " · 🚗 voiture" : " · 🚗 car") : ""} · ${esc(rdAgo(e.t))}</span></div></div>
    <div class="rd-act"><button class="btn btn-xs ${done ? "btn-ghost" : "btn-primary"}" data-rdgo>${done ? (fr ? "↻ Relire" : "↻ Replay") : (fr ? "▶ Reprendre" : "▶ Resume")}</button>
      <button class="btn btn-ghost btn-xs" data-rddel title="${fr ? "Retirer de la liste" : "Remove from the list"}" aria-label="${fr ? "Retirer" : "Remove"}">✕</button></div>
  </div>`;
}
/** Petite section « Reprendre la lecture » en haut de Révision. */
function rdRenderBox() {
  nowRenderBox();
  const box = document.getElementById("rd-box"); if (!box) return;
  const fr = getLang() === "fr", a = rdList().filter(x => !x.del);
  const h = box.querySelector("details.rd-hist"); if (h) rdHistOpen = h.open;
  if (!a.length || !canSpeak) { box.hidden = true; box.innerHTML = ""; return; }
  const top = a.slice(0, 3), rest = a.slice(3);
  box.innerHTML = `<h2 class="rd-head"><span class="mono accent">▶</span> ${fr ? "Reprendre la lecture" : "Resume reading"}</h2>
    <div class="rd-list">${top.map(rdRow).join("")}</div>
    ${rest.length ? `<details class="rd-hist"${rdHistOpen ? " open" : ""}><summary>${fr ? "Historique" : "History"} (${rest.length})</summary><div class="rd-list">${rest.map(rdRow).join("")}</div></details>` : ""}`;
  box.hidden = false;
  box.querySelectorAll(".rd-row").forEach(row => {
    const e = a.find(x => x.k === row.dataset.rdk); if (!e) return;
    row.querySelector("[data-rdgo]").onclick = () => rdResume(e);
    row.querySelector("[data-rddel]").onclick = () => {
      rdStore([{ k: e.k, del: 1, t: Date.now() }, ...rdList().filter(x => x.k !== e.k)]);
      rdPend(true); rdPushSoon(1500); rdRenderBox();
    };
  });
}
/* ---- « Maintenant » (3.2, A11 + A27) : trois raccourcis en haut de Révision, calculés à partir des données déjà là
   (lectures récentes, quiz sauvegardés, erreurs, questions marquées). Rien n'est enregistré de plus.
   - Continuer : la lecture pas finie la plus récente, ou le quiz sauvegardé s'il est plus récent ;
   - Écouter : la première fiche de chapitre jamais écoutée jusqu'au bout ;
   - À revoir aujourd'hui : erreurs (dernière réponse fausse) + questions marquées, 20 au plus, mélangées. */
const TODAY_MAX = 20;
function todayQs() {
  const seen = new Set(), out = [];
  for (const q of [...mistakes(), ...flagged()]) if (!seen.has(q.id)) { seen.add(q.id); out.push(q); }
  return out;
}
function nowRenderBox() {
  const box = document.getElementById("now-box"); if (!box) return;
  const fr = getLang() === "fr", L = (a, b) => (fr ? a : b);
  const reads = rdList().filter(x => !x.del);
  const cont = canSpeak ? reads.find(x => x.i < x.n) : null;
  const sq = loadSaved()[0] || null;
  const useQuiz = sq && (!cont || (sq.savedAt || 0) > cont.t);
  const done = new Set(reads.filter(x => x.c && x.i >= x.n).map(x => x.c));
  const nextR = canSpeak ? REVISION.find(r => !done.has(String(r.id)) && !(cont && cont.c === String(r.id))) : null;
  const tq = todayQs();
  const items = [];
  if (useQuiz) items.push(`<button class="now-btn" data-now="quiz"><span class="now-ico" aria-hidden="true">▶</span><span class="now-txt"><b>${L("Continuer", "Continue")}</b><span class="muted small">${esc(labelOf(sq.lab) || L("Quiz sauvegardé", "Saved quiz"))}</span></span></button>`);
  else if (cont) items.push(`<button class="now-btn" data-now="read"><span class="now-ico" aria-hidden="true">▶</span><span class="now-txt"><b>${L("Continuer", "Continue")}</b><span class="muted small">${esc(cont.ti || "")} · ${cont.n ? Math.round(100 * cont.i / cont.n) : 0} %</span></span></button>`);
  if (nextR) items.push(`<button class="now-btn" data-now="listen"><span class="now-ico" aria-hidden="true">🎧</span><span class="now-txt"><b>${L("Écouter", "Listen")}</b><span class="muted small">${esc(chLabel(nextR.id))} · ${esc(chTitle(chById(nextR.id)) || "")}</span></span></button>`);
  if (tq.length) items.push(`<button class="now-btn" data-now="today"><span class="now-ico" aria-hidden="true">🎯</span><span class="now-txt"><b>${L("À revoir aujourd'hui", "Review today")}</b><span class="muted small">${L(`${Math.min(tq.length, TODAY_MAX)} questions (erreurs et marquées)`, `${Math.min(tq.length, TODAY_MAX)} questions (mistakes and marked)`)}</span></span></button>`);
  if (!items.length) { box.hidden = true; box.innerHTML = ""; return; }
  box.innerHTML = `<h2 class="rd-head"><span class="mono accent">⚡</span> ${L("Maintenant", "Now")}</h2><div class="now-grid">${items.join("")}</div>`;
  box.hidden = false;
  const on = (k, f) => { const b = box.querySelector(`[data-now="${k}"]`); if (b) b.onclick = f; };
  on("quiz", () => resumeQuiz(sq.id));
  on("read", () => rdResume(cont));
  on("listen", () => {
    const l = fr && canSpeakFr ? "fr" : "en";
    rdResume({ k: `now:${nextR.id}`, c: String(nextR.id), p: "all", l, i: 0, n: 1 });
  });
  on("today", () => {
    const qs = shuffle(todayQs()).slice(0, TODAY_MAX);
    startQuiz({ mode: "mistakes", chapter_id: null, lab: { k: "today", n: qs.length }, questions: qs, feedback: true });
  });
}
/* ---- Avancement partagé avec Android Auto (3.5, demande HB). La voiture (AutoService) et l'appli gardent chacune leur
   position ; elles sont maintenant reliées, sur le même téléphone, sans serveur :
   - téléphone → voiture : à chaque phrase, la position (fraction lue) part dans les préférences de la voiture (setAutoPos) ;
   - voiture → téléphone : au retour dans l'appli, les positions de la voiture plus récentes deviennent des lectures à reprendre.
   La voiture et l'appli ne découpent pas le texte en phrases tout à fait pareil : on reprend à la phrase juste AVANT. */
const carOK = () => !!(nativeTTS && typeof nativeTTS.autoState === "function" && typeof nativeTTS.setAutoPos === "function");
/** Clé de base de l'élément de la voiture qui lit la même chose que cette lecture de l'appli, ou null. */
function carBase(e) {
  if (!e || !e.c || !e.l) return null;
  const c = String(e.c), l = e.l === "fr" ? "fr" : "en";
  if (/^\d+$/.test(c)) return e.p === "all" || e.p === "audio" ? `revbook-${c}-${l}` : null;
  if (c[0] === "X") { const r = XPALL.find(x => x.id === +c.slice(1)); if (!r || e.p !== "audio") return null;
    return `${r.co ? "co" : r.bk ? "bk" : r.dx ? "xd" : "xp"}-${r.id}-${l}`; }
  if (c[0] === "L") return l === "fr" ? `dest-${c.slice(1)}-fr` : null;
  return null;
}
/** Lecture de l'appli correspondant à un élément de la voiture : { c, p, l, ti }, ou null. */
function carToRead(base) {
  const m = /^(revbook|bk|co|xd|xp|dest)-(\d+)-(fr|en)$/.exec(base); if (!m) return null;
  const [, kind, ids, l] = m, id = +ids;
  if (kind === "revbook") { const r = REVISION.find(x => x.id === id); if (!r) return null;
    return { c: String(id), p: r.audio && r.audio[l] ? "audio" : "all", l, ti: `${chLabel(id)} ${chTitle(chById(id)) || ""}`.trim() }; }
  if (kind === "dest") return DESTINATION.some(x => x.id === id) ? { c: "L" + id, p: "sum", l, ti: "Destination CEH · D" + id } : null;
  const r = XPALL.find(x => x.id === id); if (!r) return null;
  return { c: "X" + id, p: "audio", l, ti: xpTitle(r, l) };
}
function carSetPos(e) {
  if (!carOK()) return;
  const base = carBase(e); if (!base) return;
  try { nativeTTS.setAutoPos(base, e.n ? Math.min(1, e.i / e.n) : 0, e.t); } catch { /* ancienne appli */ }
}
/** Positions de la voiture plus récentes que celles de l'appli → lectures à reprendre (renvoie vrai si quelque chose a changé). */
function rdFromCar() {
  if (!carOK()) return false;
  let st = {}; try { st = JSON.parse(nativeTTS.autoState() || "{}") || {}; } catch { return false; }
  const list = rdList(); let changed = false;
  for (const [base, x] of Object.entries(st)) {
    if (!x || !x.t || !x.n) continue;
    const r = carToRead(base); if (!r) continue;
    const k = `c:${r.c}:${r.p}:${r.l}`, old = list.find(y => y.k === k);
    if (old && old.t >= x.t) continue;
    const f = x.done ? 1 : Math.max(0, Math.min(1, x.i / x.n));
    const e = { k, c: r.c, p: r.p, l: r.l, ti: (old && old.ti) || r.ti, n: 1000, i: Math.round(f * 1000), f, t: x.t, car: 1 };
    if (old && old.tt) { e.tt = old.tt; e.te = Math.round(f * old.tt); }   // 3.10 : durée connue d'une lecture faite sur le téléphone
    if (old && old.i >= old.n && f >= 1) continue;
    list.splice(list.indexOf(old) >>> 0, old ? 1 : 0); list.unshift(e); changed = true;
  }
  if (changed) { rdStore(list); rdPend(true); rdPushSoon(1500); }
  return changed;
}
/** Reprend une lecture : ouvre la fiche (ou le domaine) et relance la lecture à la phrase mémorisée. */
function rdResume(e) {
  if (player && player.rd && player.rd.k === e.k) return;   // déjà en cours
  const go = () => {
    let btn = null;
    if (e.c) {
      const d = app.querySelector(`.rev-card[data-rev="${CSS.escape(e.c)}"]`); if (!d) return;
      if (!d.open) d.open = true;
      const pb = d.querySelector(`[data-revpane="${CSS.escape(e.p || "")}"]`);
      if (pb && pb.getAttribute("aria-pressed") !== "true") pb.click();
      btn = d.querySelector(`[data-revspeak="${e.l}"]`);
      d.scrollIntoView({ block: "start", behavior: "smooth" });
    } else if (e.d) {
      const sect = app.querySelector(`[data-revdom="${CSS.escape(e.d)}"]`); if (!sect) return;
      btn = sect.querySelector(`[data-domspeak="${e.l}"]`);
    }
    if (!btn) return;
    stopSpeak();
    rdStartIdx = e.i >= e.n ? 0 : e.i;
    rdStartFrac = e.f != null && e.i < e.n ? e.f : null;
    btn.click();
  };
  if (state.section !== "revision" || state.view !== "home") { setSection("revision"); setTimeout(go, 50); } else go();
}

// ------------------------------------------------------------------ mise à jour de l'appli Android
// La dernière version est publiée sur le site (apk/version.json + apk/ceh-training.apk). L'appli compare
// avec sa propre version et propose d'installer la nouvelle d'un clic.
let updateInfo = null, updateChecked = 0;
/** « 3.10 » > « 3.9 » : compare les numéros de version morceau par morceau. */
const newerVersion = (a, b) => {
  const x = String(a).split(".").map(Number), y = String(b).split(".").map(Number);
  for (let i = 0; i < Math.max(x.length, y.length); i++) { const d = (x[i] || 0) - (y[i] || 0); if (d) return d > 0; }
  return false;
};
/** Recharge la dernière version du site : vide le cache du service worker, revérifie chaque fichier auprès du
 *  serveur (le cache HTTP du navigateur est remplacé), met à jour le service worker, puis recharge la page. */
async function hardReload() {
  try {
    if (navigator.onLine) {
      const urls = [location.href.split("#")[0], ...[...document.querySelectorAll('script[src], link[rel="stylesheet"]')].map(e => e.src || e.href)];
      try { const m = document.querySelector('script[type="importmap"]'); if (m) urls.push(...Object.values(JSON.parse(m.textContent).imports || {}).map(u => new URL(u, location.href).href)); } catch { /* ignore */ }
      await withTimeoutP(Promise.all(urls.filter(u => u && new URL(u).host === location.host).map(u => fetch(u, { cache: "reload" }).catch(() => {}))), 8000);
      if (window.caches) for (const k of await caches.keys()) if (k.startsWith("ceh-site-")) await caches.delete(k);
    }
    if ("serviceWorker" in navigator) { const r = await navigator.serviceWorker.getRegistration(); if (r) await withTimeoutP(r.update(), 5000); }
  } catch { /* ignore */ }
  location.reload();
}
const withTimeoutP = (p, ms) => Promise.race([p, new Promise(r => setTimeout(r, ms))]);
// Site web (hors appli) : apk/version.json donne aussi la dernière version du site. Si la page ouverte est plus
// ancienne (onglet resté ouvert, copie en cache), un bandeau propose de recharger la nouvelle.
let webUpdate = null;
async function checkWebUpdate(manual) {
  try {
    const r = await fetch(new URL("apk/version.json", location.href).href + "?t=" + Date.now(), { cache: "no-store" });
    if (!r.ok) return;
    const v = await r.json();
    if (newerVersion(v.versionName, APP_VERSION)) { webUpdate = v; renderWebUpdate(); }
    else if (manual) toast(getLang() === "fr" ? `Tu as déjà la dernière version (${APP_VERSION}).` : `You already have the latest version (${APP_VERSION}).`, "ok");
  } catch { if (manual) toast(getLang() === "fr" ? "Vérification impossible : pas de connexion ?" : "Could not check: no connection?", "warn"); }
}
function renderWebUpdate() {
  const v = webUpdate; if (!v) return;
  const skip = (() => { try { return sessionStorage.getItem("ceh-web-update-later"); } catch { return null; } })();
  let bar = document.getElementById("update-bar");
  if (skip === v.versionName) { if (bar) bar.remove(); return; }
  const fr = getLang() === "fr";
  if (!bar) { bar = document.createElement("div"); bar.id = "update-bar"; bar.className = "update-bar"; document.body.appendChild(bar); }
  const notes = (fr ? v.notes_fr || v.notes : v.notes || v.notes_fr) || "";
  bar.innerHTML = `<div class="update-txt"><strong>⬆️ ${fr ? `Nouvelle version ${esc(v.versionName)} du site` : `New site version ${esc(v.versionName)}`}</strong>
      ${notes ? `<span class="muted small">${esc(notes)}</span>` : ""}</div>
    <div class="update-actions">
      <button class="btn btn-primary btn-sm" id="update-go">${fr ? "Recharger" : "Reload"}</button>
      <button class="btn btn-ghost btn-sm" id="update-later">${fr ? "Plus tard" : "Later"}</button>
    </div>`;
  bar.querySelector("#update-go").onclick = e => { e.currentTarget.disabled = true; e.currentTarget.textContent = "…"; hardReload(); };
  bar.querySelector("#update-later").onclick = () => { try { sessionStorage.setItem("ceh-web-update-later", v.versionName); } catch { /* ignore */ } bar.remove(); };
}
async function checkUpdate(manual = false) {
  if (!manual && Date.now() - updateChecked < 120000) return;   // au plus une vérification toutes les 2 min
  if (!nativeTTS || typeof nativeTTS.appVersion !== "function") {
    if (IN_APP) return;
    updateChecked = Date.now();
    if (manual) try { sessionStorage.removeItem("ceh-web-update-later"); } catch { /* ignore */ }
    return checkWebUpdate(manual);
  }
  updateChecked = Date.now();
  if (manual) try { sessionStorage.removeItem("ceh-update-later"); } catch { /* ignore */ }
  try {
    const r = await fetch(new URL("apk/version.json", location.href).href + "?t=" + Date.now(), { cache: "no-store" });
    if (!r.ok) return;
    const v = await r.json();
    if (+v.versionCode > nativeTTS.appVersion()) { updateInfo = v; renderUpdate(); }
    else if (manual) toast(getLang() === "fr" ? `Tu as déjà la dernière version (${APP_VERSION}).` : `You already have the latest version (${APP_VERSION}).`, "ok");
  } catch { if (manual) toast(getLang() === "fr" ? "Vérification impossible : pas de connexion ?" : "Could not check: no connection?", "warn"); }
}
function renderUpdate() {
  let bar = document.getElementById("update-bar");
  const v = updateInfo, skip = (() => { try { return sessionStorage.getItem("ceh-update-later"); } catch { return null; } })();
  if (!v || skip === String(v.versionCode)) { if (bar) bar.remove(); return; }
  const fr = getLang() === "fr";
  if (!bar) { bar = document.createElement("div"); bar.id = "update-bar"; bar.className = "update-bar"; document.body.appendChild(bar); }
  const notes = (fr ? v.notes_fr || v.notes : v.notes || v.notes_fr) || "";
  bar.innerHTML = `<div class="update-txt"><strong>⬆️ ${fr ? `Nouvelle version ${esc(v.versionName)} disponible` : `New version ${esc(v.versionName)} available`}</strong>
      ${notes ? `<span class="muted small">${esc(notes)}</span>` : ""}</div>
    <div class="update-actions">
      <button class="btn btn-primary btn-sm" id="update-go">${fr ? "Installer" : "Install"}</button>
      <button class="btn btn-ghost btn-sm" id="update-later">${fr ? "Plus tard" : "Later"}</button>
    </div>`;
  bar.querySelector("#update-go").onclick = () => {
    nativeTTS.installUpdate(new URL(v.apk || "apk/ceh-training.apk", new URL("apk/", location.href)).href + "?v=" + v.versionCode);
    toast(fr ? "Téléchargement de la nouvelle version… l'installation se lance ensuite." : "Downloading the new version… installation starts next.", "info");
  };
  bar.querySelector("#update-later").onclick = () => { try { sessionStorage.setItem("ceh-update-later", String(v.versionCode)); } catch { /* ignore */ } bar.remove(); };
}
window.__updateFailed = () => toast(getLang() === "fr" ? "Installation impossible : réessaie, ou télécharge l'APK depuis le site." : "Install failed: try again, or download the APK from the site.", "err");
document.addEventListener("visibilitychange", () => { if (!document.hidden) checkUpdate(); });
setTimeout(checkUpdate, 3000);

// ------------------------------------------------------------------ theme & language
function currentTheme() { return document.documentElement.dataset.theme === "light" ? "light" : "dark"; }
function setTheme(th) {
  document.documentElement.dataset.theme = th;
  try { localStorage.setItem("ceh-theme", th); } catch { /* ignore */ }
  const b = document.getElementById("btn-theme");
  if (b) b.setAttribute("aria-pressed", th === "light");
}
function applyStaticTexts() {
  document.getElementById("btn-logout").textContent = t("top.logout");
  document.getElementById("btn-theme").title = t("top.theme");
  document.getElementById("btn-theme").setAttribute("aria-label", t("top.theme"));
  document.getElementById("footer-src").textContent = t("footer.src");
  document.getElementById("footer-keys").textContent = t("footer.keys");
  document.querySelectorAll("[data-lang]").forEach(b => b.setAttribute("aria-pressed", b.dataset.lang === getLang()));
  const badge = document.getElementById("mode-badge");
  if (state.store) badge.textContent = state.store.kind !== "supabase" ? t("top.local") : state.store.offline ? t("off.badge") : "SUPABASE";
  if (state.store && state.store.autonomous) badge.textContent = t("auto.badge");
  badge.classList.toggle("badge-off", !!(state.store && state.store.offline));
  renderExam(); renderMute(); renderSpeedBtn(); renderTvBtn(); renderVersion(); if (updateInfo) renderUpdate(); else if (webUpdate) renderWebUpdate();
}
function rerender() {
  applyStaticTexts();
  if (state.view === "login") return renderLogin(state.authMode);
  if (state.view === "quiz" && state.quiz) return renderQuiz();
  if (state.view === "results" && state.lastResult) return renderResults();
  if (state.view === "history") return renderHistory();
  if (state.view === "home") return renderHome();
}

// ------------------------------------------------------------------ mode TV
/* La même appli sert sur le téléphone et sur Android TV. Sur la télé, elle affiche un code et attend ; sur le téléphone,
   le bouton 📺 relie l'appli à ce code. Le téléphone envoie alors l'état du quiz (question, propositions, correction)
   à la télé, qui l'affiche en grand et fait la lecture audio. La liaison passe par Supabase Realtime (canal « broadcast »),
   sans compte ni connexion sur la télé : seul le téléphone, connecté, envoie le contenu. */
const IS_TV = (() => { try { return !!(nativeTTS && typeof nativeTTS.isTV === "function" && nativeTTS.isTV()); } catch { return false; } })()
  || /[?&]tv=1\b/.test(location.search);
const TV_KEY = "ceh-tv-code";
const TV_LAST = "ceh-tv-last";   // téléphone : dernière télé connectée, reconnectée automatiquement
const tvSaved = () => { try { const c = localStorage.getItem(TV_LAST) || ""; return /^\d{6}$/.test(c) ? c : ""; } catch { return ""; } };
const tvSave = c => { try { if (c) localStorage.setItem(TV_LAST, c); else localStorage.removeItem(TV_LAST); } catch { /* ignore */ } };
let tv = null;   // téléphone : { code, link, ok } ; télé : { code, link }
function tvChannel(code, onMsg) {
  if (window.__tvTransport) return window.__tvTransport(code, onMsg);   // tests
  const sb = state.store && state.store.sb; if (!sb) return null;
  const ch = sb.channel("ceh-tv-" + code, { config: { broadcast: { self: false } } });
  ch.on("broadcast", { event: "m" }, ({ payload }) => onMsg(payload || {}));
  let ready = false; const queue = [];
  const send = p => ch.send({ type: "broadcast", event: "m", payload: p });
  ch.subscribe(st => { if (st === "SUBSCRIBED") { ready = true; queue.splice(0).forEach(send); } });
  return { send: p => (ready ? send(p) : queue.push(p)), close: () => { try { sb.removeChannel(ch); } catch { /* ignore */ } } };
}

// ---- côté téléphone
function renderTvBtn() {
  if (IS_TV || !(window.__tvTransport || (state.store && state.store.sb))) return;
  let b = document.getElementById("btn-tv");
  if (!b) {
    b = document.createElement("button"); b.id = "btn-tv"; b.type = "button"; b.className = "icon-btn tv-btn";
    const right = document.querySelector(".topbar-right"), m = document.getElementById("btn-mute");
    right.insertBefore(b, m ? m.nextSibling : right.firstChild);
    b.addEventListener("click", e => { e.stopPropagation(); toggleTvPop(); });
  }
  const fr = getLang() === "fr";
  b.textContent = "📺";
  b.classList.toggle("on", !!(tv && tv.ok));
  b.title = tv && tv.ok ? (fr ? `Connecté à la télé (code ${tv.code})` : `Connected to the TV (code ${tv.code})`)
    : (fr ? "Afficher les questions sur la télé (Android TV)" : "Show the questions on the TV (Android TV)");
  b.setAttribute("aria-label", b.title);
}
function toggleTvPop(force) {
  let pop = document.getElementById("tv-pop");
  const open = force ?? !(pop && !pop.hidden);
  if (!open) { if (pop) pop.hidden = true; return; }
  const fr = getLang() === "fr";
  if (!pop) {
    pop = document.createElement("div"); pop.id = "tv-pop"; pop.className = "exam-pop panel"; document.body.appendChild(pop);
    pop.addEventListener("click", e => e.stopPropagation());
    document.addEventListener("click", () => toggleTvPop(false));
  }
  if (tv) {
    pop.innerHTML = `<p class="exam-lbl">📺 ${tv.ok ? (fr ? `Télé connectée (code ${tv.code})` : `TV connected (code ${tv.code})`) : (tv.auto ? (fr ? `En attente de la télé ${tv.code} : ouvre l'appli sur la télé, la connexion se fera toute seule.` : `Waiting for TV ${tv.code}: open the app on the TV and it will connect by itself.`)
        : (fr ? `Connexion à la télé ${tv.code}…` : `Connecting to TV ${tv.code}…`))}</p>
      <p class="muted small">${fr ? "Réponds sur le téléphone : la question, la correction et la lecture audio passent sur la télé." : "Answer on the phone: the question, the explanation and the audio play on the TV."}</p>
      <div class="exam-actions"><button class="btn btn-ghost btn-sm" id="tv-off">${fr ? "Déconnecter" : "Disconnect"}</button></div>`;
    pop.querySelector("#tv-off").onclick = () => {
      const c = tv.code.slice(0, 3) + " " + tv.code.slice(3);
      if (!confirm(fr ? `Se déconnecter de la télé ${c} ?\n\nElle ne sera plus reconnectée automatiquement : il faudra retaper le code.`
        : `Disconnect from TV ${c}?\n\nIt will no longer reconnect automatically: you will need to type the code again.`)) return;
      tvSave(""); tvDisconnect(); toggleTvPop(false);
    };
  } else {
    pop.innerHTML = `<label class="exam-lbl" for="tv-input">📺 ${fr ? "Code affiché sur la télé" : "Code shown on the TV"}</label>
      <input id="tv-input" inputmode="numeric" pattern="[0-9]*" maxlength="6" autocomplete="off" placeholder="000000" class="tv-input mono">
      <p class="muted small">${fr ? "Ouvre l'appli CEH Training sur ta télé Android TV : elle affiche ce code." : "Open the CEH Training app on your Android TV: it shows this code."}</p>
      <div class="exam-actions"><button class="btn btn-primary btn-sm" id="tv-ok">${fr ? "Connecter" : "Connect"}</button></div>`;
    const inp = pop.querySelector("#tv-input");
    const ok = () => { const c = inp.value.replace(/\D/g, ""); if (c.length !== 6) { inp.focus(); return; } tvConnect(c); toggleTvPop(false); };
    pop.querySelector("#tv-ok").onclick = ok;
    inp.addEventListener("keydown", e => { if (e.key === "Enter") ok(); });
    setTimeout(() => inp.focus(), 50);
  }
  pop.hidden = false;
}
/** auto = reconnexion à la dernière télé : pas de message d'erreur, on attend que la télé s'ouvre (elle s'annonce). */
function tvConnect(code, auto = false) {
  tvDisconnect(true);
  const fr = getLang() === "fr";
  const link = tvChannel(code, m => {
    if (!tv || tv.link !== link) return;
    if (m.t === "busy") { tvBusy(m.n); return; }
    if (m.t === "done") { if (tvWait && tvWait.n === m.n) { clearTimeout(tvWait.t); tvWait = null; } if (tvDoneCb) tvDoneCb(m); return; }
    if (m.t === "pick" || m.t === "check" || m.t === "listening") { tvRemoteAnswer(m); return; }
    if (m.t === "here") {   // la télé répond (ou vient de s'ouvrir)
      const first = !tv.ok; tv.ok = true; tvSave(code); renderTvBtn();
      if (first) toast(fr ? "📺 Télé connectée : réponds sur le téléphone" : "📺 TV connected: answer on the phone", "ok");
      tvSync();
    }
  });
  if (!link) return toast(fr ? "Mode TV indisponible (Supabase n'est pas configuré)" : "TV mode unavailable (Supabase not configured)", "err");
  tv = { code, link, ok: false, auto };
  link.send({ t: "hi" });
  renderTvBtn();
  setTimeout(() => {
    if (tv && tv.link === link && !tv.ok && !tv.auto) {
      toast(fr ? `Aucune télé n'a répondu au code ${code}. Vérifie le code et que l'appli est ouverte sur la télé.` : `No TV answered code ${code}. Check the code and that the app is open on the TV.`, "warn");
      tvDisconnect(true);
    }
  }, 10000);
}
/** Au démarrage du téléphone (et au retour dans l'appli) : on retrouve la dernière télé sans redemander le code. */
function tvAutoConnect() {
  if (IS_TV) return;
  const c = tvSaved(); if (!c || !(window.__tvTransport || (state.store && state.store.sb))) return;
  if (tv && tv.code === c) { if (!tv.ok) tv.link.send({ t: "hi" }); return; }
  if (!tv) tvConnect(c, true);
}
document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible" && state.store) tvAutoConnect(); });
function tvDisconnect(silent) {
  if (!tv) return;
  try { tv.link.send({ t: "bye" }); } catch { /* ignore */ }
  const l = tv.link; tv = null; setTimeout(() => l.close(), 500); tvHoldScreen(false);
  renderTvBtn();
  if (!silent) toast(getLang() === "fr" ? "📺 Télé déconnectée" : "📺 TV disconnected", "info");
}
/** Envoie à la télé ce qui est affiché sur le téléphone (question en cours, ou attente hors quiz). */
let tvRev = null;   // fiche ouverte sur le téléphone : { sec, r, pane, lang }
/** Fiche (Révision, Résumé Last Mile, Livre) ouverte ou changée sur le téléphone : on l'affiche aussi sur la télé. */
function tvSheet(sec, r, pane, lang) { tvRev = r ? { sec, r, pane, lang } : null; tvSync(); }
/** « Lire tout le domaine » avec la télé connectée : tout le domaine (Last Mile puis chapitres, volet « Tout ») est
 *  envoyé à la télé comme une seule fiche, et c'est elle qui le lit (le téléphone reste muet). */
function tvDomain(sec, dom, rs, lang) { tvRev = { sec, dom, rs, lang }; tvSync(); }
let tvHold = false;
function tvHoldScreen(on) {
  if (on === tvHold || !nativeTTS || typeof nativeTTS.keepScreen !== "function") return;
  tvHold = on; try { nativeTTS.keepScreen(on); } catch { /* ignore */ }
}
function tvSync() {
  if (!tv || !tv.ok) { tvHoldScreen(false); return; }
  tvHoldScreen(state.view === "quiz");   // téléphone en veille = quiz figé et télé muette : on garde l'écran allumé
  const z = state.quiz;
  if (state.view === "home" && tvRev && tvRev.sec === state.section && tvRev.dom) {
    const { sec, dom, rs, lang } = tvRev;
    // « # titre affiché\ttexte annoncé » : en-tête de chaque fiche (Last Mile du domaine, puis chaque chapitre)
    const head = r => revHead(r) + "\t" + revSpeech(r, "all", lang);
    tv.link.send({
      t: "sheet", ui: getLang(), lang, key: sec + ":D" + dom + ":all:" + lang,
      kicker: t("rev.tab"), title: XDOMS.includes(dom) ? t(xpKey(dom) + ".title", {}, lang) : `CH${dom} · ${t("cehDomain." + dom, {}, lang)}`, pane: t(XDOMS.includes(dom) ? "xp.readAll" : "rev.readDomain", {}, lang),
      head: XDOMS.includes(dom) ? "" : joinSpeech([(lang === "fr" ? "Chapitre " : "Chapter ") + dom, t("cehDomain." + dom, {}, lang)]),
      kind: "mixed", lines: rs.filter(r => lang === "fr" || !frOnly(r)).flatMap(r => { const ls = revLines(r, r.x ? "audio" : "all", lang); return ls.length ? ["# " + head(r), ...ls] : []; }),
    });
    return;
  }
  if (state.view === "home" && tvRev && tvRev.sec === state.section) {
    const { sec, r, pane, lang } = tvRev;
    tv.link.send({
      t: "sheet", ui: getLang(), lang, key: sec + ":" + r.id + ":" + pane + ":" + lang,
      kicker: r.x ? t(r.co ? "co.title" : r.bk ? "bk.title" : r.dx ? "xd.title" : "xp.title") : t("rev.tab"),
      title: revHead(r),
      pane: paneTitle(pane, lang), head: revSpeech(r, pane, lang),
      kind: ["sum", "audio", "bsum", "bess", "all"].includes(pane) ? "mixed" : "list", lines: revLines(r, pane, lang),
    });
    return;
  }
  if (state.view !== "quiz" || !z) { tv.link.send({ t: "idle", lang: getLang() }); return; }
  const q = z.questions[z.i], showLang = z.peek ? (getLang() === "fr" ? "en" : "fr") : getLang(), txt = qText(q, showLang);
  const picks = z.picks[z.i], checked = z.checked[z.i];
  tv.link.send({
    t: "q", lang: txt.lang, ui: getLang(), label: z.label(), n: z.i + 1, total: z.questions.length,
    chapter: chTitle(chById(q.chapter_id)), scenario: txt.scenario || "", question: txt.question, options: txt.options,
    multi: !!q.multi, picks, checked, correct: checked ? q.correct : [], explanation: checked ? txt.explanation : "",
    ok: checked && sameSet(picks, q.correct),
  });
  // télé : chaque nouvelle question est lue toute seule (question + propositions), si le son est activé
  const key = z.label() + ":" + z.questions.length + ":" + z.i + ":" + showLang;
  if (!checked && tvAutoQ !== key && autoRead() && !speedActive(z)) { tvAutoQ = key; const i = z.i; setTimeout(() => { if (state.quiz === z && z.i === i && state.view === "quiz" && !z.checked[i]) tvSpeak("question"); }, 400); }
}
let tvAutoQ = null;
/** Réponse donnée sur la télé (télécommande ou voix) : appliquée au quiz du téléphone comme un toucher. */
function tvRemoteAnswer(m) {
  const z = state.quiz; if (state.view !== "quiz" || !z || z.i + 1 !== m.n || z.checked[z.i]) return;
  const q = z.questions[z.i];
  if (m.t === "listening") {   // on parle à la télé : la lecture Speed s'arrête, le chrono continue
    if (z.sp && z.sp.i === z.i && z.sp.phase === "reading") { z.sp.touched = true; if (z.sp.startCount) z.sp.startCount(); }
    return;
  }
  if (m.t === "check") { if (z.picks[z.i].length && z.feedback) check(); return; }
  if (!/^[A-F]$/.test(m.L || "")) return;
  if (!q.multi && z.picks[z.i][0] === m.L) { if (z.feedback && !speedActive(z)) check(); return; }   // déjà choisie : on valide
  toggle(m.L);
  if (!q.multi && z.feedback && !speedActive(z) && !z.checked[z.i]) check();   // (en Speed, toggle valide déjà)
}
/** Lecture sur la télé à la place du téléphone (« question », « all » ou « answer »). */
function tvSpeak(mode) { if (tv && tv.ok) tv.link.send({ t: "speak", mode, n: state.quiz ? state.quiz.i + 1 : 0 }); }

// ---- côté télé
let tvLast = null;
function tvCode() {
  let c = ""; try { c = localStorage.getItem(TV_KEY) || ""; } catch { /* ignore */ }
  if (!/^\d{6}$/.test(c)) {
    const a = new Uint32Array(1); crypto.getRandomValues(a); c = String(a[0] % 1000000).padStart(6, "0");
    try { localStorage.setItem(TV_KEY, c); } catch { /* ignore */ }
  }
  return c;
}
function renderTv() {
  document.body.classList.add("tv-mode");
  state.view = "tv"; renderNav();
  const code = tvCode();
  if (!tv) {
    const link = tvChannel(code, m => {
      if (m.t === "hi") { link.send({ t: "here" }); return; }
      if (m.t === "clock") { tvShowClock(m.txt, m.danger); return; }
      if (m.t === "hush") { tvReadTok++; stopSpeak(); return; }
      if (m.t === "bye" || m.t === "idle") tvShowClock("");
      if (m.t === "bye") { tvLast = null; stopSpeak(); tvRender(); return; }
      if (m.t === "idle") { tvLast = { t: "idle", ui: m.lang }; stopSpeak(); tvRender(); return; }
      // Même contenu renvoyé par le téléphone (il se réaffiche souvent) : on ne touche pas à l'écran, sinon la lecture
      // en cours perd le surlignage (les phrases surlignées appartiennent à l'ancien affichage).
      if ((m.t === "q" || m.t === "sheet") && tvLast && JSON.stringify(m) === JSON.stringify(tvLast)) return;
      if (m.t === "q") {
        const same = tvLast && tvLast.t === "q" && tvLast.n === m.n && tvLast.question === m.question && tvLast.checked === m.checked;
        if (!same) stopSpeak();
        tvLast = m; tvRender(); return;
      }
      if (m.t === "sheet") {
        if (!(tvLast && tvLast.t === "sheet" && tvLast.key === m.key)) stopSpeak();
        tvLast = m; tvRender(); return;
      }
      // une demande de lecture qui vise une autre question que celle affichée (message en retard) est ignorée
      if (m.t === "speak" && tvLast && tvLast.t === "q" && m.n && m.mode !== "sheet" && m.n !== tvLast.n) return;
      if (m.t === "speak" && tvLast && (tvLast.t === "q" || tvLast.t === "sheet")) tvRead(m.mode);
    });
    if (!link) return errorPanel(t("err.title"), "Supabase", "");
    tv = { code, link };
    link.send({ t: "here" });   // si un téléphone attend déjà sur ce code
  }
  tvRender();
}
function tvRender() {
  const code = tv ? tv.code : tvCode(), m = tvLast;
  const fr = (m && (m.ui || m.lang) ? (m.ui || m.lang) : getLang()) === "fr";
  if (m && m.t === "sheet") {
    let body = "";
    if (m.kind === "list") body = `<ul class="rev-list">${m.lines.map(x => `<li>${esc(x)}</li>`).join("")}</ul>`;
    else {
      let list = [];
      const flush = () => { if (list.length) { body += `<ul class="rev-list">${list.map(x => `<li>${esc(x)}</li>`).join("")}</ul>`; list = []; } };
      for (const l of m.lines) {
        if (l.startsWith("- ")) { list.push(l.slice(2)); continue; }
        flush();
        if (l.startsWith("# ")) { const [show, say] = l.slice(2).split("\t"); body += `<h3 class="tv-sheet-sec" data-say="${esc(say || show)}">${esc(show)}</h3>`; continue; }
        body += l.startsWith("## ") ? `<h4>${esc(l.slice(3))}</h4>` : l.startsWith("### ") ? `<h5>${esc(l.slice(4))}</h5>` : `<p>${esc(l)}</p>`;
      }
      flush();
    }
    app.innerHTML = `<section class="quiz tv-quiz tv-sheet">
      <p class="mono kicker">${esc(m.kicker)} · ${esc(m.pane)}</p>
      <h1 class="tv-sheet-title">${esc(m.title)}</h1>
      <article class="panel rev-pane" lang="${m.lang}">${body}</article></section>`;
    window.scrollTo({ top: 0 });
    return;
  }
  if (!m || m.t !== "q") {
    app.innerHTML = `<section class="tv-wait">
      <p class="mono kicker">&gt; ceh-tv --listen</p>
      <h1>📺 ${m ? (fr ? "Téléphone connecté" : "Phone connected") : (fr ? "Mode télé" : "TV mode")}</h1>
      <p class="tv-code mono">${code.slice(0, 3)} ${code.slice(3)}</p>
      <p class="tv-help">${m ? (fr ? "Lance un quiz sur le téléphone : les questions s'afficheront ici." : "Start a quiz on the phone: the questions will show here.")
        : (fr ? "Sur le téléphone, touche 📺 en haut de l'appli et tape ce code." : "On the phone, tap 📺 at the top of the app and type this code.")}</p>
    </section>`;
    return;
  }
  const opts = m.options.map((o, idx) => {
    const L = letter(idx), sel = m.picks.includes(L);
    let cls = sel ? "selected" : "";
    if (m.checked) { if (m.correct.includes(L)) cls += " correct"; else if (sel) cls += " wrong"; }
    return `<li><div class="opt ${cls}" ${m.checked ? "" : `tabindex="0" data-letter="${L}"`}><span class="opt-key mono">${L}</span><span class="opt-txt" data-tts="opt">${esc(o)}</span>
      <span class="opt-mark mono">${m.checked ? (m.correct.includes(L) ? "✓" : sel ? "✗" : "") : ""}</span></div></li>`;
  }).join("");
  app.innerHTML = `<section class="quiz tv-quiz">
    <div class="quiz-head"><div><p class="mono kicker">${esc(m.label)}</p>
      <p class="mono q-count">Q ${pad(m.n)}<span class="muted">/${pad(m.total)}</span></p></div></div>
    <div class="progress"><span style="width:${pct(m.n - 1 + (m.checked ? 1 : 0), m.total)}%"></span></div>
    <article class="panel question-panel" lang="${m.lang}">
      <p class="q-chapter mono muted">${esc(m.chapter)}</p>
      ${m.scenario ? `<div class="scenario"><p data-tts="scenario">${esc(m.scenario)}</p></div>` : ""}
      <h2 class="q-text" data-tts="q">${esc(m.question)}</h2>
      ${m.multi ? `<p class="hint mono">${esc(t("quiz.multi", {}, m.lang))}</p>` : ""}
      <ol class="opts">${opts}</ol>
      ${m.checked ? "" : `<p class="tv-answer-help muted">${tvCanListen() ? `<button class="btn btn-ghost btn-sm" id="tv-mic" tabindex="0">🎤 ${(m.ui || m.lang) === "fr" ? "Répondre à la voix" : "Answer by voice"}</button>` : ""}
        ${(m.ui || m.lang) === "fr"
        ? `Choisis avec les flèches + OK${tvCanListen() ? `, ou va sur 🎤, appuie sur OK et dis « A », « B »… ${m.multi ? "puis « valider »" : ""}` : ""}`
        : `Pick with the arrows + OK${tvCanListen() ? `, or go to 🎤, press OK and say "A", "B"… ${m.multi ? "then \"check\"" : ""}` : ""}`}
        ${m.multi ? `<button class="btn btn-primary btn-sm" id="tv-check" tabindex="0">${(m.ui || m.lang) === "fr" ? "Valider" : "Check"}</button>` : ""}</p>`}
      ${m.checked ? `<div class="explain ${m.ok ? "ok" : "ko"}">
        <p class="mono verdict">${esc(m.ok ? t("quiz.granted", {}, m.ui) : t("quiz.denied", { a: m.correct.join(", ") }, m.ui))}</p>
        <p data-tts="exp">${esc(m.explanation)}</p></div>` : ""}
    </article>
  </section>`;
  if (m.checked) setTimeout(() => { const e = app.querySelector(".explain"); if (e) e.scrollIntoView({ behavior: "smooth", block: "center" }); }, 50);
  else {
    window.scrollTo({ top: 0 });
    // télécommande : le focus reste sur la proposition choisie (ou la première), sans faire défiler l'écran
    if (tvFocusN !== m.n) { tvFocusN = m.n; tvFocusL = ""; }
    const f = (tvFocusL && app.querySelector(`.tv-quiz .opt[data-letter="${tvFocusL}"]`)) || app.querySelector(".tv-quiz .opt[data-letter]");
    if (f) f.focus({ preventScroll: true });
    const c = document.getElementById("tv-check"); if (c) c.onclick = () => tvAnswer({ t: "check" });
    const mic = document.getElementById("tv-mic"); if (mic) mic.onclick = () => window.__tvVoiceKey();
  }
}
/* ---- Télé : répondre depuis la télé (télécommande ou voix), la réponse part au téléphone qui la valide. */
let tvFocusL = "", tvFocusN = 0;
const tvCanListen = () => !!(nativeTTS && typeof nativeTTS.listen === "function");
function tvAnswer(msg) {
  const m = tvLast; if (!tv || !m || m.t !== "q" || m.checked) return;
  tv.link.send({ ...msg, n: m.n });
}
if (IS_TV) document.addEventListener("keydown", e => {
  const m = tvLast; if (!m || m.t !== "q" || m.checked || e.repeat) return;   // touche maintenue : pas de choix répétés
  const opts = [...app.querySelectorAll(".tv-quiz .opt[data-letter]")]; if (!opts.length) return;
  const cur = opts.indexOf(document.activeElement);
  if (e.key === "ArrowDown" || e.key === "ArrowUp") {
    const extra = ["tv-check", "tv-mic"].map(id => document.getElementById(id)).filter(Boolean);
    const list = [...opts, ...extra], at = list.indexOf(document.activeElement);
    const nx = list[Math.max(0, Math.min(list.length - 1, at < 0 ? 0 : at + (e.key === "ArrowDown" ? 1 : -1)))];
    nx.focus({ preventScroll: false }); if (nx.dataset.letter) tvFocusL = nx.dataset.letter;
    e.preventDefault(); return;
  }
  // touche OK de la télécommande : selon les télés, « Enter », « Select » ou le code 23 (DPAD_CENTER) sans nom de touche
  const ok = ["Enter", " ", "Select", "NumpadEnter"].includes(e.key) || [13, 23, 66].includes(e.keyCode);
  if (ok && !["tv-check", "tv-mic"].includes(document.activeElement && document.activeElement.id)) {
    // focus perdu (écran redessiné pendant la lecture) : on prend la dernière proposition choisie, sinon la première
    const o = cur >= 0 ? opts[cur] : (tvFocusL && opts.find(x => x.dataset.letter === tvFocusL)) || opts[0];
    e.preventDefault(); tvOkAt = Date.now(); tvFocusL = o.dataset.letter; o.focus({ preventScroll: true }); tvPick(tvFocusL); return;
  }
  if (/^[1-6]$/.test(e.key) && opts[+e.key - 1]) { e.preventDefault(); tvPick(opts[+e.key - 1].dataset.letter); }
});
/** Choix envoyé au téléphone ; un même choix reçu deux fois de suite (touche + clic) n'est envoyé qu'une fois. */
let tvPickLast = { L: "", at: 0 }, tvOkAt = 0;
function tvPick(L) {
  const now = Date.now(); if (tvPickLast.L === L && now - tvPickLast.at < 600) return;
  tvPickLast = { L, at: now }; tvAnswer({ t: "pick", L });
}
// clic sur une proposition (certaines télécommandes envoient un clic au lieu de la touche OK)
if (IS_TV) document.addEventListener("click", e => {
  const o = e.target.closest && e.target.closest(".tv-quiz .opt[data-letter]"); if (!o) return;
  // la touche OK a déjà choisi : le clic que la télé fabrique au relâchement (parfois bien après) ne doit pas décocher
  if (Date.now() - tvOkAt < 2000) return;
  tvFocusL = o.dataset.letter; tvPick(tvFocusL);
});
/** Lettres et « valider » reconnus dans ce qui a été dit (« réponse C », « B », « la deuxième », « A et C »…). */
function tvParseVoice(list, nOpt) {
  const W = { a: 0, ah: 0, b: 1, be: 1, bee: 1, c: 2, ce: 2, see: 2, sea: 2, d: 3, de: 3, dee: 3, e: 4, f: 5,
    un: 0, une: 0, one: 0, premier: 0, premiere: 0, first: 0, deux: 1, two: 1, deuxieme: 1, second: 1,
    trois: 2, three: 2, troisieme: 2, third: 2, quatre: 3, four: 3, quatrieme: 3, fourth: 3, 1: 0, 2: 1, 3: 2, 4: 3 };
  for (const said of list || []) {
    const words = said.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
    const check = words.some(w => /^(valider|valide|verifier|verifie|confirmer|check|confirm|submit|ok)$/.test(w));
    const letters = [];
    words.forEach((w, i) => {
      if (!(w in W) || W[w] >= nOpt) return;
      if (w === "de" && i < words.length - 1) return;   // « de » au milieu d'une phrase n'est pas la lettre D
      if (w === "un" || w === "une") { if (i < words.length - 1) return; }
      const L = letter(W[w]); if (!letters.includes(L)) letters.push(L);
    });
    if (letters.length || check) return { letters, check, said };
  }
  return null;
}
let tvVoiceTip = null;
function tvVoiceInfo(txt, ms = 0) {
  if (!tvVoiceTip) { tvVoiceTip = document.createElement("div"); tvVoiceTip.className = "tv-voice-tip"; document.body.appendChild(tvVoiceTip); }
  tvVoiceTip.textContent = txt; tvVoiceTip.hidden = !txt;
  clearTimeout(tvVoiceTip._t); if (ms) tvVoiceTip._t = setTimeout(() => { tvVoiceTip.hidden = true; }, ms);
}
window.__tvVoiceKey = () => {
  const m = tvLast, fr = ((m && (m.ui || m.lang)) || getLang()) === "fr";
  if (!m || m.t !== "q" || m.checked) { tvVoiceInfo(fr ? "🎤 Pas de question en attente de réponse" : "🎤 No question waiting for an answer", 2500); return; }
  if (!nativeTTS || typeof nativeTTS.listen !== "function") return;
  if (tv) tv.link.send({ t: "listening", n: m.n });   // le téléphone met le chrono Speed en pause d'écoute
  if (player) stopSpeak();
  nativeTTS.listen(m.lang || m.ui || getLang());
};
window.__tvVoice = (list, stateMsg) => {
  const m = tvLast, fr = ((m && (m.ui || m.lang)) || getLang()) === "fr";
  if (stateMsg === "listening") { tvVoiceInfo(fr ? "🎤 Je t'écoute… dis « A », « B », « C » ou « D »" : "🎤 Listening… say \"A\", \"B\", \"C\" or \"D\""); return; }
  if (stateMsg === "perm") { tvVoiceInfo(fr ? "🎤 Autorise le micro, puis appuie à nouveau sur le bouton" : "🎤 Allow the microphone, then press the button again", 5000); return; }
  if (stateMsg) { tvVoiceInfo(fr ? "🎤 Je n'ai pas compris, réessaie" : "🎤 I didn't catch that, try again", 3000); return; }
  if (!m || m.t !== "q" || m.checked) { tvVoiceInfo("", 0); return; }
  const r = tvParseVoice(list, m.options.length);
  if (!r) { tvVoiceInfo((fr ? "🎤 Pas compris : « " : "🎤 Didn't get: \"") + ((list && list[0]) || "") + (fr ? " »" : "\""), 3500); return; }
  tvVoiceInfo("🎤 " + (r.letters.join(", ") || "") + (r.check ? (fr ? " · valider" : " · check") : ""), 2500);
  if (m.multi) { r.letters.forEach(L => { if (!m.picks.includes(L)) tvAnswer({ t: "pick", L }); }); if (r.check) setTimeout(() => tvAnswer({ t: "check" }), 400); }
  else if (r.letters.length) tvAnswer({ t: "pick", L: r.letters[r.letters.length - 1] });
};
function tvRead(mode) {
  const m = tvLast; if (!m || !canSpeak) return;
  let btn = document.getElementById("tv-speak-dummy");
  if (!btn) { btn = document.createElement("button"); btn.id = "tv-speak-dummy"; btn.hidden = true; document.body.appendChild(btn); }
  if (player) stopSpeak();
  if (m.t === "sheet") {
    const pane = app.querySelector(".tv-sheet .rev-pane"); if (!pane) return;
    speakUnits("tv:" + m.key, speechUnits([...(m.head ? [m.head] : []), ...[...pane.querySelectorAll("h3, h4, h5, p, li")].map(el => el.dataset.say ? { el, say: el.dataset.say } : { el })], m.lang), m.lang, btn);
    return;
  }
  if (m.t !== "q") return;
  const box = app.querySelector(".question-panel"); if (!box) return;
  const tok = ++tvReadTok, n = m.n, done = () => { if (tv && tok === tvReadTok) tv.link.send({ t: "done", mode, n }); };
  if (mode === "speedq") {   // mode Speed : question + propositions deux fois, puis on prévient le téléphone
    readTwice("tv:" + n + ":speedq", () => tok !== tvReadTok || !tvLast || tvLast.n !== n || tvLast.checked ? "abort" : true, done);
    return;
  }
  speakUnits("tv:" + n + ":" + mode, speechUnits(quizParts({ correct: m.correct }, box, m.lang, mode), m.lang), m.lang, btn, done);
}
let tvReadTok = 0;
// télé : tant qu'elle lit une question, elle le signale au téléphone toutes les 2 s (il attend la fin avant de continuer)
if (IS_TV) setInterval(() => { if (tv && player && tvLast && tvLast.t === "q") tv.link.send({ t: "busy", n: tvLast.n }); }, 2000);

// ------------------------------------------------------------------ Android Auto
/* L'appli prépare le contenu à écouter en voiture (fiches et quiz audio) dans la langue de l'appli ;
   le lecteur Android Auto (AutoService.java) le lit phrase par phrase : lecture / pause, suivant / précédent. */
const AUTO_PAUSE = "##PAUSE##";
function exportAuto() {
  if (!nativeTTS || typeof nativeTTS.saveAuto !== "function" || !state.questions) return;
  try {
    // les deux langues sont préparées : la voiture peut passer du français à l'anglais (bouton 🌐) sans le téléphone
    const langs = {};
    for (const lang of ["fr", "en"]) langs[lang] = { groups: autoGroups(lang) };
    // texte adapté à l'écoute aussi en voiture (les marqueurs « ##PAUSE## » ne sont pas touchés)
    for (const [lg, L] of Object.entries(langs)) for (const g of L.groups) for (const it of g.items) if (it.parts) it.parts = it.parts.map(x => /^##/.test(x) ? x : spellAcr(noEmoji(x), lg));
    nativeTTS.saveAuto(JSON.stringify({ v: 3, lang: getLang(), rate: ttsRate, pauseMs: 6000,
      voice: { fr: voicePref("fr"), en: voicePref("en") }, langs }));
  } catch (e) { console.error("exportAuto", e); }
}
/** Contenu à écouter en voiture dans une langue : fiches et quiz audio, en groupes. */
function autoGroups(lang) {
  {
    const fr = lang === "fr";
    // « § » = début de section : le lecteur de la voiture permet d'y sauter (section suivante / précédente, liste des sections).
    const clean = l => l.startsWith("## ") ? "§ " + l.slice(3) + "." : l.startsWith("### ") ? l.slice(4) + "." : l.startsWith("- ") ? l.slice(2) : l;
    const lines = (r, panes, L = lang) => panes.flatMap(p => ["§ " + t("rev.pane." + p, {}, L) + ".", ...revLines(r, p, L).map(clean)]);
    const groups = [];
    const chTitle = id => { const c = chById(id); return c ? (fr && c.title_fr ? c.title_fr : c.title) : ""; };
    // Révision + Livre CEH fusionnés (comme sur le site, 11.3) : un seul élément par chapitre, qui lit la fiche
    // (version audio si elle existe, sinon Résumé / Préparer l'examen / À mémoriser) puis le texte du livre
    // (Summary et Exam Essentials, en français s'il est traduit).
    const bookLang = id => { const n = (state.notes && state.notes.get(id)) || {}; return lang === "fr" && !(n.summary_fr && n.summary_fr.length) ? "en" : lang; };
    const bookLines = id => hasBook(id) && bookLang(id) === lang
      ? BOOK_PANES.flatMap(p => { const ls = revLines({ id }, p, lang); return ls.length ? ["§ " + noEmoji(paneTitle(p, lang)) + ".", ...ls.map(clean)] : []; }) : [];
    // Révision CEH par domaine (3.28) : une seule liste, domaine par domaine, chaque chapitre (fiche ou version audio,
    // puis livre). La voiture enchaîne les éléments : tout un domaine se lit à la file, puis le suivant.
    const chItem = r => { const au = r.audio && r.audio[lang], bk = bookLines(r.id);
      return { key: "revbook-" + r.id + "-" + lang + (au ? "-audio" : "") + (bk.length ? "-book" : ""), title: chLabel(r.id).replace("CEH ", "") + " · " + chTitle(r.id),
        subtitle: "CH" + ((chById(r.id) || {}).domain || "") + " · " + (fr ? "fiche" : "sheet") + (bk.length ? (fr ? " + livre" : " + book") : ""), lang,
        // le nom complet du chapitre est annoncé au début de la lecture
        parts: [(fr ? "Chapitre " : "Chapter ") + (r.id - 600) + ", " + chTitle(r.id) + ".", ...(au ? lines(r, ["audio"]) : lines(r, REV_PANES)), ...bk] }; };
    // Résumé du livre (1.6), révision dernier jour (1.2) puis révision express : en premier dans la voiture
    groups.push({ title: t("bk.title", {}, lang), subtitle: fr ? "14 chapitres du livre, l'essentiel pour l'examen" : "14 book chapters, what matters for the exam",
      items: BK.filter(r => r.audio[lang] && r.audio[lang].length).map(r => ({ key: "bk-" + r.id + "-" + lang, title: xpTitle(r, lang),
        subtitle: t("bk.title", {}, lang), lang, parts: [joinSpeech([xpNum(r, lang), xpTitle(r, lang)]), ...revLines(r, "audio", lang).map(clean)] })) });
    if (fr && CO.length) groups.push({ title: t("co.title", {}, lang), subtitle: "Modules du cours officiel, reformulés en français",
      items: CO.filter(r => r.audio.fr && r.audio.fr.length).map(r => ({ key: "co-" + r.id + "-fr", title: xpTitle(r, "fr"),
        subtitle: t("co.title", {}, "fr"), lang: "fr", parts: [xpTitle(r, "fr") + ".", ...revLines(r, "audio", "fr").map(clean)] })) });
    groups.push({ title: t("xd.title", {}, lang), subtitle: fr ? "Introduction, 14 chapitres approfondis, dernier quart d'heure" : "Introduction, 14 chapters in depth, last quarter of an hour",
      items: DX.filter(r => r.audio[lang] && r.audio[lang].length).map(r => ({ key: "xd-" + r.id + "-" + lang, title: xpTitle(r, lang),
        subtitle: t("xd.title", {}, lang), lang, parts: [joinSpeech([xpNum(r, lang), xpTitle(r, lang)]), ...revLines(r, "audio", lang).map(clean)] })) });
    groups.push({ title: t("xp.title", {}, lang), subtitle: fr ? "Introduction, 14 chapitres, dernier quart d'heure" : "Introduction, 14 chapters, last quarter of an hour",
      items: XP.filter(r => r.audio[lang] && r.audio[lang].length).map(r => ({ key: "xp-" + r.id + "-" + lang, title: xpTitle(r, lang),
        subtitle: t("xp.title", {}, lang), lang, parts: [joinSpeech([xpNum(r, lang), xpTitle(r, lang)]), ...revLines(r, "audio", lang).map(clean)] })) });
    // résumé du livre Destination CEH (français), lu en tête de chaque domaine
    const destItem = r => ({ key: "dest-" + r.id + "-fr", title: "Destination CEH · D" + r.id, subtitle: t("cehDomain." + r.id, {}, "fr"), lang: "fr",
      parts: [DEST_SAY.fr + "Domaine " + r.id + ", " + t("cehDomain." + r.id, {}, "fr") + ".", ...revLines(r, "sum", "fr").map(clean)] });
    groups.push({ title: t("rev.tabAll", {}, lang), subtitle: fr ? "14 chapitres" : "14 chapters",
      items: CEH_DOMS.flatMap(d => [...(fr ? DESTINATION.filter(r => r.id === d).map(destItem) : []), ...REVISION.filter(r => (chById(r.id) || {}).domain === d).map(chItem)]) });
    // Chapitres du livre dont le texte n'existe pas dans la langue de l'appli (ex. pas encore traduit) : liste à part, en anglais.
    if (state.notes && state.notes.size) {
      const ids = [...state.notes.keys()].sort((a, b) => a - b).filter(id => bookLang(id) !== lang || !REVISION.some(r => r.id === id));
      if (ids.length) groups.push({ title: fr ? "Livre CEH" : "CEH Book", subtitle: ids.length + (fr ? " chapitres" : " chapters"),
        items: ids.map(id => { const L = bookLang(id);
          return { key: "book-" + id + "-" + L, title: (L === "fr" ? "Chapitre " : "Chapter ") + (id - 600) + " · " + chTitle(id), subtitle: fr ? "Livre CEH" : "CEH Book",
            lang: L, parts: lines({ id }, BOOK_PANES, L) }; }) });
    }
    // Quiz audio : question et propositions, un temps de réflexion, puis la bonne réponse et l'explication.
    const quizItem = (q, k) => {
      const x = qText(q, lang), Lq = x.lang, f = Lq === "fr";
      const opts = (x.options || []).map((o, i) => String.fromCharCode(65 + i) + (f ? " : " : ": ") + o);
      const ok = q.correct.map(L => L + (f ? " : " : ": ") + ((x.options || [])[L.charCodeAt(0) - 65] || ""));
      const head = f ? (q.correct.length > 1 ? "Bonnes réponses" : "Bonne réponse") : (q.correct.length > 1 ? "Correct answers" : "Correct answer");
      return { key: "q-" + q.id + "-" + Lq, title: "Question " + (k + 1) + " · " + qRef(q), subtitle: chTitle(q.chapter_id) || "", lang: Lq,
        parts: [x.scenario || "", x.question || "", ...opts, AUTO_PAUSE, head + ".", ...ok, x.explanation || ""],
        // réponse possible à l'écran de la voiture (boutons A-D) pendant la lecture et le temps de réflexion
        ...(q.correct.length === 1 && (x.options || []).length <= 4 ? { quiz: { a: q.correct[0], n: (x.options || []).length } } : {}) };
    };
    const pool = qs => (fr ? [...qs.filter(hasFr), ...qs.filter(q => !hasFr(q))] : qs);
    const pick = (qs, n) => { const a = [...qs]; for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a.slice(0, n); };
    const own = s => state.questions.filter(q => secOf(q.chapter_id) === s);
    // Quiz en mode apprentissage, un par domaine (jamais de quiz mélangé) : un dossier par section de l'appli
    // (champ « folder »), qui contient un quiz par domaine ; puis « Mes erreurs », aussi rangé par domaine.
    const domOf = q => { const c = chById(q.chapter_id); return c ? c.domain : null; };
    const PER_DOMAIN = 50;
    const byDomain = (qs, folder, n) => CEH_DOMS.forEach(d => {
      let dq = qs.filter(q => domOf(q) === d);
      if (!dq.length) return;
      // en français : d'abord les questions traduites, complétées si besoin par des questions en anglais
      const tr = fr ? pick(dq.filter(hasFr), n) : pick(dq, n);
      const items = [...tr, ...(fr ? pick(dq.filter(q => !hasFr(q)), n - tr.length) : [])].map(quizItem);
      groups.push({ folder, title: "CH" + d + " · " + t("cehDomain." + d, {}, lang),
        subtitle: items.length + (fr ? " questions, réponse à l'écran" : " questions, answer on screen"), items });
    });
    for (const [sec, nf, ne] of [["ceh-guide", "QCM par chapitre", "Chapter quizzes"], ["ceh-practice", "CEH Practice", "CEH Practice"], ["ceh-isc2", "Examen blanc CEH", "CEH Mock Exam"]]) byDomain(own(sec), (fr ? "Quiz · " + nf : "Quiz · " + ne), PER_DOMAIN);
    const wrong = mistakes();
    if (wrong.length) byDomain(wrong, fr ? "Quiz · Mes erreurs" : "Quiz · My mistakes", 60);
    return groups;
  }
}

// ------------------------------------------------------------------ boot
async function boot() {
  setTheme(currentTheme());
  document.getElementById("btn-theme").addEventListener("click", () => setTheme(currentTheme() === "light" ? "dark" : "light"));
  document.querySelectorAll("[data-lang]").forEach(b => b.addEventListener("click", () => { setLang(b.dataset.lang); rerender(); exportAuto(); }));
  applyStaticTexts();

  const configured = !!(CFG.SUPABASE_URL && CFG.SUPABASE_ANON_KEY);
  if (configured && !window.supabase) return errorPanel(t("err.title"), t("err.cdn"), t("err.cdnHint"));
  if (!configured && location.hostname.endsWith("github.io")) return errorPanel(t("err.cfgTitle"), t("err.cfg"), t("err.cfgHint"));

  state.store = configured ? new SupabaseStore(CFG.SUPABASE_URL, CFG.SUPABASE_ANON_KEY) : new LocalStore(CFG.LOCAL_DATA);
  const badge = document.getElementById("mode-badge");
  badge.classList.add(configured ? "badge-ok" : "badge-warn");
  applyStaticTexts();
  if (IS_TV) return renderTv();   // télé : pas de connexion, on attend le téléphone

  document.getElementById("btn-logout").addEventListener("click", async () => {
    stopTimer(); await state.store.signOut(); unregisterSW(); state.session = null; state.chapters = []; renderLogin();
  });
  window.addEventListener("hashchange", route);
  window.addEventListener("online", () => setTimeout(backOnline, 1500));
  // Dans l'application Android, le code du site est embarqué dans l'APK : pas besoin de service worker.
  if (IN_APP) unregisterSW();
  else if (configured && offlineEnabled()) registerSW();
  window.addEventListener("pagehide", flushSave);
  window.__flushSave = flushSave;  // appelé par l'application Android quand elle passe en arrière-plan
  document.addEventListener("visibilitychange", () => { if (document.visibilityState === "hidden") flushSave(); });
  document.addEventListener("keydown", onKey);

  if (configured && /type=recovery/.test(location.hash)) {
    state.store.onAuth(s => { if (s) { state.session = s; renderNewPassword(); } });
    return;
  }
  state.session = await state.store.session();
  state.store.onAuth(s => {
    if (s && state.store.offline) backOnline();   // jeton renouvelé : la connexion est revenue
    const was = !!state.session; state.session = s;
    if (s && !was) start();
  });
  if (!state.session) return renderLogin();
  start();
}

async function start() {
  document.getElementById("user-label").textContent = state.session?.user?.email || "";
  document.getElementById("btn-logout").hidden = state.store.kind === "local";
  state.view = "boot"; renderNav();
  app.innerHTML = `<div class="boot"><p class="mono">&gt; ${esc(t("boot.load"))}<span class="cursor">_</span></p></div>`;
  try {
    const { chapters, questions, notes } = await state.store.loadContent();
    state.notes = new Map((notes || []).map(n => [n.chapter_id, n]));
    state.chapters = chapters.filter(c => isOwnChapter(c.id));
    state.questions = questions.filter(q => isOwnChapter(q.chapter_id));
    state.byId = new Map(questions.map(q => [q.id, q]));
    if (!questions.length) throw new Error(t("err.noQuestions"));
    if (state.store.syncOutbox && !state.store.offline) {   // envoie ce qui a été fait hors ligne la dernière fois
      const n = await state.store.syncOutbox().catch(() => 0);
      if (n) toast(t("off.synced", { n }), "ok");
    }
    await refreshProgress();
    applyStaticTexts();
    exportAuto();
    tvAutoConnect();
    syncExamDate(true); rdSync(true);
    // Application Android : tout est téléchargé automatiquement pour pouvoir réviser hors ligne.
    if (IN_APP && state.store.kind === "supabase" && !state.store.offline && !offlineEnabled()) {
      state.store.downloadOffline({ chapters, questions, notes: notes || [] })
        .then(() => { toast(t("off.done", { n: questions.length }), "ok"); if (state.view === "home") renderHome(); })
        .catch(e => { console.error(e); toast(t("off.fail") + (e.message || e), "err"); });
    }
    route();
  } catch (e) {
    console.error(e);
    errorPanel(t("err.title"), e.message || String(e), t("err.seeReadme"));
  }
}

/** La connexion est revenue : envoie ce qui a été fait hors ligne, puis recharge la progression. */
let goingOnline = false;
async function backOnline() {
  if (goingOnline || !state.store || !state.store.offline) return;
  goingOnline = true;
  try {
    const pending = (await state.store.offlineInfo()).pending;
    if (await state.store.goOnline()) {
      syncExamDate(true);   // date d'examen changée hors ligne : envoyée au compte
      rdSync(true);
      await refreshProgress();
      applyStaticTexts();
      if (state.view === "home" || state.view === "history") rerender();
      toast(pending ? t("off.synced", { n: pending }) : t("off.online"), "ok");
    }
  } catch (e) { console.error(e); }
  finally { goingOnline = false; }
}

async function downloadOffline(btn) {
  btn.disabled = true; btn.textContent = t("off.downloading");
  try {
    await state.store.downloadOffline({ chapters: state.chapters, questions: state.questions, notes: [...state.notes.values()] });
    const sw = IN_APP || await registerSW();
    toast(sw ? t("off.done", { n: state.questions.length }) : t("off.doneNoSW"), "ok");
  } catch (e) { console.error(e); toast(t("off.fail") + (e.message || e), "err"); }
  renderHome();
}

/** Interrupteur du mode autonome : ON = l'appli n'utilise plus Internet ni l'authentification. */
async function toggleAutonomous(btn) {
  if (autonomous()) {
    const pending = (await state.store.offlineInfo()).pending;
    if (!confirm(t("auto.offConfirm", { n: pending }))) return;
    setAutonomous(false);
    location.reload();   // redémarre en mode normal : connexion, puis envoi de ce qui a été fait hors ligne
    return;
  }
  if (!confirm(t("auto.onConfirm"))) return;
  btn.disabled = true;
  try {
    if (!state.store.offline) {   // copie fraîche avant de partir
      await state.store.downloadOffline({ chapters: state.chapters, questions: state.questions, notes: [...state.notes.values()] });
    } else if (!offlineEnabled()) throw new Error(t("auto.needDownload"));
    setAutonomous(true);
    location.reload();
  } catch (e) { console.error(e); toast(t("off.fail") + (e.message || e), "err"); btn.disabled = false; }
}

async function offlinePanel() {
  if (state.store.kind !== "supabase") return "";
  const on = offlineEnabled(), info = on ? await state.store.offlineInfo() : null;
  const status = !on ? t("off.desc")
    : t("off.status", { n: info.n, d: info.at ? fmtDate(info.at) : "?" }) + (info.pending ? " " + t("off.pending", { n: info.pending }) : "");
  const auto = autonomous(), busy = state.store.offline ? "disabled" : "";
  // Barre compacte, en haut de tous les onglets (accueil, révision, livre).
  return `<div class="offline-bar" title="${esc(status)}">
    <span class="off-status">📥 ${esc(on ? t("off.short", { n: info.n, d: info.at ? fmtDate(info.at) : "?" }) + (info.pending ? " · " + t("off.pending", { n: info.pending }) : "") : t("off.title"))}</span>
    <button class="switch switch-sm${auto ? " on" : ""}" id="btn-auto" role="switch" aria-checked="${auto}" title="${esc(auto ? t("auto.onDesc") : t("auto.offDesc"))}"><span class="knob"></span><span class="mono">✈️ ${esc(t("auto.short"))} ${auto ? "ON" : "OFF"}</span></button>
    ${on ? `<button class="btn btn-ghost btn-xs" id="btn-off-dl" ${busy}>${esc(t("off.update"))}</button>
      <button class="btn btn-ghost btn-xs" id="btn-off-rm" ${busy}>${esc(t("off.remove"))}</button>`
      : `<button class="btn btn-primary btn-xs" id="btn-off-dl">${esc(t("off.download"))}</button>`}
  </div>`;
}
/** Affiche la barre « Hors ligne » dans #offline-slot de la vue courante et branche ses boutons. */
function mountOffline() {
  offlinePanel().then(html => {
    const slot = document.getElementById("offline-slot");
    if (!slot || !html) return;
    slot.innerHTML = html;
    const dl = document.getElementById("btn-off-dl"), rm = document.getElementById("btn-off-rm");
    if (dl) dl.onclick = () => { downloadOffline(dl); checkUpdate(true); };   // « Mettre à jour » vérifie aussi la version de l'appli
    const au = document.getElementById("btn-auto");
    if (au) au.onclick = () => toggleAutonomous(au);
    if (rm) rm.onclick = async () => {
      if (!confirm(t("off.removeConfirm"))) return;
      await state.store.clearOffline(); await unregisterSW(); toast(t("off.removed"), "info"); renderHome();
    };
  });
}

async function refreshProgress() {
  const [attempts, allAnswers] = await Promise.all([state.store.attempts(), state.store.answers()]);
  // Base partagée avec le site CISSP : on ne garde que les réponses et sessions qui portent sur des questions CEH.
  const own = new Set(state.questions.map(q => q.id));
  const answers = allAnswers.filter(a => own.has(a.question_id));
  const ownAtt = new Set(answers.map(a => a.attempt_id).filter(Boolean));
  state.attempts = attempts.filter(a => (a.chapter_id ? isOwnChapter(a.chapter_id) : ownAtt.has(a.id)));
  state.latest = latestByQuestion(answers);
  try { state.flags = new Set((await state.store.flags()).filter(id => own.has(id))); }
  catch (e) { console.warn("flags", e); state.flags = state.flags || new Set(); }
  await refreshSaved();
}

function route() {
  stopSpeak();
  setTimeout(renderPlayer, 0);   // nouvel écran : le lecteur gardé du mode Speed disparaît hors du quiz
  if (!state.session || !state.chapters.length) return;
  const h = location.hash.replace(/^#\/?/, "");
  if (state.quiz && h !== "quiz") {
    if (state.quiz.saveId) { saveQuiz(true); flushSave(); }  // quiz déjà sauvegardé : on enregistre tout de suite, pas besoin de confirmer
    else if (answeredOf(state.quiz) && !confirm(t("quiz.leave"))) { history.replaceState(null, "", "#/quiz"); return; }
    stopTimer(); state.quiz = null;
  }
  if (h === "quiz" && state.quiz) return renderQuiz();
  if (h === "results" && state.lastResult) return renderResults();
  if (h === "history") { renderHistory(); tvSync(); return; }
  renderHome(); tvSync();
}
const go = h => { if (location.hash === `#/${h}`) route(); else location.hash = `#/${h}`; };

// ------------------------------------------------------------------ auth views
function renderLogin(mode = "login") {
  state.view = "login"; state.authMode = mode; renderNav();
  document.getElementById("user-label").textContent = "";
  document.getElementById("btn-logout").hidden = true;
  const signup = mode === "signup";
  app.innerHTML = `
  <section class="auth panel">
    <h1>${esc(t(signup ? "auth.titleSignup" : "auth.title"))}</h1>
    <p class="muted">${esc(t("auth.intro"))}</p>
    <form id="auth-form" class="form">
      <label>${esc(t("auth.email"))}<input type="email" name="email" autocomplete="email" required></label>
      <label>${esc(t("auth.password"))}<input type="password" name="password" minlength="8" autocomplete="${signup ? "new-password" : "current-password"}" required></label>
      <button class="btn btn-primary" type="submit">${esc(signup ? t("auth.create") : t("auth.login"))}</button>
    </form>
    <div class="auth-links">
      <a href="#" id="auth-toggle">${esc(signup ? t("auth.haveAccount") : t("auth.createAccount"))}</a>
      ${signup ? "" : `<a href="#" id="auth-reset">${esc(t("auth.forgot"))}</a>`}
    </div>
  </section>`;
  document.getElementById("auth-toggle").onclick = e => { e.preventDefault(); renderLogin(signup ? "login" : "signup"); };
  const r = document.getElementById("auth-reset");
  if (r) r.onclick = async e => {
    e.preventDefault();
    const email = app.querySelector("input[name=email]").value.trim();
    if (!email) return toast(t("auth.emailFirst"), "warn");
    try { await state.store.resetPassword(email); toast(t("auth.resetSent"), "ok"); } catch (err) { toast(err.message, "err"); }
  };
  document.getElementById("auth-form").onsubmit = async e => {
    e.preventDefault();
    const fd = new FormData(e.target);
    const btn = e.target.querySelector("button"); btn.disabled = true;
    try {
      if (signup) {
        const res = await state.store.signUp(fd.get("email"), fd.get("password"));
        if (res === "check-email") { toast(t("auth.checkEmail"), "ok"); renderLogin("login"); }
      } else {
        await state.store.signIn(fd.get("email"), fd.get("password"));
      }
    } catch (err) { toast(err.message, "err"); btn.disabled = false; }
  };
}

function renderNewPassword() {
  state.view = "newpw"; renderNav();
  app.innerHTML = `<section class="auth panel"><h1 class="mono">${esc(t("auth.newPassword"))}</h1>
    <form id="np" class="form"><label>${esc(t("auth.password"))}<input type="password" name="p" minlength="8" required autocomplete="new-password"></label>
    <button class="btn btn-primary">${esc(t("auth.save"))}</button></form></section>`;
  document.getElementById("np").onsubmit = async e => {
    e.preventDefault();
    try { await state.store.updatePassword(new FormData(e.target).get("p")); toast(t("auth.pwUpdated"), "ok"); history.replaceState(null, "", location.pathname); start(); }
    catch (err) { toast(err.message, "err"); }
  };
}

// ------------------------------------------------------------------ stats helpers
function chapterStats(chId) {
  const qs = state.questions.filter(q => q.chapter_id === chId);
  let seen = 0, ok = 0;
  for (const q of qs) { const a = state.latest.get(q.id); if (a) { seen++; if (a.is_correct) ok++; } }
  const atts = state.attempts.filter(a => (a.mode === "chapter" || a.mode === "exam") && a.chapter_id === chId);
  const best = atts.reduce((m, a) => Math.max(m, pct(a.correct, a.total)), -1);
  return { total: qs.length, seen, ok, attempts: atts.length, best };
}
// ---- Questions marquées « à réviser » (bouton 🔖, même bouton pour démarquer)
const isFlagged = q => !!(state.flags && state.flags.has(q.id));
const flagged = (filter = () => true) => state.questions.filter(q => filter(q) && isFlagged(q));
const flagBtn = q => `<button class="btn btn-ghost btn-xs btn-flag${isFlagged(q) ? " on" : ""}" data-flag="${q.id}" aria-pressed="${isFlagged(q)}"
  title="${esc(t("flag.title"))}">🔖 ${esc(isFlagged(q) ? t("flag.on") : t("flag.off"))}</button>`;
async function toggleFlag(qid) {
  const q = state.byId.get(qid); if (!q) return;
  state.flags = state.flags || new Set();
  const on = !state.flags.has(qid);
  on ? state.flags.add(qid) : state.flags.delete(qid);
  paintFlags(qid);
  try {
    const err = await state.store.setFlag(qid, on);
    toast(err ? t("flag.localOnly", { e: err }) : (on ? t("flag.added") : t("flag.removed")), err ? "warn" : "info");
  }
  catch (e) {
    console.error(e);
    on ? state.flags.delete(qid) : state.flags.add(qid); paintFlags(qid);
    toast(t("flag.fail"), "err");
  }
}
function paintFlags(qid) {
  const q = state.byId.get(qid);
  app.querySelectorAll(`[data-flag="${qid}"]`).forEach(b => { b.outerHTML = flagBtn(q); });
  bindFlags();
}
function bindFlags() {
  app.querySelectorAll("[data-flag]").forEach(b => b.onclick = e => {
    e.preventDefault(); e.stopPropagation(); toggleFlag(Number(b.dataset.flag));
  });
}

function mistakes(filter = () => true) {
  return state.questions.filter(q => filter(q) && state.latest.has(q.id) && !state.latest.get(q.id).is_correct);
}

// ------------------------------------------------------------------ home
function bindSaved() {
  app.querySelectorAll("[data-resume]").forEach(b => b.onclick = () => resumeQuiz(b.dataset.resume));
  app.querySelectorAll("[data-drop]").forEach(b => b.onclick = () => {
    if (confirm(t("save.dropConfirm"))) { dropSaved(b.dataset.drop); renderHome(); }
  });
}
/** Relit les quiz sauvegardés (ex. sauvegardés sur un autre appareil) et met à jour le bloc de l'accueil. */
async function refreshSavedSlot() {
  const before = JSON.stringify(loadSaved());
  await refreshSaved();
  const slot = document.getElementById("saved-slot");
  if (!slot || state.view !== "home" || JSON.stringify(loadSaved()) === before) return;
  slot.innerHTML = savedPanel(); bindSaved();
}
// Application Android revenue au premier plan : on relit les sauvegardes faites ailleurs.
window.__appResume = () => { if (state.view === "home" && state.session) refreshSavedSlot(); if (rdFromCar()) rdRenderBox(); };
document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") window.__appResume(); });

function savedPanel() {
  const list = loadSaved();
  if (!list.length) return "";
  return `<section class="panel saved-panel">
    <h3 class="mono">💾 ${esc(t("save.title2"))}</h3>
    <ul class="saved-list">${list.map(e => {
      const done = e.feedback ? e.checked.filter(Boolean).length : e.picks.filter(p => p && p.length).length;
      return `<li class="saved-item">
        <div><strong>${esc(labelOf(e.lab))}</strong>
          <span class="muted mono">${esc(t("save.meta", { a: done, n: e.qids.length, q: e.i + 1, d: fmtDate(e.savedAt) }))}</span></div>
        <div class="row"><button class="btn btn-primary btn-sm" data-resume="${esc(e.id)}">${esc(t("save.resume"))}</button>
          <button class="btn btn-ghost btn-sm" data-drop="${esc(e.id)}">${esc(t("save.drop"))}</button></div>
      </li>`;
    }).join("")}</ul></section>`;
}

/** Onglet QCM : choix entre QCM par chapitre, CEH Practice et Examen blanc (seulement ceux qui ont du contenu).
 *  Le chiffre est le nombre de questions. Les grands onglets sont dans la barre du bas (renderNav). */
function secTabs(sec) {
  if (!QCM_SECS.includes(sec)) return "";
  const nIn = s => state.questions.filter(q => secOf(q.chapter_id) === s).length;
  const SEC_NAMES = { "ceh-guide": t("sec.ceh-guide"), "ceh-practice": "CEH Practice", "ceh-isc2": t("isc2.tab") };
  const secs = QCM_SECS.filter(hasSection);
  return secs.length > 1 ? `
    <div class="seg sec-tabs" role="group" aria-label="${esc(t("sec.label"))}">
      ${secs.map(k => `<button class="seg-btn" data-section="${k}" aria-pressed="${k === sec}">${esc(SEC_NAMES[k])}
        <small class="mono">${nIn(k)}</small></button>`).join("")}
    </div>` : "";
}
/* ---- Barre d'onglets en bas de l'écran (1.6) : Révision, QCM, Axes d'amélioration, Rechercher, Paramètres.
   Cachée pendant un quiz et sur l'écran de connexion. */
const qcmSub = () => { let v = ""; try { v = localStorage.getItem("ceh-qcm-sub") || ""; } catch { /* ignore */ } return QCM_SECS.includes(v) && hasSection(v) ? v : (QCM_SECS.find(hasSection) || "ceh-guide"); };
function renderNav() {
  // Page de connexion (visiteur non connecté) : page épurée, sans décor ni outils (classe body.guest, voir style.css).
  const guest = ["login", "newpw"].includes(state.view);
  document.body.classList.toggle("guest", guest);
  document.title = guest ? t(state.view === "login" && state.authMode === "signup" ? "auth.titleSignup" : "auth.title") : "CEH Training";
  let nav = document.getElementById("bottom-nav");
  const show = !!state.session && ["home", "history", "results"].includes(state.view) && !IS_TV;
  document.body.classList.toggle("has-nav", show);
  if (!show) { if (nav) nav.hidden = true; return; }
  if (!nav) {
    nav = document.createElement("nav"); nav.id = "bottom-nav"; nav.className = "bottom-nav";
    document.body.appendChild(nav);
    nav.addEventListener("click", e => {
      const b = e.target.closest("[data-tab]"); if (!b) return;
      stopSpeak();
      setSection(b.dataset.tab === "qcm" ? qcmSub() : b.dataset.tab);
    });
  }
  nav.hidden = false;
  const fr = getLang() === "fr", cur = state.view === "home" ? (QCM_SECS.includes(state.section) ? "qcm" : state.section) : "qcm";
  const tabs = [["revision", "📖", fr ? "Révision" : "Review"], ["qcm", "✅", "QCM"],
    ["improve", "🎯", fr ? "À revoir" : "To review"], ["search", "🔎", fr ? "Rechercher" : "Search"], ["settings", "⚙️", fr ? "Paramètres" : "Settings"]]
    .filter(([k]) => k === "settings" || (k === "qcm" ? QCM_SECS.some(hasSection) : hasSection(k)));
  nav.setAttribute("aria-label", fr ? "Onglets" : "Tabs");
  nav.innerHTML = tabs.map(([k, ico, lbl]) => `<button type="button" class="nav-tab" data-tab="${k}" aria-current="${k === cur ? "page" : "false"}">
      <span class="nav-ico" aria-hidden="true">${ico}</span><span class="nav-lbl">${esc(lbl)}</span></button>`).join("");
}

/* ---- Tailles (Paramètres, 3.1, demande HB) : deux réglages séparés.
   - texte de lecture (fiches, cours, questions) : variable --read-fs, appliquée par « zoom » sur les blocs de texte ;
   - interface (menus, boutons, en-tête) : taille de base de la page (les tailles sont en rem), 100 % par défaut. */
const FS_KEY = "ceh-fs", UI_KEY = "ceh-ui-fs", FS_STEPS = [85, 90, 100, 110, 120, 135, 150, 175, 200], UI_STEPS = [85, 90, 100, 110, 120, 135, 150];
const lsStep = (k, steps) => { try { const v = +localStorage.getItem(k); return steps.includes(v) ? v : 100; } catch { return 100; } };
const fsGet = () => lsStep(FS_KEY, FS_STEPS), uiGet = () => lsStep(UI_KEY, UI_STEPS);
const lsStepSet = (k, v) => { try { if (v === 100) localStorage.removeItem(k); else localStorage.setItem(k, String(v)); } catch { /* ignore */ } };
function fsSet(v) { lsStepSet(FS_KEY, v); document.documentElement.style.setProperty("--read-fs", String(v / 100)); }
function uiSet(v) { lsStepSet(UI_KEY, v); document.documentElement.style.fontSize = v === 100 ? "" : v + "%"; }
fsSet(fsGet()); uiSet(uiGet());
/* Mode lecture sobre (3.2, A36) : masque le fond animé, les lignes de balayage et l'effet glitch. */
const CALM_KEY = "ceh-calm";
const calmGet = () => { try { return localStorage.getItem(CALM_KEY) === "1"; } catch { return false; } };
function calmSet(on) {
  try { if (on) localStorage.setItem(CALM_KEY, "1"); else localStorage.removeItem(CALM_KEY); } catch { /* ignore */ }
  if (on) document.documentElement.dataset.calm = "1"; else delete document.documentElement.dataset.calm;
}

/* 3.8 (demande HB) : style visuel. "classic" = charte C|EH (défaut, aucun attribut) ; "cyber" = Cyberpunk.
   Le choix est gardé sur l'appareil (ceh-skin) ; revenir à Classique annule tout. */
const SKIN_KEY = "ceh-skin", SKINS = ["classic", "cyber"];
const skinGet = () => { try { const v = localStorage.getItem(SKIN_KEY); return SKINS.includes(v) ? v : "classic"; } catch { return "classic"; } };
function skinSet(v) {
  if (!SKINS.includes(v)) v = "classic";
  try { if (v === "classic") localStorage.removeItem(SKIN_KEY); else localStorage.setItem(SKIN_KEY, v); } catch { /* ignore */ }
  if (v === "classic") delete document.documentElement.dataset.skin; else document.documentElement.dataset.skin = v;
}

/* ---- Onglet Paramètres : mise à jour, taille du texte, langue, thème, lecture audio, examen, compte. */
function renderSettings() {
  stopTimer();
  state.view = "home"; renderNav();
  const fr = getLang() === "fr", L = (a, b) => (fr ? a : b);
  const fs = fsGet(), ui = uiGet(), th = currentTheme();
  const inApp = !!(nativeTTS && typeof nativeTTS.appVersion === "function");
  const voiceSel = l => {
    const vs = voiceList(l); if (!vs.length) return "";
    const cur = voicePref(l);
    return `<label class="set-line"><span>${l === "fr" ? L("Voix française", "French voice") : L("Voix anglaise", "English voice")}</span>
      <select data-set-voice="${l}"><option value="">${L("Par défaut", "Default")}</option>${vs.map(v => `<option value="${esc(v.name)}" ${v.name === cur ? "selected" : ""}>${esc(v.label)}</option>`).join("")}</select></label>`;
  };
  const d = examDate(), n = examDaysLeft();
  app.innerHTML = `
  <section class="hero">
    <p class="mono kicker">&gt; root@ceh:~$ ./settings</p>
    <h1>⚙️ ${L("Paramètres", "Settings")}</h1>
  </section>
  <div class="settings">
    <section class="panel set-card">
      <h3 class="mono">⬆️ ${L("Application", "App")}</h3>
      <p class="muted">${L("Version installée", "Installed version")} : <strong class="mono">${APP_VERSION}</strong></p>
      <div class="row">
        ${inApp ? `<button class="btn btn-primary btn-sm" id="set-update">${L("Chercher une mise à jour", "Check for updates")}</button>`
          : `<button class="btn btn-primary btn-sm" id="set-reload">${L("Charger la dernière version du site", "Load the latest site version")}</button>
             <a class="btn btn-ghost btn-sm" href="apk/ceh-training.apk" download>${L("Télécharger l'appli Android", "Download the Android app")}</a>`}
      </div>
    </section>
    <section class="panel set-card">
      <h3 class="mono">🔠 ${L("Taille du texte de lecture", "Reading text size")}</h3>
      <div class="row fs-row">
        <button class="btn btn-ghost btn-sm" id="fs-minus" ${fs === FS_STEPS[0] ? "disabled" : ""} aria-label="${L("Réduire", "Smaller")}">A−</button>
        <span class="mono fs-val">${fs} %</span>
        <button class="btn btn-ghost btn-sm" id="fs-plus" ${fs === FS_STEPS.at(-1) ? "disabled" : ""} aria-label="${L("Agrandir", "Larger")}">A+</button>
        ${fs !== 100 ? `<button class="btn btn-ghost btn-sm" id="fs-reset">${L("Taille normale", "Normal size")}</button>` : ""}
      </div>
      <p class="muted small read-text">${L("Aperçu : le texte des fiches, du cours et des questions s'affiche à cette taille. Le reste de l'appli n'est pas touché.", "Preview: sheets, course and questions are shown at this size. The rest of the app is unchanged.")}</p>
      <h3 class="mono" style="margin-top:1rem">🖥 ${L("Taille de l'interface", "Interface size")}</h3>
      <div class="row fs-row">
        <button class="btn btn-ghost btn-sm" id="ui-minus" ${ui === UI_STEPS[0] ? "disabled" : ""} aria-label="${L("Réduire", "Smaller")}">A−</button>
        <span class="mono fs-val">${ui} %</span>
        <button class="btn btn-ghost btn-sm" id="ui-plus" ${ui === UI_STEPS.at(-1) ? "disabled" : ""} aria-label="${L("Agrandir", "Larger")}">A+</button>
        ${ui !== 100 ? `<button class="btn btn-ghost btn-sm" id="ui-reset">${L("Taille normale", "Normal size")}</button>` : ""}
      </div>
      <p class="muted small">${L("Menus, boutons, titres et onglets.", "Menus, buttons, titles and tabs.")}</p>
    </section>
    <section class="panel set-card">
      <h3 class="mono">🎨 ${L("Affichage", "Display")}</h3>
      <div class="set-line"><span>${L("Langue", "Language")}</span>
        <div class="seg"><button class="seg-btn mono" data-set-lang="fr" aria-pressed="${fr}">FR</button><button class="seg-btn mono" data-set-lang="en" aria-pressed="${!fr}">EN</button></div></div>
      <div class="set-line"><span>${L("Thème", "Theme")}</span>
        <div class="seg"><button class="seg-btn" data-set-theme="dark" aria-pressed="${th === "dark"}">🌙 ${L("Sombre", "Dark")}</button><button class="seg-btn" data-set-theme="light" aria-pressed="${th === "light"}">☀️ ${L("Clair", "Light")}</button></div></div>
      <div class="set-line"><span>${L("Style", "Style")}</span>
        <div class="seg"><button class="seg-btn" data-set-skin="classic" aria-pressed="${skinGet() === "classic"}">${L("Classique", "Classic")}</button><button class="seg-btn" data-set-skin="cyber" aria-pressed="${skinGet() === "cyber"}">Cyberpunk</button></div></div>
      <label class="esl-opt small"><input type="checkbox" id="set-calm" ${calmGet() ? "checked" : ""}> ${L("Lecture sobre : sans fond animé ni effets (moins de fatigue visuelle, moins de batterie)", "Calm reading: no animated background or effects (easier on the eyes and the battery)")}</label>
    </section>
    ${canSpeak ? `<section class="panel set-card">
      <h3 class="mono">🔊 ${L("Lecture audio", "Audio reading")}</h3>
      <div class="set-line"><span>${L("Vitesse", "Speed")}</span>
        <div class="row"><button class="btn btn-ghost btn-sm" id="rate-minus" ${ttsRate === RATES[0] ? "disabled" : ""}>−</button>
        <span class="mono fs-val">×${ttsRate}</span>
        <button class="btn btn-ghost btn-sm" id="rate-plus" ${ttsRate === RATES.at(-1) ? "disabled" : ""}>+</button></div></div>
      ${voiceSel("fr")}${voiceSel("en")}
      ${canInstallVoices ? `<button class="btn btn-ghost btn-sm" id="set-voices">${L("Installer d'autres voix…", "Install more voices…")}</button>` : ""}
    </section>` : ""}
    <section class="panel set-card">
      <h3 class="mono">📅 ${L("Examen", "Exam")}</h3>
      <p class="muted">${d ? (n >= 0 ? L(`Examen le ${d.split("-").reverse().join("/")} (J-${n})`, `Exam on ${d} (${n} days left)`) : L("Date passée", "Date passed")) : L("Aucune date indiquée", "No date set")}</p>
      <div class="row"><button class="btn btn-ghost btn-sm" id="set-exam">${L("Choisir la date d'examen", "Set the exam date")}</button>
        ${state.store ? `<button class="btn btn-ghost btn-sm" id="set-progress">📈 ${L("Voir ma progression", "See my progress")}</button>` : ""}</div>
      <label class="esl-opt small"><input type="checkbox" id="set-esl" ${eslOn() ? "checked" : ""}> ${esc(t("home.esl"))}</label>
    </section>
    <section class="panel set-card">
      <h3 class="mono">👤 ${L("Compte", "Account")}</h3>
      <p class="muted mono small">${esc(state.session?.user?.email || L("Mode local", "Local mode"))}</p>
      <div class="row"><button class="btn btn-ghost btn-sm" id="set-export">${inApp ? L("📋 Copier ma progression", "📋 Copy my progress") : L("⬇️ Exporter ma progression", "⬇️ Export my progress")}</button>
      ${state.store && state.store.kind !== "local" ? `<button class="btn btn-ghost btn-sm" id="set-logout">${esc(t("top.logout"))}</button>` : ""}</div>
      <p class="muted small">${inApp ? L("Copie un fichier JSON (sessions, réponses, marques, lectures) que vous pouvez coller où vous voulez pour le garder.", "Copies a JSON file (sessions, answers, marks, readings) you can paste anywhere to keep it.")
        : L("Télécharge un fichier JSON : sessions, dernières réponses, marques, quiz sauvegardés, lectures, date d'examen.", "Downloads a JSON file: sessions, latest answers, marks, saved quizzes, readings, exam date.")}</p>
    </section>
  </div>`;
  const $ = id => document.getElementById(id), on = (id, f) => { const b = $(id); if (b) b.onclick = f; };
  on("set-update", () => checkUpdate(true));
  on("set-reload", () => hardReload());
  const fsStep = dir => { const i = FS_STEPS.indexOf(fsGet()); fsSet(FS_STEPS[Math.max(0, Math.min(FS_STEPS.length - 1, i + dir))]); renderSettings(); };
  on("fs-minus", () => fsStep(-1)); on("fs-plus", () => fsStep(1)); on("fs-reset", () => { fsSet(100); renderSettings(); });
  const uiStep = dir => { const i = UI_STEPS.indexOf(uiGet()); uiSet(UI_STEPS[Math.max(0, Math.min(UI_STEPS.length - 1, i + dir))]); renderSettings(); };
  on("ui-minus", () => uiStep(-1)); on("ui-plus", () => uiStep(1)); on("ui-reset", () => { uiSet(100); renderSettings(); });
  app.querySelectorAll("[data-set-lang]").forEach(b => b.onclick = () => { const x = document.querySelector(`.topbar [data-lang="${b.dataset.setLang}"]`); if (x) x.click(); renderSettings(); });
  app.querySelectorAll("[data-set-theme]").forEach(b => b.onclick = () => { setTheme(b.dataset.setTheme); renderSettings(); });
  app.querySelectorAll("[data-set-skin]").forEach(b => b.onclick = () => { skinSet(b.dataset.setSkin); renderSettings(); });
  on("rate-minus", () => { setRate(-1); renderSettings(); }); on("rate-plus", () => { setRate(1); renderSettings(); });
  app.querySelectorAll("[data-set-voice]").forEach(s => s.onchange = () => setVoicePref(s.dataset.setVoice, s.value));
  on("set-voices", () => nativeTTS.openVoiceSettings());
  on("set-exam", e => { e.stopPropagation(); toggleExamPop(true); });
  const calm = $("set-calm"); if (calm) calm.onchange = () => calmSet(calm.checked);
  const esl = $("set-esl"); if (esl) esl.onchange = () => { try { localStorage.setItem(ESL_KEY, esl.checked ? "1" : ""); } catch { /* ignore */ } };
  on("set-logout", () => $("btn-logout").click());
  on("set-export", () => exportProgress(inApp));
  on("set-progress", () => { state.section = qcmSub(); go("history"); });   // section QCM : le tableau par chapitre filtre sur la certification de la section
}
/* Export de la progression (3.2, A09) : lecture seule, rien n'est modifié ni envoyé.
   Navigateur : fichier téléchargé. Appli Android (pas de téléchargement dans la WebView) : copie dans le presse-papiers. */
function exportProgress(inApp) {
  const fr = getLang() === "fr";
  const data = {
    app: "CEH Training", version: APP_VERSION, exported_at: new Date().toISOString(),
    account: state.session?.user?.email || null, exam_date: examDate() || null,
    attempts: state.attempts || [],
    latest_answers: [...(state.latest || new Map()).values()].map(a => ({ question_id: a.question_id, is_correct: a.is_correct, created_at: a.created_at })),
    flags: [...(state.flags || [])],
    saved_quizzes: loadSaved().map(e => ({ id: e.id, label: labelOf(e.lab), savedAt: e.savedAt, questions: (e.qids || []).length })),
    reading: rdList().filter(x => !x.del),
  };
  const txt = JSON.stringify(data, null, 1), name = `ceh-progression-${new Date().toISOString().slice(0, 10)}.json`;
  if (!inApp) {
    try {
      const a = document.createElement("a"); a.href = URL.createObjectURL(new Blob([txt], { type: "application/json" })); a.download = name;
      document.body.appendChild(a); a.click(); setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
      return toast(fr ? "Fichier téléchargé." : "File downloaded.", "ok");
    } catch { /* on tente la copie */ }
  }
  const done = () => toast(fr ? "Progression copiée : collez-la dans une note ou un e-mail." : "Progress copied: paste it into a note or an email.", "ok");
  const fallback = () => {
    const ta = document.createElement("textarea"); ta.value = txt; ta.setAttribute("readonly", ""); ta.style.position = "fixed"; ta.style.opacity = "0";
    document.body.appendChild(ta); ta.select();
    let ok = false; try { ok = document.execCommand("copy"); } catch { ok = false; }
    ta.remove(); ok ? done() : toast(fr ? "Copie impossible sur cet appareil." : "Copy not possible on this device.", "err");
  };
  if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(txt).then(done, fallback); else fallback();
}

/* ---- Onglet « Axes d'amélioration » : alimenté par les mauvaises réponses (dernière réponse fausse à une question),
   regroupé par domaine. Pour chaque erreur : la bonne réponse, l'explication et les passages des fiches de révision
   qui en parlent (rapprochement par mots-clés, sans IA), plus les chapitres à relire en priorité. */
const IMP_STOP = new Set(("the that which with from this what following would best most should must into their they there these those when where while about "
  + "after before other than then have will your also each such only more less does were been being could which whose them some many much very same within "
  + "between because under over upon used using uses what dans pour avec plus mais elle ils leur sont cette sont être fait").split(" "));
const impToks = s => (String(s || "").toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").match(/[a-z0-9]{4,}/g) || []).filter(w => !IMP_STOP.has(w));
let impIdx = null;
/** Index des lignes des fiches (texte anglais) : { lines: [{ ch, pane, i, set }], df, N }. */
function impIndex() {
  if (impIdx) return impIdx;
  const lines = [], df = new Map();
  for (const r of REVISION) for (const pane of ["mem", "tips", "sum"]) {
    ((pane === "sum" ? r.sum : r[pane]).en || (pane === "sum" ? r.sum : r[pane]).fr || []).forEach((l, i) => {
      if (l.startsWith("## ")) return;
      const set = new Set(impToks(l)); if (set.size < 3) return;
      lines.push({ ch: r.id, pane, i, set }); set.forEach(w => df.set(w, (df.get(w) || 0) + 1));
    });
  }
  return (impIdx = { lines, df, N: lines.length || 1 });
}
const impLineText = (x, lang) => {
  const r = REVISION.find(y => y.id === x.ch); if (!r) return "";
  const arr = x.pane === "sum" ? r.sum : r[x.pane];
  return String((arr[lang] && arr[lang][x.i]) || (arr.en || arr.fr)[x.i] || "").replace(/^- /, "");
};
/** Les passages des fiches les plus proches d'une question (et la question elle-même, pour le domaine). */
const impCache = new Map();
function impExtracts(q, k = 2) {
  if (impCache.has(q.id)) return impCache.get(q.id);
  const { lines, df, N } = impIndex();
  const correct = (q.correct || []).map(L => (q.options || [])[L.charCodeAt(0) - 65]);
  const qs = new Set(impToks([q.scenario, q.question, ...correct, q.explanation].join(" ")));
  const own = REVISION.some(r => r.id === q.chapter_id) ? q.chapter_id : null;          // question du Study Guide : sa fiche
  const dom = (chById(q.chapter_id) || {}).domain || null;
  const inDom = id => !dom || (chById(id) || {}).domain === dom;
  const scored = [];
  for (const x of lines) {
    if (own ? x.ch !== own : !inDom(x.ch)) continue;
    let s = 0; x.set.forEach(w => { if (qs.has(w)) s += Math.log(N / df.get(w)); });
    if (s > 0) scored.push([s / Math.sqrt(x.set.size), x]);
  }
  scored.sort((a, b) => b[0] - a[0]);
  const best = scored.filter(([s]) => s >= 1.2).slice(0, k).map(([, x]) => x);
  if (!best.length && scored.length) best.push(scored[0][1]);
  const res = { best, domain: dom || (best[0] ? (chById(best[0].ch) || {}).domain : null) };
  impCache.set(q.id, res);
  return res;
}
const IMP_CERT = "ceh";
const IMP_PANE = { mem: { fr: "À mémoriser", en: "To memorize" }, tips: { fr: "Préparer l'examen", en: "Exam prep" }, sum: { fr: "Résumé", en: "Summary" } };
let impDom = null;
const impCanSpeak = () => canSpeak && (getLang() === "en" || canSpeakFr);   // domaine affiché dans l'onglet
function renderImprove() {
  const lang = getLang(), fr = lang === "fr";
  const wrong = mistakes();
  const answered = state.questions.filter(q => state.latest.has(q.id));
  const byDom = new Map();
  for (const q of wrong) {
    const d = impExtracts(q).domain || 0;
    if (!byDom.has(d)) byDom.set(d, []); byDom.get(d).push(q);
  }
  const doms = [...byDom.keys()].sort((a, b) => byDom.get(b).length - byDom.get(a).length || a - b);
  const rate = d => {
    const qs = answered.filter(q => (impExtracts(q).domain || 0) === d);
    return qs.length ? pct(qs.filter(q => state.latest.get(q.id).is_correct).length, qs.length) : null;
  };
  const qCard = q => {
    const tx = qText(q, lang), ex = impExtracts(q);
    const corr = (q.correct || []).map(L => `<li><b>${esc(L)}</b> ${esc((tx.options || [])[L.charCodeAt(0) - 65] || "")}</li>`).join("");
    const reads = ex.best.map(x => {
      const c = chById(x.ch);
      return `<li><button class="imp-ch mono" data-imp-rev="${x.ch}" data-imp-pane="${x.pane}" title="${esc(fr ? "Ouvrir la fiche de révision" : "Open the study sheet")}">${esc(chLabel(x.ch))}</button>
        <span class="muted small">${esc(chTitle(c))} · ${esc(IMP_PANE[x.pane][lang])}</span><br><span class="imp-read-txt">${esc(impLineText(x, lang))}</span></li>`;
    }).join("");
    return `<details class="imp-q" data-impq="${q.id}">
      <summary><span class="mono muted small">${esc(chLabel(q.chapter_id))}</span> ${refTag(q)} ${esc(String(tx.question).slice(0, 160))}${String(tx.question).length > 160 ? "…" : ""}</summary>
      <div class="imp-body">
        ${impCanSpeak() ? `<div class="row"><button class="btn btn-ghost btn-xs btn-speak" data-imp-speak="${q.id}" lang="${lang}">🔊 ${fr ? "Lire" : "Listen"}</button></div>` : ""}
        ${tx.scenario ? `<p class="muted imp-scen">${esc(tx.scenario)}</p>` : ""}
        <p class="imp-qtext">${esc(tx.question)}</p>
        <p class="imp-lbl ok">✓ ${esc(fr ? ((q.correct || []).length > 1 ? "Bonnes réponses" : "Bonne réponse") : "Correct answer")}</p>
        <ul class="imp-correct">${corr}</ul>
        ${tx.explanation ? `<p class="imp-lbl">💡 ${fr ? "Pourquoi" : "Why"}</p><p class="imp-exp">${esc(tx.explanation)}</p>` : ""}
        ${reads ? `<p class="imp-lbl">📖 ${fr ? "À relire dans les fiches" : "Read again in the study sheets"}</p><ul class="imp-reads">${reads}</ul>` : ""}
      </div>
    </details>`;
  };
  if (!byDom.has(impDom)) impDom = doms[0];
  const domName = d => d ? domainName(d, IMP_CERT) : (fr ? "Autres questions" : "Other questions");
  const nav = doms.map(d => `<button class="imp-tab" data-imp-dom="${d}" aria-selected="${d === impDom}" role="tab">
      <span class="mono accent">${d ? "CH" + d : "?"}</span><span class="imp-tab-name">${esc(domName(d))}</span><span class="imp-tab-n">${byDom.get(d).length}</span></button>`).join("");
  const pane = d => {
    const qs = byDom.get(d), r = rate(d);
    const chs = new Map();
    qs.forEach(q => impExtracts(q).best.slice(0, 1).forEach(x => chs.set(x.ch, (chs.get(x.ch) || 0) + 1)));
    const top = [...chs.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5);
    return `<div class="domain-head"><h2><span class="mono accent">${d ? "CH" + d : "?"}</span> ${esc(domName(d))}</h2>
        <div class="row">${impCanSpeak() ? `<button class="btn btn-ghost btn-sm btn-speak" data-imp-speakall lang="${lang}">🔊 ${fr ? "Lire tout le domaine" : "Listen to the whole domain"}</button>` : ""}
        <button class="btn btn-ghost btn-sm" data-imp-quiz="${d}">${esc(fr ? `Refaire ces ${qs.length} questions` : `Retry these ${qs.length} questions`)}</button></div></div>
      <p class="imp-stats"><span class="imp-err">${qs.length} ${fr ? (qs.length > 1 ? "erreurs" : "erreur") : (qs.length > 1 ? "mistakes" : "mistake")}</span>
        ${r !== null ? `<span class="muted">· ${r} % ${fr ? "de réussite sur ce domaine" : "success on this domain"}</span>` : ""}</p>
      ${top.length ? `<div class="imp-prio"><span class="muted small">${fr ? "Chapitres à relire en priorité :" : "Chapters to read again first:"}</span>
        ${top.map(([ch, n]) => `<button class="imp-ch mono" data-imp-rev="${ch}" data-imp-pane="mem">${esc(chLabel(ch))} · ${esc(chTitle(chById(ch)))} <b>${n}</b></button>`).join("")}</div>` : ""}
      <div class="imp-list">${qs.map(qCard).join("")}</div>`;
  };
  const blocks = doms.length ? `<div class="imp-layout"><nav class="imp-nav" role="tablist" aria-label="${fr ? "Domaines" : "Domains"}">${nav}</nav>
    <section class="imp-pane" role="tabpanel">${pane(impDom)}</section></div>` : "";
  app.innerHTML = `
  <div id="offline-slot"></div>
  <section class="hero">
    <h1>${fr ? "Axes d'amélioration" : "Improvement areas"}</h1>
    ${secTabs("improve")}
    <p class="muted">${esc(fr
      ? `Tes ${wrong.length} questions ratées (dernière réponse fausse), regroupées par domaine, du plus faible au plus solide. Pour chacune : la bonne réponse, l'explication et les passages des fiches de révision à relire. Une question réussie plus tard disparaît d'ici.`
      : `Your ${wrong.length} missed questions (last answer wrong), grouped by domain, weakest first. For each one: the correct answer, the explanation and the study sheet passages to read again. A question you later get right disappears from here.`)}</p>
  </section>
  ${blocks || `<section class="panel"><p>${fr ? "Aucune erreur pour l'instant : fais quelques QCM, tes axes d'amélioration apparaîtront ici." : "No mistakes yet: take a few quizzes and your improvement areas will show up here."}</p></section>`}`;
  app.querySelectorAll("[data-section]").forEach(b => b.onclick = () => { stopSpeak(); setSection(b.dataset.section); });
  /** Morceaux lus pour une question (texte pris dans la page, dans la langue affichée). */
  const impParts = det => {
    const el = sel => det.querySelector(sel), all = sel => [...det.querySelectorAll(sel)].map(e => ({ el: e }));
    return [fr ? "Question" : "Question", { el: el(".imp-scen") }, { el: el(".imp-qtext") },
      el(".imp-lbl.ok") ? el(".imp-lbl.ok").textContent.replace(/^✓\s*/, "") : "", ...all(".imp-correct li"),
      el(".imp-exp") ? (fr ? "Explication" : "Explanation") : "", { el: el(".imp-exp") },
      el(".imp-reads") ? (fr ? "À relire" : "Read again") : "", ...all(".imp-read-txt")].filter(x => x && (typeof x === "string" || x.el));
  };
  app.querySelectorAll("[data-imp-speak]").forEach(b => b.onclick = e => {
    e.preventDefault(); e.stopPropagation();
    const det = b.closest(".imp-q");
    speakUnits("imp:" + b.dataset.impSpeak + ":" + lang, speechUnits(impParts(det), lang), lang, b);
  });
  app.querySelectorAll("[data-imp-speakall]").forEach(b => b.onclick = e => {
    e.preventDefault();
    const dets = [...app.querySelectorAll(".imp-pane .imp-q")];
    dets.forEach(d => { d.open = true; });
    const parts = [];
    dets.forEach((d, i) => parts.push((fr ? "Question " : "Question ") + (i + 1) + ".", ...impParts(d).slice(1)));
    speakUnits("imp:dom:" + impDom + ":" + lang, speechUnits(parts, lang), lang, b);
  });
  app.querySelectorAll("[data-imp-dom]").forEach(b => b.onclick = () => { impDom = +b.dataset.impDom; renderImprove(); });
  app.querySelectorAll("[data-imp-quiz]").forEach(b => b.onclick = () => {
    const d = +b.dataset.impQuiz, qs = byDom.get(d) || [];
    startQuiz({ mode: "mistakes", chapter_id: null, lab: { k: "mistakesDom", d, c: IMP_CERT }, questions: shuffle(qs), feedback: true });
  });
  app.querySelectorAll("[data-imp-rev]").forEach(b => b.onclick = e => {
    e.preventDefault(); e.stopPropagation();
    const id = +b.dataset.impRev;
    revOpen.set("revision:" + id, b.dataset.impPane || "mem");
    setSection("revision");
    const card = app.querySelector(`.rev-card[data-rev="${id}"]`);
    if (card) { card.open = true; card.scrollIntoView({ behavior: "smooth", block: "start" }); }
  });
  mountOffline();
}

/* ---- Onglet « Révision CEH » : une fiche par chapitre du Study Guide (résumé, préparer l'examen, à mémoriser),
   avec « Listen » (lecture en anglais) et, quand le site est en français, « Lire » (lecture en français). */
const REV_PANES = ["sum", "tips", "mem", "expert"];
const BOOK_PANES = ["bsum", "bess"];   // onglet « Livre CEH » : Summary / Exam Essentials (texte exact du livre)
const revOpen = new Map();   // "section:chapitre" -> volet affiché
/** Lignes d'un volet : fiche (revision.js) ou texte du livre (state.notes, version FR si elle existe). */
function revLines(r, pane, lang) {
  if (pane === "all") return allPanes(r, lang).flatMap(p => {
    const mixed = ["sum", "audio", "bsum", "bess"].includes(p), ls = revLines(r, p, lang);
    return ls.length ? ["## " + paneTitle(p, lang), ...(mixed ? ls : ls.map(x => "- " + x))] : [];
  });
  if (pane === "bsum" || pane === "bess") {
    const n = state.notes.get(r.id) || {};
    const en = pane === "bsum" ? n.summary : n.essentials, fr = pane === "bsum" ? n.summary_fr : n.essentials_fr;
    return (lang === "fr" && fr && fr.length ? fr : en) || [];
  }
  const v = r[pane] || {};
  return v[lang] || v.fr || v.en || [];
}
/** En-tête lu avant la fiche (« Chapitre n. Titre. Volet. ») ; le texte lui-même est lu depuis la page. */
/** Ce que la voix dit pour annoncer un volet (pas le libellé du bouton : ni émoji, ni « Tout le chapitre », ni « Livre : Summary »).
 *  Vide = rien d'annoncé (le Résumé vient juste après le titre du chapitre). */
const PANE_SAY = {
  fr: { sum: "", all: "", audio: "", tips: "Pour préparer l'examen.", mem: "À retenir.", expert: "Expert CEH : les pièges et les questions probables. Écoute bien.", book: "Le résumé du livre.", bsum: "Le résumé du livre.", bess: "L'essentiel du livre pour l'examen." },
  en: { sum: "", all: "", audio: "", tips: "Preparing for the exam.", mem: "Key points to remember.", expert: "CEH expert: the traps and the likely questions. Listen carefully.", book: "The book's summary.", bsum: "The book's summary.", bess: "The book's exam essentials." },
};
const paneSay = (p, l) => { const m = PANE_SAY[l === "fr" ? "fr" : "en"]; return p in m ? m[p] : null; };
/** En-tête lu avant la fiche, surligné à l'écran comme le reste : le titre de la carte (« CH_13 Gestion… »)
 *  puis le bouton du volet affiché (« Tout le chapitre »). Lecture dans l'autre langue : en-tête lu sans surlignage. */
function revIntro(d, r, pane, l) {
  const title = d.querySelector("summary .ch-title"), btn = d.querySelector(`[data-revpane="${pane}"]`);
  if (l !== getLang() || !title || !title.textContent.trim()) return [revSpeech(r, pane, l)];
  if (r.x) return [{ el: title, prefix: xpNum(r, l) }];   // révision express : titre seul, le texte annonce la suite
  const say = paneSay(pane, l);
  return [{ el: title, prefix: (r.lms ? "Destination CEH. " + (l === "fr" ? "Domaine " : "Domain ") : (l === "fr" ? "Chapitre " : "Chapter ")) + (r.lms ? r.id : r.id - 600) + "." },
    say === null ? paneTitle(pane, l) : btn ? { el: btn, say } : say];
}
function revSpeech(r, pane, lang) {
  if (r.x) return joinSpeech([xpNum(r, lang), xpTitle(r, lang)]);
  if (r.lms) { const say = paneSay(pane, lang); return joinSpeech([DEST_SAY[lang === "fr" ? "fr" : "en"] + (lang === "fr" ? "Domaine " : "Domain ") + r.id, t("cehDomain." + r.id, {}, lang), say === null ? t("rev.pane." + pane, {}, lang) : say]); }
  const c = chById(r.id), title = c ? (lang === "fr" && c.title_fr ? c.title_fr : c.title) : "";
  const say = paneSay(pane, lang), head = say === null ? paneTitle(pane, lang) : say;
  return joinSpeech([(lang === "fr" ? "Chapitre " : "Chapter ") + (r.id - 600), title, head]);
}
/** Carte « 📗 Destination CEH » (résumé du livre en tête de chaque domaine, lms: true) : annonce lue avant la fiche,
 *  titre affiché (télé), volets non vides seulement, texte en français seulement (pas lu avec une voix anglaise). */
const DEST_SAY = { fr: "Destination CEH, résumé du livre. ", en: "Destination CEH, book summary. " };
const revHead = r => r.x ? xpTitle(r, getLang()) : r.lms ? "📗 Destination CEH · D" + r.id + " · " + domainName(r.id, "ceh") : `${chLabel(r.id)} · ${chTitle(chById(r.id)) || ""}`;
const frOnly = r => !!((r.lms && r.sum && !r.sum.en) || r.bk || r.co);   // résumé du livre : français seulement
/** Volets d'un chapitre de la Révision fusionnée : fiche (Résumé, Préparer l'examen, À mémoriser), puis texte du livre. */
const hasBook = id => !!(state.notes && state.notes.get(id));
const allPanes = (r, lang) => r.x ? ["audio"] : r.lms ? REV_PANES.filter(p => (r[p] && (r[p].fr || r[p].en) || []).length) : [...REV_PANES, ...(hasBook(r.id) ? BOOK_PANES : [])];
const paneTitle = (p, lang) => t(BOOK_PANES.includes(p) ? "rev.pane.book." + p : "rev.pane." + p, {}, lang);
/* Figures du livre (3.12) : images privées du bucket Supabase « ceh-book » (lecture réservée aux comptes connectés),
   jamais dans le dépôt ni dans l'APK. figures.json : { "<id BOOK>": [{ h: sous-titre, f: fichier, c: légende, w, ht }] }.
   Les liens signés (7 jours) sont gardés dans localStorage ; sans connexion, rien ne s'affiche. */
const BKF_BUCKET = "ceh-book", BKF_LS = "ceh-figs", BKF_TTL = 7 * 864e5;
let bkf = null;   // { at, man, urls }
try { const v = JSON.parse(localStorage.getItem(BKF_LS) || "null"); if (v && Date.now() - v.at < BKF_TTL - 36e5) bkf = v; } catch { }
function bkFigsOf(id) {
  const L = bkf && bkf.man && bkf.man[id]; if (!L) return null;
  const m = new Map(); for (const x of L) { if (!m.has(x.h)) m.set(x.h, []); m.get(x.h).push(x); } return m;
}
const bkFigHtml = x => `<figure class="bk-fig"><img src="${esc((bkf.urls || {})[x.f] || "")}" width="${x.w}" height="${x.ht}" alt="${esc(x.c)}" loading="lazy" decoding="async"><figcaption>${esc(x.c)}</figcaption></figure>`;
let bkfLoading = false;
async function bkFigsLoad() {
  const sb = state.store && state.store.sb;
  if (bkfLoading || !sb || !state.session || (bkf && Date.now() - bkf.at < BKF_TTL - 36e5)) return;
  bkfLoading = true;
  try {
    const { data, error } = await sb.storage.from(BKF_BUCKET).download("figures.json");
    if (error || !data) return;
    const man = JSON.parse(await data.text());
    const files = [...new Set(Object.values(man).flat().map(x => x.f))];
    const { data: sig, error: e2 } = await sb.storage.from(BKF_BUCKET).createSignedUrls(files, BKF_TTL / 1000);
    if (e2 || !sig) return;
    const urls = {}; for (const s of sig) if (s.signedUrl) urls[s.path] = s.signedUrl;
    bkf = { at: Date.now(), man, urls };
    try { localStorage.setItem(BKF_LS, JSON.stringify(bkf)); } catch { }
    // fiches déjà ouvertes : on les redessine pour faire apparaître les figures
    document.querySelectorAll("details.rev-card[open][data-rev^='X2']").forEach(d => d.dispatchEvent(new CustomEvent("bkfigs")));
  } catch { } finally { bkfLoading = false; }
}
document.addEventListener("click", e => {
  const im = e.target.closest && e.target.closest(".bk-fig img"); if (!im) return;
  const ov = document.createElement("div"); ov.className = "bk-fig-zoom";
  ov.innerHTML = `<img src="${esc(im.src)}" alt="${esc(im.alt)}"><p>${esc(im.alt)}</p>`;
  ov.addEventListener("click", () => ov.remove()); document.body.appendChild(ov);
});
function revPaneHtml(r, pane, lang) {
  if (pane === "all") return allPanes(r, lang).map(p => {
    const inner = revPaneHtml(r, p, lang);
    return inner.replace(/<[^>]+>/g, "").trim() ? `<h3 class="rev-part${BOOK_PANES.includes(p) ? " rev-part-book" : ""}" data-say="${esc(paneSay(p, lang) ?? "")}">${esc(paneTitle(p, lang))}</h3>${inner}` : "";
  }).join("");
  if (pane === "sum" || pane === "audio" || pane === "bsum" || pane === "bess") {
    // Lignes « ## » = sous-titre, « - » = puce (regroupées en liste), sinon paragraphe.
    let html = "", list = [];
    const flush = () => { if (list.length) { html += `<ul class="rev-list">${list.map(x => `<li>${esc(x)}</li>`).join("")}</ul>`; list = []; } };
    // Figures et tableaux du livre (Résumé du livre seulement) : placés après le premier paragraphe de leur section.
    const figs = r.bk && pane === "audio" ? bkFigsOf(r.id) : null;
    let pend = null;
    const putFigs = () => { if (pend && pend.length) html += pend.map(bkFigHtml).join(""); pend = null; };
    for (const l of revLines(r, pane, lang)) {
      if (l.startsWith("- ")) { list.push(l.slice(2)); continue; }
      flush();
      if (figs && l.startsWith("## ")) { putFigs(); pend = figs.get(l.slice(3)) || null; }
      html += l.startsWith("## ") ? `<h4${l.startsWith("## 🎯") ? ' class="expert-h"' : ""}>${esc(l.slice(3))}</h4>` : l.startsWith("### ") ? `<h5>${esc(l.slice(4))}</h5>` : `<p>${esc(l)}</p>`;
      if (figs && !l.startsWith("#")) putFigs();
    }
    flush(); putFigs();
    return html;
  }
  return `<ul class="rev-list${pane === "expert" ? " expert-list" : ""}">${revLines(r, pane, lang).map(x => `<li>${esc(x)}</li>`).join("")}</ul>`;
}
/* Révision CEH par domaine (11.4) : pour chacun des 8 domaines, la fiche Résumé Last Mile du domaine, puis ses chapitres
   à la file (fiche de révision + texte du livre). Remplace les onglets « Résumé Last Mile » et « Révision + Livre CEH ».
   « Lire tout le domaine » enchaîne toutes les fiches du domaine (volet « Tout » de chacune). */
const revKey = r => "revision:" + (r.x ? "X" : r.lms ? "L" : "") + r.id;
function renderRevision() {
  const sec = "revision", lang = getLang();
  const LMS = DESTINATION;   // résumé du livre Destination CEH, en tête de chaque domaine
  const itemOf = d => { const v = d.dataset.rev; return v[0] === "X" ? XPALL.find(x => x.id === +v.slice(1)) : v[0] === "L" ? LMS.find(x => x.id === +v.slice(1)) : REVISION.find(x => x.id === +v); };
  const panesOf = r => { if (r.x) return ["audio"]; const P = [...allPanes(r, lang), ...(r.audio && r.audio[lang] ? ["audio"] : [])]; return r.lms && P.length < 2 ? P : [...P, "all"]; };
  const paneOf = r => { const P = panesOf(r), p = revOpen.get(revKey(r)); return P.includes(p) ? p : P[0]; };
  const paneBtn = (p, pane, r) => `<button class="seg-btn${BOOK_PANES.includes(p) ? " seg-book" : ""}" data-revpane="${p}" aria-pressed="${p === pane}">${esc(p === "all" && r.lms ? t("rev.pane.allLms") : paneTitle(p, lang))}</button>`;
  const speakBtns = (attr, fr, en) => `
    ${canSpeak && !(lang === "fr" && canSpeakFr) ? `<button class="btn btn-ghost btn-xs btn-speak" ${attr}="en" lang="en" title="${esc(en)}">🔊 Listen</button>` : ""}
    ${canSpeakFr && lang === "fr" ? `<button class="btn btn-ghost btn-xs btn-speak" ${attr}="fr" lang="fr" title="${esc(fr)}">🔊 Lire</button>` : ""}`;
  const card = r => {
    const pane = paneOf(r), c = r.lms ? null : chById(r.id);
    return `
    <details class="rev-card${r.lms ? " rev-card-lms" : ""}${r.x ? " rev-card-xp" : ""}" data-rev="${r.x ? "X" : r.lms ? "L" : ""}${r.id}" ${revOpen.has(revKey(r)) ? "open" : ""}>
      <summary>${r.x ? `<span class="ch-num mono">${r.co ? (r.id - 300 <= 20 ? "M" + (r.id - 300) : "GLOSS") : (n => n >= 1 && n <= 14 ? "CH" + n : n ? "FIN" : "INTRO")(r.bk ? r.id - 200 : r.dx ? r.id - 100 : r.id)}</span> <span class="ch-title">${esc(xpTitle(r, lang))}</span>`
        : r.lms ? `<span class="ch-num mono">📗 Destination CEH</span> <span class="ch-title">${esc(t("rev.destTitle", { d: domainName(r.id, "ceh") }))}</span>`
        : `<span class="ch-num mono">${chLabel(r.id)}</span> <span class="ch-title">${esc(chTitle(c) || "")}</span>`}</summary>
      <div class="rev-body">
        <div class="rev-tools">
          <div class="seg rev-panes" role="group">${panesOf(r).map(p => paneBtn(p, pane, r)).join("")}</div>
          <div class="row rev-speak">${frOnly(r) ? (canSpeakFr ? `<button class="btn btn-ghost btn-xs btn-speak" data-revspeak="fr" lang="fr" title="Lire cette fiche en français (cliquer à nouveau pour arrêter)">🔊 Lire</button>` : "")
            : speakBtns("data-revspeak", "Lire cette fiche en français (cliquer à nouveau pour arrêter)", "Read this sheet aloud in English (click again to stop)")}</div>
        </div>
        <div class="rev-pane">${revPaneHtml(r, pane, lang)}</div>
      </div>
    </details>`;
  };
  // Révision détaillée (en tête) et révision express (à la fin) : titre avec la durée totale estimée à la vitesse choisie
  const xpBlock = (dom, list) => { const k = xpKey(dom), sz = textSize(list.flatMap(r => revLines(r, "audio", lang)));
    return `<section class="domain domain-xp" data-revdom="${dom}"><div class="domain-head"><h2><span class="mono accent">⏱</span> ${esc(t(k + ".title"))} · <span class="xp-total" data-chars="${sz.chars}" data-units="${sz.units}">${esc(readEstText(sz.chars, sz.units))}</span></h2>
        <div class="row rev-speak">${speakBtns("data-domspeak", "Écouter toute la révision (cliquer à nouveau pour arrêter)", "Listen to the whole review (click again to stop)")
          .replace(/🔊 Lire</, "🔊 " + esc(t("xp.readAll", {}, "fr")) + "<").replace(/🔊 Listen</, "🔊 " + esc(t("xp.readAll", {}, "en")) + "<")}</div></div>
      <p class="muted">${esc(t(k + ".sub"))}</p>
      <div class="rev-grid">${list.map(card).join("")}</div></section>`; };
  // Ordre (demande HB, 1.3) : Révision détaillée (les 14 fiches), Révision dernier jour (≈ 3 h), Révision express (≈ 20 min)
  const chSize = textSize(REVISION.flatMap(r => revLines(r, "all", lang)));
  const chapters = CEH_DOMS.map(d => {   // 14 chapitres CEH
    const rs = [...LMS.filter(r => r.id === d), ...REVISION.filter(r => (chById(r.id) || {}).domain === d)];
    if (!rs.length) return "";
    return `<section class="domain" data-revdom="${d}"><div class="domain-head"><h2><span class="mono accent">CH${d}</span> ${esc(domainName(d, "ceh"))}</h2>
        <div class="row rev-speak">${speakBtns("data-domspeak", "Lire tout le domaine : chaque chapitre à la suite (cliquer à nouveau pour arrêter)", "Read the whole domain: each chapter in a row (click again to stop)")
          .replace(/🔊 Lire</, "🔊 " + esc(t("rev.readDomain", {}, "fr")) + "<").replace(/🔊 Listen</, "🔊 " + esc(t("rev.readDomain", {}, "en")) + "<")}</div></div>
      <div class="rev-grid">${rs.map(card).join("")}</div></section>`;
  }).join("");
  const blocks = (BK.length ? xpBlock("B", BK) : "") + (CO.length ? xpBlock("C", CO) : "") + `<section class="rev-group"><h2 class="rev-group-title"><span class="mono accent">📘</span> ${esc(t("rd.title"))} · <span class="xp-total" data-chars="${chSize.chars}" data-units="${chSize.units}">${esc(readEstText(chSize.chars, chSize.units))}</span></h2>
      <p class="muted">${esc(t("rd.sub"))}</p>${chapters}</section>` + xpBlock("Y", DX) + xpBlock("X", XP);
  app.innerHTML = `
  <div id="offline-slot"></div>
  <section class="hero">
    <p class="mono kicker">&gt; root@ceh:~$ ./review --by-domain --lang=${lang}</p>
    <h1 class="glitch" data-text="CEH Review">CEH Review</h1>
    ${secTabs(sec)}
    <p class="muted">${esc(t("rev.subDomains", { n: REVISION.length }))}</p>
    <div class="row"><button class="btn btn-ghost btn-sm" id="rev-open-all">${esc(t("rev.openAll"))}</button>
      <button class="btn btn-ghost btn-sm" id="rev-close-all">${esc(t("rev.closeAll"))}</button></div>
  </section>
  <section class="rd-box now-box" id="now-box" hidden></section>
  <section class="rd-box" id="rd-box" hidden></section>
  ${blocks}`;
  app.querySelectorAll(".rev-card").forEach(d => mkApply(d, lang));
  rdFromCar();
  rdRenderBox();
  bkFigsLoad();
  mkSync();
  app.querySelectorAll("[data-section]").forEach(b => b.onclick = () => { stopSpeak(); setSection(b.dataset.section); });
  const setPane = (d, r, pane, l = getLang()) => {
    revOpen.set(revKey(r), pane);
    d.querySelectorAll("[data-revpane]").forEach(x => x.setAttribute("aria-pressed", x.dataset.revpane === pane));
    const box = d.querySelector(".rev-pane"); box.innerHTML = revPaneHtml(r, pane, l);
    if (l !== getLang()) box.lang = l; else box.removeAttribute("lang");
    mkApply(d, l);
  };
  // temps estimé : fiche = volet affiché ; domaine = « Tout » de chaque fiche du domaine
  const cardEst = d => { const r = itemOf(d); d.querySelectorAll("[data-revspeak]").forEach(b => setReadEst(b, textSize(revLines(r, paneOf(r), b.dataset.revspeak)))); };
  app.querySelectorAll(".rev-card").forEach(cardEst);
  app.querySelectorAll("[data-revdom]").forEach(sect => {
    const rs = [...sect.querySelectorAll(".rev-card")].map(itemOf);
    sect.querySelectorAll("[data-domspeak]").forEach(b => setReadEst(b, textSize(rs.filter(r => b.dataset.domspeak === "fr" || !frOnly(r)).flatMap(r => revLines(r, r.x ? "audio" : "all", b.dataset.domspeak)))));
  });
  const boxParts = d => [...d.querySelectorAll(".rev-pane h3, .rev-pane h4, .rev-pane h5, .rev-pane p, .rev-pane li")].map(el => el.matches("h3[data-say]") ? { el, say: el.dataset.say } : { el });
  app.querySelectorAll(".rev-card").forEach(d => {
    const r = itemOf(d);
    if (r.bk) d.addEventListener("bkfigs", () => { if (!(speakingId && String(speakingId).startsWith(revKey(r) + ":"))) setPane(d, r, paneOf(r)); });
    d.addEventListener("toggle", () => {
      if (d.open) { if (!revOpen.has(revKey(r))) revOpen.set(revKey(r), panesOf(r)[0]); tvSheet(sec, r, paneOf(r), getLang()); }
      else { revOpen.delete(revKey(r)); if (tvRev && tvRev.r && tvRev.sec === sec && tvRev.r.id === r.id && !!tvRev.r.lms === !!r.lms) tvSheet(sec, null); }
    });
    d.querySelectorAll("[data-revpane]").forEach(b => b.onclick = () => {
      stopSpeak(); setPane(d, r, b.dataset.revpane); tvSheet(sec, r, b.dataset.revpane, getLang()); cardEst(d);
    });
    // 3.13 : « Lire à partir d'ici » (menu de sélection) : d.__readFrom(bloc, position) lit la fiche depuis cette phrase
    d.__readFrom = (el, off) => { const b = d.querySelector(`[data-revspeak="${getLang()}"]`) || d.querySelector("[data-revspeak]"); if (b) readCard(b, { el, off }); };
    const readCard = (b, from) => {
      const l = b.dataset.revspeak, pane = paneOf(r), k = `${revKey(r)}:${pane}:${l}`;
      if (!from && tv && tv.ok) { tvSheet(sec, r, pane, l); tvSpeak("sheet"); return; }   // télé connectée : lecture sur la télé
      if (!from && speakingId === k) { stopSpeak(); return; }
      stopSpeak();
      // Lecture dans l'autre langue : le texte lu est affiché le temps de la lecture, puis on remet la langue du site.
      let restore = null;
      if (l !== getLang()) { setPane(d, r, pane, l); restore = () => { if (d.isConnected && paneOf(r) === pane) setPane(d, r, pane); }; }
      rdNext = { k: `c:${d.dataset.rev}:${pane}:${l}`, c: d.dataset.rev, p: pane, l, ti: rdTitle(d.querySelector("summary")) };
      const units = speechUnits([...revIntro(d, r, pane, l), ...boxParts(d)], l);
      if (from) {   // première phrase du bloc qui finit après la position choisie (sinon le début du bloc)
        let i = units.findIndex(u => u.el === from.el && u.b != null && u.b > from.off);
        if (i < 0) i = units.findIndex(u => u.el === from.el);
        rdStartIdx = Math.max(0, i);
      }
      speakUnits(k, units, l, b, restore);
    };
    d.querySelectorAll("[data-revspeak]").forEach(b => b.onclick = e => { e.preventDefault(); readCard(b); });
  });
  // « Lire tout le domaine » : chaque fiche du domaine est ouverte sur « Tout », puis tout est lu à la suite (avec surlignage).
  app.querySelectorAll("[data-domspeak]").forEach(b => b.onclick = e => {
    e.preventDefault();
    const sect = b.closest("[data-revdom]"), dom = XDOMS.includes(sect.dataset.revdom) ? sect.dataset.revdom : +sect.dataset.revdom, l = b.dataset.domspeak, k = `revision:D${dom}:${l}`;
    const cards = [...sect.querySelectorAll(".rev-card")].filter(d => l === "fr" || !frOnly(itemOf(d))), parts = [];   // résumé du livre : en français seulement
    // télé connectée : tout le domaine est lu sur la télé seulement (rien sur le téléphone)
    if (tv && tv.ok) { stopSpeak(); tvDomain(sec, dom, cards.map(itemOf), l); tvSpeak("sheet"); return; }
    if (speakingId === k) { stopSpeak(); return; }
    stopSpeak();
    for (const d of cards) {
      const r = itemOf(d);
      const p = r.x ? "audio" : "all";
      d.open = true; setPane(d, r, p, l);
      parts.push(...revIntro(d, r, p, l), ...boxParts(d));
    }
    const restore = l !== getLang() ? () => cards.forEach(d => { if (d.isConnected) { const r = itemOf(d); setPane(d, r, r.x ? "audio" : "all"); } }) : null;
    rdNext = { k: `d:${dom}:${l}`, d: String(dom), l, ti: rdTitle(sect.querySelector(".domain-head h2, h2")) };
    speakUnits(k, speechUnits(parts, l), l, b, restore);
  });
  const all = open => () => app.querySelectorAll(".rev-card").forEach(d => { d.open = open; });
  document.getElementById("rev-open-all").onclick = all(true);
  document.getElementById("rev-close-all").onclick = all(false);
  mountOffline();
}

/* ---- 3.13 : surlignages en couleur dans les fiches (demande HB) ----
   Sélectionner un mot ou un passage d'une fiche (Révision) ouvre un petit menu : 5 couleurs, « Effacer » et « Lire d'ici ».
   Toucher un passage déjà coloré rouvre le menu pour ce passage. Les surlignages sont rangés par fiche et par langue
   (clé « <data-rev>|<langue> ») ; chaque passage = [empreinte du texte du bloc, début, fin, couleur]. L'empreinte rend le
   passage visible dans tous les volets qui affichent ce bloc (Résumé, « Tout le chapitre », Lire tout le domaine).
   Le texte affiché ne change pas (les <mark> ne font qu'envelopper le texte) : la lecture vocale et son surlignage restent justes.
   Stockage : localStorage « ceh-marks » ; compte : table Supabase ceh_marks (k, data) si elle existe, sinon appareil seulement. */
const MK_KEY = "ceh-marks", MK_PEND = "ceh-marks-pend", MK_TABLE = "ceh_marks";
const MK_COLORS = ["yellow", "green", "blue", "pink", "orange"];
const MK_NAMES = { fr: { yellow: "Jaune", green: "Vert", blue: "Bleu", pink: "Rose", orange: "Orange" }, en: { yellow: "Yellow", green: "Green", blue: "Blue", pink: "Pink", orange: "Orange" } };
const MK_BLOCKS = ".rev-pane h3, .rev-pane h4, .rev-pane h5, .rev-pane p, .rev-pane li";
let mkRemote = true, mkSyncAt = 0, mkPushT = null;
function mkAll() { try { const o = JSON.parse(localStorage.getItem(MK_KEY) || "{}"); return o && typeof o === "object" && !Array.isArray(o) ? o : {}; } catch { return {}; } }
function mkSave(o) { try { localStorage.setItem(MK_KEY, JSON.stringify(o)); } catch { /* stockage indisponible */ } }
function mkPendGet() { try { return new Set(JSON.parse(localStorage.getItem(MK_PEND) || "[]")); } catch { return new Set(); } }
function mkPendSet(s) { try { if (s.size) localStorage.setItem(MK_PEND, JSON.stringify([...s])); else localStorage.removeItem(MK_PEND); } catch { /* */ } }
const mkCardKey = (d, l) => d.dataset.rev + "|" + l;
/** Empreinte courte (FNV-1a) du texte d'un bloc : retrouve le même paragraphe dans tous les volets. */
function mkHash(text) { let h = 2166136261; const s = text.replace(/\s+/g, " ").trim(); for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); } return (h >>> 0).toString(36); }
/** Entoure les caractères [a, b[ du bloc d'un <mark class="hl hl-couleur"> (sur plusieurs nœuds texte si besoin). */
function mkWrap(el, a, b, c) {
  const w = document.createTreeWalker(el, NodeFilter.SHOW_TEXT), segs = []; let pos = 0, n;
  while ((n = w.nextNode())) { const len = n.data.length, x = Math.max(a, pos), y = Math.min(b, pos + len); if (y > x) segs.push([n, x - pos, y - pos]); pos += len; if (pos >= b) break; }
  for (const [node, x, y] of segs) {
    let t = node; if (x > 0) t = t.splitText(x); if (y - x < t.data.length) t.splitText(y - x);
    const m = document.createElement("mark"); m.className = "hl hl-" + c; t.parentNode.insertBefore(m, t); m.appendChild(t);
  }
}
/** Redessine les surlignages d'un bloc (texte remis à plat, puis passages). La lecture en cours garde son surlignage. */
function mkPaint(el, list) {
  if (el.querySelector("mark.hl")) { el.querySelectorAll("mark.hl").forEach(m => m.replaceWith(...m.childNodes)); el.normalize(); }
  for (const [, a, b, c] of list) mkWrap(el, a, b, c);
  if (player && HL_API) { let cur = false; player.units.forEach((u, i) => { if (u.el === el && u.a != null) { u.range = textRange(el, u.a, u.b); if (i === player.idx) cur = true; } }); if (cur) hlShow(player.units[player.idx]); }
}
/** Applique les surlignages enregistrés à une fiche affichée (langue l). */
function mkApply(d, l = getLang()) {
  const e = mkAll()[mkCardKey(d, l)]; if (!e || !e.m || !e.m.length) return;
  const by = new Map(); for (const x of e.m) { if (!by.has(x[0])) by.set(x[0], []); by.get(x[0]).push(x); }
  d.querySelectorAll(MK_BLOCKS).forEach(el => { const L = by.get(mkHash(el.textContent)); if (L) mkPaint(el, L); });
}
const mkLangOf = d => { const p = d.querySelector(".rev-pane"); return (p && p.lang) || getLang(); };
/** Ajoute (couleur) ou efface (c = null) les passages [a, b[ des blocs donnés, puis redessine et enregistre. */
function mkEdit(d, spans, c) {
  const l = mkLangOf(d), k = mkCardKey(d, l), all = mkAll(), e = all[k] || { m: [] };
  let m = e.m || [];
  for (const { el, a, b } of spans) {
    const h = mkHash(el.textContent), out = [];
    for (const x of m) {   // le nouveau passage remplace ce qu'il recouvre (les bords qui dépassent sont gardés)
      if (x[0] !== h || x[2] <= a || x[1] >= b) { out.push(x); continue; }
      if (x[1] < a) out.push([h, x[1], a, x[3]]);
      if (x[2] > b) out.push([h, b, x[2], x[3]]);
    }
    if (c) out.push([h, a, b, c]);
    m = out;
  }
  // passages voisins de même couleur fusionnés
  m.sort((x, y) => x[0] < y[0] ? -1 : x[0] > y[0] ? 1 : x[1] - y[1]);
  const mm = []; for (const x of m) { const p = mm[mm.length - 1]; if (p && p[0] === x[0] && p[3] === x[3] && x[1] <= p[2]) p[2] = Math.max(p[2], x[2]); else mm.push([...x]); }
  all[k] = { t: Date.now(), m: mm }; mkSave(all);
  const by = new Map(); for (const x of mm) { if (!by.has(x[0])) by.set(x[0], []); by.get(x[0]).push(x); }
  // tous les blocs touchés, y compris le même texte affiché ailleurs dans la fiche
  const hs = new Set(spans.map(s => mkHash(s.el.textContent)));
  d.querySelectorAll(MK_BLOCKS).forEach(el => { const h = mkHash(el.textContent); if (hs.has(h)) mkPaint(el, by.get(h) || []); });
  const pend = mkPendGet(); pend.add(k); mkPendSet(pend); mkPushSoon(1500);
}
/* --- Compte : une ligne par fiche et par langue dans ceh_marks ; la plus récente gagne (un effacement total reste « m: [] »). --- */
function mkPushSoon(ms) { clearTimeout(mkPushT); mkPushT = setTimeout(mkPushNow, ms); }
async function mkPushNow() {
  clearTimeout(mkPushT); mkPushT = null;
  const sb = state.store && state.store.sb; if (!mkRemote || !sb || !state.session) return;
  const pend = mkPendGet(); if (!pend.size) return;
  const all = mkAll(), rows = [...pend].filter(k => all[k]).map(k => ({ k, data: all[k], updated_at: new Date(all[k].t).toISOString() }));
  try {
    const { error } = await sb.from(MK_TABLE).upsert(rows, { onConflict: "user_id,k" });
    if (error) { if (/relation|schema cache|does not exist|PGRST205|42P01/i.test(error.message + " " + error.code)) mkRemote = false; return; }
    const now = mkPendGet(); for (const k of pend) now.delete(k); mkPendSet(now);
  } catch { /* hors ligne : renvoyé plus tard */ }
}
async function mkSync(force = false) {
  const sb = state.store && state.store.sb; if (!mkRemote || !sb || !state.session) return;
  if (!force && Date.now() - mkSyncAt < 60000) return;
  mkSyncAt = Date.now();
  try {
    const { data, error } = await sb.from(MK_TABLE).select("k,data").limit(2000);
    if (error) { if (/relation|schema cache|does not exist|PGRST205|42P01/i.test(error.message + " " + error.code)) mkRemote = false; return; }
    const all = mkAll(), pend = mkPendGet(), seen = new Set(); let changed = false;
    for (const row of data || []) {
      const v = row.data; seen.add(row.k); if (!v || !Array.isArray(v.m)) continue;
      const o = all[row.k];
      if (!o || (v.t || 0) > (o.t || 0)) { all[row.k] = v; changed = true; pend.delete(row.k); }
      else if ((o.t || 0) > (v.t || 0)) pend.add(row.k);
    }
    for (const k of Object.keys(all)) if (!seen.has(k)) pend.add(k);
    mkPendSet(pend);
    if (changed) { mkSave(all); document.querySelectorAll(".rev-card").forEach(d => mkApply(d, mkLangOf(d))); }
    if (pend.size) mkPushSoon(1000);
  } catch { /* hors ligne */ }
}
document.addEventListener("visibilitychange", () => { if (document.hidden) mkPushNow(); else if (document.querySelector(".rev-card")) mkSync(); });
/* --- Menu de sélection --- */
let mkMenu = null, mkCur = null, mkSelT = null, mkPress = 0;
/** Sélection courante -> { d: fiche, spans: [{ el, a, b }], rect } (seulement dans le texte d'une fiche). */
function mkFromSelection() {
  const sel = window.getSelection && window.getSelection(); if (!sel || sel.isCollapsed || !sel.rangeCount) return null;
  const R = sel.getRangeAt(0), anc = R.commonAncestorContainer.nodeType === 1 ? R.commonAncestorContainer : R.commonAncestorContainer.parentElement;
  const d = anc && anc.closest(".rev-card"); if (!d || !anc.closest(".rev-pane, .rev-card")) return null;
  const off = (el, node, o) => { const x = document.createRange(); x.selectNodeContents(el); try { x.setEnd(node, o); } catch { return 0; } return x.toString().length; };
  const spans = [];
  d.querySelectorAll(MK_BLOCKS).forEach(el => {
    if (!R.intersectsNode(el)) return;
    const text = el.textContent, len = text.length;
    let a = el.contains(R.startContainer) ? off(el, R.startContainer, R.startOffset) : 0;
    let b = el.contains(R.endContainer) ? off(el, R.endContainer, R.endOffset) : len;
    while (a < b && /\s/.test(text[a])) a++; while (b > a && /\s/.test(text[b - 1])) b--;
    if (b > a) spans.push({ el, a, b });
  });
  if (!spans.length) return null;
  return { d, spans, rect: R.getBoundingClientRect() };
}
function mkHide() { if (mkMenu) mkMenu.hidden = true; mkCur = null; }
function mkShow(cur) {
  mkCur = cur;
  const fr = getLang() === "fr", N = MK_NAMES[fr ? "fr" : "en"];
  if (!mkMenu) {
    mkMenu = document.createElement("div"); mkMenu.className = "hl-menu"; mkMenu.setAttribute("role", "toolbar");
    // garder la sélection quand on touche le menu
    mkMenu.addEventListener("pointerdown", e => { e.preventDefault(); mkPress = Date.now(); });
    mkMenu.addEventListener("touchstart", () => { mkPress = Date.now(); }, { passive: true });
    mkMenu.addEventListener("mousedown", e => e.preventDefault());
    mkMenu.addEventListener("click", e => {
      const b = e.target.closest("button"); if (!b || !mkCur) return;
      const cur = mkCur, act = b.dataset.hl;
      if (act === "read") { const s = cur.spans[0]; mkHide(); try { window.getSelection().removeAllRanges(); } catch { } if (cur.d.__readFrom) cur.d.__readFrom(s.el, s.a); return; }
      mkEdit(cur.d, cur.spans, act === "erase" ? null : act);
      mkHide(); try { window.getSelection().removeAllRanges(); } catch { }
    });
    document.body.appendChild(mkMenu);
  }
  const readOk = canSpeak && !!cur.d.querySelector("[data-revspeak]");
  mkMenu.innerHTML = MK_COLORS.map(c => `<button type="button" class="hl-dot hl-${c}" data-hl="${c}" title="${esc(N[c])}" aria-label="${esc((fr ? "Surligner en " : "Highlight ") + N[c].toLowerCase())}"></button>`).join("")
    + `<button type="button" class="hl-act" data-hl="erase" title="${fr ? "Effacer le surlignage" : "Remove highlight"}">⌫</button>`
    + (readOk ? `<button type="button" class="hl-act hl-read" data-hl="read">▶ ${fr ? "Lire d'ici" : "Read from here"}</button>` : "");
  mkMenu.hidden = false;
  mkPlace();
}
/** Place le menu sous la sélection (au-dessus s'il n'y a pas la place) : en haut, Android affiche déjà son propre menu Copier. */
function mkPlace() {
  if (!mkMenu || mkMenu.hidden || !mkCur) return;
  if (!mkCur.d.isConnected) { mkHide(); return; }
  let r = mkCur.rect;
  const sel = window.getSelection && window.getSelection();
  if (sel && !sel.isCollapsed && sel.rangeCount) r = sel.getRangeAt(0).getBoundingClientRect();
  else if (mkCur.mark && mkCur.mark.isConnected) r = mkCur.mark.getBoundingClientRect();
  const vw = document.documentElement.clientWidth || innerWidth, vh = innerHeight, mw = mkMenu.offsetWidth, mh = mkMenu.offsetHeight;
  const nav = document.getElementById("bottom-nav"), navTop = nav && !nav.hidden ? nav.getBoundingClientRect().top : vh;
  let top = r.bottom + 12;
  if (top + mh > navTop - 6) top = r.top - mh - 12;
  top = Math.max(8, Math.min(top, navTop - mh - 6));
  const left = Math.max(8, Math.min(r.left + r.width / 2 - mw / 2, vw - mw - 8));
  mkMenu.style.top = top + "px"; mkMenu.style.left = left + "px";
}
document.addEventListener("selectionchange", () => {
  clearTimeout(mkSelT);
  mkSelT = setTimeout(() => {
    const cur = mkFromSelection();
    // Android efface la sélection dès qu'on touche le menu : on le garde un instant pour que le toucher arrive
    if (cur) mkShow(cur); else if (mkCur && !mkCur.mark && Date.now() - mkPress > 900) mkHide();
  }, 220);
});
// toucher un passage coloré (sans sélection) : menu pour ce passage
document.addEventListener("click", e => {
  if (mkMenu && mkMenu.contains(e.target)) return;
  const m = e.target.closest && e.target.closest(".rev-pane mark.hl");
  const sel = window.getSelection && window.getSelection();
  if (m && (!sel || sel.isCollapsed)) {
    const el = m.closest(MK_BLOCKS.split(", ").map(x => x.replace(".rev-pane ", "")).join(", ")), d = m.closest(".rev-card");
    if (el && d) {
      // étendue du passage (marks voisins de même couleur = un seul passage)
      const cls = [...m.classList].find(x => x.startsWith("hl-")), parts = [...el.querySelectorAll("mark.hl")];
      let i = parts.indexOf(m), j = i;
      const off = node => { const x = document.createRange(); x.selectNodeContents(el); x.setEndBefore(node); return x.toString().length; };
      while (i > 0 && parts[i - 1].classList.contains(cls) && off(parts[i - 1]) + parts[i - 1].textContent.length === off(parts[i])) i--;
      while (j < parts.length - 1 && parts[j + 1].classList.contains(cls) && off(parts[j]) + parts[j].textContent.length === off(parts[j + 1])) j++;
      const a = off(parts[i]), b = off(parts[j]) + parts[j].textContent.length;
      mkShow({ d, spans: [{ el, a, b }], rect: m.getBoundingClientRect(), mark: m });
      return;
    }
  }
  if (mkCur && mkCur.mark) mkHide();
});
addEventListener("scroll", () => { if (mkMenu && !mkMenu.hidden) requestAnimationFrame(mkPlace); }, { passive: true });
addEventListener("resize", () => { if (mkMenu && !mkMenu.hidden) mkPlace(); });

/* ---- Onglet « Rechercher » : retrouver des questions par identifiant (BK_0123, CL_20045, plusieurs à la fois),
   par mots (anglais et français : question, propositions, explication, mise en situation) ou par chapitre (CH_07, PT_D3…),
   filtrer par banque / domaine / statut, cocher une ou plusieurs questions et y répondre (quiz avec correction). */
const srch = { q: "", src: "", dom: "", st: "", sel: new Set(), limit: 60, mix: false };
const normTxt = s => String(s || "").toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "");
const srchHay = new Map();
function hayOf(q) {
  let h = srchHay.get(q.id);
  if (!h) {
    h = normTxt([qRef(q), chLabel(q.chapter_id), q.scenario, q.question, ...(q.options || []), q.explanation,
      q.scenario_fr, q.question_fr, ...(q.options_fr || []), q.explanation_fr].filter(Boolean).join(" \n "));
    srchHay.set(q.id, h);
  }
  return h;
}
const REF_RE = /^(bk|cl)[_\-\s]?(\d{1,5})$/;
function searchResults() {
  const raw = normTxt(srch.q).trim();
  // identifiants : « BK_0012 », « bk12 », « CL-20001 » ; plusieurs séparés par des virgules / espaces = l'un OU l'autre
  const toks = raw.split(/[\s,;]+/).filter(Boolean);
  const refs = toks.length && toks.every(x => REF_RE.test(x)) ? toks.map(x => { const m = x.match(REF_RE); return [m[1].toUpperCase(), m[2]]; }) : null;
  const words = refs ? [] : (raw.match(/"[^"]+"|\S+/g) || []).map(w => w.replace(/"/g, "")).filter(Boolean);
  const latestOk = q => { const a = state.latest.get(q.id); return a ? a.is_correct : null; };
  return state.questions.filter(q => {
    if (srch.src === "BK" || srch.src === "CL") { if (qSrc(q) !== srch.src) return false; }
    else if (srch.src && secOf(q.chapter_id) !== srch.src) return false;
    if (srch.dom) { const c = chById(q.chapter_id); if (!c || String(c.domain) !== srch.dom) return false; }
    if (srch.st === "new" && state.latest.has(q.id)) return false;
    if (srch.st === "ko" && latestOk(q) !== false) return false;
    if (srch.st === "ok" && latestOk(q) !== true) return false;
    if (srch.st === "flag" && !isFlagged(q)) return false;
    if (refs) {
      const r = qRef(q);
      return refs.some(([p, d]) => r.startsWith(p + "_") && +r.slice(3) === +d);
    }
    const h = hayOf(q);
    return words.every(w => h.includes(w));
  });
}
function renderSearch() {
  stopTimer();
  state.view = "home"; renderNav();
  const fr = getLang() === "fr";
  const L = (a, b) => (fr ? a : b);
  const srcs = ["ceh-guide", "ceh-practice", "ceh-isc2"].filter(hasSection);
  const SRC_NAMES = { "ceh-guide": t("sec.ceh-guide"), "ceh-practice": "CEH Practice", "ceh-isc2": t("isc2.tab") };
  const opt = (v, txt, cur) => `<option value="${esc(v)}" ${v === cur ? "selected" : ""}>${esc(txt)}</option>`;
  app.innerHTML = `
  <div id="offline-slot"></div>
  <section class="hero">
    <h1>${L("Rechercher des questions", "Search questions")}</h1>
    ${secTabs("search")}
    <p class="muted">${esc(L(
      "Chaque question a un identifiant unique : CL_6xxxx pour les QCM par chapitre, BK_6xxx pour le Practice Exam du livre (6001-6061) et les QCM complémentaires (6201-6335), CL_7xxxx pour l'examen blanc CEH. Cherche par identifiant (plusieurs séparés par des virgules), par mots (anglais ou français) ou par chapitre (CEH CH_07, ECC_01…), coche les questions puis réponds-y.",
      "Every question has a unique ID: CL_6xxxx for the chapter quizzes, BK_6xxx for the book's Practice Exam (6001-6061) and the extra MCQ (6201-6335), CL_7xxxx for the CEH mock exam. Search by ID (several separated by commas), by words (English or French) or by chapter (CEH CH_07, ECC_01…), tick the questions, then answer them."))}</p>
  </section>
  <section class="panel srch-panel">
    <div class="srch-bar">
      <input type="search" id="srch-q" class="srch-input" value="${esc(srch.q)}" autocomplete="off" spellcheck="false"
        placeholder="${esc(L("BK_3042, BK_4117 ou mots-clés : CASB, « crypto-shredding »…", "BK_3042, BK_4117 or keywords: CASB, \"crypto-shredding\"…"))}" aria-label="${esc(L("Rechercher", "Search"))}">
    </div>
    <div class="srch-filters">
      <select id="srch-src" aria-label="${esc(L("Banque", "Bank"))}">
        ${opt("", L("Toutes les banques", "All banks"), srch.src)}
        ${srcs.map(k => opt(k, SRC_NAMES[k], srch.src)).join("")}
      </select>
      <select id="srch-dom" aria-label="${esc(L("Domaine", "Domain"))}">
        ${opt("", L("Tous les domaines", "All domains"), srch.dom)}
        ${CEH_DOMS.map(d => opt(String(d), `CH${d} · ${domainName(d, "ceh")}`, srch.dom)).join("")}
      </select>
      <select id="srch-st" aria-label="${esc(L("Statut", "Status"))}">
        ${opt("", L("Tous les statuts", "Any status"), srch.st)}
        ${opt("new", L("Jamais répondues", "Never answered"), srch.st)}
        ${opt("ko", L("Dernière réponse fausse", "Last answer wrong"), srch.st)}
        ${opt("ok", L("Dernière réponse juste", "Last answer right"), srch.st)}
        ${opt("flag", L("Marquées 🔖", "Marked 🔖"), srch.st)}
      </select>
    </div>
    <div class="srch-selbar" id="srch-selbar"></div>
  </section>
  <section id="srch-res"></section>`;
  app.querySelectorAll("[data-section]").forEach(b => b.onclick = () => setSection(b.dataset.section));
  const inp = document.getElementById("srch-q");
  let deb = null;
  inp.oninput = () => { clearTimeout(deb); deb = setTimeout(() => { srch.q = inp.value; srch.limit = 60; paintSearch(); }, 180); };
  inp.onkeydown = e => { if (e.key === "Enter") { clearTimeout(deb); srch.q = inp.value; srch.limit = 60; paintSearch(); inp.blur(); } };
  [["srch-src", "src"], ["srch-dom", "dom"], ["srch-st", "st"]].forEach(([id, k]) => {
    document.getElementById(id).onchange = e => { srch[k] = e.target.value; srch.limit = 60; paintSearch(); };
  });
  paintSearch();
  mountOffline();
}
function startSearchQuiz(qs) {
  if (!qs.length) return;
  const ids = qs.map(q => q.id);
  // lab sérialisable (reprise) ; « s » distingue deux sélections différentes pour la sauvegarde automatique
  let hsh = 0; for (const id of ids) hsh = (hsh * 31 + id) % 1000000007;
  startQuiz({ mode: "mistakes", chapter_id: null, lab: { k: "search", n: qs.length, r: qs.length === 1 ? qRef(qs[0]) : undefined, s: hsh },
    questions: srch.mix ? shuffle(qs) : qs, feedback: true });
}
function paintSearch() {
  const fr = getLang() === "fr";
  const L = (a, b) => (fr ? a : b);
  const res = searchResults();
  const box = document.getElementById("srch-res"), bar = document.getElementById("srch-selbar");
  if (!box || !bar) return;
  const byId = new Map(state.questions.map(q => [q.id, q]));
  for (const id of [...srch.sel]) if (!byId.has(id)) srch.sel.delete(id);
  const nSel = srch.sel.size;
  const allIn = res.length > 0 && res.every(q => srch.sel.has(q.id));
  bar.innerHTML = `
    <span class="mono small"><b>${res.length}</b> ${L(res.length > 1 ? "résultats" : "résultat", res.length > 1 ? "results" : "result")}
      · ${L("sélection", "selected")} <b>${nSel}</b></span>
    <div class="row">
      <button class="btn btn-ghost btn-sm" id="srch-all" ${res.length ? "" : "disabled"}>${esc(allIn ? L("Décocher les résultats", "Untick results") : L(`Tout cocher (${res.length})`, `Tick all (${res.length})`))}</button>
      ${nSel ? `<button class="btn btn-ghost btn-sm" id="srch-clear">${esc(L("Vider la sélection", "Clear selection"))}</button>` : ""}
      <label class="small srch-mix"><input type="checkbox" id="srch-mix" ${srch.mix ? "checked" : ""}> ${esc(L("Mélanger", "Shuffle"))}</label>
      <button class="btn btn-primary btn-sm" id="srch-go" ${nSel ? "" : "disabled"}>▶ ${esc(L(`Répondre à la sélection (${nSel})`, `Answer selection (${nSel})`))}</button>
    </div>`;
  const shown = res.slice(0, srch.limit);
  const lang = getLang();
  box.innerHTML = res.length ? `<div class="srch-list">${shown.map(q => {
    const tx = qText(q, lang), a = state.latest.get(q.id);
    const st = a ? (a.is_correct ? `<span class="srch-st ok mono" title="${esc(L("Dernière réponse juste", "Last answer right"))}">✓</span>` : `<span class="srch-st ko mono" title="${esc(L("Dernière réponse fausse", "Last answer wrong"))}">✗</span>`) : "";
    const qt = String(tx.question || "");
    return `<div class="srch-item${srch.sel.has(q.id) ? " on" : ""}" data-sq="${q.id}">
      <label class="srch-check"><input type="checkbox" data-sel="${q.id}" ${srch.sel.has(q.id) ? "checked" : ""} aria-label="${esc(L("Sélectionner", "Select") + " " + qRef(q))}"></label>
      <div class="srch-body" data-open="${q.id}">
        <p class="srch-meta">${refTag(q)} <span class="mono muted small">${esc(chLabel(q.chapter_id))} #${q.number}</span> ${st}${isFlagged(q) ? " 🔖" : ""}
          <button class="btn btn-ghost btn-xs srch-answer" data-answer="${q.id}" title="${esc(L("Répondre à cette question", "Answer this question"))}">▶ ${esc(L("Répondre", "Answer"))}</button></p>
        <p class="srch-text" lang="${tx.lang}">${esc(qt.slice(0, 220))}${qt.length > 220 ? "…" : ""}</p>
      </div>
    </div>`;
  }).join("")}</div>
  ${res.length > shown.length ? `<div class="row center"><button class="btn btn-ghost" id="srch-more">${esc(L(`Afficher plus (${res.length - shown.length} restantes)`, `Show more (${res.length - shown.length} left)`))}</button></div>` : ""}`
    : `<section class="panel"><p class="muted">${esc(L("Aucune question ne correspond.", "No matching question."))}</p></section>`;
  const on = (id, fn) => { const el = document.getElementById(id); if (el) el.onclick = fn; };
  on("srch-all", () => { if (allIn) res.forEach(q => srch.sel.delete(q.id)); else res.forEach(q => srch.sel.add(q.id)); paintSearch(); });
  on("srch-clear", () => { srch.sel.clear(); paintSearch(); });
  on("srch-more", () => { srch.limit += 100; paintSearch(); });
  on("srch-go", () => {
    // ordre de la recherche pour les questions visibles, puis le reste de la sélection
    const order = new Map(state.questions.map((q, k) => [q.id, k]));
    startSearchQuiz([...srch.sel].map(id => byId.get(id)).filter(Boolean).sort((a, b) => order.get(a.id) - order.get(b.id)));
  });
  const mix = document.getElementById("srch-mix"); if (mix) mix.onchange = () => { srch.mix = mix.checked; };
  box.querySelectorAll("[data-sel]").forEach(c => c.onchange = () => {
    const id = +c.dataset.sel; if (c.checked) srch.sel.add(id); else srch.sel.delete(id);
    c.closest(".srch-item").classList.toggle("on", c.checked);
    paintSearchBar();
  });
  box.querySelectorAll("[data-open]").forEach(b => b.onclick = () => {   // toucher le texte = cocher / décocher
    const c = box.querySelector(`[data-sel="${b.dataset.open}"]`); if (c) { c.checked = !c.checked; c.onchange(); }
  });
  box.querySelectorAll("[data-answer]").forEach(b => b.onclick = e => { e.stopPropagation(); const q = byId.get(+b.dataset.answer); if (q) startSearchQuiz([q]); });
}
/** Met à jour seulement la barre de sélection (sans redessiner la liste, pour garder le défilement). */
function paintSearchBar() {
  const y = window.scrollY; paintSearch(); window.scrollTo(0, y);
}

function renderHome() {
  stopTimer();
  state.view = "home"; renderNav();
  if (!hasSection(state.section)) state.section = hasSection(DEF_SEC) ? DEF_SEC : "ceh-practice";
  if (state.section === "settings") { renderSettings(); return; }
  if (state.section === "search") { renderSearch(); return; }
  if (state.section === "improve") { renderImprove(); return; }
  if (state.section === "revision") { renderRevision(); return; }
  const sec = state.section, cert = certOf(sec), CERT = cert.toUpperCase();
  const kind = sec.endsWith("practice") ? "practice" : "guide";
  const inSec = q => secOf(q.chapter_id) === sec;
  const SQ = secQuestions(), SC = secChapters();
  const total = SQ.length;
  let seen = 0, ok = 0;
  for (const q of SQ) { const a = state.latest.get(q.id); if (a) { seen++; if (a.is_correct) ok++; } }
  const mistakeCount = mistakes(inSec).length;
  const flagCount = flagged(inSec).length;
  const mastered = SC.filter(c => chapterStats(c.id).best >= PASS).length;

  const card = c => {
      const s = chapterStats(c.id);
      const best = s.best < 0 ? null : s.best;
      const cls = best === null ? "" : best >= PASS ? "is-pass" : "is-fail";
      const nErr = mistakes(q => q.chapter_id === c.id).length;
      return `
      <article class="chapter-card ${cls}">
        <button class="chapter-main" data-start-chapter="${c.id}" aria-label="${esc(t("home.launchChapter", { n: chLabel(c.id) }))}">
          <span class="ch-num mono">${chLabel(c.id)}</span>
          <span class="ch-title">${esc(chTitle(c))}</span>
          <span class="ch-meta mono">${s.total} Q · ${esc(t("home.attempts", { n: s.attempts }))} · ${esc(best === null ? t("home.never") : t("home.best", { p: best }))}</span>
          <span class="bar"><span style="width:${best ?? 0}%"></span></span>
        </button>
        <div class="ch-actions">
          ${c.domain && sec !== "ceh-isc2" ? "" : `<button class="btn btn-ghost btn-xs" data-exam-chapter="${c.id}">${esc(t("home.examMode"))}</button>`}
          <button class="btn btn-ghost btn-xs" data-start-chapter="${c.id}" data-shuffle="1" title="${esc(t("home.shuffleTitle"))}">${esc(t("home.shuffle"))}</button>
          ${nErr ? `<button class="btn btn-ghost btn-xs" data-mistakes-chapter="${c.id}">${esc(t("home.errors", { n: nErr }))}</button>` : ""}
        </div>
      </article>`;
  };
  const domainBlocks = DOMAIN_IDS.map(d => {
    const chs = SC.filter(c => c.domain === d);
    if (!chs.length) return "";
    const cards = chs.map(card).join("");
    const dq = state.questions.filter(q => chs.some(c => c.id === q.chapter_id)).length;
    return `
    <section class="domain">
      <div class="domain-head">
        <h2><span class="mono accent">CH${d}</span> ${esc(domainName(d, cert))}</h2>
        <button class="btn btn-ghost btn-sm" data-start-domain="${d}">${esc(t("home.domainQuiz", { n: Math.min(dq, 30) }))}</button>
      </div>
      <div class="chapter-grid">${cards}</div>
    </section>`;
  }).join("");
  const tests = SC.filter(c => !c.domain);
  const testsBlock = tests.length ? `
    <section class="domain">
      <div class="domain-head"><h2><span class="mono accent">TEST</span> ${esc(t("home.tests"))}</h2></div>
      <p class="muted small">${esc(t(cert === "ceh" ? "ceh.testsDesc" : "home.testsDesc"))}</p>
      <div class="chapter-grid">${tests.map(card).join("")}</div>
    </section>` : "";
  const tabs = secTabs(sec);
  const subKey = sec === "ceh-isc2" ? "isc2.sub" : sec === "lastmile" ? "lm.sub" : cert === "ceh" ? (kind === "practice" ? "ceh.subPractice" : "ceh.sub") : (kind === "practice" ? "home.subPractice" : "home.sub");

  const sizes = [25, 50, 100, 125, 150];
  app.innerHTML = `
  <div id="offline-slot"></div>
  <section class="hero">
    <p class="mono kicker">&gt; root@${cert}:~$ ./train --mode=qcm --lang=${getLang()}</p>
    <h1 class="glitch hero-title"><img class="hero-logo" src="assets/logo-ceh.png" alt="" width="64" height="64"><span>${CERT} Training</span></h1>
    ${tabs}
    <p class="muted">${esc(t(subKey, { n: total, c: SC.length }))}</p>
    <div class="stats">
      <div class="stat"><span class="stat-val mono">${seen}<small>/${total}</small></span><span class="stat-lbl">${esc(t("home.seen"))}</span></div>
      <div class="stat"><span class="stat-val mono">${seen ? pct(ok, seen) : 0}<small>%</small></span><span class="stat-lbl">${esc(t("home.rate"))}</span></div>
      <div class="stat"><span class="stat-val mono">${mastered}<small>/${SC.length}</small></span><span class="stat-lbl">${esc(t("home.mastered", { p: PASS }))}</span></div>
      <div class="stat"><span class="stat-val mono">${state.attempts.length}</span><span class="stat-lbl">${esc(t("home.sessions"))}</span></div>
    </div>
  </section>

  <div id="saved-slot">${savedPanel()}</div>
  <section class="panel actions-panel">
    <div class="action">
      <h3 class="mono">${esc(t("home.exam"))}</h3>
      <p class="muted">${esc(t(cert === "ceh" ? "ceh.examDesc" : "home.examDesc"))}</p>
      <div class="row">
        <select id="exam-size" aria-label="${esc(t("home.nQuestions", { n: "" }))}">
          ${sizes.map(n => `<option value="${n}" ${n === (cert === "ceh" ? 125 : 100) ? "selected" : ""}>${esc(t("home.nQuestions", { n }))}</option>`).join("")}
        </select>
        <button class="btn btn-primary" id="btn-exam">${esc(t("home.start"))}</button>
      </div>
      <label class="esl-opt small"><input type="checkbox" id="esl-x2" ${eslOn() ? "checked" : ""}> ${esc(t("home.esl"))}</label>
    </div>
    <div class="action">
      <h3 class="mono">${esc(t("home.mistakes"))}</h3>
      <p class="muted">${esc(t("home.mistakesDesc"))}</p>
      <button class="btn ${mistakeCount ? "btn-danger" : "btn-ghost"}" id="btn-mistakes" ${mistakeCount ? "" : "disabled"}>${esc(t("home.toReview", { n: mistakeCount }))}</button>
    </div>
    <div class="action">
      <h3 class="mono">${esc(t("home.flagged"))}</h3>
      <p class="muted">${esc(t("home.flaggedDesc"))}</p>
      <button class="btn ${flagCount ? "btn-flagged" : "btn-ghost"}" id="btn-flagged" ${flagCount ? "" : "disabled"}>🔖 ${esc(t("home.flaggedN", { n: flagCount }))}</button>
    </div>
    <div class="action">
      <h3 class="mono">${esc(t("home.history"))}</h3>
      <p class="muted">${esc(t("home.historyDesc"))}</p>
      <button class="btn btn-ghost" id="btn-history">${esc(t("home.seeHistory"))}</button>
    </div>
  </section>

  ${domainBlocks}
  ${testsBlock}`;

  app.querySelectorAll("[data-section]").forEach(b => b.onclick = () => setSection(b.dataset.section));
  app.querySelectorAll("[data-cert]").forEach(b => b.onclick = () => setCert(b.dataset.cert));
  // CEH : 125 questions en 4 h (115 s par question) ; option ESL = temps doublé.
  const secPerQ = (cert === "ceh" ? 115 : 72) * (eslOn() ? 2 : 1);
  const esl = document.getElementById("esl-x2");
  if (esl) esl.onchange = () => { try { localStorage.setItem(ESL_KEY, esl.checked ? "1" : ""); } catch { /* ignore */ } renderHome(); };
  app.querySelectorAll("[data-exam-chapter]").forEach(b => b.onclick = () => {
    const id = +b.dataset.examChapter;
    const qs = state.questions.filter(q => q.chapter_id === id);
    startQuiz({ mode: "exam", chapter_id: id, lab: { k: "test", id }, questions: qs, feedback: false, timed: qs.length * secPerQ });
  });

  app.querySelectorAll("[data-start-chapter]").forEach(b => b.onclick = () => {
    const id = +b.dataset.startChapter;
    const qs = state.questions.filter(q => q.chapter_id === id);
    startQuiz({ mode: "chapter", chapter_id: id, lab: { k: "chapter", id }, questions: b.dataset.shuffle ? shuffle(qs) : qs, feedback: true });
  });
  app.querySelectorAll("[data-mistakes-chapter]").forEach(b => b.onclick = () => {
    const id = +b.dataset.mistakesChapter;
    startQuiz({ mode: "mistakes", chapter_id: id, lab: { k: "mistakesCh", id }, questions: shuffle(mistakes(q => q.chapter_id === id)), feedback: true });
  });
  app.querySelectorAll("[data-start-domain]").forEach(b => b.onclick = () => {
    const d = +b.dataset.startDomain;
    const ids = SC.filter(c => c.domain === d).map(c => c.id);
    const qs = shuffle(state.questions.filter(q => ids.includes(q.chapter_id))).slice(0, 30);
    startQuiz({ mode: "domain", chapter_id: null, lab: { k: "domain", d, c: cert }, questions: qs, feedback: true });
  });
  bindSaved();
  refreshSavedSlot();
  document.getElementById("btn-exam").onclick = () => {
    const n = +document.getElementById("exam-size").value;
    startQuiz({ mode: "exam", chapter_id: null, lab: { k: "exam", n, c: cert }, questions: shuffle(SQ).slice(0, n), feedback: false, timed: n * secPerQ });
  };
  document.getElementById("btn-mistakes").onclick = () => {
    startQuiz({ mode: "mistakes", chapter_id: null, lab: { k: "mistakes" }, questions: shuffle(mistakes(inSec)), feedback: true });
  };
  document.getElementById("btn-flagged").onclick = () => {
    startQuiz({ mode: "mistakes", chapter_id: null, lab: { k: "flagged" }, questions: shuffle(flagged(inSec)), feedback: true });
  };
  document.getElementById("btn-history").onclick = () => go("history");
  mountOffline();
}

// ------------------------------------------------------------------ quiz
/* Libellé d'un quiz, reconstruit à partir d'une description sérialisable (pour pouvoir le sauvegarder). */
function labelOf(lab) {
  if (!lab) return "";
  switch (lab.k) {
    case "test": return t("mode.test", { name: chTitle(chById(lab.id)) });
    case "chapter": return `${chLabel(lab.id)} · ${chTitle(chById(lab.id))}`;
    case "mistakesCh": return t("mode.mistakesCh", { n: chLabel(lab.id) });
    case "domain": return (lab.c === "ceh" ? "CEH · " : "") + t("mode.domain", { d: lab.d, name: domainName(lab.d, lab.c || "cissp") });
    case "exam": return (lab.c === "ceh" ? "CEH · " : "") + t("mode.exam", { n: lab.n });
    case "mistakesDom": return t("mode.mistakesCh", { n: (lab.c === "ceh" ? "CEH " : "") + "CH" + lab.d });
    case "mistakes": return t("mode.mistakes");
    case "flagged": return t("mode.flagged");
    case "today": return (getLang() === "fr" ? "À revoir aujourd'hui" : "Review today") + ` · ${lab.n} Q`;
    case "errorsOf": return t("mode.errorsOf", { label: labelOf(lab.of) });
    case "search": return (getLang() === "fr" ? "Sélection" : "Selection") + (lab.n === 1 && lab.r ? ` · ${lab.r}` : ` · ${lab.n} Q`);
    default: return "";
  }
}

// ---- Quiz sauvegardés (reprise plus tard) : dans Supabase (table saved_quizzes), donc sur tous les
// appareils du compte ; en mode local, dans le navigateur. state.saved en garde une copie en mémoire.
const SAVE_MAX = 10;
const loadSaved = () => state.saved || [];
async function refreshSaved() {
  try {
    const own = new Set(state.questions.map(q => q.id));   // quiz sauvegardés du site CISSP : ignorés ici
    const listed = (await state.store.listSaved()).filter(x => (x.qids || []).some(id => own.has(id)) && !droppedIds.has(x.id));
    // une sauvegarde automatique peut être encore en cours d'écriture : on garde les plus récentes en mémoire (< 1 min)
    const byId = new Map(listed.map(x => [x.id, x]));
    for (const m of loadSaved()) {
      const l = byId.get(m.id);
      if (l ? (m.savedAt || 0) > (l.savedAt || 0) : Date.now() - (m.savedAt || 0) < 60000) byId.set(m.id, m);
    }
    state.saved = [...byId.values()].sort((a, b) => (b.savedAt || 0) - (a.savedAt || 0)).slice(0, 20);
    state.savedErr = null;
  }
  catch (e) { console.error(e); state.saved = []; state.savedErr = e; }
}
const droppedIds = new Set();
function dropSaved(id) {
  if (!id) return Promise.resolve();
  droppedIds.add(id);
  state.saved = loadSaved().filter(x => x.id !== id);
  return state.store.deleteSaved(id).catch(e => console.error(e));
}
let saveTimer = null, savePending = null;
let savedErrShown = false;
async function pushSaved(entry) {
  savePending = null;
  try {
    const err = await state.store.putSaved(entry);
    if (err && !savedErrShown) { savedErrShown = true; toast(t("save.localOnly", { e: err }), "warn"); }
    // Au-delà de SAVE_MAX, on supprime les plus anciennes.
    loadSaved().slice(SAVE_MAX).forEach(x => dropSaved(x.id));
    return true;
  } catch (e) { console.error(e); return false; }
}
function flushSave() { clearTimeout(saveTimer); if (savePending) pushSaved(savePending); }
async function saveQuiz(silent = false) {
  const z = state.quiz; if (!z) return;
  if (!z.saveId) z.saveId = "q" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  const entry = {
    id: z.saveId, savedAt: Date.now(), mode: z.mode, chapter_id: z.chapter_id, lab: z.lab, feedback: !!z.feedback,
    timed: z.timed || 0, elapsed: Math.floor((Date.now() - z.startedAt) / 1000), i: z.i,
    qids: z.questions.map(q => q.id), picks: z.picks, checked: z.checked,
    section: secOf(z.questions[0].chapter_id),
  };
  state.saved = [entry, ...loadSaved().filter(x => x.id !== entry.id)];
  if (silent) {  // sauvegarde automatique : regroupée (au plus une écriture toutes les 1,5 s)
    savePending = entry; clearTimeout(saveTimer); saveTimer = setTimeout(flushSave, 1500);
    return;
  }
  clearTimeout(saveTimer);
  savedErrShown = false;
  const ok = await pushSaved(entry);
  if (!savedErrShown) toast(ok ? t("save.done") : t("save.fail"), ok ? "info" : "err");
}
/* Sauvegarde automatique : dès la première réponse, sans cliquer sur « Sauvegarder ».
   Un même QCM (même mode, même chapitre / domaine / test) n'a qu'une sauvegarde : elle n'est remplacée que si
   le quiz en cours est mieux avancé (plus de questions répondues). */
const answeredOf = x => (x.picks || []).filter(p => p && p.length).length;
const qcmKey = x => JSON.stringify([x.mode || "", x.chapter_id ?? null, x.lab ?? null]);
function autoSave() {
  const z = state.quiz; if (!z) return;
  if (!z.saveId) {
    const done = answeredOf(z); if (!done) return;
    const same = loadSaved().filter(x => qcmKey(x) === qcmKey(z));
    const best = same.reduce((a, x) => (!a || answeredOf(x) > answeredOf(a) ? x : a), null);
    if (best && answeredOf(best) >= done) return;   // la sauvegarde existante est plus avancée : on la garde
    if (best) z.saveId = best.id;                      // on l'écrase (même QCM, moins avancé)
    same.filter(x => x !== best).forEach(x => dropSaved(x.id));
  }
  saveQuiz(true);
}
function resumeQuiz(id) {
  const e = loadSaved().find(x => x.id === id); if (!e) return;
  const byId = new Map(state.questions.map(q => [q.id, q]));
  const keep = e.qids.map((qid, k) => [byId.get(qid), k]).filter(([q]) => q);
  if (!keep.length) { dropSaved(id); return toast(t("quiz.none"), "warn"); }
  startQuiz({ mode: e.mode, chapter_id: e.chapter_id, lab: e.lab, feedback: e.feedback, timed: e.timed || undefined,
    questions: keep.map(([q]) => q) }, {
    saveId: e.id, i: Math.min(e.i, keep.length - 1), elapsed: e.elapsed || 0,
    picks: keep.map(([, k]) => e.picks[k] || []), checked: keep.map(([, k]) => !!e.checked[k]),
  });
}

function startQuiz(opts, resume = null) {
  if (!opts.questions.length) return toast(t("quiz.none"), "warn");
  const lab = opts.lab;
  state.quiz = { ...opts, saveId: undefined, label: () => labelOf(lab), i: 0, peek: false, picks: opts.questions.map(() => []), checked: opts.questions.map(() => false), startedAt: Date.now(), elapsed: 0 };
  if (resume) Object.assign(state.quiz, resume, { startedAt: Date.now() - (resume.elapsed || 0) * 1000 });
  stopTimer();
  state.timer = setInterval(() => {
    const q = state.quiz; if (!q) return stopTimer();
    q.elapsed = Math.floor((Date.now() - q.startedAt) / 1000);
    const el = document.getElementById("timer");
    if (!el) return;
    if (q.timed) {
      const left = Math.max(0, q.timed - q.elapsed);
      el.textContent = fmtTime(left);
      el.classList.toggle("danger", left < 300);
      if (left === 0) { toast(t("quiz.timeUp"), "warn"); finishQuiz(); }
    } else el.textContent = fmtTime(q.elapsed);
  }, 1000);
  go("quiz");
}

function renderQuiz() {
  stopSpeak();
  state.view = "quiz"; renderNav();
  const z = state.quiz;
  const q = z.questions[z.i];
  // "peek" = afficher temporairement l'autre langue pour cette question
  const showLang = z.peek ? (getLang() === "fr" ? "en" : "fr") : getLang();
  const txt = qText(q, showLang);
  const picks = z.picks[z.i];
  const checked = z.checked[z.i];
  const answered = z.picks.filter(p => p.length).length;
  const isOk = checked && sameSet(picks, q.correct);
  const canPeek = hasFr(q);
  const peekLabel = showLang === "fr" ? t("quiz.original") : t("quiz.translated");

  const opts = txt.options.map((o, idx) => {
    const L = letter(idx);
    const sel = picks.includes(L);
    let cls = sel ? "selected" : "";
    if (checked) {
      if (q.correct.includes(L)) cls += " correct";
      else if (sel) cls += " wrong";
    }
    return `<li><button class="opt ${cls}" data-letter="${L}" ${checked ? "disabled" : ""} role="${q.multi ? "checkbox" : "radio"}" aria-checked="${sel}">
      <span class="opt-key mono">${L}</span><span class="opt-txt" data-tts="opt">${esc(o)}</span>
      <span class="opt-mark mono">${checked ? (q.correct.includes(L) ? "✓" : sel ? "✗" : "") : ""}</span></button></li>`;
  }).join("");

  const isLast = z.i === z.questions.length - 1;
  let mainBtn;
  if (z.feedback && !checked) mainBtn = `<button class="btn btn-primary" id="btn-check" ${picks.length ? "" : "disabled"}>${esc(t("quiz.check"))}</button>`;
  else if (isLast) mainBtn = `<button class="btn btn-primary" id="btn-finish">${esc(t("quiz.finish"))}</button>`;
  else mainBtn = `<button class="btn btn-primary" id="btn-next">${esc(t("quiz.next"))}</button>`;

  app.innerHTML = `
  <section class="quiz">
    <div class="quiz-head">
      <div>
        <p class="mono kicker">${esc(z.label())}</p>
        <p class="mono q-count">Q ${pad(z.i + 1)}<span class="muted">/${pad(z.questions.length)}</span>
          <span class="muted"> · ${chLabel(q.chapter_id)} #${q.number}</span> ${refTag(q)}</p>
      </div>
      <div class="quiz-head-right">
        ${speedActive(z) ? `<span id="speed-clock" class="speed-clock mono" aria-live="off"></span>` : ""}
        <span id="timer" class="timer mono">${z.timed ? fmtTime(Math.max(0, z.timed - z.elapsed)) : fmtTime(z.elapsed)}</span>
        <button class="btn btn-ghost btn-sm" id="btn-save" title="${esc(t("save.title"))}">💾 ${esc(t("save.btn"))}</button>
        <button class="btn btn-ghost btn-sm" id="btn-quit">${esc(t("quiz.quit"))}</button>
      </div>
    </div>
    <div class="progress"><span style="width:${pct(z.i + (checked ? 1 : 0), z.questions.length)}%"></span></div>

    <article class="panel question-panel" lang="${txt.lang}">
      <div class="q-top">
        <p class="q-chapter mono muted">${esc(chTitle(chById(q.chapter_id)))}</p>
        <div class="q-tools">${speakBtn(q, txt.lang, "all", checked)}${flagBtn(q)}
        ${canPeek ? `<button class="btn btn-ghost btn-xs" id="btn-peek" lang="${getLang()}">${esc(peekLabel)}</button>` : ""}</div>
      </div>
      ${txt.scenario ? `<div class="scenario"><p class="mono kicker">${esc(t("quiz.scenario"))}</p><p data-tts="scenario">${esc(txt.scenario)}</p></div>` : ""}
      <h2 class="q-text" data-tts="q">${esc(txt.question)}</h2>
      ${getLang() === "fr" && !z.peek && !hasFr(q) ? `<p class="hint mono">${esc(t("quiz.untranslated"))}</p>` : ""}
      ${q.multi ? `<p class="hint mono">${esc(t("quiz.multi"))}</p>` : ""}
      <ol class="opts">${opts}</ol>
      ${checked ? `
      <div class="explain ${isOk ? "ok" : "ko"}">
        <div class="verdict-row"><p class="mono verdict">${esc(isOk ? t("quiz.granted") : t("quiz.denied", { a: q.correct.join(", ") }))}</p><div class="speak-row">${speakBtn(q, txt.lang, "answer")}</div></div>
        <p data-tts="exp">${esc(txt.explanation)}</p>
      </div>` : ""}
    </article>

    <div class="quiz-nav">
      <button class="btn btn-ghost" id="btn-prev" ${z.i === 0 ? "disabled" : ""}>${esc(t("quiz.prev"))}</button>
      <span class="muted mono small">${esc(t("quiz.answered", { a: answered, n: z.questions.length }))}</span>
      <div class="row">
        ${!z.feedback && !isLast ? `<button class="btn btn-ghost" id="btn-finish-early">${esc(t("quiz.finish"))}</button>` : ""}
        ${mainBtn}
      </div>
    </div>
    ${!z.feedback ? `<nav class="qmap" aria-label="${esc(t("quiz.nav"))}">${z.questions.map((_, k) =>
      `<button class="qdot ${k === z.i ? "cur" : ""} ${z.picks[k].length ? "done" : ""}" data-goto="${k}">${k + 1}</button>`).join("")}</nav>` : ""}
  </section>`;

  app.querySelectorAll(".opt").forEach(b => b.onclick = () => toggle(b.dataset.letter));
  bindSpeak([q]);
  const on = (id, fn) => { const el = document.getElementById(id); if (el) el.onclick = fn; };
  on("btn-check", check);
  on("btn-next", () => move(1));
  on("btn-prev", () => move(-1));
  on("btn-peek", () => { z.peek = !z.peek; renderQuiz(); });
  bindFlags();
  on("btn-finish", () => {
    const left = z.questions.length - answered;
    if (!z.feedback && left > 0 && !confirm(t("quiz.unanswered", { n: left }))) return;
    finishQuiz();
  });
  on("btn-finish-early", () => { if (confirm(t("quiz.finishEarly", { n: z.questions.length - answered }))) finishQuiz(); });
  on("btn-save", () => saveQuiz());
  on("btn-quit", () => go(""));
  app.querySelectorAll("[data-goto]").forEach(b => b.onclick = () => { z.i = +b.dataset.goto; z.peek = false; renderQuiz(); });
  tvSync();
  speedStep();
}

function toggle(L) {
  const z = state.quiz; if (!z || z.checked[z.i]) return;
  const q = z.questions[z.i];
  if (letter(q.options.length - 1) < L) return;
  let p = z.picks[z.i];
  if (q.multi) p = p.includes(L) ? p.filter(x => x !== L) : [...p, L];
  else p = p[0] === L ? [] : [L];
  z.picks[z.i] = p;
  if (z.sp && z.sp.i === z.i) {   // mode Speed : plus de relecture de la question
    z.sp.touched = true;
    if (tv && tv.ok && z.sp.phase === "reading") { tv.link.send({ t: "hush" }); if (z.sp.startCount) z.sp.startCount(); }
  }
  autoSave();
  if (speedActive(z) && !q.multi && p.length) { check(); return; }   // Speed : une seule réponse = validée tout de suite
  renderQuiz();
}
function check() {
  const z = state.quiz; if (!z.picks[z.i].length) return;
  z.checked[z.i] = true; autoSave(); renderQuiz();
  if (speedAfterCheck()) return;   // mode Speed : correction lue puis question suivante
  // lecture automatique de la correction (langue affichée, voix et vitesse déjà choisies)
  if (!autoRead()) return;
  if (tv && tv.ok) { tvSpeak("answer"); return; }   // télé connectée : la lecture se fait sur la télé
  const b = app.querySelector('.speak-row [data-speakmode="answer"]'); if (b) b.click();
}
function move(d) {
  const z = state.quiz;
  speedReset();
  z.i = Math.min(z.questions.length - 1, Math.max(0, z.i + d));
  z.peek = false;
  autoSave();
  renderQuiz();
  window.scrollTo({ top: 0, behavior: "smooth" });
}

async function finishQuiz() {
  const z = state.quiz; if (!z) return;
  speedReset();
  stopTimer();
  const details = z.questions.map((q, k) => ({ q, picks: z.picks[k], ok: sameSet(z.picks[k], q.correct) }));
  const correct = details.filter(d => d.ok).length;
  const duration = Math.floor((Date.now() - z.startedAt) / 1000);
  state.lastResult = { label: z.label, mode: z.mode, chapter_id: z.chapter_id, details, correct, total: details.length, duration, saved: false, opts: z };
  state.quiz = null;
  clearTimeout(saveTimer); savePending = null;
  await dropSaved(z.saveId);  // quiz terminé : la sauvegarde de reprise n'a plus lieu d'être
  // On n'enregistre que les questions répondues (sauf examen : toutes comptent).
  const toSave = details.filter((d, k) => z.mode === "exam" || d.picks.length || (z.timeouts && z.timeouts[k]));
  try {
    await state.store.saveAttempt(
      { mode: z.mode, chapter_id: z.chapter_id, total: details.length, correct, duration_s: duration },
      toSave.map(d => ({ question_id: d.q.id, selected: d.picks, is_correct: d.ok })));
    state.lastResult.saved = true;
    await refreshProgress();
    exportAuto();
  } catch (e) { console.error(e); toast(t("quiz.notSaved") + e.message, "err"); }
  go("results");
}

// ------------------------------------------------------------------ results
function renderResults() {
  state.view = "results"; renderNav();
  const r = state.lastResult;
  const score = pct(r.correct, r.total);
  const pass = score >= PASS;
  const wrong = r.details.filter(d => !d.ok);
  const rows = r.details.map((d, k) => {
    const txt = qText(d.q);
    return `
    <details class="review ${d.ok ? "ok" : "ko"}" ${d.ok ? "" : "open"} lang="${txt.lang}">
      <summary><span class="mono">${d.ok ? "✓" : "✗"} ${pad(k + 1)}</span> <span class="muted mono">${chLabel(d.q.chapter_id)}#${d.q.number}</span> ${refTag(d.q)} ${esc(txt.question.slice(0, 110))}${txt.question.length > 110 ? "…" : ""}</summary>
      ${txt.scenario ? `<p class="muted small" data-tts="scenario">${esc(txt.scenario)}</p>` : ""}
      <p class="q-text-sm" data-tts="q">${esc(txt.question)}</p>
      <ol class="opts opts-sm">${txt.options.map((o, i) => {
        const L = letter(i); const c = d.q.correct.includes(L); const s = d.picks.includes(L);
        return `<li class="${c ? "correct" : s ? "wrong" : ""}"><span class="opt-key mono">${L}</span> <span data-tts="opt">${esc(o)}</span> ${s ? `<span class="mono muted">${esc(t("res.yourChoice"))}</span>` : ""}</li>`;
      }).join("")}</ol>
      <p class="muted">${d.picks.length ? "" : `<em>${esc(t("res.noAnswer"))}</em> `}<span data-tts="exp">${esc(txt.explanation)}</span></p>
      <div class="review-tools">${speakBtn(d.q, txt.lang, "all")} ${speakBtn(d.q, txt.lang, "answer")} ${flagBtn(d.q)}</div>
    </details>`;
  }).join("");

  app.innerHTML = `
  <section class="results">
    <div class="panel score-panel ${pass ? "pass" : "fail"}">
      <p class="mono kicker">${esc(r.label())}</p>
      <h1 class="glitch">${esc(t(pass ? "res.pass" : "res.fail"))}</h1>
      <div class="ring" style="--p:${score}"><span class="mono">${score}%</span></div>
      <p class="mono">${esc(t("res.stats", { c: r.correct, t: r.total, time: fmtTime(r.duration), p: PASS }))}</p>
      <p class="muted small mono">${esc(r.saved ? t("res.saved") : t("res.notSaved"))}</p>
      <div class="row center">
        <button class="btn btn-primary" id="btn-retry">${esc(t("res.retry"))}</button>
        ${wrong.length ? `<button class="btn btn-danger" id="btn-retry-wrong">${esc(t("res.retryWrong", { n: wrong.length }))}</button>` : ""}
        <button class="btn btn-ghost" id="btn-home">${esc(t("res.home"))}</button>
      </div>
    </div>
    ${resByChapter(r)}
    <h2 class="mono section-title">${esc(t("res.detail"))}</h2>
    ${rows}
  </section>`;
  bindSpeak(r.details.map(d => d.q));
  bindFlags();
  document.getElementById("btn-home").onclick = () => go("");
  document.getElementById("btn-retry").onclick = () => startQuiz({ ...r.opts, questions: r.mode === "chapter" ? r.opts.questions : shuffle(r.opts.questions) });
  app.querySelectorAll("[data-res-rev]").forEach(b => b.onclick = () => {
    const id = +b.dataset.resRev;
    revOpen.set("revision:" + id, "mem");
    setSection("revision");
    const card = app.querySelector(`.rev-card[data-rev="${id}"]`);
    if (card) { card.open = true; card.scrollIntoView({ behavior: "smooth", block: "start" }); }
  });
  const rw = document.getElementById("btn-retry-wrong");
  if (rw) rw.onclick = () => startQuiz({ mode: "mistakes", chapter_id: r.chapter_id, lab: { k: "errorsOf", of: r.opts.lab }, questions: shuffle(wrong.map(d => d.q)), feedback: true });
}

/* Vue d'ensemble de la progression (3.2, A28), en haut de l'Historique. Lecture seule des réponses, sessions et lectures
   déjà chargées. Indicateurs descriptifs : ce n'est pas une probabilité de réussite à l'examen. */
function progressOverview() {
  const fr = getLang() === "fr", L = (a, b) => (fr ? a : b);
  const qs = state.questions, seen = qs.filter(q => state.latest.has(q.id)), ok = seen.filter(q => state.latest.get(q.id).is_correct).length;
  const reads = rdList().filter(x => !x.del), finished = reads.filter(x => x.i >= x.n).length;
  const n = examDaysLeft(), d = examDate();
  const chs = REVISION.map(r => r.id).filter(id => chById(id)).map(id => ({ id, ...chapterStats(id) }));
  const weak = chs.filter(c => c.seen >= 5).sort((a, b) => pct(a.ok, a.seen) - pct(b.ok, b.seen)).slice(0, 3);
  const unseen = chs.filter(c => !c.seen).slice(0, 3);
  const tile = (v, lbl) => `<div class="pg-tile"><b class="mono">${v}</b><span class="muted small">${lbl}</span></div>`;
  const bar = c => {
    const cov = pct(c.seen, c.total), rate = c.seen ? pct(c.ok, c.seen) : 0;
    return `<div class="pg-row"><span class="mono pg-ch">${esc(chLabel(c.id))}</span>
      <span class="pg-name">${esc(chTitle(chById(c.id)) || "")}</span>
      <span class="pg-bars" title="${L(`Vues ${cov} % · réussite ${rate} %`, `Seen ${cov}% · correct ${rate}%`)}"><span class="rd-bar pg-cov"><span style="width:${cov}%"></span></span><span class="rd-bar pg-rate"><span style="width:${rate}%"></span></span></span>
      <span class="mono small ${c.seen ? (rate >= PASS ? "accent" : "danger") : "muted"}">${c.seen ? rate + " %" : "–"}</span></div>`;
  };
  return `<section class="rd-box pg-box">
    <h2 class="rd-head"><span class="mono accent">📈</span> ${L("Progression", "Progress")}</h2>
    <div class="pg-tiles">
      ${tile(`${seen.length}/${qs.length}`, L("questions vues", "questions seen"))}
      ${tile(seen.length ? pct(ok, seen.length) + " %" : "–", L("bonnes réponses (dernière réponse)", "correct (latest answer)"))}
      ${tile(String(finished), L("lectures terminées", "readings finished"))}
      ${tile(d && n >= 0 ? "J-" + n : "–", L("avant l'examen", "to the exam"))}
    </div>
    ${weak.length ? `<p class="small"><b>${L("À travailler en priorité", "Work on first")}</b> : ${weak.map(c => `${esc(chLabel(c.id))} (${pct(c.ok, c.seen)} %)`).join(", ")}</p>` : ""}
    ${unseen.length ? `<p class="small muted">${L("Jamais entraînés", "Never practised")} : ${unseen.map(c => esc(chLabel(c.id))).join(", ")}</p>` : ""}
    <div class="pg-list">${chs.map(bar).join("")}</div>
    <p class="muted small">${L("Barre du haut : part des questions du chapitre déjà vues. Barre du bas : bonnes réponses parmi elles. Ce sont des repères, pas une probabilité de réussite.", "Top bar: share of the chapter's questions seen. Bottom bar: correct answers among them. These are guides, not a probability of passing.")}</p>
  </section>`;
}
/* Rapport par chapitre (3.2, A21), sous le score, quand le quiz couvre au moins deux chapitres (examen blanc, sélection…).
   Chapitre d'une question : celui du Study Guide, sinon le chapitre estimé par « À revoir » (mots-clés des fiches).
   Les chapitres les plus faibles d'abord, avec un lien vers la fiche. Lecture seule : rien n'est enregistré. */
function resByChapter(r) {
  const fr = getLang() === "fr", by = new Map();
  for (const d of r.details) {
    let dom = (chById(d.q.chapter_id) || {}).domain || null;
    if (!dom) try { dom = impExtracts(d.q).domain || null; } catch { dom = null; }
    const k = dom || 0, g = by.get(k) || { n: 0, ok: 0 };
    g.n++; if (d.ok) g.ok++; by.set(k, g);
  }
  if (by.size < 2) return "";
  const per = r.total ? Math.round(r.duration / r.total) : 0;
  const rowsH = [...by.entries()].sort((a, b) => pct(a[1].ok, a[1].n) - pct(b[1].ok, b[1].n) || b[1].n - a[1].n).map(([dom, g]) => {
    const id = 600 + dom, rev = dom && REVISION.some(x => x.id === id), p = pct(g.ok, g.n);
    const name = dom ? `${chLabel(id)} · ${chTitle(chById(id)) || ""}` : (fr ? "Sans chapitre identifié" : "No chapter found");
    return `<div class="rd-row res-ch">
      <div class="rd-info"><div class="rd-title">${esc(name)}</div>
        <div class="rd-meta"><span class="rd-bar"><span style="width:${p}%"></span></span><span class="mono ${p >= PASS ? "accent" : "danger"}">${g.ok}/${g.n} · ${p} %</span></div></div>
      ${rev && g.ok < g.n ? `<div class="rd-act"><button class="btn btn-ghost btn-xs" data-res-rev="${id}">${fr ? "📖 Relire la fiche" : "📖 Read the sheet"}</button></div>` : ""}
    </div>`;
  }).join("");
  return `<section class="rd-box res-chapters">
    <h2 class="rd-head"><span class="mono accent">📊</span> ${fr ? "Résultat par chapitre" : "Score by chapter"}</h2>
    <p class="muted small">${fr ? `Les plus faibles d'abord. Temps moyen : ${per} s par question.` : `Weakest first. Average time: ${per} s per question.`}</p>
    <div class="rd-list">${rowsH}</div></section>`;
}

// ------------------------------------------------------------------ history
function renderHistory() {
  state.view = "history"; renderNav();
  const rows = state.attempts.map(a => {
    const s = pct(a.correct, a.total);
    return `<tr><td class="mono">${fmtDate(a.created_at)}</td><td>${esc(t("type." + a.mode))}${a.chapter_id ? ` · ${chLabel(a.chapter_id)}` : ""}</td>
      <td class="mono">${a.correct}/${a.total}</td><td class="mono ${s >= PASS ? "accent" : "danger"}">${s}%</td><td class="mono">${fmtTime(a.duration_s || 0)}</td></tr>`;
  }).join("");
  const chRows = state.chapters.filter(c => certOf(secOf(c.id)) === secCert()).map(c => {
    const s = chapterStats(c.id);
    return `<tr><td class="mono">${chLabel(c.id)}</td><td>${esc(chTitle(c))}</td><td class="mono">${s.seen}/${s.total}</td>
      <td class="mono">${s.seen ? pct(s.ok, s.seen) + "%" : "–"}</td><td class="mono">${s.best >= 0 ? s.best + "%" : "–"}</td></tr>`;
  }).join("");
  app.innerHTML = `
  <section>
    <div class="row between"><h1 class="mono">${esc(t("hist.title"))}</h1><button class="btn btn-ghost" id="btn-home">${esc(t("hist.back"))}</button></div>
    ${progressOverview()}
    <h2 class="mono section-title">${esc(t("hist.byChapter"))}</h2>
    <div class="table-wrap"><table><thead><tr><th>#</th><th>${esc(t("hist.colChapter"))}</th><th>${esc(t("hist.colSeen"))}</th><th>${esc(t("hist.colRate"))}</th><th>${esc(t("hist.colBest"))}</th></tr></thead><tbody>${chRows}</tbody></table></div>
    <h2 class="mono section-title">${esc(t("hist.sessions"))}</h2>
    ${rows ? `<div class="table-wrap"><table><thead><tr><th>${esc(t("hist.colDate"))}</th><th>${esc(t("hist.colType"))}</th><th>${esc(t("hist.colScore"))}</th><th>%</th><th>${esc(t("hist.colTime"))}</th></tr></thead><tbody>${rows}</tbody></table></div>` : `<p class="muted">${esc(t("hist.none"))}</p>`}
    <p class="reset-zone"><button class="btn btn-danger btn-sm" id="btn-reset">${esc(t("hist.reset"))}</button></p>
  </section>`;
  document.getElementById("btn-home").onclick = () => go("");
  document.getElementById("btn-reset").onclick = async () => {
    if (!confirm(t("hist.resetConfirm"))) return;
    try { await state.store.resetProgress(state.attempts.map(a => a.id)); await refreshProgress(); toast(t("hist.resetDone"), "ok"); renderHistory(); }
    catch (e) { toast(e.message, "err"); }
  };
}

// ------------------------------------------------------------------ keyboard
function onKey(e) {
  if (!state.quiz || location.hash !== "#/quiz") return;
  if (e.target.matches("input, select, textarea") || e.ctrlKey || e.metaKey || e.altKey) return;
  const k = e.key.toUpperCase();
  if (/^[A-K]$/.test(k)) { e.preventDefault(); toggle(k); return; }
  if (k === "M") { e.preventDefault(); toggleFlag(state.quiz.questions[state.quiz.i].id); return; }
  if (e.key === "Enter") {
    e.preventDefault();
    const btn = document.getElementById("btn-check") || document.getElementById("btn-next") || document.getElementById("btn-finish");
    if (btn && !btn.disabled) btn.click();
  }
  if (e.key === "ArrowRight") { const b = document.getElementById("btn-next"); if (b) b.click(); }
  if (e.key === "ArrowLeft") { const b = document.getElementById("btn-prev"); if (b && !b.disabled) b.click(); }
}

boot();
