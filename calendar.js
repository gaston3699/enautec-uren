// Planning in kalendervorm: dag, week (standaard) of maand.
//  - Werknemer: eigen planning. Route: #planning/<dag|week|maand>/<datum>
//  - Beheer (admin: true): iedereen, per project met de namen; dagen aantikken om te selecteren
//    (de navigatie loopt dan via data-v / data-d in plaats van de adresbalk).
import { esc, alive, projectLabel, personPickHtml, initials } from './ui.js';
import { today, shiftDate, fmtDate, isDate } from './time.js';
import { weekStart, weekNumber, monthDays, shiftMonth, isoDay, holidayName } from './periods.js';

export const VIEWS = [['dag', 'Dag'], ['week', 'Week'], ['maand', 'Maand']];
/** Agenda (werknemer): dag, week, maand en jaar */
export const AGENDA_VIEWS = [...VIEWS, ['jaar', 'Jaar']];
/** Verlof in de planning: een planningsregel met dit "project" (niet beschikbaar) */
export const LEAVE = '__verlof';
const WD = ['ma', 'di', 'wo', 'do', 'vr', 'za', 'zo'];

/** Kleur per project (vast, zodat hetzelfde project overal dezelfde kleur heeft) */
export function hue(id) {
  let h = 0;
  for (const c of String(id)) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return h % 360;
}

/** Materiaal dat nodig is voor een project op een dag (gedeeld door iedereen op dat project) */
export const needId = (date, projectId) => `${date}|${projectId}`;
/** Materiaal nodig hoort bij het project (niet bij één dag): zo staat het bij elke geplande dag. Datum '*'. */
export const PROJECT_NEED = '*';
/**
 * Alle regels die voor een project nodig zijn: de lijst van het project, plus (oudere) lijsten per dag
 * (date = enkel die dag, from = vanaf die dag), zonder dubbels.
 */
export function projectNeedLines(planning, projectId, { date = null, from = null } = {}) {
  const needs = alive(planning?.needs).filter((n) => n.projectId === projectId);
  const dated = needs.filter((n) => n.date !== PROJECT_NEED && (date ? n.date === date : from ? n.date >= from : false));
  const out = []; const seen = new Set();
  for (const n of [...needs.filter((x) => x.date === PROJECT_NEED), ...dated]) {
    for (const l of n.lines ?? []) {
      const k = needKey(l.description);
      if (!l.description || seen.has(k)) continue;
      seen.add(k); out.push(l);
    }
  }
  return out;
}
export const needOf = (planning, date, projectId) => {
  const lines = projectNeedLines(planning, projectId, { date });
  return lines.length ? { id: needId(PROJECT_NEED, projectId), date, projectId, lines } : null;
};
/** De lijst van een project vervangen; oude lijsten per dag van dat project vervallen (anders komen geschrapte regels terug) */
export function setProjectNeed(pl, projectId, lines) {
  pl.needs ??= [];
  const now = Date.now();
  for (const n of pl.needs) if (n.projectId === projectId && n.date !== PROJECT_NEED && !n.deleted) Object.assign(n, { deleted: true, updated: now });
  const id = needId(PROJECT_NEED, projectId);
  const cur = pl.needs.find((n) => n.id === id);
  if (cur) Object.assign(cur, { lines, deleted: !lines.length, updated: now });
  else if (lines.length) pl.needs.push({ id, date: PROJECT_NEED, projectId, lines, updated: now });
}
/** Volgende werkdag na date (geen weekend of feestdag) waarop deze persoon geen verlof heeft */
export function nextWorkday(pl, date, username) {
  const off = new Set(alive(pl?.items).filter((x) => x.username === username && x.projectId === LEAVE).map((x) => x.date));
  let d = date;
  for (let i = 0; i < 60; i++) {
    d = shiftDate(d, 1);
    if (isoDay(d) <= 5 && !holidayName(d) && !off.has(d)) return d;
  }
  return null;
}

/**
 * Planningsregels kopiëren (iedereen, uur en opmerking gaan mee). to = datum, of functie(regel) → datum.
 * Wie op die dag al op dat project staat, wordt overgeslagen. Materiaal nodig hoort bij het project
 * en staat dus vanzelf ook op de nieuwe dag; oudere lijsten van één dag worden mee gekopieerd.
 * Geeft { n, dates } terug: aantal gekopieerde regels en de nieuwe dagen.
 */
export function copyPlanned(pl, ids, to, newId) {
  pl.items ??= []; pl.needs ??= [];
  const now = Date.now();
  let n = 0; const dates = new Set();
  for (const it of pl.items.filter((x) => !x.deleted && ids.includes(x.id))) {
    const d = typeof to === 'function' ? to(it) : to;
    if (!d || d === it.date) continue;
    if (pl.items.some((x) => !x.deleted && x.date === d && x.username === it.username && x.projectId === it.projectId)) continue;
    const copy = { ...it, id: newId(), date: d, updated: now };
    delete copy.deleted;
    pl.items.push(copy);
    n++; dates.add(d);
    const dayNeed = pl.needs.find((x) => !x.deleted && x.projectId === it.projectId && x.date === it.date);
    if (dayNeed && !pl.needs.some((x) => !x.deleted && x.projectId === it.projectId && x.date === d)) {
      pl.needs.push({ ...dayNeed, id: needId(d, it.projectId), date: d, lines: (dayNeed.lines ?? []).map((l) => ({ ...l })), updated: now });
    }
  }
  return { n, dates: [...dates].sort() };
}

/**
 * Eén regel van wat een project nodig heeft aanpassen (fn geeft de nieuwe regel) of weghalen (fn geeft null).
 * Het vinkje "ingeladen" staat zo bij de regel zelf: overal hetzelfde (Dag, Agenda, Projecten) en ook zonder internet.
 */
export function updateNeedLine(pl, projectId, key, fn, today) {
  const lines = projectNeedLines(pl, projectId, { from: today }).map((l) => (needKey(l.description) === key ? fn(l) : l)).filter(Boolean);
  setProjectNeed(pl, projectId, lines);
}

/** Regels toevoegen aan wat het project al nodig heeft (zonder dubbels) */
export function addProjectNeed(pl, projectId, add, today) {
  const cur = projectNeedLines(pl, projectId, { from: today });
  const keys = new Set(cur.map((l) => needKey(l.description)));
  setProjectNeed(pl, projectId, [...cur, ...add.filter((l) => l.description && !keys.has(needKey(l.description)))]);
}
export const needLine = (l) => [l.qty != null && l.qty !== '' ? String(l.qty).replace('.', ',') : '', l.unit, l.description].filter(Boolean).join(' ');
/** Sleutel van een materiaalregel om af te vinken (zelfde op de server: worker/src/plan.js) */
export const needKey = (description) => String(description ?? '').trim().toLowerCase().replace(/\s+/g, ' ').slice(0, 120);
/**
 * checkable: met vakjes om af te vinken als ingeladen (stand bij de regel zelf) en opzij vegen = wissen.
 * who(username) = naam van wie afvinkte (voor de initialen).
 */
export function needHtml(need, { checkable = false, who = (u) => u } = {}) {
  const lines = (need?.lines ?? []).filter((l) => l.description);
  if (!lines.length) return '';
  return `<div class="cal-need"><b>🧰 Mee te nemen</b>${checkable
    ? `<div class="need-checks">${lines.map((l) => `<div class="mat-swipe can-swipe need-swipe" data-need-of="${esc(need.projectId)}" data-need-key="${esc(needKey(l.description))}"><span class="mat-del-bg" aria-hidden="true"><span>Wissen</span><span>Wissen</span></span>
        <label class="need-check swipe-row ${l.done ? 'done' : ''}"><input type="checkbox" data-ck="${esc(need.projectId)}" data-key="${esc(needKey(l.description))}" ${l.done ? 'checked' : ''}>
        <span>${esc(needLine(l))}</span><small class="muted" ${l.done && l.done_by ? `title="Afgevinkt door ${esc(who(l.done_by))}"` : ''}>${l.done ? `✔ ${esc(initials(who(l.done_by ?? '')))}` : ''}</small></label></div>`).join('')}</div>`
    : `<ul>${lines.map((l) => `<li>${esc(needLine(l))}</li>`).join('')}</ul>`}</div>`;
}

/** Alle dagen die in de huidige weergave te zien zijn (voor "selecteer alle werkdagen") */
export function visibleDays(view, date) {
  if (view === 'dag') return [date];
  if (view === 'week') return Array.from({ length: 7 }, (_, i) => shiftDate(weekStart(date), i));
  return monthDays(date.slice(0, 7));
}

/**
 * Blokjes in de kalender verslepen naar een andere dag (muis: meteen slepen; gsm: even ingedrukt houden).
 * onDrop({ from, projectId, ids, to, copy }) wordt opgeroepen bij loslaten op een andere dag ([data-day]);
 * copy = Ctrl (of Cmd) ingedrukt bij het loslaten: kopiëren in plaats van verplaatsen.
 * Blokjes met [data-swipe] (weekweergave) kan je ook opzij vegen: verder dan een derde van de breedte.
 * Naar links = onSwipe({ from, projectId, ids }) (uitplannen); naar rechts = onExtend(...) (een dag erbij).
 * Zonder onExtend doen beide richtingen onSwipe.
 * Geeft een functie terug die meldt of er net gesleept werd (dan de klik erna negeren).
 */
export function enableChipDrag(root, onDrop, onSwipe = null, onExtend = null) {
  let st = null; // { chip, x0, y0, timer, active, ghost, target }
  let justDragged = 0;
  // enkel dagen van deze agenda tellen; ernaast loslaten = niets doen
  const dayAt = (x, y) => { const d = document.elementFromPoint(x, y)?.closest?.('[data-day]'); return d && root.contains(d) ? d : null; };
  // loslaten, bewegen en toetsen ook buiten de agenda opvangen (anders blijft het blokje hangen).
  // Wordt de agenda opnieuw getekend, dan ruimen we die luisteraars op.
  const ac = new AbortController();
  const on = (t, type, fn, o = {}) => t.addEventListener(type, (e) => { if (!root.isConnected) { end(false); ac.abort(); return; } fn(e); }, { ...o, signal: ac.signal });
  const start = (pointerId) => {
    st.active = true;
    if (pointerId != null) try { st.chip.setPointerCapture(pointerId); } catch { /* oude browser */ }
    const r = st.chip.getBoundingClientRect();
    st.ghost = st.chip.cloneNode(true);
    st.ghost.classList.add('cal-ghost');
    Object.assign(st.ghost.style, { width: `${r.width}px`, left: `${r.left}px`, top: `${r.top}px` });
    st.dx = st.x0 - r.left; st.dy = st.y0 - r.top;
    document.body.append(st.ghost);
    st.chip.classList.add('dragging');
    navigator.vibrate?.(15);
  };
  const move = (x, y) => {
    st.ghost.style.left = `${x - st.dx}px`; st.ghost.style.top = `${y - st.dy}px`;
    const d = dayAt(x, y);
    if (d !== st.target) { st.target?.classList.remove('drop-on'); st.target = d; d?.classList.add('drop-on'); }
  };
  const end = (drop) => {
    if (!st) return;
    clearTimeout(st.timer);
    if (st.swipe) {
      const { chip, sx } = st;
      justDragged = Date.now();
      const w = chip.offsetWidth;
      chip.classList.remove('swiping');
      if (drop && Math.abs(sx) > w / 3) {
        chip.style.transition = 'transform .18s ease-in, opacity .18s';
        chip.style.transform = `translateX(${sx > 0 ? w : -w}px)`;
        chip.style.opacity = '0';
        const [from, projectId] = chip.dataset.move.split('|');
        const fn = sx > 0 && onExtend ? onExtend : onSwipe;
        if (fn === onExtend) { chip.style.transform = ''; chip.style.opacity = ''; chip.classList.remove('armed', 'extend'); }
        setTimeout(() => fn({ from, projectId, ids: chip.dataset.ids.split(',').filter(Boolean) }), 190);
      } else {
        chip.style.transition = 'transform .2s';
        chip.style.transform = '';
        chip.classList.remove('armed', 'extend');
      }
    } else if (st.active) {
      st.ghost.remove(); st.chip.classList.remove('dragging'); st.target?.classList.remove('drop-on');
      justDragged = Date.now();
      const [from, projectId] = st.chip.dataset.move.split('|');
      const to = st.target?.dataset.day;
      if (drop && to && to !== from) onDrop({ from, projectId, ids: st.chip.dataset.ids.split(',').filter(Boolean), to, copy: !!st.copy });
    }
    st = null;
  };
  root.addEventListener('pointerdown', (e) => {
    const chip = e.target.closest('[data-move]');
    if (!chip || e.target.closest('button') || e.button > 0) return;
    st = { chip, x0: e.clientX, y0: e.clientY, active: false, touch: e.pointerType !== 'mouse', copy: e.ctrlKey || e.metaKey };
    if (st.touch) st.timer = setTimeout(() => st && start(), 350);
  });
  on(window, 'pointermove', (e) => {
    if (!st) return;
    const dx = e.clientX - st.x0; const dy = e.clientY - st.y0;
    if (st.swipe) {
      e.preventDefault();
      st.sx = dx;
      st.chip.style.transition = 'none';
      st.chip.style.transform = `translateX(${dx}px)`;
      st.chip.classList.toggle('armed', Math.abs(dx) > st.chip.offsetWidth / 3);
      st.chip.classList.toggle('extend', !!onExtend && dx > 0);
      return;
    }
    const far = Math.hypot(dx, dy) > 8;
    // opzij vegen (weekweergave): uitplannen. Op en neer = verslepen naar een andere dag (of scrollen)
    if (!st.active && far && onSwipe && st.chip.hasAttribute('data-swipe') && Math.abs(dx) > Math.abs(dy) * 1.5) {
      clearTimeout(st.timer);
      st.swipe = true; st.sx = dx;
      st.chip.classList.add('swiping');
      try { st.chip.setPointerCapture(e.pointerId); } catch { /* oude browser */ }
      return;
    }
    if (!st.active) {
      if (!far) return;
      if (st.touch) return end(false); // bewogen voor het ingedrukt houden: gewoon scrollen
      start(e.pointerId);
    }
    if (e.ctrlKey || e.metaKey) st.copy = true;
    st.ghost.classList.toggle('copy', !!st.copy);
    move(e.clientX, e.clientY);
  });
  // Ctrl indrukken of loslaten tijdens het slepen: meteen tonen of het een kopie wordt
  const key = (e) => {
    if (st && e.key === 'Escape') return end(false); // Esc = slepen afbreken
    if (st?.active && (e.key === 'Control' || e.key === 'Meta')) { st.copy = e.type === 'keydown'; st.ghost.classList.toggle('copy', st.copy); }
  };
  on(document, 'keydown', key);
  on(document, 'keyup', key);
  on(window, 'blur', () => end(false)); // naar een ander venster: afbreken
  // tijdens het slepen op een gsm niet scrollen
  root.addEventListener('touchmove', (e) => { if (st?.active || st?.swipe) e.preventDefault(); }, { passive: false });
  on(window, 'pointerup', (e) => { if (st && (e.ctrlKey || e.metaKey)) st.copy = true; end(true); });
  on(window, 'pointercancel', () => end(false));
  // de dagen zijn links: de browser zou die zelf meeslepen (grijs vak met het webadres) en
  // dan krijgt het blokje de beweging niet meer. Dat eigen slepen van de browser uitzetten.
  root.addEventListener('dragstart', (e) => { if (st || e.target.closest?.('[data-move], [data-day]')) e.preventDefault(); });
  root.addEventListener('contextmenu', (e) => { if (st?.active || e.target.closest('[data-move]')) e.preventDefault(); });
  return () => Date.now() - justDragged < 400;
}

/** Navigatie-apps (Meer → Navigatie) */
export const NAV_APPS = [['apple', 'Apple Kaarten'], ['google', 'Google Maps'], ['waze', 'Waze']];
export const defaultNav = () => (typeof navigator !== 'undefined' && /iPhone|iPad|iPod/.test(navigator.userAgent) ? 'apple' : 'google');

/**
 * Route naar een locatie in de gekozen navigatie-app. Het zijn gewone links: staat de app op de gsm,
 * dan opent ze; anders opent de website (Apple Kaarten bestaat enkel op Apple-toestellen).
 */
export function routeUrl(site, nav = null) {
  const ll = `${site.lat},${site.lon}`;
  const app = nav || defaultNav();
  if (app === 'waze') return `https://waze.com/ul?ll=${ll}&navigate=yes`;
  if (app === 'apple') return `https://maps.apple.com/?daddr=${ll}&dirflg=d`;
  return `https://www.google.com/maps/dir/?api=1&destination=${ll}`;
}

/**
 * agenda = true (werknemer, knop Agenda): voorbije dagen tonen de uren (pastHtml(datum, 'week'|'maand')),
 * vandaag en later de planning. Links: #dag/<datum> en #agenda/<weergave>/<datum>.
 */
export function planningHtml({ master: m, planning, username, of = null, view = 'week', date, admin = false, selected = new Set(), only = null, nav: navApp = null, agenda = false, pastHtml = null, footer = '' }) {
  of = of || username; // wiens agenda: de eigen, die van een collega of van meerdere (komma's)
  const ofSet = new Set(String(of).split(',').filter(Boolean));
  const multi = !admin && ofSet.size > 1;
  if (!VIEWS.some(([k]) => k === view)) view = 'week';
  const t = today();
  if (!isDate(date)) date = t;
  const everyone = alive(planning.items);
  // beheer: enkel de aangevinkte personen (only); werknemer: de gekozen agenda's
  const all = everyone.filter((p) => (admin ? !only || only.has(p.username) : ofSet.has(p.username)));
  const emps = alive(m.employees);
  const person = (u) => emps.find((e) => e.username === u)?.name ?? u;
  const proj = (id) => m.projects.find((x) => x.id === id);
  const name = (id) => (id === LEAVE ? '🏖 Verlof' : projectLabel(proj(id), m) || 'Onbekend project');
  const hueOf = (id) => (id === LEAVE ? 0 : hue(id));
  /** vroegste uur van een groepje (mag leeg) */
  const timeOf = (items) => items.map((i) => i.time).filter(Boolean).sort()[0] ?? '';
  /** per dag: groepjes per project, met de mensen */
  const on = (d) => {
    const g = new Map();
    for (const it of all.filter((p) => p.date === d)) g.set(it.projectId, [...(g.get(it.projectId) ?? []), it]);
    return [...g.entries()].map(([projectId, items]) => ({ projectId, items }));
  };
  const first = (u) => (u === username && !admin ? 'jij' : person(u).split(' ')[0]);
  /** collega's die die dag ook op dat project staan */
  const mates = (d, projectId) => (projectId === LEAVE ? [] : [...new Set(everyone.filter((p) => p.date === d && p.projectId === projectId && !ofSet.has(p.username)).map((p) => p.username))]);
  const who = (e, d) => {
    if (admin || multi) return `<span class="cal-who">${esc(e.items.map((i) => first(i.username)).join(', '))}</span>`;
    const w = mates(d, e.projectId);
    return w.length ? `<span class="cal-who">met ${esc(w.map(first).join(', '))}</span>` : '';
  };
  // beheer: een blokje (project op een dag, met al zijn mensen) kan je naar een andere dag slepen
  const chip = (e, d, cls = '', swipe = false) => `<span class="cal-chip ${cls} ${e.projectId === LEAVE ? 'leave' : ''}" style="--h:${hueOf(e.projectId)}"${admin ? ` data-move="${esc(`${d}|${e.projectId}`)}" data-ids="${esc(e.items.map((i) => i.id).join(','))}" role="button"${swipe ? ' data-swipe' : ''} title="Tik om aan te passen, sleep naar een andere dag om te verplaatsen (met Ctrl: kopiëren)${swipe ? ', veeg naar rechts voor een dag erbij, naar links om uit te plannen' : ''}"` : ''}>${timeOf(e.items) ? `<small>${esc(timeOf(e.items))}</small> ` : ''}${esc(name(e.projectId))}${!cls && needOf(planning, d, e.projectId)?.lines?.length ? ' <span title="Materiaal nodig">🧰</span>' : ''}${cls ? '' : who(e, d)}</span>`;
  const ofPart = of !== username ? `/${encodeURIComponent(of)}` : '';
  const link = (v, d) => (admin ? '#' : agenda ? (v === 'dag' ? `#dag/${d}` : `#agenda/${v}/${d}${ofPart}`) : `#planning/${v}/${d}${ofPart}`);
  // agenda: een voorbije dag toont de uren in plaats van de planning
  const past = (d, mode) => (pastHtml && d < t ? pastHtml(d, mode) : null);
  const nav = (v, d) => `href="${link(v, d)}" data-v="${v}" data-d="${d}"`;
  const sel = (d) => (selected.has(d) ? 'sel' : '');
  // werknemer: dag openen; beheer: dag (de)selecteren
  const cellAttr = (d) => (admin ? `href="#" data-day="${d}" draggable="false"` : nav('dag', d));

  let title; let prev; let next; let body;
  if (view === 'dag') {
    title = fmtDate(date, { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
    prev = shiftDate(date, -1); next = shiftDate(date, 1);
    const list = on(date);
    const hol = holidayName(date);
    // eigen planning, vandaag of later: materiaal afvinken en toevoegen zoals op Dag
    const own = (e) => !admin && !multi && date >= t && of === username && e.projectId !== LEAVE;
    body = `${hol ? `<p class="cal-hol">🎉 ${esc(hol)}</p>` : ''}${list.length ? list.map((e) => {
      const p = proj(e.projectId);
      const site = m.sites.find((s) => s.id === p?.site_id);
      const notes = [...new Set(e.items.map((i) => i.note).filter(Boolean))];
      return `<section class="card cal-day-item" style="--h:${hueOf(e.projectId)}">
        <div><b>${timeOf(e.items) ? `${esc(timeOf(e.items))} · ` : ''}${esc(name(e.projectId))}</b>${multi ? ` <span class="cal-who">${esc(e.items.map((i) => first(i.username)).join(', '))}</span>` : ''}
        ${site ? `<div class="muted">📍 ${esc(site.name)}${site.address ? ` · ${esc(site.address)}` : ''}</div>` : ''}
        ${notes.map((n) => `<div>${esc(n)}</div>`).join('')}
        ${own(e) ? `${needHtml(needOf(planning, date, e.projectId), { checkable: true }) || '<div class="cal-need"><b>🧰 Mee te nemen</b></div>'}
          <form class="need-add" data-p="${esc(e.projectId)}"><label><span class="need-plus" aria-hidden="true">+</span><input name="t" placeholder="Toevoegen" aria-label="Mee te nemen toevoegen, bv. 2 st kabelgoot" autocomplete="off" enterkeyhint="next"></label></form>`
          : needHtml(needOf(planning, date, e.projectId))}
        ${admin ? `<div class="row"><button type="button" class="link" data-edit="${esc(`${date}|${e.projectId}`)}">✎ Aanpassen</button>${e.projectId !== LEAVE ? `<button type="button" class="link" data-need="${esc(`${date}|${e.projectId}`)}">🧰 ${needOf(planning, date, e.projectId)?.lines?.length ? 'Materiaal wijzigen' : 'Materiaal nodig toevoegen'}</button>` : ''}</div>` : ''}
        ${!admin && mates(date, e.projectId).length ? `<div class="cal-mates">👷 Samen met ${esc(mates(date, e.projectId).map(first).join(', '))}</div>` : ''}
        ${admin ? `<div class="cal-people">${e.items.map((i) => `<span class="pill">${esc(person(i.username))}<button type="button" class="link danger" data-del="${esc(i.id)}" aria-label="${esc(person(i.username))} uitplannen">✕</button></span>`).join('')}</div>` : ''}</div>
        ${!admin && site?.lat != null ? `<a class="btn secondary" target="_blank" rel="noopener" href="${esc(routeUrl(site, navApp))}">Route</a>` : ''}
      </section>`;
    }).join('') : `<section class="card"><p class="muted">${isoDay(date) > 5 ? 'Weekend: niets ingepland.' : 'Niets ingepland op deze dag.'}</p></section>`}`;
  } else if (view === 'week') {
    const ws = weekStart(date);
    const days = visibleDays('week', date);
    title = `Week ${weekNumber(ws)} · ${fmtDate(ws, { day: 'numeric', month: 'short' })} – ${fmtDate(days[6], { day: 'numeric', month: 'short', year: 'numeric' })}`;
    prev = shiftDate(ws, -7); next = shiftDate(ws, 7);
    body = `<div class="cal-week">${days.map((d, i) => {
      const hol = holidayName(d);
      return `<a class="cal-wday ${d === t ? 'today' : ''} ${i >= 5 ? 'weekend' : ''} ${d < t ? 'past' : ''} ${sel(d)}" ${cellAttr(d)}>
        <span class="cal-date"><small>${WD[i]}</small><b>${Number(d.slice(8))}</b>${admin ? `<span class="cal-pick" aria-hidden="true">${sel(d) ? '✓' : ''}</span>` : ''}</span>
        <span class="cal-items">${hol ? `<span class="cal-hol">${esc(hol)}</span>` : ''}${past(d, 'week') ?? (on(d).map((e) => chip(e, d, '', admin)).join('') || (hol ? '' : '<span class="muted small">—</span>'))}</span>
        ${admin ? `<span class="cal-open" data-v="dag" data-d="${d}" title="Dag openen" aria-label="Dag openen">›</span>` : ''}
      </a>`;
    }).join('')}</div>`;
  } else {
    const mo = date.slice(0, 7);
    title = fmtDate(`${mo}-01`, { month: 'long', year: 'numeric' });
    prev = `${shiftMonth(mo, -1)}-01`; next = `${shiftMonth(mo, 1)}-01`;
    const days = monthDays(mo);
    const lead = isoDay(days[0]) - 1;
    const cells = [...Array(lead).fill(null), ...days];
    while (cells.length % 7) cells.push(null);
    body = `<div class="cal-month">${WD.map((w) => `<span class="cal-head">${w}</span>`).join('')}${cells.map((d) => {
      if (!d) return '<span class="cal-cell empty"></span>';
      const list = on(d);
      const hol = holidayName(d);
      const tip = [hol, ...list.map((e) => `${name(e.projectId)}${admin ? `: ${e.items.map((i) => person(i.username)).join(', ')}` : ''}`)].filter(Boolean).join('\n');
      return `<a class="cal-cell ${d === t ? 'today' : ''} ${isoDay(d) > 5 ? 'weekend' : ''} ${hol ? 'holiday' : ''} ${sel(d)}" ${cellAttr(d)} title="${esc(tip)}">
        <b>${Number(d.slice(8))}</b>
        ${past(d, 'maand') ?? `${list.slice(0, 2).map((e) => chip(e, d, 'mini')).join('')}${list.length > 2 ? `<small class="muted">+${list.length - 2}</small>` : ''}
        <span class="cal-dots">${list.map((e) => `<i style="--h:${hueOf(e.projectId)}"></i>`).join('')}</span>`}
        ${admin ? `<span class="cal-count">${list.reduce((n, e) => n + e.items.length, 0) || ''}</span>` : ''}
      </a>`;
    }).join('')}</div>`;
    // legende: welke projecten deze maand (op gsm staan in de kalender enkel bolletjes)
    const count = new Map();
    for (const it of all.filter((p) => p.date.startsWith(mo))) count.set(it.projectId, [...(count.get(it.projectId) ?? []), it]);
    const daysOf = (list) => new Set(list.map((i) => i.date)).size;
    body += count.size ? `<section class="card cal-legend"><h3>Deze maand</h3>${[...count.values()].map((list) => `<div class="cal-leg-row">
        <i style="--h:${hueOf(list[0].projectId)}"></i><span>${esc(name(list[0].projectId))}${(() => {
          const people = admin ? [...new Set(list.map((i) => i.username))] : [...new Set(list.flatMap((i) => mates(i.date, i.projectId)))];
          return people.length ? `<small class="muted"> · ${admin ? '' : 'met '}${esc(people.map(first).join(', '))}</small>` : '';
        })()}</span>
        <small class="muted">${daysOf(list)} dag${daysOf(list) === 1 ? '' : 'en'}</small></div>`).join('')}</section>`
      : '<p class="muted center">Niets ingepland deze maand.</p>';
  }

  const isNow = view === 'dag' ? date === t : view === 'week' ? weekStart(date) === weekStart(t) : date.slice(0, 7) === t.slice(0, 7);
  const colleagues = emps.filter((e) => e.active !== false && e.username !== username).sort((a, b) => String(a.name).localeCompare(String(b.name), 'nl'));
  // agenda's aanvinken: de eigen en/of die van collega's (samen in één kalender)
  const picker = admin ? '' : `<div class="cal-of">
      <h1 class="page-title">${agenda ? 'Agenda' : of === username ? 'Mijn planning' : ofSet.size === 1 ? `Planning van ${esc(person(of))}` : 'Planning'}</h1>
      ${colleagues.length ? personPickHtml({
        id: 'calOf', label: "Agenda's", empty: 'Mezelf', selected: [...ofSet],
        people: [{ value: username, label: 'Mezelf', short: initials(person(username)) || 'Ik' }, ...colleagues.map((e) => ({ value: e.username, label: e.name }))],
      }) : ''}
    </div>`;
  return `${picker}
    <nav class="subtabs" aria-label="Weergave">${(agenda ? AGENDA_VIEWS : VIEWS).map(([k, l]) => `<a ${nav(k, date)} class="${k === view ? 'active' : ''}">${l}</a>`).join('')}</nav>
    <div class="cal-nav">
      <a class="btn secondary" ${nav(view, prev)} aria-label="Vorige">‹</a>
      <h2>${esc(title)}</h2>
      <a class="btn secondary" ${nav(view, next)} aria-label="Volgende">›</a>
    </div>
    ${isNow ? '' : `<p class="center cal-today"><a ${nav(view, t)}>Naar vandaag</a></p>`}
    ${body}${footer}`;
}
