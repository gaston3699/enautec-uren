// Kleine hulpfuncties voor de schermen.
/** Tekst om te zoeken: kleine letters, zonder accenten (é → e) */
export const plain = (s) => String(s ?? '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
/** Zoekwoorden uit wat er getypt is (zonder accenten) */
export const queryWords = (q) => plain(q).split(/\s+/).filter(Boolean);
/** Komen alle zoekwoorden ergens in de tekst voor (ook midden in een woord: "goot" → "kabelgoot")? */
// Spaties, streepjes en schuine strepen tellen niet: "4P25A" vindt ook "4P 25A" en "4P-25A";
// en een woord van cijfers en letters ook als die stukken los staan ("4P25A" → "4P C25A").
const SEP = /[\s\-/_.]+/g;
// "4p25a" → "4p" en "25a": telkens een getal met de letters erachter
const parts = (w) => w.match(/\d+(?:,\d+)?[a-z]*|[a-z]+/g) ?? [w];
export const hasWords = (text, words) => {
  const h = plain(text);
  let tight = null;
  return words.every((w) => {
    if (h.includes(w)) return true;
    tight ??= h.replace(SEP, '');
    if (tight.includes(w.replace(SEP, ''))) return true;
    const p = parts(w);
    return p.length > 1 && p.every((x) => h.includes(x));
  });
};

export const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/** Eerste echte eenheid van de gegeven waarden; niets ingevuld (of enkel een cijfer of streepje) = "st" */
export const unitOr = (...units) => units.map((u) => String(u ?? '').trim()).find((u) => /[a-z²³%]/i.test(u)) ?? 'st';

export const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);

let toastTimer;
export function toast(msg, kind = '', action = null) {
  let el = document.getElementById('toast');
  if (!el) {
    el = document.createElement('div');
    el.id = 'toast';
    el.setAttribute('role', 'status');
    document.body.append(el);
  }
  el.className = `show ${kind}`;
  el.textContent = msg;
  // optioneel een knop in de melding, bv. "Ongedaan maken"
  if (action) {
    const b = document.createElement('button');
    b.type = 'button'; b.className = 'toast-act'; b.textContent = action.label;
    b.onclick = () => { el.className = ''; action.fn(); };
    el.append(' ', b);
  }
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.className = ''; }, action ? 5000 : 3500);
}

/** Actieve (niet-verwijderde) records */
export const alive = (list = []) => list.filter((x) => !x.deleted);

export const byName = (a, b) => String(a.name ?? '').localeCompare(String(b.name ?? ''), 'nl');

/** Id van een samengevoegd project/klant doorverwijzen naar het bestaande (merged_into) */
export function resolveId(list = [], id) {
  let cur = id;
  for (let i = 0; i < 5 && cur; i++) {
    const r = list.find((x) => x.id === cur);
    if (!r?.merged_into) break;
    cur = r.merged_into;
  }
  return cur;
}

export function projectLabel(p, master) {
  if (!p) return '';
  if (p.merged_into) p = master.projects.find((x) => x.id === resolveId(master.projects, p.id)) ?? p;
  const c = master.customers.find((x) => x.id === resolveId(master.customers, p.customer_id));
  return [c?.name, p.code, p.name].filter(Boolean).join(' · ') + (p.pending || c?.pending ? ' (nieuw)' : '');
}

/** Initialen: eerste letter van de voornaam en van de achternaam ("Wouter Vanthuyne" → "WV", "Jan Van den Berg" → "JV") */
export const initials = (n) => {
  const w = String(n ?? '').trim().split(/\s+/).filter(Boolean);
  if (!w.length) return '';
  // achternaam = alles na de voornaam (bv. "Van den Berg"): eerste letter daarvan
  return (w[0][0] + (w[1]?.[0] ?? '')).toUpperCase();
};

/**
 * Keuzelijst met personen (zoals iOS): dicht toont ze de initialen van wie gekozen is,
 * open een lijst met per naam een schakelaar. Gekozen namen worden geel geaccentueerd.
 * people: [{ value, label, short? }]; selected: Set of array van values.
 * De schakelaars zijn gewone checkboxes (name, value), dus bestaande code die
 * `input:checked` leest blijft werken.
 */
export function personPickHtml({ id = '', name = '', people = [], selected = [], label = 'Personen', empty = 'Niemand gekozen' }) {
  const sel = new Set(selected);
  return `<details class="person-pick" ${id ? `id="${esc(id)}"` : ''} data-empty="${esc(empty)}">
    <summary aria-label="${esc(label)}"><span class="pp-label">${esc(label)}</span><span class="pp-sum">${pickSummary(people.filter((p) => sel.has(p.value)), empty)}</span><span class="chev" aria-hidden="true">›</span></summary>
    <div class="pp-list" role="group" aria-label="${esc(label)}">
      ${people.length > LIST_SEARCH_MIN ? listFilterHtml('.pp-row', '🔍 Zoek een naam…', '.pp-list') : ''}
      ${people.map((p) => `<label class="pp-row ${sel.has(p.value) ? 'on' : ''}" data-short="${esc(p.short ?? initials(p.label))}"><span>${esc(p.label)}</span>
        <input type="checkbox" class="ios-switch" ${name ? `name="${esc(name)}"` : ''} value="${esc(p.value)}" ${sel.has(p.value) ? 'checked' : ''}></label>`).join('')}
    </div></details>`;
}
// hoogstens 3 initialen, daarna "+N" (zo blijft de knop even breed en springt hij niet weg)
const pickSummary = (on, empty) => (on.length
  ? on.slice(0, on.length > 3 ? 2 : 3).map((p) => `<b class="pp-ini">${esc(p.short ?? initials(p.label))}</b>`).join('')
    + (on.length > 3 ? `<b class="pp-ini more">+${on.length - 2}</b>` : '')
  : `<span class="muted">${esc(empty)}</span>`);

// samenvatting (initialen) en accent bijwerken bij elke schakelaar; dicht bij tikken ernaast
if (typeof document !== 'undefined') {
  document.addEventListener('change', (e) => {
    const box = e.target.closest?.('.person-pick');
    if (!box) return;
    box.querySelectorAll('.pp-row').forEach((r) => r.classList.toggle('on', r.querySelector('input').checked));
    const on = [...box.querySelectorAll('.pp-row.on')].map((r) => ({ short: r.dataset.short }));
    box.querySelector('.pp-sum').innerHTML = pickSummary(on, box.dataset.empty);
  }, true);
  document.addEventListener('click', (e) => {
    document.querySelectorAll('.person-pick[open]').forEach((d) => { if (!d.contains(e.target)) d.open = false; });
  });
}

// ---------- Zoeken in lange lijsten ----------
/** Vanaf zoveel keuzes krijgt een lijst een zoekveld */
export const LIST_SEARCH_MIN = 8;
const norm = (t) => String(t ?? '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
/** Past de tekst bij de zoekterm? (alle woorden moeten erin staan, hoofdletters en accenten tellen niet) */
export const matchesQuery = (text, q) => { const t = norm(text); return norm(q).split(/\s+/).filter(Boolean).every((w) => t.includes(w)); };
/** Zoekveld dat de elementen `items` (binnen de dichtste `root`, anders de ouder) filtert terwijl je typt */
export const listFilterHtml = (items, placeholder = '🔍 Zoeken…', root = '') =>
  `<input type="search" class="list-filter" data-items="${esc(items)}" ${root ? `data-root="${esc(root)}"` : ''} placeholder="${esc(placeholder)}" autocomplete="off" aria-label="Zoeken">`;

function applyListFilter(f) {
  const root = f.dataset.root ? f.closest(f.dataset.root) : f.parentElement;
  for (const it of root?.querySelectorAll(f.dataset.items) ?? []) {
    // tussentitels in een tabel (enkel th) blijven staan
    it.hidden = !(it.matches('[data-always]') || (it.tagName === 'TR' && !it.querySelector(':scope > td')) || matchesQuery(it.textContent, f.value));
  }
}

/**
 * Elke tabel met meer dan 10 rijen krijgt een zoekveld erboven (overal in de app, ook bij de werknemer).
 * Wordt de tabel opnieuw getekend, dan blijft het zoekveld (en wat erin staat) gewoon werken.
 */
let tfSeq = 0;
function enhanceTables() {
  for (const t of document.querySelectorAll('table:not([data-tf]):not(.fb-table):not(.cmp-table)')) {
    if ((t.tBodies[0]?.rows.length ?? 0) <= 10) continue;
    t.dataset.tf = '1';
    if (!t.id) t.id = `tf${++tfSeq}`;
    let f = t.previousElementSibling;
    if (!f?.classList.contains('table-filter')) {
      f = document.createElement('input');
      f.type = 'search';
      f.className = 'list-filter table-filter';
      f.placeholder = '🔍 Zoeken in deze lijst…';
      f.autocomplete = 'off';
      f.setAttribute('aria-label', 'Zoeken in de tabel');
      f.dataset.root = 'body';
      t.before(f);
    }
    f.dataset.items = `#${t.id} > tbody > tr`;
    if (f.value) applyListFilter(f);
  }
}

/**
 * Keuzelijsten met veel keuzes (projecten, klanten, werknemers, …): tikken opent een lijst met bovenaan
 * een zoekveld. Het gewone <select> blijft eronder bestaan (waarde en "change" zoals altijd), dus alle
 * bestaande code werkt verder. Korte lijsten en <select data-native> blijven gewone keuzelijsten.
 */
const SELECT_SEARCH_MIN = 10;
const wantsSearch = (s) => s?.tagName === 'SELECT' && !s.multiple && !s.disabled && !s.hasAttribute('data-native') && s.options.length > SELECT_SEARCH_MIN;

export function openSelectSearch(sel) {
  if (document.querySelector('.sel-sheet')) return;
  const title = sel.getAttribute('aria-label') || sel.closest('label')?.querySelector('span')?.textContent?.trim() || 'Kiezen';
  const opts = [...sel.options].map((o, i) => ({ i, v: o.value, t: o.textContent.trim(), dis: o.disabled, grp: o.parentElement?.tagName === 'OPTGROUP' ? o.parentElement.label : '' }));
  const wrap = document.createElement('div');
  wrap.className = 'modal-backdrop sel-backdrop';
  wrap.innerHTML = `<div class="modal sel-sheet" role="dialog" aria-modal="true" aria-label="${esc(title)}">
    <div class="sel-head"><h2>${esc(title)}</h2><button type="button" class="link" data-a="close">Sluiten</button></div>
    <input type="search" class="sel-q" placeholder="🔍 Typ om te zoeken…" autocomplete="off" aria-label="Zoeken">
    <div class="sel-list" role="listbox"></div></div>`;
  const list = wrap.querySelector('.sel-list');
  const q = wrap.querySelector('.sel-q');
  const draw = () => {
    const term = q.value.trim();
    // lege keuze ("— kies —") enkel zonder zoekterm; acties zoals "+ Nieuw project…" altijd onderaan
    const hits = opts.filter((o) => !o.dis && !o.v.startsWith('__') && (term ? o.v && matchesQuery(`${o.t} ${o.grp}`, term) : true));
    const acts = opts.filter((o) => !o.dis && o.v.startsWith('__'));
    let grp = null;
    const rows = [];
    for (const o of hits.slice(0, 300)) {
      if (o.grp && o.grp !== grp) { grp = o.grp; rows.push(`<div class="sel-grp">${esc(grp)}</div>`); }
      rows.push(`<button type="button" class="sel-opt ${o.i === sel.selectedIndex ? 'on' : ''}" role="option" data-i="${o.i}">${esc(o.t || '—')}</button>`);
    }
    if (hits.length > 300) rows.push(`<p class="muted small sel-more">Nog ${hits.length - 300} andere: typ verder om te verfijnen.</p>`);
    if (!hits.length) rows.push('<p class="muted small sel-more">Niets gevonden.</p>');
    for (const o of acts) rows.push(`<button type="button" class="sel-opt sel-act" role="option" data-i="${o.i}">${esc(o.t)}</button>`);
    list.innerHTML = rows.join('');
  };
  const close = () => { wrap.remove(); document.removeEventListener('keydown', onKey, true); };
  const choose = (i) => {
    close();
    if (sel.selectedIndex === i) return;
    sel.selectedIndex = i;
    sel.dispatchEvent(new Event('input', { bubbles: true }));
    sel.dispatchEvent(new Event('change', { bubbles: true }));
  };
  const onKey = (e) => {
    if (e.key === 'Escape') { e.preventDefault(); close(); sel.focus(); }
    else if (e.key === 'Enter' && document.activeElement === q) { e.preventDefault(); const first = list.querySelector('.sel-opt'); if (first) choose(Number(first.dataset.i)); }
    else if (e.key === 'ArrowDown' && document.activeElement === q) { e.preventDefault(); list.querySelector('.sel-opt')?.focus(); }
  };
  wrap.addEventListener('click', (e) => {
    if (e.target === wrap || e.target.closest('[data-a=close]')) return close();
    const b = e.target.closest('.sel-opt');
    if (b) choose(Number(b.dataset.i));
  });
  q.addEventListener('input', draw);
  document.addEventListener('keydown', onKey, true);
  draw();
  document.body.append(wrap);
  sel.blur();
  // op een computer meteen typen; op de gsm eerst de lijst zien (het klavier komt bij een tik op het zoekveld)
  if (!matchMedia('(pointer: coarse)').matches) q.focus();
  list.querySelector('.sel-opt.on')?.scrollIntoView({ block: 'center' });
}

if (typeof document !== 'undefined') {
  document.addEventListener('input', (e) => { if (e.target.classList?.contains('list-filter')) applyListFilter(e.target); }, true);
  // keuzelijsten met zoekveld: tik (gsm), klik (computer) of Enter/spatie (toetsenbord)
  let touch0 = null;
  let touchAt = 0;
  document.addEventListener('touchstart', (e) => {
    const s = e.target.closest?.('select');
    touch0 = wantsSearch(s) ? { s, x: e.touches[0].clientX, y: e.touches[0].clientY } : null;
  }, { capture: true, passive: true });
  document.addEventListener('touchend', (e) => {
    if (!touch0) return;
    const t = e.changedTouches[0];
    const { s, x, y } = touch0;
    touch0 = null;
    touchAt = Date.now();
    if (Math.hypot(t.clientX - x, t.clientY - y) > 10) return;
    e.preventDefault();
    openSelectSearch(s);
  }, { capture: true, passive: false });
  document.addEventListener('mousedown', (e) => {
    const s = e.target.closest?.('select');
    if (!wantsSearch(s) || e.button !== 0) return;
    e.preventDefault();
    if (Date.now() - touchAt < 800) return; // al geopend via de tik
    openSelectSearch(s);
  }, true);
  document.addEventListener('keydown', (e) => {
    if (!wantsSearch(e.target) || !(e.key === 'Enter' || e.key === ' ' || (e.altKey && e.key === 'ArrowDown'))) return;
    e.preventDefault();
    openSelectSearch(e.target);
  }, true);
  // tabellen: na elke wijziging van de pagina nagaan of er een lange tabel bijkwam
  let tfPending = false;
  const schedule = () => { if (tfPending) return; tfPending = true; requestAnimationFrame(() => { tfPending = false; enhanceTables(); }); };
  const startObs = () => { new MutationObserver(schedule).observe(document.body, { childList: true, subtree: true }); schedule(); };
  if (document.body) startObs(); else document.addEventListener('DOMContentLoaded', startObs);
}

// ---------- Instellingen zoals iOS ----------
/** Groep afgeronde rijen, met grijze titel erboven en kleine uitleg eronder (beide mogen leeg) */
export const iosGroup = (rows, { header = '', footer = '' } = {}) => (rows.filter(Boolean).length
  ? `<div class="ios-group-wrap">${header ? `<h3 class="ios-head">${header}</h3>` : ''}<ul class="ios-group">${rows.filter(Boolean).join('')}</ul>${footer ? `<p class="ios-foot">${footer}</p>` : ''}</div>` : '');
/**
 * Eén rij: gekleurd vierkant icoon, label, waarde rechts (grijs) en › (link), of een schakelaar.
 * toggle: HTML-attributen voor de checkbox (bv. 'data-pref="counters" checked').
 */
export function iosRow({ icon = '', color = '#8e8e93', label, value = '', href = '', act = '', toggle = null, danger = false, sub = '' }) {
  const ico = icon ? `<span class="ios-ico" style="background:${color}" aria-hidden="true">${icon}</span>` : '';
  const text = `<span class="ios-label ${danger ? 'danger' : ''}">${label}${sub ? `<small>${sub}</small>` : ''}</span>`;
  if (toggle != null) return `<li><label class="ios-row">${ico}${text}<input type="checkbox" class="ios-switch" ${toggle}></label></li>`;
  const tail = `${value ? `<span class="ios-value">${value}</span>` : ''}${href || act ? '<span class="ios-chev" aria-hidden="true">›</span>' : ''}`;
  if (href) return `<li><a class="ios-row" href="${esc(href)}">${ico}${text}${tail}</a></li>`;
  if (act) return `<li><button type="button" class="ios-row" data-act="${esc(act)}">${ico}${text}${tail}</button></li>`;
  return `<li><div class="ios-row">${ico}${text}${tail}</div></li>`;
}
/** Kop van een subpagina: terugknop (‹ Vorige) en grote titel */
export const iosPageHead = (title, back, backLabel) => `<a class="ios-back" href="${esc(back)}"><span aria-hidden="true">‹</span> ${esc(backLabel)}</a>
  <h1 class="page-title">${title}</h1>`;

/**
 * Uitklapblok (standaard dicht). De open/dicht-stand wordt onthouden per sleutel, ook als het scherm
 * opnieuw getekend wordt. group: blokken met dezelfde groep gedragen zich als accordeon (één tegelijk open).
 */
const foldState = new Map();
/** persist: open/dicht ook onthouden na het sluiten van de app (op dit toestel) */
const FOLDS = 'enautec.folds';
const savedFolds = () => { try { return JSON.parse(localStorage.getItem(FOLDS) || '{}'); } catch { return {}; } };
export function fold(key, title, body, { open = false, force = false, group = '', extra = '', cls = '', persist = false } = {}) {
  if (force) foldState.set(key, true);
  if (persist && !foldState.has(key)) { const v = savedFolds()[key]; if (typeof v === 'boolean') foldState.set(key, v); }
  const isOpen = foldState.has(key) ? foldState.get(key) : open;
  return `<details class="fold ${cls}" data-fold="${esc(key)}"${persist ? ' data-persist' : ''} ${group ? `data-group="${esc(group)}"` : ''} ${isOpen ? 'open' : ''}>
    <summary><span class="fold-title">${title}</span>${extra ? `<span class="fold-extra">${extra}</span>` : ''}<span class="chev" aria-hidden="true">›</span></summary>
    <div class="fold-body">${body}</div></details>`;
}
if (typeof document !== 'undefined') {
  document.addEventListener('toggle', (e) => {
    const d = e.target;
    if (!d.matches?.('details.fold')) return;
    foldState.set(d.dataset.fold, d.open);
    if (d.hasAttribute('data-persist')) { try { localStorage.setItem(FOLDS, JSON.stringify({ ...savedFolds(), [d.dataset.fold]: d.open })); } catch { /* geblokkeerd */ } }
    if (d.open && d.dataset.group) {
      document.querySelectorAll(`details.fold[data-group="${CSS.escape(d.dataset.group)}"][open]`).forEach((o) => { if (o !== d) o.open = false; });
    }
  }, true);
}

/**
 * i-icoontje (zoals iOS) met extra uitleg: tikken toont de tekst in een ballonnetje.
 * Alle uitleg hoort hierachter, niet als losse tekst op het scherm.
 */
export const info = (text, label = 'Meer uitleg') => (text
  ? `<button type="button" class="info-i" data-info="${esc(text)}" aria-label="${esc(label)}">i</button>` : '');

if (typeof document !== 'undefined') {
  let pop = null;
  const closePop = () => { pop?.remove(); pop = null; };
  document.addEventListener('click', (e) => {
    const b = e.target.closest?.('.info-i');
    if (!b) { if (pop && !pop.contains(e.target)) closePop(); return; }
    e.preventDefault(); e.stopPropagation();
    const same = pop?.dataset.for === b.dataset.info;
    closePop();
    if (same) return;
    pop = document.createElement('div');
    pop.className = 'info-pop';
    pop.setAttribute('role', 'tooltip');
    pop.dataset.for = b.dataset.info;
    pop.textContent = b.dataset.info;
    document.body.append(pop);
    const r = b.getBoundingClientRect();
    const w = pop.offsetWidth; const h = pop.offsetHeight;
    const left = Math.max(12, Math.min(window.innerWidth - w - 12, r.left + r.width / 2 - 24));
    const below = r.bottom + 10 + h < window.innerHeight || r.top < h + 20;
    pop.classList.toggle('up', !below);
    pop.style.left = `${left + window.scrollX}px`;
    pop.style.top = `${(below ? r.bottom + 10 : r.top - h - 10) + window.scrollY}px`;
    pop.style.setProperty('--ax', `${Math.max(10, r.left + r.width / 2 - left - 6)}px`);
  }, true);
  window.addEventListener('hashchange', closePop);
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closePop(); });
}

export async function copyText(text, done = 'Gekopieerd') {
  try { await navigator.clipboard.writeText(text); toast(done, 'ok'); } catch { copyBox(text); }
}

/** Kopiëren lukt niet (oudere browser): de tekst geselecteerd in een venster, zelf kopiëren */
export function copyBox(text, title = 'Kopieer deze tekst') {
  const wrap = document.createElement('div');
  wrap.className = 'modal-backdrop';
  wrap.innerHTML = `<div class="modal" role="dialog" aria-modal="true" aria-labelledby="cbTitle">
    <h2 id="cbTitle">${esc(title)}</h2>
    <textarea rows="3" readonly>${esc(text)}</textarea>
    <p class="muted small">Houd de tekst ingedrukt (of Ctrl+C) en kies Kopiëren.</p>
    <div class="row modal-actions"><button class="primary" data-a="ok">Klaar</button></div></div>`;
  const close = () => { wrap.remove(); document.removeEventListener('keydown', onKey); };
  const onKey = (e) => { if (e.key === 'Escape') close(); };
  wrap.addEventListener('click', (e) => { if (e.target === wrap || e.target.closest('[data-a=ok]')) close(); });
  document.addEventListener('keydown', onKey);
  document.body.append(wrap);
  const ta = wrap.querySelector('textarea');
  ta.focus(); ta.select();
}

export async function sha256(text) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Materiaalregel: naam | aantal | eenheid op één regel (lange namen lopen door op een tweede regel).
 * Overal dezelfde: Dag (gebruikt materiaal) en Materiaal nodig (planning). Wissen = opzij vegen.
 * opts: { desc, qty, unit, list, idx, cls, del, readonly, extra }
 */
export function matRowHtml({ desc = '', qty = '', unit = '', list = '', idx = '', cls = '', del = 'del-mat', readonly = false, extra = '', mf = true, own = null } = {}) {
  const dis = readonly ? 'disabled' : '';
  const f = (k) => (mf ? ` data-mf="${k}"` : '');
  return `<div class="mat-swipe${readonly ? '' : ' can-swipe'}${cls ? ` ${cls}` : ''}" data-m="${idx}"><span class="mat-del-bg" aria-hidden="true"><span>Wissen</span><span>Wissen</span></span>
    <div class="mat" data-m="${idx}">
    <label class="mat-name-cell"><span class="mat-name" aria-hidden="true">${esc(desc ?? '')}</span><input class="mat-desc${cls === 'need-row' ? ' nd-desc' : ''}"${list ? ` list="${list}"` : ''}${f('description')} placeholder="Artikel of omschrijving" enterkeyhint="next" value="${esc(desc ?? '')}" aria-label="Artikel" autocomplete="off" ${dis}></label>
    <input class="mat-qty${cls === 'need-row' ? ' nd-qty' : ''}" type="number" inputmode="decimal" step="any" min="0"${f('qty')} placeholder="1" value="${qty ?? ''}" aria-label="Aantal" enterkeyhint="enter" ${dis}>
    <input class="mat-unit${cls === 'need-row' ? ' nd-unit' : ''}"${f('unit')} placeholder="st" value="${esc(unit ?? '')}" aria-label="Eenheid" ${dis}>
    ${own === null ? '' : `<button type="button" class="mat-own${own ? ' on' : ''}" data-act="own-mat" aria-pressed="${own ? 'true' : 'false'}" title="Eigen materiaal (zelf aangerekend)" aria-label="Eigen materiaal" ${dis}><span aria-hidden="true">${own ? '✓ eigen' : 'eigen'}</span></button>`}
    ${readonly ? '' : `<button type="button" class="mat-del-a11y" data-act="${del}" aria-label="Verwijderen" tabindex="-1">✕</button>`}
    ${extra}
  </div></div>`;
}

/**
 * Een bestand op een vak slepen (computer). Het vak licht op tijdens het slepen; bij loslaten
 * krijgt onFile(file) het eerste bestand. Op de gsm blijft "Kies bestand" werken.
 */
export function dropFile(zone, onFile, { accept = /\.(xlsx|csv|txt)$/i } = {}) {
  if (!zone) return;
  let depth = 0;
  const hasFiles = (e) => [...(e.dataTransfer?.types ?? [])].includes('Files');
  zone.addEventListener('dragenter', (e) => { if (!hasFiles(e)) return; e.preventDefault(); depth++; zone.classList.add('drop-on'); });
  zone.addEventListener('dragover', (e) => { if (!hasFiles(e)) return; e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; });
  zone.addEventListener('dragleave', () => { if (--depth <= 0) { depth = 0; zone.classList.remove('drop-on'); } });
  zone.addEventListener('drop', (e) => {
    if (!hasFiles(e)) return;
    // al opgevangen door een kleinere zone erin (bv. één leverancier binnen de kaart Prijslijsten)
    if (e.defaultPrevented) { depth = 0; zone.classList.remove('drop-on'); return; }
    e.preventDefault();
    depth = 0;
    zone.classList.remove('drop-on');
    const file = e.dataTransfer.files[0];
    if (!file) return;
    if (accept && !accept.test(file.name)) { toast('Sleep een Excel- (.xlsx) of CSV-bestand.', 'err'); return; }
    onFile(file);
  });
}

/** ⊕ Materiaal toevoegen (zelfde stijl als bij Mee te nemen) */
export const matAddHtml = (act = 'add-mat', attrs = '') => `<button type="button" class="mat-add" data-act="${act}" ${attrs}><span class="need-plus" aria-hidden="true">+</span>Materiaal toevoegen</button>`;

/**
 * Een materiaalregel naar links of rechts vegen om hem te wissen (zoals in Mail op de iPhone).
 * Verder dan een derde van de breedte (of snel genoeg) = wissen, anders terug op zijn plaats.
 * onDelete(box) krijgt het .mat-swipe-element van de geveegde regel.
 */
export function wireSwipe(el, onDelete) {
  if (el._swipe) for (const [t, f] of el._swipe) el.removeEventListener(t, f, true);
  let s = null;
  const reset = (row) => { row.style.transition = 'transform .2s'; row.style.transform = ''; };
  const down = (e) => {
    const box = e.target.closest('.mat-swipe.can-swipe');
    if (!box || e.target.closest('select') || (e.pointerType === 'mouse' && e.button !== 0)) return;
    s = { box, row: box.querySelector('.mat, .swipe-row'), x0: e.clientX, y0: e.clientY, t0: Date.now(), dx: 0, mode: null, id: e.pointerId };
  };
  const move = (e) => {
    if (!s || e.pointerId !== s.id) return;
    const dx = e.clientX - s.x0, dy = e.clientY - s.y0;
    if (!s.mode) {
      if (Math.abs(dx) > 10 && Math.abs(dx) > Math.abs(dy) * 1.3) {
        s.mode = 'h';
        s.box.classList.add('swiping');
        // de regel krijgt de kleur van zijn blok, zodat het rode vlak er netjes onder schuift
        for (let p = s.box.parentElement; p; p = p.parentElement) {
          const bg = getComputedStyle(p).backgroundColor;
          if (bg && bg !== 'transparent' && !/rgba\(.*,\s*0\)$/.test(bg)) { s.row.style.background = bg; break; }
        }
        try { s.box.setPointerCapture(e.pointerId); } catch { /* oude browser */ }
        if (s.box.contains(document.activeElement)) document.activeElement.blur();
      } else if (Math.abs(dy) > 10) { s = null; return; }
      else return;
    }
    e.preventDefault();
    s.dx = dx;
    s.row.style.transition = 'none';
    s.row.style.transform = `translateX(${dx}px)`;
    s.box.classList.toggle('from-left', dx > 0);
    s.box.classList.toggle('armed', Math.abs(dx) > s.box.offsetWidth / 3);
  };
  const up = (e) => {
    if (!s || e.pointerId !== s.id) return;
    const { box, row, dx, mode, t0 } = s;
    s = null;
    if (mode !== 'h') return;
    // de klik die na het vegen volgt niet laten doorgaan (geen veld openen)
    const eat = (c) => { c.preventDefault(); c.stopPropagation(); };
    el.addEventListener('click', eat, { capture: true, once: true });
    setTimeout(() => el.removeEventListener('click', eat, true), 400);
    const w = box.offsetWidth;
    const fast = Math.abs(dx) > 60 && Math.abs(dx) / Math.max(1, Date.now() - t0) > 0.6;
    if (e.type === 'pointercancel' || (Math.abs(dx) < w / 3 && !fast)) {
      box.classList.remove('armed'); reset(row);
      setTimeout(() => { row.style.background = ''; box.classList.remove('swiping'); }, 220);
      return;
    }
    row.style.transition = 'transform .18s ease-in';
    row.style.transform = `translateX(${dx > 0 ? w : -w}px)`;
    box.style.height = `${box.offsetHeight}px`;
    setTimeout(() => { box.style.transition = 'height .15s'; box.style.height = '0px'; }, 170);
    setTimeout(() => onDelete(box), 330);
  };
  // de naam die over het veld staat meeschrijven tijdens het typen
  const typed = (e) => {
    if (!e.target.classList?.contains('mat-desc')) return;
    const nm = e.target.previousElementSibling;
    if (nm?.classList.contains('mat-name')) nm.textContent = e.target.value;
  };
  el._swipe = [['pointerdown', down], ['pointermove', move], ['pointerup', up], ['pointercancel', up], ['input', typed]];
  for (const [t, f] of el._swipe) el.addEventListener(t, f, true);
}
/**
 * Voorstellen tijdens het typen (zoals bij een zoekmachine): onder het tekstvak klapt een lijst open.
 * Werkt voor elk tekstvak in `root` dat aan `selector` voldoet, ook als de pagina opnieuw getekend wordt.
 * opts(input) → { search: async (tekst) → [{ label, sub, data }] of { items, note }, onPick(item, input), min = 2 }
 * note = korte uitleg onderaan de lijst (bv. offline, of dat er meer gevonden is); niet aan te tikken.
 * Pijltjes kiezen, Enter neemt het gekozen voorstel (anders gewoon Enter), Esc sluit.
 */
export function suggestOn(root, selector, opts) {
  if (!root) return;
  // opnieuw opgeroepen voor dezelfde plaats (bv. een andere offerte in hetzelfde scherm): de nieuwste opts gelden
  root._suggest ??= {};
  const first = !(selector in root._suggest);
  root._suggest[selector] = opts;
  if (!first) return;
  root.addEventListener('focusin', (e) => {
    const input = e.target.closest?.(selector);
    if (input && !input._sugg) attachSuggest(input, root._suggest[selector](input));
  });
}

function attachSuggest(input, { search, onPick, min = 2 }) {
  input._sugg = true;
  input.setAttribute('autocomplete', 'off');
  input.removeAttribute('list'); // geen gewone keuzelijst van de browser er nog eens onder
  let box = null; let items = []; let note = ''; let active = -1; let timer = null; let seq = 0;
  const close = () => { box?.remove(); box = null; items = []; note = ''; active = -1; };
  // zichtbaar deel van het scherm: op een gsm valt het toetsenbord eraf
  const view = () => { const v = globalThis.visualViewport; return v ? { top: v.offsetTop, bottom: v.offsetTop + v.height } : { top: 0, bottom: innerHeight }; };
  // De lijst staat altijd net ónder het tekstvak (nooit erboven of ervoor) en schuift mee met de pagina:
  // ze hangt in de pagina zelf (position: absolute), niet vast op het scherm.
  const place = () => {
    if (!box) return;
    if (!input.isConnected) { close(); return; } // scherm opnieuw getekend of verlaten
    const r = input.getBoundingClientRect();
    // bij een materiaalregel: zo breed als de hele regel (naam, aantal en eenheid)
    const a = (input.closest('.mat') ?? input).getBoundingClientRect();
    const w = Math.min(document.documentElement.clientWidth - 16, Math.max(a.width, 260));
    const vp = view();
    const below = vp.bottom - r.bottom - 12;
    Object.assign(box.style, {
      top: `${r.bottom + scrollY + 4}px`,
      left: `${Math.max(8, Math.min(a.left, document.documentElement.clientWidth - w - 8)) + scrollX}px`,
      width: `${w}px`,
      maxHeight: `${Math.max(160, Math.min(320, below))}px`,
    });
  };
  // te weinig plaats onder het vak (toetsenbord open): het vak naar boven schuiven, net onder de balk bovenaan
  const makeRoom = () => {
    const r = input.getBoundingClientRect();
    const vp = view();
    if (vp.bottom - r.bottom >= 240) return;
    const head = document.querySelector('body > header')?.getBoundingClientRect().bottom ?? 0;
    const dy = r.top - (vp.top + Math.max(0, head) + 12);
    if (dy > 0) scrollBy({ top: dy });
  };
  const draw = () => {
    if ((!items.length && !note) || document.activeElement !== input) { close(); return; }
    if (!box) {
      makeRoom();
      box = document.createElement('ul');
      box.className = 'sugg';
      box.setAttribute('role', 'listbox');
      // tikken op een voorstel: het tekstvak houdt de focus (geen toetsenbord dat sluit en weer opent)
      box.addEventListener('pointerdown', (e) => {
        e.preventDefault();
        const li = e.target.closest('[data-i]');
        if (li) pick(Number(li.dataset.i));
      });
      document.body.append(box);
    }
    box.innerHTML = items.map((x, i) => `<li role="option" data-i="${i}" class="${i === active ? 'on' : ''}"><b>${esc(x.label)}</b>${x.sub ? `<small>${esc(x.sub)}</small>` : ''}</li>`).join('')
      + (note ? `<li class="sugg-note" aria-disabled="true">${esc(note)}</li>` : '');
    place();
  };
  const pick = (i) => { const it = items[i]; close(); if (it) onPick(it, input); };
  input.addEventListener('input', () => {
    clearTimeout(timer);
    const q = input.value.trim();
    if (q.length < min) { close(); return; }
    const my = ++seq;
    timer = setTimeout(async () => {
      let r = [];
      try { r = await search(q); } catch { r = []; }
      if (my !== seq) return; // er werd intussen verder getypt
      items = Array.isArray(r) ? r : r?.items ?? []; note = Array.isArray(r) ? '' : r?.note ?? ''; active = -1; draw();
    }, 180);
  });
  input.addEventListener('keydown', (e) => {
    if (!box) return;
    if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && items.length) {
      e.preventDefault();
      active = (active + (e.key === 'ArrowDown' ? 1 : -1) + items.length + 1) % (items.length + 1);
      if (active === items.length) active = -1;
      draw();
    } else if (e.key === 'Enter' && active >= 0) {
      e.preventDefault(); e.stopPropagation(); pick(active);
    } else if (e.key === 'Escape') { e.stopPropagation(); close(); }
  });
  input.addEventListener('blur', () => setTimeout(() => { if (document.activeElement !== input) { seq++; close(); } }, 120));
  addEventListener('scroll', place, { passive: true, capture: true });
  addEventListener('resize', place);
  globalThis.visualViewport?.addEventListener('resize', place);
  globalThis.visualViewport?.addEventListener('scroll', place);
}
