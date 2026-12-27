// Projecten (vroeger ToDo): offertes, lopende projecten en stock (bij te bestellen).
// Een project openklappen toont alles samen: materiaal nodig, ToDo's en (ingeklapt) materiaal gebruikt.
// Dezelfde stukken staan ook op de projectkaart van Dag (zie day.js → needCardsHtml).
import { PATHS, EMPTY_MASTER } from './store.js';
import { esc, uid, alive, projectLabel, toast, initials, fold, wireSwipe, suggestOn, queryWords, hasWords, plain, byName } from './ui.js';
import { fmtDate, localDate, today } from './time.js';
import { shiftMonth } from './periods.js';
import { newProjectDialog, needsConfirm, editProjectDialog, isDone, isStanding, STANDING_NAME } from './projects.js';
import { invoicesOf, presetInvoice } from './factuur.js';
import { confirmDialog } from './update.js';
import { todoItems, waitsForConfirm, selfConfirmed, change as changeTodos, titleOf, detailsOf, notesOrder, openDetail, uploadPhotos, loadPhotos, showPhoto, summarize, STOCK, OFFER } from './todo.js';
import { projectNeedLines, setProjectNeed, addProjectNeed, needLine, needKey } from './calendar.js';
import { parseNeedLine } from './needs.js';
import { firmsOf, firmOfProject, firmTag } from './firms.js';
import { vanSectionHtml, wireVans, removeVanItem } from './van.js';

let tab = 'actueel';      // offerte | actueel | afgerond | stock
let query = '';
let openPid = null;       // project dat openstaat (accordeon)
let doneOpen = false;     // groep "Afgewerkte offertes" open
let standingOpen = false; // groep "Onderhoud en losse werken" open
let adminMode = false;   // beheer: afgevinkte puntjes en nieuwe projecten bevestigen
let firmFilter = '';      // enkel projecten van deze firma ('' = alle)
let ownsFn = null;        // beheer van een firma: enkel de projecten waarvoor dit true geeft
let mainMode = true;      // hoofdbeheerder: ook de facturatie per project

const when = (ts) => (ts ? fmtDate(localDate(ts), { day: 'numeric', month: 'short' }) : '');
const nameOf = (m, u) => alive(m.employees).find((e) => e.username === u)?.name ?? u ?? '';
const labelOf = (m, id) => (id === STOCK ? 'Stock / camionet' : id === OFFER ? '📄 Losse offerte-puntjes'
  : projectLabel(m.projects.find((p) => p.id === id), m) || 'Onbekend project');
const isOffer = (p) => p?.stage === 'offerte';
/** Wie mag een project afronden: het beheer, of wie projecten mag aanmaken zonder bevestiging */
const canFinish = (ctx) => adminMode || !needsConfirm(ctx);
const isStock = (t) => (t.kind ?? 'taak') === 'tekort';
const meOf = (ctx) => ctx.me?.()?.username ?? null;

/** Open ToDo's van een project (geen bestellingen) */
// afgevinkt door een beheerder met het vinkje = meteen in orde (niet meer tonen)
const todosOf = (ctx, pid) => todoItems(ctx).filter((t) => t.projectId === pid && !t.confirmed && !isStock(t) && !(t.done && selfConfirmed(ctx, t.done_by)));
/** Wat er bij een project nog bevestigd moet worden (beheer): afgevinkte puntjes, of het project zelf is nieuw */
const toConfirmOf = (ctx, pid) => todoItems(ctx).filter((t) => t.projectId === pid && waitsForConfirm(ctx, t)).length
  + (ctx.master().projects.find((p) => p.id === pid)?.pending ? 1 : 0);

// ---------- Stukken van een project (ook voor Dag) ----------

/** ✅ ToDo's: rond vinkje, titel, initialen; onderaan een nieuw puntje */
export function todoSectionHtml(ctx, pid, { key = pid, open = true } = {}) {
  const m = ctx.master();
  const list = notesOrder(todosOf(ctx, pid));
  const n = list.filter((t) => !t.done).length;
  const body = `${list.length ? `<ul class="todo-list">${list.map((t) => `<li class="todo-item ${t.done ? 'done' : ''}" data-todo="${esc(t.id)}">
      <input type="checkbox" class="round-check" data-pp="todo-toggle" ${t.done ? 'checked' : ''} aria-label="Afvinken">
      <button type="button" class="todo-title" data-pp="todo-open">${esc(titleOf(t))}${(t.photos ?? []).length ? ` <span class="todo-badge">📷 ${(t.photos ?? []).length}</span>` : ''}${detailsOf(t) ? ' <span class="todo-badge">📝</span>' : ''}
        <small class="todo-meta">${t.done ? `✓ ${esc(initials(nameOf(m, t.done_by)))} · te bevestigen${adminMode ? '</small></button><span class="row pp-ok"><button type="button" class="primary small" data-pp="todo-confirm">✔ Bevestigen</button><button type="button" class="secondary small" data-pp="todo-reopen">Terug open</button></span><small hidden>' : ''}` : `${esc(initials(nameOf(m, t.by)))}${t.at ? ` · ${esc(when(t.at))}` : ''}`}</small></button>
    </li>`).join('')}</ul>` : ''}
    <form class="todo-add pp-todo-add" data-pid="${esc(pid)}"><span class="round-check ghost" aria-hidden="true"></span><input name="t" maxlength="2000" placeholder="Nieuw puntje" autocomplete="off" aria-label="Puntje toevoegen"></form>`;
  return fold(`pp-todo-${key}`, '✅ ToDo\'s', body, { open, extra: n ? String(n) : '', cls: 'pp-sec' });
}

/**
 * Voorstellen voor gebruikt materiaal: eerst de eigen Artikels, dan de prijslijsten (zonder prijzen, via de server).
 * → { items: [{ label, sub, data: { description, unit, articleId | code, supplier, catalogDesc } }], note }
 */
export async function materialSuggest(ctx, q) {
  const words = queryWords(q);
  if (!words.length) return [];
  const articles = alive(ctx.master().articles).filter((a) => a.active !== false).sort(byName);
  const ownAll = articles.filter((a) => hasWords(`${a.code ?? ''} ${a.name}`, words));
  const own = ownAll.slice(0, 6).map((a) => ({ label: a.name, sub: [a.code, a.unit].filter(Boolean).join(' · '), data: { description: a.name, unit: a.unit ?? '', articleId: a.id } }));
  const online = navigator.onLine !== false;
  const cat = online ? (await ctx.catalogSearch?.(q).catch(() => [])) ?? [] : [];
  const seen = new Set(own.map((x) => plain(x.label)));
  const all = [...own, ...cat.filter((x) => !seen.has(plain(x.desc))).map((x) => ({ label: x.desc || x.code, sub: [x.brand, x.ref, x.supplierName, x.code, x.unit].filter(Boolean).join(' · '),
    data: { description: x.desc || x.code, unit: x.unit ?? '', code: x.code, supplier: x.supplier, catalogDesc: x.desc || x.code } }))];
  const more = ownAll.length > 6 || cat.length >= 20 || all.length > 20;
  const note = !online ? 'Offline: enkel je eigen artikels. Typ gerust verder, koppelen kan later.' : more ? 'Er is meer gevonden: typ een extra woord om te verfijnen.' : '';
  return { items: all.slice(0, 20), note };
}

/** 📦 Materiaal gebruikt: alles wat ooit op dit project gebruikt werd (door iedereen), standaard dicht */
export function usedSectionHtml(ctx, pid, { key = pid } = {}) {
  const body = `<div class="pp-used-body" data-pid="${esc(pid)}"><p class="muted small">Laden…</p></div>
    <form class="need-add pp-used-add" data-pid="${esc(pid)}"><label><span class="need-plus" aria-hidden="true">+</span><input name="t" placeholder="Gebruikt materiaal toevoegen (vandaag)" aria-label="Gebruikt materiaal toevoegen, bv. kabel" autocomplete="off" enterkeyhint="next"></label>
      <input name="q" class="pp-used-qty" type="number" inputmode="decimal" step="any" min="0" placeholder="1" aria-label="Aantal" enterkeyhint="enter" autocomplete="off">
      </form>`;
  return fold(`pp-used-${key}`, '📦 Materiaal gebruikt', body, { open: false, cls: 'pp-sec pp-used' });
}

/** 🧰 Materiaal nodig (projectpagina): lijst met foto's, opzij vegen = weg */
function needSectionHtml(ctx, pid, { key = pid, open = true } = {}) {
  const lines = projectNeedLines(ctx.planning(), pid, { from: today() });
  // open regels bovenaan, afgevinkte eronder (zoals een lijst in Notities)
  const sorted = [...lines].sort((a, b) => Number(!!a.done) - Number(!!b.done));
  const body = `${sorted.map((l) => `<div class="mat-swipe can-swipe pp-need-row ${l.done ? 'done' : ''}" data-key="${esc(needKey(l.description))}"><span class="mat-del-bg" aria-hidden="true"><span>Wissen</span><span>Wissen</span></span>
      <div class="mat pp-need-line"><input type="checkbox" class="round-check" data-pp="need-done" ${l.done ? 'checked' : ''} aria-label="Afvinken">
        <input class="pp-need-text" data-pp="need-desc" value="${esc(l.description)}" aria-label="Omschrijving" autocomplete="off" enterkeyhint="done">
        <input class="pp-need-qty" type="number" inputmode="decimal" step="any" min="0" value="${l.qty ?? ''}" placeholder="1" data-pp="need-qty" aria-label="Aantal">
        <span class="pp-need-unit muted">${esc(l.unit ?? '')}</span></div></div>`).join('')}
    <form class="need-add pp-need-add" data-pid="${esc(pid)}"><label><span class="need-plus" aria-hidden="true">+</span><input name="t" placeholder="Toevoegen, bv. 2 st kabelgoot" aria-label="Materiaal nodig toevoegen" autocomplete="off" enterkeyhint="next"></label></form>`;
  return fold(`pp-need-${key}`, '🧰 Materiaal nodig', body, { open, extra: lines.length ? String(lines.length) : '', cls: 'pp-sec' });
}

/** Losse foto's van een offerte of project (niet aan een puntje of materiaal gekoppeld) */
function photosSectionHtml(ctx, pid) {
  const p = ctx.master().projects.find((x) => x.id === pid);
  const list = p?.photos ?? [];
  return `<div class="pp-photos"><b class="small">📷 Foto's${list.length ? ` (${list.length})` : ''}</b>
    <div class="photo-grid">${list.map((x) => `<button type="button" class="photo" data-photo="${esc(x.name)}" aria-label="Foto bekijken"></button>`).join('')}</div>
    <label class="btn secondary small photo-add">📷 Foto's toevoegen<input type="file" accept="image/*" multiple hidden data-pp="proj-photo"></label></div>`;
}

/** Alles van één project samen (projectpagina) */
function panelHtml(ctx, pid) {
  const p = ctx.master().projects.find((x) => x.id === pid);
  if (pid === OFFER) return todoSectionHtml(ctx, pid, { key: `p-${pid}` });
  return `<div class="pp-top">${isOffer(p) ? '<span></span>' : `<p class="pp-billing muted small">${p?.billing === 'offerte' ? '📄 Op offerte' : '🕒 In regie'}</p>`}
      <span class="row">${adminMode && p?.pending ? '<button type="button" class="primary small" data-pp="proj-confirm">✔ Project bevestigen</button>' : ''}<button type="button" class="link small" data-pp="proj-edit">✎ Aanpassen</button></span></div>
    ${adminMode && mainMode && !isOffer(p) && p?.billing !== 'offerte' && ctx.officeDrive?.() ? `<p class="pp-billed muted small" data-billed="${esc(pid)}">🧾 Facturatie laden…</p>` : ''}
    ${isDone(p) ? `<p class="pp-done-info muted small">✓ Afgerond${p.done_at ? ` op ${esc(when(p.done_at))}` : ''}</p>` : ''}
    ${needSectionHtml(ctx, pid, { key: `p-${pid}` })}
    ${todoSectionHtml(ctx, pid, { key: `p-${pid}` })}
    ${isOffer(p) ? '' : usedSectionHtml(ctx, pid, { key: `p-${pid}` })}
    ${photosSectionHtml(ctx, pid)}
    ${isStanding(p) && !isDone(p) ? `<p class="muted small pp-standing-note">🔧 Vast project van deze klant voor onderhoud en losse werken: blijft altijd lopen. Factureren per periode via Facturatie → Te factureren.</p>` : ''}
    ${isOffer(p) || !canFinish(ctx) || (isStanding(p) && !isDone(p)) ? '' : isDone(p) ? '<button type="button" class="secondary pp-finish" data-pp="proj-undone">↺ Terug naar Actueel</button>'
      : '<button type="button" class="secondary pp-finish" data-pp="proj-done">✓ Project afronden</button>'}
    ${!isOffer(p) ? '' : needsConfirm(ctx) ? '<p class="muted small pp-accept-note">Een beheerder keurt de offerte goed als project.</p>'
      : '<button type="button" class="primary pp-accept" data-pp="offer-accept">✓ Offerte aanvaard → naar Actueel</button>'}`;
}

// ---------- Materiaal gebruikt laden ----------
const missing = new Set(); // bestanden die (nog) niet bestaan: niet telkens opnieuw vragen
/** Uren van iedereen van de laatste 12 maanden op het toestel halen (wat er al is, wordt niet opnieuw gevraagd) */
async function loadRegs(ctx) {
  const emps = alive(ctx.master().employees);
  const months = Array.from({ length: 12 }, (_, i) => shiftMonth(today().slice(0, 7), -i));
  const paths = emps.flatMap((e) => months.map((mo) => PATHS.reg(mo, e.username)));
  const need = paths.filter((p) => !ctx.store.has(p) && !missing.has(p));
  if (need.length) {
    try { await ctx.store.sync(need); } catch { /* offline: wat er is */ }
    for (const p of need) if (!ctx.store.has(p)) missing.add(p);
  }
  return { emps, months };
}

/** Hangen er uren of gebruikt materiaal aan dit project? (dan mag het niet verwijderd worden) */
export async function projectUse(ctx, pid) {
  const { emps, months } = await loadRegs(ctx);
  let hours = 0; let material = 0;
  for (const e of emps) {
    for (const mo of months) {
      const reg = ctx.store.get(PATHS.reg(mo, e.username), null);
      for (const d of Object.values(reg?.days ?? {})) {
        if ((d.segments ?? []).some((x) => x.projectId === pid)) hours++;
        material += (d.material ?? []).filter((x) => x.projectId === pid).length;
      }
    }
  }
  return { hours, material };
}

/**
 * Project of offerte verwijderen (beheer, opzij vegen). Een project met uren of gebruikt materiaal blijft staan.
 * Mee weg: de ToDo's, het nodige materiaal en (na vragen) de planning vanaf vandaag. Met ongedaan maken.
 */
async function deleteProject(ctx, pid, redraw) {
  const m = ctx.master();
  const p = m.projects.find((x) => x.id === pid);
  if (!p) return redraw();
  const name = labelOf(m, pid);
  const offer = isOffer(p);
  if (!offer) {
    const use = await projectUse(ctx, pid);
    if (use.hours || use.material) {
      redraw();
      const why = [use.hours ? `uren op ${use.hours} dag${use.hours > 1 ? 'en' : ''}` : '', use.material ? `${use.material} regel${use.material > 1 ? 's' : ''} gebruikt materiaal` : ''].filter(Boolean).join(', ');
      toast(`"${name}" kan niet verwijderd worden: er is al op gewerkt (${why}).`, 'err');
      return;
    }
  }
  const t0 = today();
  const future = alive(ctx.planning().items).filter((it) => it.projectId === pid && it.date >= t0);
  if (future.length) {
    const days = [...new Set(future.map((it) => it.date))].sort();
    const ok = await confirmDialog({ title: 'Nog ingepland', text: `"${name}" staat nog ingepland (${days.length} dag${days.length > 1 ? 'en' : ''}, vanaf ${fmtDate(days[0], { weekday: 'short', day: 'numeric', month: 'short' })}). Uitplannen en verwijderen?`, ok: 'Verwijderen', cancel: 'Annuleren' });
    if (!ok) return redraw();
  }
  const now = Date.now();
  const todoIds = todoItems(ctx).filter((t) => t.projectId === pid && !t.deleted).map((t) => t.id);
  const planIds = future.map((it) => it.id);
  const needs = projectNeedLines(ctx.planning(), pid, { from: t0 });
  // een nieuwe (nog niet bevestigde) klant die enkel bij dit project hoorde, verdwijnt mee
  const cust = p.customer_id ? m.customers.find((c) => c.id === p.customer_id) : null;
  const dropCust = !!cust?.pending && !cust.deleted && !alive(m.projects).some((x) => x.id !== pid && x.customer_id === cust.id);
  const flagCust = (mm, deleted, t) => {
    if (!dropCust) return;
    const c = mm.customers.find((x) => x.id === cust.id);
    if (c) Object.assign(c, { deleted, updated: t });
    for (const s of mm.sites ?? []) if (s.from_customer && s.customer_id === cust.id) Object.assign(s, { deleted, updated: t });
  };
  ctx.store.change(PATHS.master, EMPTY_MASTER(), (mm) => { const r = mm.projects.find((x) => x.id === pid); if (r) Object.assign(r, { deleted: true, updated: now }); flagCust(mm, true, now); });
  if (todoIds.length) changeTodos(ctx, (doc) => { for (const t of doc.items) if (todoIds.includes(t.id)) Object.assign(t, { deleted: true, updated: now }); });
  ctx.store.change(PATHS.planning, { items: [] }, (pl) => {
    for (const it of pl.items ?? []) if (planIds.includes(it.id)) Object.assign(it, { deleted: true, updated: now });
    if (needs.length) setProjectNeed(pl, pid, []);
  });
  if (openPid === pid) openPid = null;
  redraw();
  toast(`${offer ? 'Offerte' : 'Project'} "${name}" verwijderd`, '', {
    label: 'Ongedaan maken',
    fn: () => {
      const t = Date.now();
      ctx.store.change(PATHS.master, EMPTY_MASTER(), (mm) => { const r = mm.projects.find((x) => x.id === pid); if (r) Object.assign(r, { deleted: false, updated: t }); flagCust(mm, false, t); });
      if (todoIds.length) changeTodos(ctx, (doc) => { for (const x of doc.items) if (todoIds.includes(x.id)) Object.assign(x, { deleted: false, updated: t }); });
      ctx.store.change(PATHS.planning, { items: [] }, (pl) => {
        for (const it of pl.items ?? []) if (planIds.includes(it.id)) Object.assign(it, { deleted: false, updated: t });
        if (needs.length) setProjectNeed(pl, pid, needs);
      });
      redraw();
    },
  });
}

async function usedOf(ctx, pid) {
  const { emps, months } = await loadRegs(ctx);
  const rows = [];
  for (const e of emps) {
    for (const mo of months) {
      const reg = ctx.store.get(PATHS.reg(mo, e.username), null);
      for (const [date, d] of Object.entries(reg?.days ?? {})) {
        for (const mat of d.material ?? []) if (mat.projectId === pid && mat.description) rows.push({ date, who: e.name ?? e.username, owner: e.username, ...mat });
      }
    }
  }
  return rows;
}

/**
 * Op welke dagen werkte deze persoon aan het project (uren of materiaal op dat project)?
 * Enkel het materiaal van die dagen mag hij aanpassen of wissen (ook dat van collega's).
 */
function workedDays(ctx, username, pid) {
  const days = new Set();
  for (let i = 0; i < 12; i++) {
    const mo = shiftMonth(today().slice(0, 7), -i);
    const reg = ctx.store.get(PATHS.reg(mo, username), null);
    for (const [date, d] of Object.entries(reg?.days ?? {})) {
      if ((d.segments ?? []).some((x) => x.projectId === pid) || (d.material ?? []).some((x) => x.projectId === pid)) days.add(date);
    }
  }
  return days;
}

/** Eén regel gebruikt materiaal aanpassen of wissen, in de uren van wie het ingaf */
export function changeUsed(ctx, { owner, date, id }, fn) {
  const mo = date.slice(0, 7);
  ctx.store.change(PATHS.reg(mo, owner), { username: owner, month: mo, days: {} }, (reg) => {
    const d = reg.days?.[date];
    if (!d) return;
    d.material = fn([...(d.material ?? [])], id);
    d.updated = Date.now();
  });
}

/** Weggeveegde regel gebruikt materiaal: weg, met ongedaan maken */
export function deleteUsed(ctx, box, redraw) {
  const key = { owner: box.dataset.owner, date: box.dataset.date, id: box.dataset.usedId };
  let gone = null; let at = -1;
  changeUsed(ctx, key, (list, id) => { at = list.findIndex((x) => x.id === id); if (at >= 0) [gone] = list.splice(at, 1); return list; });
  redraw();
  if (gone) {
    toast(`${gone.description} gewist`, '', { label: 'Ongedaan maken', fn: () => { changeUsed(ctx, key, (list) => { list.splice(Math.max(0, at), 0, gone); return list; }); redraw(); } });
  }
}

function usedHtml(rows, canEdit = () => false) {
  if (!rows.length) return '<p class="muted small">Nog niets gebruikt op dit project.</p>';
  const groups = new Map();
  for (const r of rows) {
    const k = `${needKey(r.description)}|${r.unit ?? ''}`;
    if (!groups.has(k)) groups.set(k, { description: r.description, unit: r.unit ?? '', qty: 0, rows: [] });
    const g = groups.get(k);
    g.qty += Number(r.qty) || 0; g.rows.push(r);
  }
  const fmtQty = (q) => String(Math.round(q * 100) / 100).replace('.', ',');
  // omschrijving: tik erop om ze aan te passen
  const descInput = (r) => `<input class="pp-need-text pp-used-desc" data-pp="used-desc" value="${esc(r.description)}" aria-label="Omschrijving" autocomplete="off" enterkeyhint="done">`;
  return `<div class="pp-used-list">${[...groups.values()].sort((a, b) => a.description.localeCompare(b.description, 'nl')).map((g) => {
    // maar één keer ingegeven: het aantal meteen op de lijn aanpassen, de lijn opzij vegen = wissen
    const r = g.rows.length === 1 ? g.rows[0] : null;
    if (r) {
      const who = `<small class="muted">${esc(fmtDate(r.date, { day: 'numeric', month: 'short' }))} · <span title="${esc(r.who)}">${esc(initials(r.who))}</span></small>`;
      const photos = (r.photos ?? []).map((p) => ` <button type="button" class="photo mini" data-photo="${esc(p.name)}" aria-label="Foto bekijken"></button>`).join('');
      if (r.id && canEdit(r.date)) {
        return `<div class="mat-swipe can-swipe pp-used-one" data-owner="${esc(r.owner)}" data-date="${esc(r.date)}" data-used-id="${esc(r.id)}"><span class="mat-del-bg" aria-hidden="true"><span>Wissen</span><span>Wissen</span></span>
          <div class="swipe-row pp-used-single"><span class="pp-used-txt">${descInput(r)} ${who}${photos}</span><input class="pp-used-qty" type="number" inputmode="decimal" step="any" min="0" value="${r.qty ?? ''}" data-pp="used-qty" aria-label="Aantal"><span class="muted">${esc(r.unit ?? '')}</span></div></div>`;
      }
      return `<div class="pp-used-one"><div class="pp-used-single"><span>${esc(g.description)} ${who}${photos}</span><b>${fmtQty(Number(r.qty) || 0)}</b><span class="muted">${esc(r.unit ?? '')}</span></div></div>`;
    }
    return `<details class="pp-used-row">
      <summary><span>${esc(g.description)}</span><b>${String(Math.round(g.qty * 100) / 100).replace('.', ',')} ${esc(g.unit)}</b></summary>
      <ul>${g.rows.sort((a, b) => b.date.localeCompare(a.date)).map((r) => {
        const txt = `${esc(fmtDate(r.date, { day: 'numeric', month: 'short' }))} · <span title="${esc(r.who)}">${esc(initials(r.who))}</span>`;
        const photos = (r.photos ?? []).map((p) => ` <button type="button" class="photo mini" data-photo="${esc(p.name)}" aria-label="Foto bekijken"></button>`).join('');
        // wie die dag aan het project werkte: aantal aanpassen en opzij vegen = wissen
        if (r.id && canEdit(r.date)) {
          return `<li class="mat-swipe can-swipe pp-used-line" data-owner="${esc(r.owner)}" data-date="${esc(r.date)}" data-used-id="${esc(r.id)}"><span class="mat-del-bg" aria-hidden="true"><span>Wissen</span><span>Wissen</span></span>
            <div class="swipe-row pp-used-edit"><span class="pp-used-txt">${descInput(r)} <small class="muted">${txt}</small></span><input class="pp-used-qty" type="number" inputmode="decimal" step="any" min="0" value="${r.qty ?? ''}" data-pp="used-qty" aria-label="Aantal"><span class="muted">${esc(r.unit ?? '')}</span>${photos}</div></li>`;
        }
        return `<li>${txt} · ${esc(needLine(r))}${photos}</li>`;
      }).join('')}</ul></details>`;
  }).join('')}</div>`;
}

// ---------- Acties (projectpagina én Dag) ----------

/**
 * Knoppen en formulieren van de projectstukken. Eén keer per element; redraw tekent opnieuw.
 */
export function wireProjectPanel(el, ctx, { redraw }) {
  if (el._pp) for (const [t, f] of el._pp) el.removeEventListener(t, f, true);
  const me = meOf(ctx);
  const m = () => ctx.master();
  const loadUsed = async (details) => {
    const body = details.querySelector('.pp-used-body');
    if (!body || body.dataset.loaded) return;
    body.dataset.loaded = '1';
    // het beheer mag alles aanpassen; een werknemer enkel het materiaal van de dagen dat hij aan het project werkte
    const mine = adminMode ? null : workedDays(ctx, me, body.dataset.pid);
    body.innerHTML = usedHtml(await usedOf(ctx, body.dataset.pid), (date) => !mine || mine.has(date));
    loadPhotos(ctx, body);
  };
  const onSubmit = async (e) => {
    const f = e.target.closest('form');
    if (!f || !(f.classList.contains('pp-todo-add') || f.classList.contains('pp-need-add') || f.classList.contains('pp-used-add') || f.classList.contains('pp-stock-add'))) return;
    e.preventDefault();
    e.stopPropagation();
    const v = f.elements.t.value.trim();
    if (!v) return;
    const pid = f.dataset.pid;
    if (f.classList.contains('pp-todo-add')) {
      const title = summarize(v);
      changeTodos(ctx, (doc) => doc.items.push({ id: uid(), projectId: pid, title, details: title === v ? '' : v, photos: [], by: me, at: Date.now(), done: false, confirmed: false, updated: Date.now() }));
    } else if (f.classList.contains('pp-need-add')) {
      const line = parseNeedLine(v);
      ctx.store.change(PATHS.planning, { items: [] }, (pl) => addProjectNeed(pl, pid, [line], today()));
    } else if (f.classList.contains('pp-stock-add')) {
      const title = summarize(v);
      changeTodos(ctx, (doc) => doc.items.push({ id: uid(), projectId: STOCK, kind: 'tekort', title, details: title === v ? '' : v, photos: [], by: me, at: Date.now(), done: false, confirmed: false, updated: Date.now() }));
    } else {
      // gebruikt materiaal: vandaag, op naam van wie het toevoegt (met eventuele foto's)
      const line = parseNeedLine(v);
      // aantal uit het vakje Aantal (gaat voor), anders vooraan getypt ("10 m kabel"), anders 1
      const qIn = Number(String(f.elements.q?.value ?? '').replace(',', '.'));
      if (f.elements.q?.value && Number.isFinite(qIn) && qIn > 0) line.qty = qIn;
      const files = [...(f.querySelector('input[type=file]')?.files ?? [])];
      let photos = [];
      if (files.length) { toast('Foto\'s opslaan…'); try { photos = await uploadPhotos(ctx, files, me, 'mat', pid); } catch (err) { toast(err.message, 'err'); } }
      // gekozen uit de voorstellen: juiste naam, eenheid en artikelcode (de prijs klopt dan bij de facturatie)
      const pk = f._pick && plain(line.description) === plain(f._pick.description) ? f._pick : null;
      f._pick = null;
      const link = pk ? { description: pk.description, unit: line.unit || pk.unit || '', articleId: pk.articleId ?? null, code: pk.code ?? null, supplier: pk.supplier ?? null, catalogDesc: pk.catalogDesc ?? null }
        : { description: line.description, unit: line.unit ?? '', articleId: null };
      const d = today(); const mo = d.slice(0, 7);
      const who = me ?? 'beheer'; // beheer zonder werknemerslogin
      ctx.store.change(PATHS.reg(mo, who), { username: who, month: mo, days: {} }, (reg) => {
        const day = reg.days[d] ?? { segments: [], material: [] };
        day.material = [...(day.material ?? []), { id: uid(), qty: line.qty ?? 1, ...link, projectId: pid, ...(photos.length ? { photos } : {}) }];
        reg.days[d] = { ...day, updated: Date.now() };
      });
      toast('Toegevoegd aan je materiaal van vandaag', 'ok');
    }
    const key = f.className; const p = f.dataset.pid;
    redraw();
    el.querySelector(`form[class="${CSS.escape(key)}"][data-pid="${CSS.escape(p ?? '')}"] input[name=t]`)?.focus();
  };
  const onClick = (e) => {
    const ph = e.target.closest('[data-photo]');
    if (ph && el.contains(ph) && ph.closest('.pp-sec, .pp-photos, .pp-stock')) {
      e.preventDefault();
      const all = [...ph.closest('.pp-sec, .pp-photos, .pp-stock').querySelectorAll('[data-photo]')].filter((x) => x.dataset.url);
      if (ph.dataset.url) showPhoto(all.map((x) => x.dataset.url), all.indexOf(ph));
      return;
    }
    const a = e.target.closest('[data-pp]')?.dataset.pp;
    if (a === 'todo-open') {
      e.preventDefault();
      const id = e.target.closest('[data-todo]').dataset.todo;
      return openDetail(ctx, id, { me, name: (u) => nameOf(m(), u), label: (pid) => labelOf(m(), pid), asAdmin: false, onSaved: redraw, projectOptions: null });
    }
    if (a === 'offer-accept') {
      // enkel een beheerder met "Nieuwe projecten zonder bevestiging" keurt een offerte goed
      if (needsConfirm(ctx)) return toast('Enkel een beheerder kan een offerte goedkeuren.', 'err');
      const pid = e.target.closest('[data-project]')?.dataset.project;
      if (!pid) return;
      confirmDialog({ title: 'Offerte aanvaard?', text: 'Ze komt bij Actueel als project op offerte, met alle puntjes, materiaal en foto\'s.', ok: 'Aanvaarden', cancel: 'Annuleren' }).then((ok) => {
        if (!ok) return;
        ctx.store.change(PATHS.master, EMPTY_MASTER(), (mm) => { const p = mm.projects.find((x) => x.id === pid); if (p) { delete p.stage; delete p.offer_done; Object.assign(p, { billing: 'offerte', updated: Date.now() }); } });
        tab = 'actueel'; openPid = pid;
        toast('Offerte aanvaard: nu bij Actueel', 'ok');
        redraw();
      });
      return;
    }
    if (a === 'todo-confirm' || a === 'todo-reopen') {
      const id = e.target.closest('[data-todo]').dataset.todo;
      changeTodos(ctx, (doc) => {
        const x = doc.items.find((i) => i.id === id);
        if (!x) return;
        if (a === 'todo-confirm') Object.assign(x, { confirmed: true, confirmed_by: me, confirmed_at: Date.now() });
        else Object.assign(x, { done: false, done_by: null, done_at: null });
        x.updated = Date.now();
      });
      toast(a === 'todo-confirm' ? 'Bevestigd' : 'Terug open gezet', 'ok');
      return redraw();
    }
    if (a === 'proj-confirm') {
      const pid = e.target.closest('[data-project]')?.dataset.project;
      ctx.store.change(PATHS.master, EMPTY_MASTER(), (mm) => {
        const p = mm.projects.find((x) => x.id === pid);
        if (!p) return;
        delete p.pending; p.updated = Date.now();
        const c = mm.customers.find((x) => x.id === p.customer_id);
        if (c?.pending) { delete c.pending; c.updated = Date.now(); }
      });
      toast('Project bevestigd', 'ok');
      return redraw();
    }
    if (a === 'proj-done' || a === 'proj-undone') {
      const pid = e.target.closest('[data-project]')?.dataset.project;
      if (!pid) return;
      const on = a === 'proj-done';
      const go = () => {
        ctx.store.change(PATHS.master, EMPTY_MASTER(), (mm) => {
          const p = mm.projects.find((x) => x.id === pid);
          if (!p) return;
          if (on) Object.assign(p, { done: true, done_at: Date.now(), done_by: me, active: false, updated: Date.now() });
          else { Object.assign(p, { done: false, active: true, updated: Date.now() }); delete p.done_at; delete p.done_by; }
        });
        if (!on) tab = 'actueel';
        openPid = on ? null : pid;
        toast(on ? 'Project afgerond: staat bij "Afgerond"' : 'Project terug bij Actueel', 'ok');
        redraw();
      };
      if (!on) { go(); return; }
      confirmDialog({ title: 'Project afronden?', text: 'Het project gaat naar het tabblad Afgerond en verdwijnt uit de keuzelijsten bij Dag en de planning. Je kan het altijd terugzetten.', ok: 'Afronden', cancel: 'Annuleren' }).then((ok) => { if (ok) go(); });
      return;
    }
    if (a === 'proj-edit') {
      const pid = e.target.closest('[data-project]')?.dataset.project;
      editProjectDialog(ctx, pid).then((ok) => { if (ok) { toast('Project aangepast', 'ok'); redraw(); } });
      return;
    }
    if (a === 'stock-back') {
      const id = e.target.closest('[data-todo]').dataset.todo;
      changeTodos(ctx, (doc) => { const t = doc.items.find((x) => x.id === id); if (t) Object.assign(t, { ordered_at: null, ordered_by: null, delivered_at: null, updated: Date.now() }); });
      toast('Terug bij "Te bestellen"', 'ok');
      return redraw();
    }
  };
  const onChange = async (e) => {
    const t = e.target;
    const a = t.dataset.pp;
    if (a === 'todo-toggle') {
      const id = t.closest('[data-todo]').dataset.todo;
      const on = t.checked;
      const self = selfConfirmed(ctx, me);
      changeTodos(ctx, (doc) => { const x = doc.items.find((i) => i.id === id); if (x) Object.assign(x, on ? { done: true, done_by: me, done_at: Date.now(), ...(self ? { confirmed: true, confirmed_by: me, confirmed_at: Date.now() } : {}) } : { done: false, done_by: null, done_at: null }, { updated: Date.now() }); });
      if (on) toast(self ? 'Afgevinkt' : 'Afgevinkt: de beheerder bevestigt nog', 'ok');
      setTimeout(redraw, on ? 600 : 0);
      return;
    }
    if (a === 'offer-done') {
      // offerte afgewerkt (opgemaakt, nog niet verkocht): naar de groep onderaan, of terug
      const pid = t.closest('[data-project]')?.dataset.project;
      const on = t.checked;
      if (!pid) return;
      ctx.store.change(PATHS.master, EMPTY_MASTER(), (mm) => { const p = mm.projects.find((x) => x.id === pid); if (p) Object.assign(p, { offer_done: on ? Date.now() : null, updated: Date.now() }); });
      toast(on ? 'Afgewerkt: staat bij "Afgewerkte offertes"' : 'Terug bij de offertes', 'ok');
      setTimeout(redraw, on ? 400 : 0);
      return;
    }
    if (a === 'stock-ordered' || a === 'stock-in') {
      const id = t.closest('[data-todo]').dataset.todo;
      const on = t.checked;
      changeTodos(ctx, (doc) => {
        const x = doc.items.find((i) => i.id === id);
        if (!x) return;
        if (a === 'stock-ordered') Object.assign(x, on ? { ordered_at: Date.now(), ordered_by: me } : { ordered_at: null, ordered_by: null });
        else Object.assign(x, on ? { delivered_at: Date.now(), delivered_by: me } : { delivered_at: null, delivered_by: null });
        x.updated = Date.now();
      });
      toast(a === 'stock-ordered' ? (on ? 'Besteld: staat morgen bij "Besteld"' : 'Terug te bestellen') : (on ? 'Binnen: verdwijnt morgen uit de lijst' : 'Nog niet binnen'), 'ok');
      return redraw();
    }
    if (a === 'used-qty') {
      const li = t.closest('[data-used-id]');
      changeUsed(ctx, { owner: li.dataset.owner, date: li.dataset.date, id: li.dataset.usedId }, (list, id) => list.map((x) => (x.id === id ? { ...x, qty: t.value === '' ? null : Number(t.value) } : x)));
      toast('Aantal aangepast', 'ok');
      return;
    }
    if (a === 'used-desc') {
      const li = t.closest('[data-used-id]');
      const v = t.value.trim();
      if (!v) { toast('Vul een omschrijving in (of veeg de regel opzij om te wissen).', 'err'); return; }
      // andere omschrijving = ander materiaal: de koppeling met het artikel uit de prijslijst valt weg
      changeUsed(ctx, { owner: li.dataset.owner, date: li.dataset.date, id: li.dataset.usedId }, (list, id) => list.map((x) => (x.id === id && x.description !== v ? { ...x, description: v, articleId: null, code: null, supplier: null, catalogDesc: null } : x)));
      toast('Omschrijving aangepast', 'ok');
      return;
    }
    if (a === 'need-desc') {
      // omschrijving aanpassen (foto's, aantal en vinkje blijven bij de regel)
      const pid = t.closest('[data-project], [data-need-pid]')?.dataset.project ?? t.closest('[data-need-pid]')?.dataset.needPid;
      const row = t.closest('[data-key]');
      const k = row.dataset.key;
      const v = t.value.trim().replace(/\s+/g, ' ');
      if (!v) { toast('Typ een omschrijving. Wissen: veeg de regel opzij.', 'err'); return redraw(); }
      const nk = needKey(v);
      let dup = false;
      ctx.store.change(PATHS.planning, { items: [] }, (pl) => {
        const lines = projectNeedLines(pl, pid, { from: today() });
        if (nk !== k && lines.some((l) => needKey(l.description) === nk)) { dup = true; return; }
        setProjectNeed(pl, pid, lines.map((l) => (needKey(l.description) === k ? { ...l, description: v } : l)));
      });
      if (dup) { toast('Die regel staat er al.', 'err'); return redraw(); }
      row.dataset.key = nk;
      toast('Aangepast', 'ok');
      return;
    }
    if (a === 'need-done' || a === 'need-qty') {
      const pid = t.closest('[data-project], [data-need-pid]')?.dataset.project ?? t.closest('[data-need-pid]')?.dataset.needPid;
      const k = t.closest('[data-key]').dataset.key;
      ctx.store.change(PATHS.planning, { items: [] }, (pl) => {
        const lines = projectNeedLines(pl, pid, { from: today() }).map((l) => {
          if (needKey(l.description) !== k) return l;
          if (a === 'need-done') return t.checked ? { ...l, done: true, done_by: me, done_at: Date.now() } : { ...l, done: false, done_by: null, done_at: null };
          return { ...l, qty: t.value === '' ? null : Number(t.value) };
        });
        setProjectNeed(pl, pid, lines);
      });
      if (a === 'need-done') setTimeout(redraw, 300);
      return;
    }
    if (t.type !== 'file' || !t.files?.length) return;
    const files = [...t.files];
    try {
      if (a === 'need-photo') {
        const pid = t.closest('[data-project], [data-need-pid]')?.dataset.project ?? t.closest('[data-need-pid]')?.dataset.needPid;
        const k = t.closest('[data-key]').dataset.key;
        toast('Foto\'s opslaan…');
        const names = await uploadPhotos(ctx, files, me, 'nodig', pid);
        ctx.store.change(PATHS.planning, { items: [] }, (pl) => {
          const lines = projectNeedLines(pl, pid, { from: today() }).map((l) => (needKey(l.description) === k ? { ...l, photos: [...(l.photos ?? []), ...names] } : l));
          setProjectNeed(pl, pid, lines);
        });
        toast(`${names.length} foto${names.length === 1 ? '' : '\'s'} toegevoegd`, 'ok');
        return redraw();
      }
      if (a === 'proj-photo') {
        const pid = t.closest('[data-project]')?.dataset.project;
        toast('Foto\'s opslaan…');
        const names = await uploadPhotos(ctx, files, me, 'project', pid);
        ctx.store.change(PATHS.master, EMPTY_MASTER(), (mm) => { const p = mm.projects.find((x) => x.id === pid); if (p) { p.photos = [...(p.photos ?? []), ...names]; p.updated = Date.now(); } });
        toast(`${names.length} foto${names.length === 1 ? '' : '\'s'} toegevoegd`, 'ok');
        return redraw();
      }
    } catch (err) { toast(err.message, 'err'); }
  };
  const onToggle = (e) => { if (e.target.matches?.('details.pp-used') && e.target.open) loadUsed(e.target); };
  el._pp = [['submit', onSubmit], ['click', onClick], ['change', onChange], ['toggle', onToggle]];
  for (const [t, f] of el._pp) el.addEventListener(t, f, true);
  // gebruikt materiaal: voorstellen tijdens het typen (eigen artikels en prijslijsten), zoals op Dag
  suggestOn(el, 'form.pp-used-add input[name=t]', (input) => ({
    search: (q) => materialSuggest(ctx, parseNeedLine(q).description),
    onPick: ({ data }) => {
      const f = input.closest('form');
      const typed = parseNeedLine(input.value);
      f._pick = data;
      // een vooraan getypt aantal ("10 m kabel") gaat naar het vakje Aantal; dan meteen naar het aantal
      // (de eenheid komt van het gekozen artikel)
      input.value = data.description;
      if (typed.qty != null && f.elements.q) f.elements.q.value = String(typed.qty);
      focusQty(f);
    },
  }));
  // Enter in het artikel → naar het aantal; Enter in het aantal → toevoegen en een nieuwe lege lijn
  // (niet tijdens het opvangen: een gekozen voorstel in de lijst gaat voor)
  const focusQty = (f) => setTimeout(() => {
    const q = f.isConnected ? f.elements.q : null;
    if (!q) return;
    q.focus();
    try { q.select(); } catch { /* geen selectie bij een getalveld */ }
  }, 0);
  const onKey = (e) => {
    if (e.key !== 'Enter') return;
    const f = e.target.closest?.('form.pp-used-add');
    if (!f) return;
    e.preventDefault();
    if (e.target.name === 't') { if (e.target.value.trim()) focusQty(f); return; }
    if (e.target.name === 'q') f.requestSubmit();
  };
  el.removeEventListener('keydown', el._ppKey);
  el._ppKey = onKey;
  el.addEventListener('keydown', onKey);
  // al open (bv. na hertekenen): meteen laden
  el.querySelectorAll('details.pp-used[open]').forEach(loadUsed);
  loadPhotos(ctx, el);
  loadBilled(ctx, el);
}

/**
 * Stock: wat nog besteld moet worden en wat besteld is. Afgevinkt als besteld komt pas de dag erna bij
 * "Besteld"; afgevinkt als binnen verdwijnt pas de dag erna. Geleverd materiaal is daarna niet meer te zien.
 */
export function stockLists(items, t0, dayOf = (ts) => (ts ? localDate(ts) : null)) {
  const stock = items.filter((t) => !t.deleted && isStock(t));
  return {
    toOrder: stock.filter((t) => !t.ordered_at || dayOf(t.ordered_at) >= t0),
    ordered: stock.filter((t) => t.ordered_at && dayOf(t.ordered_at) < t0 && (!t.delivered_at || dayOf(t.delivered_at) >= t0)),
  };
}

/** Beheer: per project in regie tot wanneer er gefactureerd werd (register van de factuurbijlagen op OneDrive) */
async function loadBilled(ctx, el) {
  const boxes = [...el.querySelectorAll('[data-billed]')];
  if (!boxes.length) return;
  let list;
  try { list = await invoicesOf(ctx); } catch { boxes.forEach((b) => { b.textContent = '🧾 Facturatie niet beschikbaar'; }); return; }
  const money = (n) => new Intl.NumberFormat('nl-BE', { style: 'currency', currency: 'EUR' }).format(n ?? 0);
  for (const b of boxes) {
    const pid = b.dataset.billed;
    const mine = list.filter((x) => x.projectId === pid).sort((a, c) => c.to.localeCompare(a.to));
    const go = `<a href="#beheer/bijlage" data-bill-pid="${esc(pid)}">Factuurbijlage maken ›</a>`;
    b.innerHTML = mine.length
      ? `🧾 <b>Gefactureerd tot ${esc(fmtDate(mine[0].to, { day: 'numeric', month: 'short', year: 'numeric' }))}</b> · ${mine.length} bijlage${mine.length === 1 ? '' : 'n'} · samen ${esc(money(mine.reduce((t, x) => t + (x.total ?? 0), 0)))} excl. btw · ${go}`
      : `🧾 Nog niet gefactureerd · ${go}`;
    b.querySelector('[data-bill-pid]').onclick = () => presetInvoice(pid);
  }
}

// ---------- Het tabblad Projecten ----------

/**
 * view 'projecten': Actueel, Offerte, Afgerond. view 'tekort' (eigen knop onderaan):
 * bovenaan Aanvullen bestelwagen, daaronder de stock (te bestellen en besteld).
 */
export function renderProjects(el, { ctx, admin = false, owns = null, main = true, ownsCustomer: ownsCust = null, view = 'projecten' }) {
  const short = view === 'tekort';
  if (short) tab = 'stock';
  else if (tab === 'stock') tab = 'actueel';
  adminMode = admin;
  ownsFn = admin ? owns : null;
  mainMode = !admin || main;
  const m = ctx.master();
  const t0 = today();
  const items = todoItems(ctx);
  const planning = ctx.planning();
  // beheer van een firma: enkel de eigen projecten
  const projects = alive(m.projects).filter((p) => (tab === 'afgerond' ? isDone(p) && !isOffer(p) : !isDone(p)) && (!ownsFn || ownsFn(p)));
  const plannedFrom = new Set(alive(planning.items).filter((x) => x.date >= t0).map((x) => x.projectId));
  const recent = Date.now() - 30 * 86400000;

  // firma's: labeltje en filter zodra er minstens twee zijn
  const firms = firmsOf(m);
  const showFirms = firms.length > 1 && !ownsFn;
  if (!firms.some((f) => f.id === firmFilter)) firmFilter = '';
  let body = '';
  if (tab === 'stock') {
    const { toOrder, ordered } = stockLists(items, t0);
    const row = (t, act, on) => `<li class="todo-item ${on ? 'done' : ''}" data-todo="${esc(t.id)}">
        <input type="checkbox" class="round-check" data-pp="${act}" ${on ? 'checked' : ''} aria-label="${act === 'stock-ordered' ? 'Besteld' : 'Binnen'}">
        <button type="button" class="todo-title" data-pp="todo-open">${esc(titleOf(t))}${(t.photos ?? []).length ? ` <span class="todo-badge">📷 ${(t.photos ?? []).length}</span>` : ''}
          <small class="todo-meta">${t.projectId && t.projectId !== STOCK ? `${esc(labelOf(m, t.projectId))} · ` : ''}${esc(initials(nameOf(m, t.by)))}${t.at ? ` · ${esc(when(t.at))}` : ''}${t.ordered_at ? ` · besteld ${esc(when(t.ordered_at))}` : ''}</small></button>
        ${act === 'stock-in' ? '<button type="button" class="link small" data-pp="stock-back">↺ Terug</button>' : ''}
      </li>`;
    body = `<section class="card pp-stock"><h2 class="pp-h">Te bestellen</h2>
        <ul class="todo-list">${toOrder.sort((a, b) => (a.at ?? 0) - (b.at ?? 0)).map((t) => row(t, 'stock-ordered', !!t.ordered_at)).join('')}</ul>
        <form class="need-add pp-stock-add"><label><span class="need-plus" aria-hidden="true">+</span><input name="t" id="stockAdd" placeholder="Toevoegen, bv. 10 st wago 3-polig" aria-label="Bij te bestellen" autocomplete="off" enterkeyhint="next"></label></form>
        ${toOrder.length ? '<p class="muted small">Vink af als het besteld is: het staat dan vanaf morgen bij "Besteld".</p>' : ''}</section>
      <section class="card pp-stock"><h2 class="pp-h">Besteld</h2>
        ${ordered.length ? `<ul class="todo-list">${ordered.map((t) => row(t, 'stock-in', !!t.delivered_at)).join('')}</ul><p class="muted small">Vink af als het binnen is: het verdwijnt dan morgen uit de lijst.</p>` : '<p class="muted small">Niets besteld.</p>'}</section>`;
  } else {
    const offer = tab === 'offerte';
    const finished = tab === 'afgerond';
    const list = projects.filter((p) => (offer ? isOffer(p) : !isOffer(p)));
    // zonder zoeken: enkel projecten waar iets te doen is (puntjes, materiaal, ingepland) of die nieuw zijn
    const relevant = (p) => offer || finished || p.id === openPid || items.some((t) => t.projectId === p.id && !t.confirmed && !isStock(t))
      || projectNeedLines(planning, p.id, { from: t0 }).length || plannedFrom.has(p.id) || (p.created_at ?? 0) > recent;
    // Actueel: de vaste projecten (onderhoud en losse werken) apart onderaan, altijd te zien in die groep
    const rows = list.map((p) => ({ id: p.id, label: labelOf(m, p.id), rel: relevant(p) || (!finished && isStanding(p)), done: offer && !!p.offer_done, firm: firmOfProject(m, p), standing: !offer && !finished && isStanding(p) }));
    const nextPlan = new Map();
    for (const it of alive(planning.items)) if (it.date >= t0 && (!nextPlan.has(it.projectId) || it.date < nextPlan.get(it.projectId))) nextPlan.set(it.projectId, it.date);
    for (const r of rows) { r.conf = adminMode ? toConfirmOf(ctx, r.id) : 0; r.next = nextPlan.get(r.id) ?? null; if (r.conf) r.rel = true; }
    const doneAt = new Map(list.map((p) => [p.id, p.done_at ?? 0]));
    if (finished) rows.sort((a, b) => doneAt.get(b.id) - doneAt.get(a.id) || a.label.localeCompare(b.label, 'nl'));
    else rows.sort((a, b) => (b.conf > 0) - (a.conf > 0) || (a.next ? 0 : 1) - (b.next ? 0 : 1) || (a.next && b.next ? a.next.localeCompare(b.next) : 0) || a.label.localeCompare(b.label, 'nl'));
    const rowHtml = (r) => {
      const isOpen = r.id === openPid;
      const nt = todosOf(ctx, r.id).filter((t) => !t.done).length;
      const nn = projectNeedLines(planning, r.id, { from: t0 }).length;
      const nextLbl = r.next ? fmtDate(r.next, { weekday: 'short', day: 'numeric', month: 'short' }) : '';
      const head = `<button type="button" class="todo-head-btn" data-act="fold" aria-expanded="${isOpen}">
          ${showFirms ? firmTag(r.firm) : ''}<span class="todo-pname">${esc(r.label)}</span>${r.conf ? `<i class="nav-badge inline" title="Te bevestigen">${r.conf}</i>` : ''}${r.next ? `<small class="pp-next ${r.next === t0 ? 'today' : ''}" title="Ingepland">📅 ${esc(r.next === t0 ? 'vandaag' : nextLbl)}</small>` : ''}${nn ? `<span class="todo-count" title="Materiaal nodig">🧰 ${nn}</span>` : ''}${nt ? `<span class="todo-count" title="Open puntjes">${nt}</span>` : ''}<span class="chev" aria-hidden="true">›</span></button>`;
      // beheer: offerte afvinken = afgewerkt (opgemaakt, nog niet verkocht)
      const check = adminMode && offer ? `<input type="checkbox" class="round-check pp-offer-check" data-pp="offer-done" ${r.done ? 'checked' : ''} aria-label="Offerte afgewerkt">` : '';
      const inner = check ? `<div class="pp-offer-head">${check}${head}</div>` : head;
      // beheer: een project of offerte opzij vegen = verwijderen
      return `<section class="todo-project ${isOpen ? 'open' : ''} ${r.conf ? 'pp-confirm' : ''} ${r.done ? 'pp-offer-done' : ''}" data-project="${esc(r.id)}" data-label="${esc(r.label.toLowerCase())}" data-rel="${r.rel ? 1 : 0}" data-firm="${esc(r.firm?.id ?? '')}">
        ${adminMode ? `<div class="mat-swipe can-swipe pp-proj-swipe" data-del-project="${esc(r.id)}"><span class="mat-del-bg" aria-hidden="true"><span>Verwijderen</span><span>Verwijderen</span></span><div class="swipe-row">${inner}</div></div>` : inner}
        ${isOpen ? `<div class="pp-panel">${panelHtml(ctx, r.id)}</div>` : ''}
      </section>`;
    };
    const openRows = rows.filter((r) => !r.done && !r.standing);
    const doneRows = rows.filter((r) => r.done);
    const standingRows = rows.filter((r) => r.standing);
    // afgewerkte offertes: onderaan in een eigen groep, standaard dicht
    const doneHtml = doneRows.length ? `<details class="pp-done-group" data-g="done" ${doneOpen || doneRows.some((r) => r.id === openPid) ? 'open' : ''}>
        <summary><span class="todo-pname">Afgewerkte offertes</span><span class="todo-count">${doneRows.length}</span></summary>
        <p class="muted small pp-done-note">Opgemaakt, nog niet verkocht.</p>
        <div class="todo-groups">${doneRows.map(rowHtml).join('')}</div></details>` : '';
    // onderhoud en losse werken: één vast project per klant, onderaan, standaard dicht
    const standingHtml = standingRows.length ? `<details class="pp-done-group" data-g="standing" ${standingOpen || standingRows.some((r) => r.id === openPid) ? 'open' : ''}>
        <summary><span class="todo-pname">🔧 ${STANDING_NAME}</span><span class="todo-count">${standingRows.length}</span></summary>
        <p class="muted small pp-done-note">Eén vast project per klant, vanzelf aangemaakt voor werk zonder eigen project.</p>
        <div class="todo-groups">${standingRows.map(rowHtml).join('')}</div></details>` : '';
    body = rows.length ? `${openRows.length ? `<div class="todo-groups">${openRows.map(rowHtml).join('')}</div>` : ''}${doneHtml}${standingHtml}<p class="muted small center" id="ppNoMatch" hidden>Geen project gevonden.</p>`
      : `<section class="card"><p class="muted">${offer ? 'Nog geen offertes. Tik op + om er een te maken.' : finished ? 'Nog geen afgeronde projecten. Open een project bij Actueel en tik op ✓ Project afronden.' : 'Nog geen projecten.'}</p></section>`;
  }

  // beheer: nieuwe klanten (en projecten) van werknemers bevestigen of samenvoegen, bovenaan Actueel
  const newCust = adminMode && tab === 'actueel' ? alive(m.customers).filter((c) => c.pending && (!ownsFn || ownsCust?.(c))).length : 0;
  el.innerHTML = short ? `${vanSectionHtml(ctx, meOf(ctx))}${body}` : `<nav class="subtabs pp-tabs" aria-label="Soort">${[['actueel', '🏗️ Actueel'], ['offerte', '📄 Offerte'], ['afgerond', '✓ Afgerond']].map(([k, l]) => `<a href="#" data-tab="${k}" class="${k === tab ? 'active' : ''}">${l}</a>`).join('')}</nav>
    ${newCust ? `<a class="pp-newcust" href="#beheer/nieuw"><span class="todo-pname">Nieuwe klanten te bevestigen</span><i class="nav-badge inline">${newCust}</i><span class="chev" aria-hidden="true">›</span></a>` : ''}
    <div class="pp-search"><input type="search" id="ppSearch" class="todo-search" placeholder="🔍 Zoek ${tab === 'offerte' ? 'een offerte' : tab === 'afgerond' ? 'een afgerond project' : 'een project'}…" value="${esc(query)}" autocomplete="off" aria-label="Zoeken">
      <button type="button" class="fab-add" id="ppNew" aria-label="${tab === 'offerte' ? 'Nieuwe offerte' : 'Nieuw project'}">+</button></div>
    ${showFirms ? `<div class="firm-chips" role="group" aria-label="Firma">${[{ id: '', name: 'Alle' }, ...firms].map((f) => `<button type="button" class="firm-chip ${f.id === firmFilter ? 'on' : ''}" data-firm-filter="${esc(f.id)}">${f.id ? firmTag(f) : ''}${esc(f.name)}</button>`).join('')}</div>` : ''}
    ${body}`;

  const redraw = () => renderProjects(el, { ctx, admin, owns, main, ownsCustomer: ownsCust, view });
  if (short) wireVans(el, ctx, meOf(ctx), redraw);
  // zoeken: zonder zoekterm enkel de relevante projecten, met zoekterm alles wat past
  const filter = () => {
    const q = query.trim().toLowerCase();
    let shown = 0;
    el.querySelectorAll('.todo-project').forEach((s) => {
      const hit = (q ? s.dataset.label.includes(q) : s.dataset.rel === '1') && (!firmFilter || s.dataset.firm === firmFilter);
      s.hidden = !hit; shown += hit;
    });
    // groepen (afgewerkte offertes, onderhoud en losse werken): bij zoeken open als er iets in gevonden wordt, anders weg
    el.querySelectorAll('.pp-done-group').forEach((dg) => {
      const hits = dg.querySelectorAll('.todo-project:not([hidden])').length;
      dg.hidden = !hits;
      if (q && hits) dg.open = true;
      else if (!q) dg.open = (dg.dataset.g === 'standing' ? standingOpen : doneOpen) || !!dg.querySelector(`.todo-project[data-project="${CSS.escape(openPid ?? '')}"]`);
    });
    const nm = el.querySelector('#ppNoMatch');
    if (nm) nm.hidden = shown > 0;
  };
  filter();
  el.querySelectorAll('.pp-done-group').forEach((dg) => {
    dg.querySelector('summary').onclick = () => { if (dg.dataset.g === 'standing') standingOpen = !dg.open; else doneOpen = !dg.open; };
  });
  el.querySelectorAll('[data-firm-filter]').forEach((b) => b.onclick = () => {
    firmFilter = b.dataset.firmFilter;
    el.querySelectorAll('[data-firm-filter]').forEach((x) => x.classList.toggle('on', x === b));
    filter();
  });
  const search = el.querySelector('#ppSearch');
  if (search) search.oninput = () => { query = search.value; filter(); };

  const newBtn = el.querySelector('#ppNew');
  if (newBtn) newBtn.onclick = async () => {
    const p = await newProjectDialog(ctx, { offer: tab === 'offerte' });
    if (!p) return;
    openPid = p.id; query = '';
    toast(tab === 'offerte' ? `Offerte "${p.name}" aangemaakt` : `Project "${p.name}" aangemaakt`, 'ok');
    redraw();
  };
  el.onclick = (e) => {
    const tb = e.target.closest('[data-tab]');
    if (tb) { e.preventDefault(); tab = tb.dataset.tab; openPid = null; return redraw(); }
    if (e.target.closest('[data-act=fold]')) {
      const pid = e.target.closest('.todo-project').dataset.project;
      openPid = openPid === pid ? null : pid;
      redraw();
      el.querySelector(`.todo-project[data-project="${CSS.escape(pid)}"]`)?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    }
  };
  wireProjectPanel(el, ctx, { redraw });
  // materiaal nodig: opzij vegen = weg uit de lijst van het project
  wireSwipe(el, (box) => {
    if (box.dataset.vanItem) return removeVanItem(ctx, box.dataset.vanItem, meOf(ctx), redraw);
    if (box.dataset.delProject) return deleteProject(ctx, box.dataset.delProject, redraw);
    if (box.dataset.usedId) return deleteUsed(ctx, box, redraw);
    const pid = box.closest('[data-project]')?.dataset.project;
    const k = box.dataset.key;
    if (!pid || !k) return;
    ctx.store.change(PATHS.planning, { items: [] }, (pl) => setProjectNeed(pl, pid, projectNeedLines(pl, pid, { from: today() }).filter((l) => needKey(l.description) !== k)));
    redraw();
  });
}
