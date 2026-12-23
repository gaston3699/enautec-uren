// Dagstaat: automatisch voorstel, aanpassen (tijdsblokken zoals Atree), materiaal en bevestigen.
import { buildTimeline, summarize, roundSegments, applyAnswers, diffSegments, compactSegments, KINDS, DEFAULT_RULES } from './engine.js';
import { localTime, localToTs, dayRange, fmtHours, fmtDate, today, shiftDate, datesBetween } from './time.js';
import { PATHS, EMPTY_MASTER } from './store.js';
import { esc, uid, alive, projectLabel, byName, toast, resolveId, info, fold, matRowHtml, matAddHtml, wireSwipe, initials, suggestOn, queryWords, hasWords, plain } from './ui.js';
import { confirmDialog, choiceDialog } from './update.js';
import { workTypeOptions, workTypeName, newProjectDialog, defaultWorkType, workTypesOf, LOAD_WORK_TYPE, SHORT_ATELIER_MIN, needsProject, workTypeNoProject,
  resolveStanding, withStanding, materializeStanding, pickCustomerDialog, standingOf, standingId, STANDING_NAME } from './projects.js';
import { parseTime, weekStart, expectedMinutes, monthDays, holidayName } from './periods.js';
import { trackHtml, legendHtml, counterHtml, hourRange, gapsOf, dayTotals, savedDays, CAT } from './report.js';
import { needOf, needHtml, hue, LEAVE, routeUrl, addProjectNeed, updateNeedLine, projectNeedLines } from './calendar.js';
import { parseNeedLine, needKey } from './needs.js';
import { todoSectionHtml, wireProjectPanel, deleteUsed } from './projecten.js';
import { uploadPhotos, loadPhotos, showPhoto } from './todo.js';
import { vanSectionHtml, wireVans, removeVanItem } from './van.js';

const TRAVEL = new Set(['verplaatsing', 'woon-werk']);
const WORKLIKE = new Set(['werk', 'atelier', 'leverancier']);
const MIN = 60000;
/** Afronden op het dichtstbijzijnde kwartier (België: tijdzone in hele uren) */
const quarter = (ts) => Math.round(ts / (15 * MIN)) * 15 * MIN;

export { DEFAULT_RULES };
export const rulesFrom = (master) => ({ ...DEFAULT_RULES, ...(master.settings?.rules ?? {}) });

export const emptyReg = (username, month) => ({ username, month, days: {} });

/** Zones voor één werknemer: gedeelde zones + enkel het eigen thuisadres */
export const sitesFor = (master, username) =>
  alive(master.sites).filter((s) => s.active !== false && (s.type !== 'thuis' || s.employee_id === username));

/** Voorstel berekenen uit ruwe gegevens van de server */
export function proposal(master, planning, username, date, raw) {
  const [, end] = dayRange(date);
  const segs = buildTimeline({
    points: raw?.points ?? [],
    badges: raw?.badges ?? [],
    sites: sitesFor(master, username),
    projects: alive(master.projects).map((p) => ({ ...p, active: p.active !== false })),
    planning: alive(planning.items).filter((p) => p.username === username && p.date === date && p.projectId !== '__verlof').map((p) => ({ project_id: p.projectId })),
    rules: rulesFrom(master),
    openEnd: date === today() ? Math.min(Date.now(), end) : end,
    live: date === today(),
  });
  // antwoorden op "Aan het werk?" en "Bij wie ben je?" verwerken; samengevoegde projecten doorverwijzen
  const loadOk = workTypesOf(master).some((w) => w.id === LOAD_WORK_TYPE.id);
  const out = fillBadgeGaps(applyAnswers(segs, raw?.answers ?? [], { now: date === today() ? Date.now() : null }).segs)
    .map((s) => (s.projectId ? { ...s, projectId: resolveStanding(master, resolveId(master.projects, s.projectId)) } : s))
    // korter dan een uur in het atelier (en al afgesloten): voorstellen als laden/lossen
    .map((s) => (loadOk && s.kind === 'atelier' && !s.workType && !s.openBadge && s.end - s.start < SHORT_ATELIER_MIN * MIN ? { ...s, workType: LOAD_WORK_TYPE.id } : s));
  return date === today() ? markRunning(out, Date.now()) : out;
}

/**
 * Voorgesteld stopuur voor een regel die nog open staat (begonnen om rowStart), uit het automatisch voorstel:
 *  - na de eerste rit (verplaatsing of naar huis) na de start: het moment dat je terug bent (einde van de rit);
 *  - kom je daarna minder dan een uur in het atelier: het einde van die tijd in het atelier
 *    (laatste badge of vertrek naar huis);
 *  - nog geen rit: nu (vandaag) of het einde van het laatste blok. Afgerond op het kwartier.
 * Geeft null als er niets voor te stellen valt.
 */
export function suggestStop(auto, rowStart, now = null) {
  const s = [...(auto ?? [])].sort((a, b) => a.start - b.start);
  const q = (ts) => quarter(ts);
  const trip = s.find((x) => TRAVEL.has(x.kind) && x.start >= rowStart + MIN);
  if (trip) {
    const next = s.find((x) => x.start >= trip.end - MIN && !TRAVEL.has(x.kind) && x.kind !== 'pauze');
    const stillOpen = next && now != null && next.end >= now - 20 * MIN;
    if (next && next.kind === 'atelier' && !stillOpen && next.end - next.start < 60 * MIN) return q(next.end);
    return q(trip.end);
  }
  if (now != null) return Math.max(rowStart + 15 * MIN, q(now));
  const last = s.filter((x) => x.kind !== 'pauze').at(-1);
  return last && last.end > rowStart ? q(last.end) : null;
}

/**
 * Voorstel voor het einduur van de dag (op het kwartier):
 *  - uitgebadged in het atelier (en daarna niet meer gewerkt): het uur van uitbadgen, met "Uur thuis" als keuze;
 *  - niet uitgebadged, wel naar huis gereden: het uur dat je thuiskwam (locatie), tenzij je laatste plek
 *    het atelier was: dan het laatste moment in het atelier (met "Uur thuis" als keuze);
 *  - anders het gewone voorstel (suggestStop).
 * Geeft { value, note, home } (home = uur thuis, of null).
 */
export function stopProposal(auto, rowStart, { now = null, badges = [] } = {}) {
  const s = [...(auto ?? [])].sort((a, b) => a.start - b.start);
  const work = s.filter((x) => WORKLIKE.has(x.kind) && x.end > rowStart);
  const lastWork = work.at(-1);
  // naar huis: de laatste rit (woon-werk) na het werk, zonder werk erna
  const homeTrip = s.filter((x) => x.kind === 'woon-werk' && x.start >= rowStart + MIN && (!lastWork || x.start >= lastWork.end - MIN)).at(-1);
  const home = homeTrip ? quarter(homeTrip.end) : null;
  // uitgebadged: de laatste badge sluit het laatste werkblok (in het atelier) af
  const lastBadge = [...badges].map((b) => b.ts ?? b).filter((t) => Number.isFinite(t)).sort((a, b) => a - b).at(-1);
  const out = lastWork && lastWork.kind === 'atelier' && lastWork.source === 'badge' && !lastWork.openBadge
    && lastBadge != null && lastBadge > rowStart && Math.abs(lastWork.end - lastBadge) <= MIN ? lastBadge : null;
  if (out != null) return { value: quarter(out), note: `Uitgebadged in het atelier om ${localTime(quarter(out))}.`, home };
  if (homeTrip) {
    if (lastWork?.kind === 'atelier') return { value: quarter(lastWork.end), note: `Laatste moment in het atelier: ${localTime(quarter(lastWork.end))}.`, home };
    return { value: home, note: `Thuisgekomen om ${localTime(home)} (volgens je locatie).`, home: null };
  }
  const v = suggestStop(auto, rowStart, now);
  return { value: v, note: '', home: null };
}

/**
 * Pop-up "Stopuur": het voorgestelde uur staat ingevuld en is meteen aan te passen.
 * note = uitleg bij het voorstel; home = uur thuis ("HH:MM"): knop om dat uur in te vullen.
 * Geeft het gekozen uur ("HH:MM") of null (nog bezig / gesloten).
 */
export function stopDialog({ title = 'Stopuur', text = '', value = '', busy = true, note = '', home = '', ok: okLabel = 'Bewaar', label = 'Stopuur' } = {}) {
  return new Promise((resolve) => {
    const wrap = document.createElement('div');
    wrap.className = 'modal-backdrop';
    wrap.innerHTML = `<div class="modal stop-dialog" role="dialog" aria-modal="true" aria-labelledby="sdTitle">
      <h2 id="sdTitle">${esc(title)}</h2>${text ? `<p class="muted">${esc(text)}</p>` : ''}
      ${note ? `<p class="stop-note small">${esc(note)}</p>` : ''}
      <input class="t stop-time" value="${esc(value)}" inputmode="decimal" autocomplete="off" aria-label="${esc(label)}">
      ${home && home !== value ? `<button type="button" class="secondary small stop-home" data-a="home">🏠 Uur thuis (${esc(home)})</button>` : ''}
      <div class="row modal-actions">${busy ? '<button class="secondary" data-a="busy">Nog bezig</button>' : '<button class="secondary" data-a="busy">Annuleren</button>'}
        <button class="primary" data-a="ok">${esc(okLabel)}</button></div></div>`;
    const inp = wrap.querySelector('input');
    const done = (v) => { wrap.remove(); resolve(v); };
    const ok = () => { const v = parseTime(inp.value); if (!v) { inp.classList.add('bad'); inp.focus(); return; } done(v); };
    wrap.addEventListener('click', (e) => {
      if (e.target === wrap) done(null);
      const a = e.target.closest('[data-a]')?.dataset.a;
      if (a === 'busy') done(null); else if (a === 'ok') ok();
      else if (a === 'home') { inp.value = home; inp.classList.remove('bad'); inp.focus(); }
    });
    inp.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); ok(); } if (e.key === 'Escape') done(null); });
    document.body.append(wrap);
    inp.focus();
    setTimeout(() => { try { inp.setSelectionRange(0, inp.value.length); } catch { inp.select(); } }, 30);
  });
}

/**
 * Pauzes bij het bevestigen van de dag (pop-up): standaard om 12:00 met de standaardpauze,
 * begin en duur aan te passen, extra pauzes toe te voegen (standaard 15 min om 17:00).
 * Geeft [{ start: 'HH:MM', min }] terug, of null bij Annuleren (dan is de dag niet bevestigd).
 */
export function pauseDialog({ pauses = [] } = {}) {
  const MINS = [5, 10, 15, 20, 30, 45, 60, 75, 90, 120];
  const row = (p) => `<div class="pz-row"><input type="time" step="300" class="pz-start" value="${esc(p.start)}" aria-label="Begin van de pauze">
    <select class="pz-min" data-native aria-label="Duur">${[...new Set([...MINS, p.min])].sort((a, b) => a - b).map((m) => `<option value="${m}" ${m === p.min ? 'selected' : ''}>${fmtHours(m)}</option>`).join('')}</select>
    <button type="button" class="link danger pz-del" aria-label="Pauze weghalen">✕</button></div>`;
  return new Promise((resolve) => {
    const wrap = document.createElement('div');
    wrap.className = 'modal-backdrop';
    wrap.innerHTML = `<div class="modal pause-dialog" role="dialog" aria-modal="true" aria-labelledby="pzTitle">
      <h2 id="pzTitle">☕ Pauze</h2>
      <p class="muted">Klopt je pauze? Pas het begin of de duur aan, of voeg een extra pauze toe. Daarna is je dag bevestigd.</p>
      <div class="pz-head muted small"><span>Begin</span><span>Duur</span><span></span></div>
      <div class="pz-list">${pauses.map(row).join('')}</div>
      <p class="pz-none muted small" ${pauses.length ? 'hidden' : ''}>Geen pauze vandaag.</p>
      <button type="button" class="mat-add" data-a="add"><span class="need-plus" aria-hidden="true">+</span>Pauze toevoegen</button>
      <div class="row modal-actions"><button class="secondary" data-a="cancel">Annuleren</button><button class="primary" data-a="ok">Dag bevestigen</button></div></div>`;
    const list = wrap.querySelector('.pz-list');
    const sync = () => { wrap.querySelector('.pz-none').hidden = !!list.children.length; };
    const done = (v) => { wrap.remove(); resolve(v); };
    wrap.addEventListener('click', (e) => {
      if (e.target === wrap) return done(null);
      if (e.target.closest('.pz-del')) { e.target.closest('.pz-row').remove(); sync(); return; }
      const a = e.target.closest('[data-a]')?.dataset.a;
      if (a === 'cancel') done(null);
      else if (a === 'add') {
        // extra pauze: standaard 15 minuten om 17:00 (of een uur na de vorige als die later is)
        const last = [...list.querySelectorAll('.pz-start')].map((i) => i.value).filter(Boolean).sort().at(-1);
        const start = last && last >= '17:00' ? `${String(Math.min(23, Number(last.slice(0, 2)) + 1)).padStart(2, '0')}:00` : '17:00';
        list.insertAdjacentHTML('beforeend', row({ start, min: 15 }));
        sync();
      } else if (a === 'ok') {
        const out = [...list.querySelectorAll('.pz-row')].map((r) => ({ start: r.querySelector('.pz-start').value, min: Number(r.querySelector('.pz-min').value) }));
        const bad = [...list.querySelectorAll('.pz-start')].find((i) => !i.value);
        if (bad) { bad.classList.add('bad'); bad.focus(); return; }
        done(out);
      }
    });
    document.body.append(wrap);
  });
}

/**
 * Vandaag: het laatste blok loopt nog (running: geen rit erna en de gsm zag je recent nog daar; het totaal
 * loopt tot nu). Het laatste werkblok heeft hoe dan ook nog geen bevestigd einduur (endOpen): het
 * stopuur staat op "bezig…" tot je het zelf invult of de dag bevestigt (dan komt het voorstel).
 */
export function markRunning(segs, now) {
  const s = [...segs].sort((a, b) => a.start - b.start);
  const last = s.filter((x) => x.kind !== 'pauze').at(-1);
  if (last && !TRAVEL.has(last.kind) && now - last.end < 20 * MIN) last.running = true;
  const work = s.filter((x) => WORKLIKE.has(x.kind)).at(-1);
  if (work && !work.running) work.endOpen = true;
  return segs;
}

/**
 * Nieuw blok of nieuwe regel vanaf ts (vandaag): een blok dat nog bezig is (openEnd of running) en vóór ts
 * eindigt, loopt door tot ts en stopt daar, als er niets tussen zit. Zo geeft een projectwissel geen gat
 * (en dus geen automatische pauze). Het bewaarde einde van een lopend blok is maar voorlopig.
 */
export function extendOpen(segs, ts) {
  const before = segs.filter((o) => o.start < ts && o.end <= ts);
  const last = before.sort((x, y) => y.end - x.end)[0];
  if (!last || !(last.openEnd || last.running)) return segs;
  if (segs.some((o) => o !== last && o.start < ts && o.end > last.end)) return segs;
  last.end = ts;
  delete last.openEnd; delete last.running; delete last.endOpen;
  if (last.auto) last.auto = { ...last.auto, end: false };
  return segs;
}

/**
 * Badgen maakt geen nieuwe regel: tussen twee atelierblokken van badges waar niets anders tussen zit
 * (even buiten en terug binnen), loopt het atelier gewoon door. Eerste badge = begin, laatste = einde.
 */
export function fillBadgeGaps(segs) {
  const s = [...segs].sort((a, b) => a.start - b.start).map((x) => ({ ...x }));
  for (let i = 0; i + 1 < s.length;) {
    const a = s[i]; const b = s[i + 1];
    if (a.kind === 'atelier' && b.kind === 'atelier' && a.source === 'badge' && b.source === 'badge'
      && b.start > a.end && (!a.projectId || !b.projectId || a.projectId === b.projectId)) {
      a.end = b.end;
      a.projectId ??= b.projectId;
      a.openBadge = b.openBadge;
      s.splice(i + 1, 1);
    } else i++;
  }
  return s;
}

/** Antwoordde de werknemer "Nee" op "Aan het werk?" */
const startAnswers = (raw) => (raw?.answers ?? []).filter((a) => a.kind === 'start' && ['ja', 'nee'].includes(a.answer?.answer));
export const declinedAnswer = (raw) => (startAnswers(raw).at(-1)?.answer.answer === 'nee' ? startAnswers(raw).at(-1) : null);

/** Huidige stand van een dag (bevestigd, aangepast of automatisch voorstel) */
export function dayState(ctx, username, date, raw) {
  const base = ctx.master();
  const month = date.slice(0, 7);
  const reg = ctx.store.get(PATHS.reg(month, username), emptyReg(username, month));
  const rec = reg.days[date];
  const auto = proposal(base, ctx.planning(), username, date, raw);
  const useSaved = rec && (rec.status === 'bevestigd' || rec.status === 'nietgewerkt' || rec.segmentsEdited);
  const segments = rec?.status === 'nietgewerkt' ? [] : useSaved ? rec.segments : auto;
  // "Onderhoud en losse werken" dat nog niet bewaard is: mee in de stamgegevens van deze dag (namen, keuzelijsten)
  const master = withStanding(base, dayProjectIds([...auto, ...(segments ?? [])], rec?.material));
  return {
    date, username, master,
    status: rec?.status === 'bevestigd' ? 'bevestigd' : rec?.status === 'nietgewerkt' ? 'nietgewerkt' : 'voorstel',
    edited: !!rec?.segmentsEdited,
    pauseSet: !!rec?.pauseSet,
    segments,
    material: rec?.material ?? [],
    note: rec?.note ?? '',
    summary: summarize(segments, rulesFrom(master)),
    hasRaw: !!raw,
    auto,
    // voor de beheerder: voorstel zoals het was bij het (eerste) bevestigen, en wie wanneer bevestigde/aanpaste
    savedProposal: rec?.proposal ?? null,
    log: rec?.log ?? [],
  };
}

/** Alle project-ids van een dag (blokken, voorstellen en materiaal) */
const dayProjectIds = (segs = [], material = []) => [...(segs ?? []).flatMap((s) => [s.projectId, ...(s.candidates ?? [])]), ...(material ?? []).map((m) => m.projectId)];

function saveDay(ctx, username, date, patch) {
  // uren of materiaal op "Onderhoud en losse werken" van een klant: dat project nu pas echt aanmaken
  patch = { ...patch };
  for (const k of ['segments', 'material', 'proposal']) if (Array.isArray(patch[k])) patch[k] = materializeStanding(ctx, patch[k]);
  const month = date.slice(0, 7);
  ctx.store.change(PATHS.reg(month, username), emptyReg(username, month), (reg) => {
    const cur = reg.days[date] ?? { segments: [], material: [] };
    reg.days[date] = { ...cur, ...patch, updated: Date.now() };
  });
}

/**
 * Een pauze die in een ander blok valt, knipt dat blok: midden in werk → werk in twee
 * (08:00–18:15 + pauze 12:00–12:30 → 08:00–12:00 en 12:30–18:15); aan de rand → het blok wordt korter.
 * Past `segs` aan (en voegt het tweede deel toe). Geeft true als er iets veranderde.
 */
export function fitPauses(segs) {
  let changed = false;
  for (const p of segs.filter((x) => x.kind === 'pauze' && x.end > x.start)) {
    for (const o of [...segs]) {
      if (o === p || o.kind === 'pauze' || o.end <= p.start || o.start >= p.end) continue;
      if (o.start < p.start && o.end > p.end) {
        const { auto, ...rest } = o;
        segs.push({ ...rest, start: p.end, end: o.end });
        o.end = p.start;
      } else if (o.start < p.start) o.end = p.start;
      else if (o.end > p.end) o.start = p.end;
      else continue; // blok helemaal binnen de pauze: blijft een fout om zelf op te lossen
      changed = true;
    }
  }
  return changed;
}

/**
 * "Automatisch voorstel" zonder iets te wissen: een eigen blok van dezelfde soort dat een voorstelblok
 * overlapt, krijgt de uren van het voorstel (project en soort werk blijven); voorstelblokken die met
 * niets overlappen worden toegevoegd. Eigen blokken zonder tegenhanger blijven zoals ze zijn.
 */
export function mergeProposal(own, auto) {
  const out = own.map((s) => ({ ...s }));
  const overlaps = (a, b) => a.start < b.end && b.start < a.end;
  const used = new Set();
  for (const a of auto) {
    const c = out.find((s) => !used.has(s) && s.kind === a.kind && s.kind !== 'pauze' && overlaps(s, a));
    if (c) {
      used.add(c);
      c.start = a.start; c.end = a.end;
    } else if (!out.some((s) => overlaps(s, a))) {
      out.push({ ...a, candidates: a.candidates ?? [], auto: { start: true, end: true } });
    }
  }
  // een aangepast blok mag geen eigen blok overlappen: inkorten tegen de buren
  out.sort((a, b) => a.start - b.start);
  for (let i = 1; i < out.length; i++) if (out[i].start < out[i - 1].end && used.has(out[i - 1])) out[i - 1].end = Math.max(out[i - 1].start, out[i].start);
  fitPauses(out);
  return out.filter((s) => s.end > s.start);
}

export function validate(segments, date, master = null) {
  const [from, to] = dayRange(date);
  const s = [...segments].sort((a, b) => a.start - b.start);
  for (let i = 0; i < s.length; i++) {
    const n = `Regel ${i + 1} (${localTime(s[i].start)})`;
    if (!(s[i].end > s[i].start)) return `${n}: de eindtijd moet na de begintijd liggen.`;
    if (s[i].start < from || s[i].end > to) return `${n}: valt buiten deze dag.`;
    if (s[i].kind === 'onbekend') return `${n}: kies wat er gebeurde op de onbekende locatie.`;
    if (needsProject(s[i], master)) return `${n}: kies een project.`;
    if (i > 0 && s[i].start < s[i - 1].end) return `${n} overlapt met de vorige regel.`;
  }
  return null;
}

/** Controle van de dag (zoals Atree): fouten, aandachtspunten of een groen vinkje */
export function dayChecks(segs, rules, master = null) {
  const out = [];
  const s = [...segs].sort((a, b) => a.start - b.start);
  s.forEach((x, i) => {
    const t = `${localTime(x.start)}–${localTime(x.end)}`;
    if (!(x.end > x.start)) out.push(['fout', `${t}: einde ligt voor het begin.`]);
    if (i > 0 && x.start < s[i - 1].end) out.push(['fout', `${t} overlapt met ${localTime(s[i - 1].start)}–${localTime(s[i - 1].end)}.`]);
    if (x.kind === 'onbekend') out.push(['fout', `${t}: onbekende plek, kies pauze, werk of verplaatsing.`]);
    if (needsProject(x, master)) out.push(['fout', `${t}: kies een project.`]);
    // enkel het laatste stuk: een pauze knipt het open blok in twee, het eerste deel is wel afgesloten
    if (x.openBadge && x === s.filter((y) => y.openBadge).at(-1)) out.push(['let', `${t}: ingebadged in het atelier maar (nog) niet uitgebadged.`]);
  });
  for (const g of gapsOf(segs)) out.push(['let', `Niets ingegeven van ${localTime(g.start)} tot ${localTime(g.end)}.`]);
  const sum = summarize(segs, rules);
  const hasGapPause = s.some((x, i) => i > 0 && x.start - s[i - 1].end >= 15 * MIN);
  if (sum.workMinutes > 6 * 60 && !sum.minutes.pauze && !hasGapPause) out.push(['let', 'Meer dan 6 uur gewerkt zonder pauze.']);
  return out;
}

/**
 * Eenvoudige weergave (zonder "Uren in detail") voor de tijdlijn en de agenda: een rit krijgt de soort
 * (werf/atelier) van het blok waar hij bij hoort; woon-werk aan het begin of einde valt weg.
 */
export function simpleSegs(segs, rules = DEFAULT_RULES) {
  const { groups, hidden } = employeeBlocks(segs, rules);
  const kindOf = new Map();
  for (const g of groups) if (!TRAVEL.has(segs[g.main].kind)) for (const k of g.members) kindOf.set(k, segs[g.main].kind);
  return segs.map((s, i) => (hidden.has(i) ? null : TRAVEL.has(s.kind) && kindOf.has(i) ? { ...s, kind: kindOf.get(i) } : s)).filter(Boolean);
}

/**
 * Weergave voor de werknemer: ritten hoeven niet apart in beeld. Een rit die duidelijk bij een project
 * hoort (aansluitend werk met hetzelfde project, of maar één project ernaast) wordt bij dat blok gevoegd.
 * Woon-werkverkeer aan het begin of einde van de dag (telt niet als werk) wordt niet getoond.
 * Geeft { groups: [{ main, members }], hidden } met indexen in `segs`, in volgorde van tijd.
 */
export function employeeBlocks(segs, rules = DEFAULT_RULES) {
  const order = segs.map((_, i) => i).sort((a, b) => segs[a].start - segs[b].start);
  const touch = (a, b) => a != null && b != null && Math.abs(segs[a].end - segs[b].start) <= MIN; // a sluit aan op b
  const work = (i) => i != null && WORKLIKE.has(segs[i].kind) && !!segs[i].projectId;
  const target = new Map();
  const hidden = new Set();
  order.forEach((i, k) => {
    const s = segs[i];
    if (!TRAVEL.has(s.kind)) return;
    const prev = order[k - 1];
    const next = order[k + 1];
    const homeNoWork = s.kind === 'woon-werk' && !rules.homeTravelIsWork;
    if (homeNoWork) { if (k === 0 || k === order.length - 1) hidden.add(i); return; }
    const nOk = work(next) && touch(i, next);
    const pOk = work(prev) && touch(prev, i);
    let t = null;
    if (s.projectId) t = nOk && segs[next].projectId === s.projectId ? next : pOk && segs[prev].projectId === s.projectId ? prev : null;
    else {
      const ps = new Set([nOk ? segs[next].projectId : null, pOk ? segs[prev].projectId : null].filter(Boolean));
      if (ps.size === 1) t = nOk ? next : prev;
    }
    if (t != null) target.set(i, t);
  });
  const groups = [];
  const byMain = new Map();
  for (const i of order) {
    if (hidden.has(i) || target.has(i)) continue;
    const g = { main: i, members: [i] };
    groups.push(g);
    byMain.set(i, g);
  }
  for (const [t, w] of target) byMain.get(w).members.push(t);
  for (const g of groups) { g.members.sort((a, b) => segs[a].start - segs[b].start); g.pauses = []; }
  // zelfde project voor en na de pauze: één blok dat doorloopt, met de pauze erin
  const first = (g) => segs[g.members[0]];
  const last = (g) => segs[g.members.at(-1)];
  const workP = (g) => g && WORKLIKE.has(segs[g.main].kind) && !!segs[g.main].projectId;
  // een zelf toegevoegde regel (row) wordt nooit met een andere samengevoegd
  const sameWork = (a, b) => workP(a) && workP(b) && segs[a.main].kind === segs[b.main].kind && segs[a.main].projectId === segs[b.main].projectId
    && (segs[a.main].row ?? '') === (segs[b.main].row ?? '');
  // zelfde project vlak na elkaar (bv. twee plekken op dezelfde werf): ook één blok
  const mergeTouching = () => {
    for (let k = 0; k + 1 < groups.length;) {
      const [a, b] = [groups[k], groups[k + 1]];
      if (sameWork(a, b) && Math.abs(last(a).end - first(b).start) <= MIN) {
        a.members.push(...b.members);
        a.pauses.push(...b.pauses);
        groups.splice(k + 1, 1);
      } else k++;
    }
  };
  mergeTouching();
  for (let k = 0; k + 2 < groups.length;) {
    const [a, p, b] = [groups[k], groups[k + 1], groups[k + 2]];
    const isPause = p.members.length === 1 && segs[p.main].kind === 'pauze';
    const same = sameWork(a, b);
    const joined = Math.abs(last(a).end - first(p).start) <= MIN && Math.abs(last(p).end - first(b).start) <= MIN;
    if (!(isPause && same && joined)) { k++; continue; }
    a.members.push(p.main, ...b.members);
    a.pauses.push(p.main, ...b.pauses);
    groups.splice(k + 1, 2);
  }
  mergeTouching();
  return { groups, hidden };
}

export function summaryHtml(st) {
  const s = st.summary;
  const pill = st.status === 'bevestigd' ? '<span class="pill ok">Bevestigd</span>'
    : st.edited ? '<span class="pill warn">Aangepast, nog niet bevestigd</span>' : '<span class="pill warn">Voorstel</span>';
  const travel = (s.minutes.verplaatsing ?? 0) + (s.minutes['woon-werk'] ?? 0);
  return `<div class="row spread">${pill}<span class="muted">${s.start ? `${localTime(s.start)} – ${localTime(s.end)}` : ''}</span></div>
    <div class="stats">
      <div class="stat"><span>Arbeidstijd</span><b>${fmtHours(s.workMinutes)}</b></div>
      <div class="stat"><span>Verplaatsing</span><b>${fmtHours(travel)}</b></div>
      <div class="stat"><span>Kilometers</span><b>${s.km}</b></div>
    </div>
    ${s.warnings.length && st.status !== 'bevestigd' && st.segments.length ? `<ul class="notice">${s.warnings.map((w) => `<li>${esc(w)}</li>`).join('')}</ul>` : ''}`;
}

/**
 * Wat veranderde de werknemer tegenover het automatische voorstel, in gewone taal:
 * begin en einde van de dag, arbeidstijd, pauze, uren per project en kilometers.
 * (Een pauze die een blok in twee knipt is zo één aanpassing "pauze", niet drie gewijzigde blokken.)
 * Geeft een lijst { what, from, to, delta } terug; leeg = bevestigd zoals voorgesteld.
 */
export function changeSummary(proposal = [], final = [], rules = DEFAULT_RULES, { all = false } = {}) {
  // het voorstel eerst afronden zoals bij het bevestigen (een open atelierblok of een begin uit
  // "Aan het werk?" stond soms nog niet afgerond): 08:50 → 08:45 is geen manuele aanpassing
  proposal = roundSegments(proposal.map(({ openBadge, ...s }) => s), rules);
  const facts = (list) => {
    const s = summarize(list, rules);
    const byP = new Map();
    for (const x of list) {
      if (x.kind === 'pauze' || !x.projectId) continue;
      byP.set(x.projectId, (byP.get(x.projectId) ?? 0) + Math.round((x.end - x.start) / MIN));
    }
    const sorted = [...list].sort((a, b) => a.start - b.start);
    return { work: s.workMinutes, pauze: s.minutes.pauze ?? 0, km: s.km, start: sorted[0]?.start ?? null, end: sorted.at(-1)?.end ?? null, byP };
  };
  const a = facts(proposal); const b = facts(final);
  const out = [];
  const t = (ts) => (ts == null ? '—' : localTime(ts));
  const push = (row, changed) => { if (changed || all) out.push({ ...row, changed }); };
  push({ what: 'Begin van de dag', from: t(a.start), to: t(b.start) }, Math.abs((a.start ?? 0) - (b.start ?? 0)) >= MIN);
  push({ what: 'Einde van de dag', from: t(a.end), to: t(b.end) }, Math.abs((a.end ?? 0) - (b.end ?? 0)) >= MIN);
  const minRow = (what, x, y) => push({ what, from: fmtHours(x), to: fmtHours(y), delta: y - x }, x !== y);
  minRow('Arbeidstijd', a.work, b.work);
  minRow('Pauze', a.pauze, b.pauze);
  for (const id of new Set([...a.byP.keys(), ...b.byP.keys()])) minRow({ project: id }, a.byP.get(id) ?? 0, b.byP.get(id) ?? 0);
  if (a.km || b.km) push({ what: 'Kilometers', from: `${a.km} km`, to: `${b.km} km`, delta: null }, Math.abs(a.km - b.km) >= 0.5);
  return out;
}

/** Manuele aanpassingen van een bevestigde dag (voor de beheerder) */
export function manualChanges(st, rules = DEFAULT_RULES) {
  if (st.status !== 'bevestigd' || !st.savedProposal) return null;
  return changeSummary(st.savedProposal, compactSegments(st.segments), rules);
}

function changesHtml(st, master) {
  const list = manualChanges(st, rulesFrom(master));
  if (!list) return '<section class="card"><h2>Manuele aanpassingen</h2><p class="muted">Geen gegevens: deze dag werd bevestigd vóór deze functie bestond.</p></section>';
  const rules = rulesFrom(master);
  const rows = changeSummary(st.savedProposal, compactSegments(st.segments), rules, { all: true });
  const blocks = diffSegments(roundSegments(st.savedProposal.map(({ openBadge, ...s }) => s), rules), compactSegments(st.segments));
  const proj = (id) => (id ? projectLabel(master.projects.find((p) => p.id === id), master) || '?' : 'geen project');
  const delta = (d) => (d == null || !d ? '' : ` <span class="muted">(${d > 0 ? '+' : '−'}${fmtHours(Math.abs(d))})</span>`);
  // tabel: automatisch voorstel naast de bevestigde uren; gewijzigd = geel
  const cmpTable = `<div class="table-wrap"><table class="cmp-table"><thead><tr><th></th><th>Automatisch</th><th>Bevestigd</th></tr></thead><tbody>
    ${rows.map((c) => `<tr class="${c.changed ? 'changed' : ''}"><td>${esc(typeof c.what === 'string' ? c.what : proj(c.what.project))}</td>
      <td>${esc(c.from)}</td><td><b>${esc(c.to)}</b>${c.changed ? delta(c.delta) : ''}</td></tr>`).join('')}</tbody></table></div>`;
  const span = (s) => `${localTime(s.start)}–${localTime(s.end)}`;
  const line = (c) => {
    const k = KINDS[c.kind] ?? c.kind;
    if (c.type === 'toegevoegd') return `<li class="add"><b>Toegevoegd:</b> ${esc(k)} ${span(c.to)}${c.to.projectId ? ` · ${esc(proj(c.to.projectId))}` : ''}</li>`;
    if (c.type === 'verwijderd') return `<li class="del"><b>Verwijderd:</b> ${esc(KINDS[c.from.kind] ?? c.from.kind)} ${span(c.from)}</li>`;
    const parts = [];
    if (c.what.includes('begin')) parts.push(`begin ${localTime(c.from.start)} → <b>${localTime(c.to.start)}</b>`);
    if (c.what.includes('einde')) parts.push(`einde ${localTime(c.from.end)} → <b>${localTime(c.to.end)}</b>`);
    if (c.what.includes('soort')) parts.push(`soort ${esc(KINDS[c.from.kind] ?? c.from.kind)} → <b>${esc(k)}</b>`);
    if (c.what.includes('project')) parts.push(`project ${esc(proj(c.from.projectId))} → <b>${esc(proj(c.to.projectId))}</b>`);
    if (c.what.includes('km')) parts.push(`km ${c.from.km} → <b>${c.to.km}</b>`);
    return `<li class="mod"><b>${esc(k)} ${span(c.to)}:</b> ${parts.join(', ')}</li>`;
  };
  const noAuto = st.savedProposal && !st.savedProposal.length;
  return `<section class="card changes"><h2>Manuele aanpassingen ${list.length ? `<span class="pill warn">${list.length}</span>` : '<span class="pill ok">geen</span>'}${info('Links het automatische voorstel (gsm en badges), rechts wat de werknemer bevestigde. Gele regels zijn manueel aangepast. Beide zijn per kwartier afgerond, afronden telt dus niet als aanpassing. Enkel zichtbaar voor de beheerder.')}</h2>
    ${noAuto ? '<p class="muted">Er was geen automatisch voorstel voor deze dag: alle uren werden manueel ingegeven.</p>' : ''}
    ${noAuto ? '' : `${list.length ? '' : '<p class="ok-text">✓ Bevestigd zoals voorgesteld.</p>'}${cmpTable}`}
    ${list.length && blocks.length ? `<details><summary>Details per blok (${blocks.length})</summary><ul class="change-list">${blocks.map(line).join('')}</ul></details>` : ''}
    ${st.log.length ? `<details><summary>Historiek</summary><ul class="change-list">${st.log.map((l) => `<li>${esc(new Date(l.ts).toLocaleString('nl-BE', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }))}: ${esc(l.action)} door ${esc(l.by)}${l.changes ? ` (${l.changes} aanpassing${l.changes > 1 ? 'en' : ''})` : ''}</li>`).join('')}</ul></details>` : ''}
  </section>`;
}

const ICON = { werf: '⛑️', atelier: '🏭', verpl: '🚗', pauze: '☕', onbekend: '❓' };
const SUB = {
  werk: 'Gewerkte uren bij de klant', atelier: 'Gewerkte uren in het atelier', leverancier: 'Materiaal halen',
  verplaatsing: 'Rit naar of tussen klanten', 'woon-werk': 'Van of naar huis', pauze: 'Middagpauze', onbekend: 'Wat gebeurde hier?',
};


/**
 * "Mee te nemen" per ingepland project: afvinken en zelf iets toevoegen.
 * Ook zonder materiaal staat er een kaart, zodat de werknemer zelf iets kan toevoegen.
 */
/**
 * Projectkaarten van de dag: adres en route, dan materiaal nodig (open tot je 2 uur aan het project
 * bezig bent), de ToDo's (open) en het gebruikte materiaal (dicht).
 * startedAt = per project wanneer je er vandaag aan begon (gsm, badge of je uren).
 */
export function needCardsHtml(ctx, master, username, date, { startedAt = new Map() } = {}) {
  const planned = alive(ctx.planning().items).filter((p) => p.username === username && p.date === date);
  const leave = planned.find((p) => p.projectId === LEAVE);
  // vandaag de hele dag zichtbaar; voorbije dagen niet meer (daar staan de uren)
  if (date < today()) {
    return leave ? `<section class="card day-need leave"><h2>🏖 Verlof</h2><p class="muted">${esc(leave.note || 'Ingepland als niet beschikbaar.')}</p></section>` : '';
  }
  const ids = [...new Set(planned.map((p) => p.projectId))].filter((id) => id !== LEAVE);
  // materiaal nodig: open, en dicht na 2 uur aan dat project bezig (nog niet begonnen = open)
  const t = today();
  const needOpen = (id) => (date > t ? true : date < t ? false : !(startedAt.has(id) && Date.now() >= startedAt.get(id) + 2 * 60 * MIN));
  return (leave ? `<section class="card day-need leave"><h2>🏖 Verlof</h2><p class="muted">${esc(leave.note || 'Ingepland als niet beschikbaar.')}</p></section>` : '')
    + ids.map((id) => {
      const need = needOf(ctx.planning(), date, id);
      const items = planned.filter((p) => p.projectId === id);
      const time = items.find((p) => p.time)?.time;
      const notes = [...new Set(items.map((p) => p.note).filter(Boolean))];
      const has = need?.lines?.some((l) => l.description);
      const n = (need?.lines ?? []).filter((l) => l.description).length;
      const title = `${time ? `<span class="muted">${esc(time)}</span> ` : ''}${esc(projectLabel(master.projects.find((p) => p.id === id), master) || 'Project')}`;
      // adres, route en collega's (zoals vroeger in de planning)
      const proj = master.projects.find((p) => p.id === id);
      const site = master.sites.find((s) => s.id === proj?.site_id);
      const mates = [...new Set(alive(ctx.planning().items).filter((p) => p.date === date && p.projectId === id && p.username !== username).map((p) => p.username))]
        .map((u) => alive(master.employees).find((e) => e.username === u)?.name ?? u);
      const head = `${title}${mates.length ? ` <small class="day-mates" title="Samen met ${esc(mates.join(', '))}">${esc(mates.map((x) => initials(x)).join(' '))}</small>` : ''}`;
      const body = `${site ? `<p class="need-site muted small">📍 ${esc(site.name)}${site.address ? ` · ${esc(site.address)}` : ''}${site.lat != null ? ` <a class="need-route" target="_blank" rel="noopener" href="${esc(routeUrl(site, ctx.prefs?.().nav ?? null))}">Route ›</a>` : ''}</p>` : ''}
        ${notes.map((x) => `<p class="muted small">${esc(x)}</p>`).join('')}
        ${fold(`dneed-${date}-${id}`, '🧰 Materiaal nodig', `${has ? needHtml(need, { checkable: true, who: (u) => alive(master.employees).find((e) => e.username === u)?.name ?? u }) : ''}
          <form class="need-add" data-p="${esc(id)}"><label><span class="need-plus" aria-hidden="true">+</span><input name="t" placeholder="Toevoegen" aria-label="Mee te nemen toevoegen, bv. 2 st kabelgoot" autocomplete="off" enterkeyhint="next"></label></form>`,
          { open: needOpen(id), extra: `<span data-need-sum="${esc(id)}">${n ? `${n} mee te nemen` : ''}</span>`, cls: 'pp-sec pp-need-day' })}
        ${id === LEAVE ? '' : todoSectionHtml(ctx, id, { key: `d-${date}-${id}` })}`;
      // de kaart zelf staat de hele dag open (dichtklappen kan)
      return `<section class="card day-need fold-card" style="--h:${hue(id)}" data-need-pid="${esc(id)}">${fold(`need-${date}-${id}`, head, body, { open: true })}</section>`;
    }).join('');
}

export { parseNeedLine };

/** Regel toevoegen aan "mee te nemen" van een project op een dag (gedeeld met de collega's op dat project) */
export function addNeedLine(ctx, date, projectId, text) {
  const line = typeof text === 'string' ? parseNeedLine(text) : text;
  if (!line?.description) return false;
  // materiaal nodig hoort bij het project (staat dan bij elke geplande dag)
  ctx.store.change(PATHS.planning, { items: [] }, (pl) => addProjectNeed(pl, projectId, [line], date < today() ? date : today()));
  return true;
}

/**
 * Materiaal nodig afvinken als ingeladen. Het vinkje staat bij de regel zelf in de planning:
 * zelfde stand op Dag, Agenda en Projecten, gedeeld met de collega's en ook zonder internet.
 */
function needChecks(el, ctx, username, date) {
  // dichtgeklapt project: "1 van 2 ingeladen" in de titel
  const show = () => {
    for (const sum of el.querySelectorAll('[data-need-sum]')) {
      const boxes = [...el.querySelectorAll(`[data-ck="${CSS.escape(sum.dataset.needSum)}"]`)];
      if (boxes.length) sum.textContent = `${boxes.filter((b) => b.checked).length} van ${boxes.length} ingeladen`;
    }
  };
  const change = (t) => {
    const on = t.checked;
    ctx.store.change(PATHS.planning, { items: [] }, (pl) => updateNeedLine(pl, t.dataset.ck, t.dataset.key,
      (l) => (on ? { ...l, done: true, done_by: username, done_at: Date.now() } : { ...l, done: false, done_by: null, done_at: null }), today()));
    const row = t.closest('.need-check');
    row?.classList.toggle('done', on);
    const small = row?.querySelector('small');
    if (small) small.textContent = on ? `✔ ${initials(ctx.me?.()?.name ?? username)}` : '';
    show();
  };
  return { show, load: show, change };
}

/** Materiaal nodig: opzij vegen = regel weg (voor iedereen op dat project), met ongedaan maken */
function deleteNeed(ctx, box, redraw) {
  const pid = box.dataset.needOf;
  const key = box.dataset.needKey;
  const before = projectNeedLines(ctx.planning(), pid, { from: today() });
  const line = before.find((l) => needKey(l.description) === key);
  ctx.store.change(PATHS.planning, { items: [] }, (pl) => updateNeedLine(pl, pid, key, () => null, today()));
  redraw();
  if (line) toast('Materiaal gewist', '', { label: 'Ongedaan maken', fn: () => { addNeedLine(ctx, today(), pid, line); redraw(); } });
}

/** Toevoegen aan "mee te nemen" (formulier onder de lijst) */
function onNeedSubmit(el, ctx, date, redraw) {
  el.onsubmit = (e) => {
    const f = e.target.closest('form.need-add');
    if (!f || f.dataset.pid) return; // formulieren van de projectstukken: zie projecten.js
    e.preventDefault();
    const v = f.elements.t.value;
    if (!addNeedLine(ctx, date, f.dataset.p, v)) return;
    redraw();
    el.querySelector(`form.need-add[data-p="${CSS.escape(f.dataset.p)}"] input`)?.focus();
  };
}

/** Dag in de toekomst: planning en wat mee moet, nog geen uren */
function renderFuture(el, { ctx, username, date }) {
  const master = ctx.master();
  const ck = needChecks(el, ctx, username, date, () => { draw(); ck.load(); });
  const draw = () => {
    const cards = needCardsHtml(ctx, master, username, date);
    el.innerHTML = vanSectionHtml(ctx, username) + (cards || `<section class="card"><p class="muted">Nog niets ingepland op deze dag.</p><a class="btn secondary" href="#agenda/week/${date}">Naar de week</a></section>`);
    ck.show();
    wireVans(el, ctx, username, () => { draw(); ck.load(); });
    wireProjectPanel(el, ctx, { redraw: () => { draw(); ck.load(); } });
    // gebruikt materiaal: opzij vegen = wissen (enkel waar je die dag aan het project werkte)
    wireSwipe(el, (box) => {
      if (box.dataset.vanItem) return removeVanItem(ctx, box.dataset.vanItem, username, () => { draw(); ck.load(); });
      if (box.dataset.needKey) return deleteNeed(ctx, box, () => { draw(); ck.load(); });
      if (box.dataset.usedId) deleteUsed(ctx, box, () => { draw(); ck.load(); });
    });
  };
  el.onchange = (e) => { if (e.target.dataset.ck) ck.change(e.target); };
  el.onclick = null;
  onNeedSubmit(el, ctx, date, draw);
  draw();
  ck.load();
}

/**
 * Teken de dag in `el`.
 * opts: { ctx, username, date, raw, asAdmin }
 */
export function renderDay(el, { ctx, username, date, raw, asAdmin = false, rawError = '', editing = false }) {
  // een dag in de toekomst: enkel de planning en wat mee moet (bv. de avond ervoor laden)
  if (date > today() && !asAdmin) return renderFuture(el, { ctx, username, date });
  const st = dayState(ctx, username, date, raw);
  let master = st.master;
  const rules = rulesFrom(master);
  const again =(extra = {}) => renderDay(el, { ctx, username, date, raw, asAdmin, rawError, ...extra });

  // Beheerder: een dag in de toekomst heeft nog geen uren
  if (asAdmin && date > today()) {
    el.innerHTML = '<section class="card"><p class="muted">Deze dag is nog niet begonnen.</p></section>';
    return;
  }
  // Niet gewerkt aangevinkt
  if (st.status === 'nietgewerkt') {
    el.innerHTML = `<section class="card"><h2>Niet gewerkt${info('Er wordt niets geregistreerd en je krijgt voor deze dag geen vragen meer.')}</h2>
      <p class="muted">Deze dag is aangeduid als niet gewerkt.</p>
      <button class="secondary" data-act="worked">Toch gewerkt: uren ingeven</button></section>`;
    el.querySelector('[data-act=worked]').onclick = () => {
      saveDay(ctx, username, date, { status: 'concept', segmentsEdited: false, segments: [] });
      // enkel de werknemer zelf (de server kent de dag van wie aangemeld is)
      if (!asAdmin) ctx.notWorked?.(date, false);
      again();
    };
    return;
  }
  // Bevestigd = alleen lezen, tot je op "Uren aanpassen" tikt (dan pas bewaren bij opnieuw bevestigen)
  const editingConfirmed = st.status === 'bevestigd' && editing;
  const readonly = st.status === 'bevestigd' && !editing;
  // de werknemer ziet ritten niet apart: die horen bij het project van het aansluitende werk
  // Meer → Weergave → "Uren in detail": de werknemer ziet ook de ritten apart (zoals de beheerder)
  const merged = !asAdmin && !ctx.prefs?.().detail;
  const pauseMin = ctx.me?.()?.pauseMin ?? 30;
  // voorstel van de app: tijden in blauw/schuin tot je ze aanpast
  const allAuto = !st.edited && st.status !== 'bevestigd';
  const dfltType = defaultWorkType(master);
  // type werk dat bij het project ingevuld is = de standaard als dat project gekozen wordt
  const projType = (pid) => (pid && master.projects.find((p) => p.id === pid)?.work_type) || null;
  let segs = st.segments.map((s) => ({
    ...s, candidates: s.candidates ?? [], ...(allAuto ? { auto: { start: true, end: true } } : {}),
    ...(!readonly && WORKLIKE.has(s.kind) && !s.workType ? { workType: projType(s.projectId) ?? dfltType } : {}),
  }));
  let material = st.material.map((m) => ({ ...m }));
  let dayNote = st.note ?? '';
  let projects = alive(master.projects).filter((p) => p.active !== false);
  const sitesById = new Map(master.sites.map((s) => [s.id, s]));
  /** Na het aanmaken van een project: lijsten opnieuw inlezen */
  const refreshMaster = () => {
    master = withStanding(ctx.master(), dayProjectIds(segs, material));
    projects = alive(master.projects).filter((p) => p.active !== false);
  };
  const articles = alive(master.articles).filter((a) => a.active !== false).sort(byName);
  const planned = alive(ctx.planning().items).filter((p) => p.username === username && p.date === date && p.projectId !== LEAVE);

  const clean = (list) => list.map(({ auto, ...s }) => s);
  const persistSegments = () => { if (!editingConfirmed) saveDay(ctx, username, date, { segments: clean(segs), segmentsEdited: true, status: 'concept' }); };
  const persistMaterial = () => { if (!editingConfirmed) saveDay(ctx, username, date, { material, ...(st.edited ? {} : { segments: clean(segs) }) }); };

  function projectOptions(sel, candidates = []) {
    const cand = candidates.map((id) => projects.find((p) => p.id === id)).filter(Boolean);
    const plannedP = planned.map((pl) => projects.find((p) => p.id === pl.projectId)).filter((p) => p && !cand.includes(p));
    const first = [...cand, ...plannedP];
    const rest = projects.filter((p) => !first.includes(p)).sort((a, b) => projectLabel(a, master).localeCompare(projectLabel(b, master), 'nl'));
    const opt = (p) => `<option value="${esc(p.id)}" ${p.id === sel ? 'selected' : ''}>${esc(projectLabel(p, master))}</option>`;
    const current = sel && !projects.some((p) => p.id === sel) ? master.projects.find((p) => p.id === sel) : null;
    return `<option value="">— geen project —</option>${current ? opt(current) : ''}
      ${first.length ? `<optgroup label="Voorgesteld">${first.map(opt).join('')}</optgroup>` : ''}
      <optgroup label="Alle projecten">${rest.map(opt).join('')}</optgroup>
      <option value="__new">+ Nieuw project…</option><option value="__los">🔧 ${STANDING_NAME} bij een klant…</option>`;
  }

  function segHtml(s, i, members = [i], pauses = []) {
    const site = sitesById.get(s.siteId);
    const proj = s.projectId ? master.projects.find((p) => p.id === s.projectId) : null;
    const place = [proj ? projectLabel(proj, master) : '', site && site.name !== projectLabel(proj, master) ? `📍 ${site.name}` : '', s.source === 'badge' ? 'badge' : '']
      .filter(Boolean).join(' · ');
    const c = CAT[s.kind] ?? 'onbekend';
    // blok loopt door over de pauze: de pauze telt niet mee in de duur
    const pauseMs = pauses.reduce((t, k) => t + (segs[k].end - segs[k].start), 0);
    const dur = Math.round((s.end - s.start - pauseMs) / MIN);
    const pauseRows = pauses.map((k) => {
      const p = segs[k];
      const t = (f) => `<input class="t" data-pi="${k}" data-f="${f}" value="${localTime(p[f])}" inputmode="decimal" autocomplete="off" aria-label="Pauze ${f === 'start' ? 'begin' : 'einde'}" ${readonly ? 'disabled' : ''}>`;
      return `<div class="blk-pause"><span>☕ Pauze</span>${t('start')}<span aria-hidden="true">→</span>${t('end')}
        <span class="dur">${fmtHours(Math.round((p.end - p.start) / MIN))}</span>${readonly ? '' : `<button class="link danger" data-act="del-pause" data-pi="${k}" aria-label="Pauze verwijderen">✕</button>`}</div>`;
    }).join('');
    const bad = !(s.end > s.start);
    const dis = readonly ? 'disabled' : '';
    const kinds = Object.entries(KINDS).filter(([k]) => k !== 'onbekend' || s.kind === 'onbekend')
      .map(([k, v]) => `<option value="${k}" ${k === s.kind ? 'selected' : ''}>${esc(v)}</option>`).join('');
    // vandaag, einduur nog niet bevestigd: "bezig…" (tik erop = voorstel)
    const busy = !readonly && date === today() && !!(s.openEnd || s.running || s.endOpen);
    const timeInput = (f) => (f === 'end' && busy
      ? `<input class="t auto open" data-f="end" value="" placeholder="bezig…" readonly inputmode="decimal" autocomplete="off" aria-label="Einde (nog bezig)">`
      : `<input class="t ${s.auto?.[f] ? 'auto' : ''}" data-f="${f}" value="${localTime(s[f])}" inputmode="decimal" autocomplete="off"
      aria-label="${f === 'start' ? 'Begin' : 'Einde'}" title="${s.auto?.[f] ? 'Automatisch ingevuld, pas gerust aan' : 'Typ bv. 8, 730, 7u30 of 16.45'}" ${dis}>`);
    // opzij vegen = blok wissen (zoals een regel in de eenvoudige weergave)
    return `${readonly ? '' : `<div class="mat-swipe can-swipe row-swipe blk-swipe" data-row="${members.join(',')}"><span class="mat-del-bg" aria-hidden="true"><span>Wissen</span><span>Wissen</span></span>`}<div class="blk swipe-row ${bad ? 'err' : ''}" data-kind="${s.kind}" data-i="${i}" data-g="${members.join(',')}">
      <div class="blk-ico c-${c}" aria-hidden="true">${ICON[c] ?? '•'}</div>
      <div class="blk-head"><b>${esc(KINDS[s.kind] ?? s.kind)}</b><span class="muted">${esc(place || SUB[s.kind] || '')}</span></div>
      <div class="blk-time">${timeInput('start')}<span aria-hidden="true">→</span>${timeInput('end')}
        <span class="dur ${bad ? 'bad' : ''}">${bad ? '??' : fmtHours(dur)}</span>
        ${TRAVEL.has(s.kind) ? `<label class="muted small km">km <input type="number" inputmode="decimal" step="0.1" min="0" data-f="km" value="${s.km ?? ''}" style="width:5em" ${dis}></label>` : ''}</div>
      ${pauseRows}
      ${readonly || s.kind === 'pauze' ? '' : `<div class="blk-more">${WORKLIKE.has(s.kind) && !s.projectId && workTypeNoProject(master, s.workType) ? '<span class="muted small no-proj">zonder project</span>'
        : `<select class="${WORKLIKE.has(s.kind) ? '' : 'full'} ${needsProject(s, master) ? 'bad' : ''}" data-f="projectId" aria-label="Project">${projectOptions(s.projectId, s.candidates)}</select>`}
        ${WORKLIKE.has(s.kind) ? `<select data-f="workType" aria-label="Type werk">${workTypeOptions(master, s.workType)}</select>` : ''}</div>`}
      ${readonly && s.workType ? `<div class="blk-msg muted">${esc(workTypeName(master, s.workType))}</div>` : ''}
      ${WORKLIKE.has(s.kind) && matHosts.has(s.projectId) ? blockMaterial(s.projectId) : ''}
      ${readonly ? '' : `<details class="blk-more-wrap" style="grid-column:1/-1" ${s.kind === 'onbekend' ? 'open' : ''}><summary class="small muted">Soort, opmerking, verwijderen</summary>
        <div class="blk-more">
          <select data-f="kind" aria-label="Soort">${kinds}</select>
          <input type="text" data-f="note" placeholder="Opmerking" value="${esc(s.note ?? '')}">
          <button class="link danger full" style="justify-self:end" data-act="del-seg">Blok verwijderen</button>
        </div></details>`}
      ${readonly && s.note ? `<div class="blk-msg muted">${esc(s.note)}</div>` : ''}
      ${bad ? '<div class="blk-msg danger">Einde ligt voor het begin.</div>' : ''}
    </div>${readonly ? '' : '</div>'}`;
  }

  /**
   * Werknemer: één regel zoals in Excel, in iOS-stijl. Project bovenaan, Werf/Atelier, daaronder
   * start · stop · pauze en het totaal. (Ritten en de pauze zitten in de regel.)
   */
  function rowHtml(s, i, members = [i], pauses = []) {
    if (s.kind === 'pauze') {
      // losse pauze tussen twee verschillende regels
      return `<div class="row-card pause-only blk" data-kind="pauze" data-i="${i}" data-g="${members.join(',')}">
        <span>☕ Pauze ${localTime(s.start)}–${localTime(s.end)}</span><b>${fmtHours(Math.round((s.end - s.start) / MIN))}</b>
        ${readonly ? '' : '<button class="link danger" data-act="del-seg" aria-label="Pauze verwijderen">✕</button>'}</div>`;
    }
    const pauseMin = Math.round(pauses.reduce((t, k) => t + (segs[k].end - segs[k].start), 0) / MIN);
    // vandaag: zolang je nog bezig bent blijft de stop leeg (tik erop = voorstel); het totaal loopt tot nu
    const live = members.some((k) => segs[k]?.openEnd || segs[k]?.running);
    const open = !readonly && date === today() && (live || members.some((k) => segs[k]?.endOpen));
    const shownEnd = open && live ? Math.max(s.end, Date.now()) : s.end;
    const dur = Math.round((shownEnd - s.start) / MIN) - pauseMin;
    const bad = !(shownEnd > s.start);
    const dis = readonly ? 'disabled' : '';
    const pauseAuto = pauses.some((k) => segs[k].auto);
    const work = WORKLIKE.has(s.kind);
    const time =(f, label) => `<label class="rc-field"><span>${label}</span><input class="t ${s.auto?.[f] || (f === 'end' && s.openEnd) ? 'auto' : ''} ${f === 'end' && open ? 'open' : ''}" data-f="${f}"
      value="${f === 'end' && open ? '' : localTime(s[f])}" ${f === 'end' && open ? 'placeholder="bezig…" readonly' : ''} inputmode="decimal" autocomplete="off" aria-label="${label}" ${dis}></label>`;
    const opts = [...new Set([0, 15, 30, 45, 60, 75, 90, 120, pauseMin])].sort((a, b) => a - b);
    const noProj = work && !s.projectId && workTypeNoProject(master, s.workType);
    return `${readonly ? '' : `<div class="mat-swipe can-swipe row-swipe" data-row="${members.join(',')}"><span class="mat-del-bg" aria-hidden="true"><span>Wissen</span><span>Wissen</span></span>`}<div class="row-card blk swipe-row ${bad ? 'err' : ''}" data-kind="${s.kind}" data-i="${i}" data-g="${members.join(',')}">
      <div class="rc-head">
        ${readonly || s.kind === 'onbekend' ? `<b class="rc-title">${esc(s.projectId ? projectLabel(master.projects.find((p) => p.id === s.projectId), master) : KINDS[s.kind] ?? s.kind)}</b>`
          : noProj ? `<b class="rc-title">${esc(workTypeName(master, s.workType))} <small class="muted">zonder project</small></b>`
          : `<select class="rc-proj ${needsProject(s, master) ? 'bad' : ''}" data-f="projectId" aria-label="Project">${projectOptions(s.projectId, s.candidates)}</select>`}
      </div>
      ${work ? `<div class="rc-kind seg-ctl" role="group" aria-label="Werf of atelier">
        ${[['atelier', '🏭 Atelier'], ['werk', '⛑️ Werf']].map(([k, l]) => `<button type="button" class="${s.kind === k ? 'on' : ''}" data-act="rowkind" data-k="${k}" ${dis}>${l}</button>`).join('')}</div>`
        : `<div class="rc-kind muted small">${esc(KINDS[s.kind] ?? s.kind)}</div>`}
      <div class="rc-times">
        ${time('start', 'Start')}${time('end', 'Stop')}
        <label class="rc-field"><span>Pauze</span>${readonly ? `<input class="rc-val" value="${pauseMin ? fmtHours(pauseMin) : 'geen'}" disabled aria-label="Pauze">`
          // zelfde vakje als start/stop; de (onzichtbare) keuzelijst ligt erover
          : `<span class="rc-sel ${pauseAuto ? 'auto' : ''}">${pauseMin ? fmtHours(pauseMin) : 'geen'}<select data-f="pause" data-native aria-label="Pauze">
          ${opts.map((m) => `<option value="${m}" ${m === pauseMin ? 'selected' : ''}>${m ? fmtHours(m) : 'geen'}</option>`).join('')}</select></span>`}</label>
        <div class="rc-total"><span>${open ? 'Totaal tot nu' : 'Totaal'}</span><b class="${bad ? 'bad' : ''}">${bad ? '??' : fmtHours(dur)}</b></div>
      </div>
      ${s.kind === 'onbekend' && !readonly ? `<div class="blk-more"><select data-f="kind" aria-label="Wat gebeurde er">${Object.entries(KINDS).map(([k, v]) => `<option value="${k}" ${k === s.kind ? 'selected' : ''}>${esc(v)}</option>`).join('')}</select></div>` : ''}
      ${readonly && s.workType ? `<div class="blk-msg muted">${esc(workTypeName(master, s.workType))}</div>` : ''}
      ${WORKLIKE.has(s.kind) && matHosts.has(s.projectId) ? blockMaterial(s.projectId) : ''}
      ${readonly ? '' : `<details class="blk-more-wrap"><summary class="small muted">Soort werk, opmerking, verwijderen</summary>
        <div class="blk-more">
          ${work ? `<select data-f="workType" aria-label="Soort werk">${workTypeOptions(master, s.workType)}</select>` : ''}
          <input type="text" data-f="note" placeholder="Opmerking" value="${esc(s.note ?? '')}">
          <button class="link danger full" style="justify-self:end" data-act="del-seg">Regel verwijderen</button>
        </div></details>`}
      ${readonly && s.note ? `<div class="blk-msg muted">${esc(s.note)}</div>` : ''}
      ${bad ? '<div class="blk-msg danger">Stop ligt voor de start.</div>' : ''}
    </div>${readonly ? '' : '</div>'}`;
  }

  /** Pauze van een regel instellen: de oude pauze eruit, de nieuwe om 12:00 (of in het midden) */
/**
   * Werf of Atelier van een regel automatisch kiezen uit het voorstel (gsm en badges): waar was je
   * het langst tussen begin en einde van die regel? Niet als de werknemer zelf Werf/Atelier aantikte.
   */
  function autoKind(mem) {
    if (mem.some((x) => x.kindSet)) return;
    const work = mem.filter((x) => x.kind === 'werk' || x.kind === 'atelier');
    if (!work.length) return;
    const a = Math.min(...work.map((x) => x.start)); const b = Math.max(...work.map((x) => x.end));
    let atelier = 0; let werf = 0;
    for (const p of st.auto ?? []) {
      const o = Math.min(b, p.end) - Math.max(a, p.start);
      if (o <= 0) continue;
      if (p.kind === 'atelier') atelier += o; else if (p.kind === 'werk') werf += o;
    }
    if (!atelier && !werf) return;
    const k = atelier > werf ? 'atelier' : 'werk';
    for (const x of work) x.kind = k;
  }

  /** Pauzes van de dag vervangen door die uit de pop-up (bij bevestigen) */
  function applyPauses(list) {
    const old = segs.filter((x) => x.kind === 'pauze');
    segs = segs.filter((x) => x.kind !== 'pauze').sort((a, b) => a.start - b.start);
    // stukken die door een pauze geknipt waren weer aan elkaar
    for (let k = 0; k + 1 < segs.length;) {
      const a = segs[k]; const b = segs[k + 1];
      if (a.kind === b.kind && a.projectId === b.projectId && !TRAVEL.has(a.kind) && old.some((p) => p.start >= a.end && p.end <= b.start)) {
        a.end = b.end; segs.splice(k + 1, 1);
      } else k++;
    }
    for (const p of list) {
      const start = localToTs(date, p.start);
      const host = segs.find((x) => x.start <= start && x.end > start);
      // pauze buiten de werkuren (bv. om 17:00 terwijl je om 16:30 stopte): niet meetellen
      if (!host) continue;
      segs.push({ start, end: start + p.min * MIN, kind: 'pauze', projectId: null, candidates: [], siteId: null, ...(host?.row != null ? { row: host.row } : {}) });
    }
    fitPauses(segs);
    if (!editingConfirmed) saveDay(ctx, username, date, { pauseSet: true });
  }
  let pausesOk = false;
  let emptyOk = false; // "Toch bevestigen" gekozen voor een dag zonder blokken

  function setRowPause(mem, minutes) {
    const list = mem.map((k) => segs[k]).sort((a, b) => a.start - b.start);
    const rowStart = list[0].start; const rowEnd = list.at(-1).end;
    const old = list.filter((x) => x.kind === 'pauze');
    let rest = list.filter((x) => x.kind !== 'pauze');
    segs = segs.filter((x) => !old.includes(x));
    // stukken die door de pauze geknipt waren weer aan elkaar
    for (let k = 0; k + 1 < rest.length;) {
      const a = rest[k]; const b = rest[k + 1];
      if (a.kind === b.kind && a.projectId === b.projectId && old.some((p) => p.start >= a.end && p.end <= b.start)) {
        a.end = b.end; segs = segs.filter((x) => x !== b); rest.splice(k + 1, 1);
      } else k++;
    }
    if (minutes > 0) {
      const noon = localToTs(date, '12:00');
      const len = minutes * MIN;
      const ps = noon >= rowStart && noon + len <= rowEnd ? noon : quarter(rowStart + Math.max(0, (rowEnd - rowStart - len) / 2));
      segs.push({ start: ps, end: Math.min(ps + len, rowEnd), kind: 'pauze', projectId: null, candidates: [], siteId: null, row: list[0].row });
      fitPauses(segs);
    }
  }

  /** Gebruikt materiaal in het blok van het project (onder het soort werk) */
  let matHosts = new Map();
  // zelfstandige (Personeel → "Eigen materiaal"): per regel aanduiden wat hij zelf aanrekent
  const ownMat = !!alive(master.employees).find((e) => e.username === username)?.own_material;
  function blockMaterial(pid) {
    const items = material.map((m, i) => ({ m, i })).filter(({ m }) => m.projectId === pid);
    const photos = matPhotos(pid);
    if (readonly && !items.length && !photos.length) return '';
    // inklapbaar (aantal in de titel); bij het invullen open, bevestigd = dicht
    const own = ownMat ? items.filter(({ m }) => m.own).length : 0;
    const extra = [items.length ? `${items.length} artikel${items.length === 1 ? '' : 's'}${own ? ` · ${own} eigen` : ''}` : '', photos.length ? `📷 ${photos.length}` : ''].filter(Boolean).join(' · ');
    const body = `${ownMat ? '<p class="mat-own-hint muted small">Tik op <b>eigen</b> bij materiaal dat je zelf aanrekent</p>' : ''}${items.map(({ m, i }) => matHtml(m, i)).join('')}
      ${matPhotosHtml(pid, photos)}${readonly ? '' : addMatHtml(pid) + matPhotoAddHtml(pid)}`;
    return `<div class="blk-mat">${fold(`mat-${date}-${pid}`, '🧰 Gebruikt materiaal', body, { open: !readonly, extra, cls: 'mat-fold' })}</div>`;
  }

  const addMatHtml = (pid) => matAddHtml('add-mat', `data-p="${esc(pid)}"`);

  /** Foto's bij gebruikt materiaal: bij het project bewaard (projectpagina en materiaalmap op OneDrive), hier die van deze dag */
  function matPhotos(pid) {
    if (!pid) return [];
    const p = master.projects.find((x) => x.id === pid);
    return (p?.photos ?? []).filter((x) => x.mat && x.date === date && (x.user ?? x.by) === username);
  }
  const matPhotosHtml = (pid, photos) => (pid && photos.length ? `<div class="mat-photos mat-photo-list">${photos.map((x) => `<button type="button" class="photo mini" data-photo="${esc(x.name)}" aria-label="Foto bekijken"></button>`).join('')}</div>` : '');
  const matPhotoAddHtml = (pid) => (pid ? `<label class="mat-add mat-photo-add"><span class="need-plus" aria-hidden="true">📷</span>Foto toevoegen<input type="file" accept="image/*" multiple hidden data-mp="${esc(pid)}"></label>` : '');
  async function addMatPhotos(pid, files) {
    if (!files.length) return;
    toast('Foto\'s opslaan…');
    try {
      const by = ctx.me?.()?.username ?? username;
      const names = (await uploadPhotos(ctx, files, by, 'mat', pid)).map((x) => ({ ...x, user: username, date, mat: true }));
      if (!names.length) { toast('Kies een foto (jpg, png, …).', 'err'); return; }
      ctx.store.change(PATHS.master, EMPTY_MASTER(), (mm) => { const p = mm.projects.find((x) => x.id === pid); if (p) { p.photos = [...(p.photos ?? []), ...names]; p.updated = Date.now(); } });
      refreshMaster();
      toast(`${names.length} foto${names.length === 1 ? '' : '\'s'} toegevoegd`, 'ok');
      draw();
    } catch (err) { toast(err.message, 'err'); }
  }

  function matHtml(m, i, dayProj = []) {
    const dis = readonly ? 'disabled' : '';
    const label = (id) => esc(projectLabel(master.projects.find((p) => p.id === id), master) || '?');
    // zonder koppeling met de prijslijst, maar er zijn voorstellen gevonden (zie linkLater)
    const hits = !readonly && !m.code && !m.articleId ? linkHits.get((m.description ?? '').trim()) : 0;
    // één regel per artikel; wissen door naar links of rechts te vegen (zie wireSwipe)
    return matRowHtml({ desc: m.description, qty: m.qty, unit: m.unit, list: 'artikels', idx: i, readonly, own: ownMat ? !!m.own : null,
      extra: `${m.projectId ? '' : `<select class="mat-proj bad" data-native data-mf="projectId" aria-label="Project" ${dis}>
        <option value="">— kies het project —</option>${dayProj.map((id) => `<option value="${esc(id)}">${label(id)}</option>`).join('')}</select>`}${hits
        ? `<button type="button" class="mat-link" data-act="mat-link">🔗 Koppelen aan een artikel (${hits >= 20 ? '20+' : hits} gevonden)</button>` : ''}` });
  }

  /**
   * Artikels die zonder prijslijst ingegeven werden (bv. offline): opnieuw zoeken als er verbinding is.
   * Precies dezelfde omschrijving → meteen gekoppeld; anders een knop om uit de voorstellen te kiezen.
   */
  const linkHits = new Map(); // omschrijving → aantal voorstellen (eigen artikels en prijslijst)
  async function linkLater() {
    if (readonly || navigator.onLine === false || !ctx.catalogSearch) return;
    let changed = false; let hint = false;
    for (const m of material) {
      const d = (m.description ?? '').trim();
      if (d.length < 2 || m.code || m.articleId || linkHits.has(d)) continue;
      const hits = await ctx.catalogSearch(d).catch(() => null);
      if (!el.isConnected) return;
      if (!hits) continue; // server niet bereikbaar: later opnieuw
      const own = articles.filter((a) => hasWords(`${a.code ?? ''} ${a.name}`, queryWords(d)));
      const sameOwn = own.find((a) => plain(a.name) === plain(d));
      const same = hits.find((x) => plain(x.desc) === plain(d));
      linkHits.set(d, sameOwn || same ? 0 : own.length + hits.length);
      if (sameOwn) { Object.assign(m, { description: sameOwn.name, articleId: sameOwn.id, unit: m.unit || sameOwn.unit || '' }); changed = true; }
      else if (same) { Object.assign(m, { code: same.code, supplier: same.supplier, catalogDesc: same.desc, unit: m.unit || same.unit || '' }); changed = true; }
      else if (own.length + hits.length) hint = true;
    }
    if (changed) persistMaterial();
    // niet hertekenen terwijl iemand aan het typen is (de knop verschijnt dan bij de volgende keer)
    const typing = el.contains(document.activeElement) && document.activeElement.matches('input, textarea, select');
    if ((changed || hint) && !typing) draw();
  }

  const neededHtml = () => {
    // wanneer begon je vandaag aan elk project: gsm/badge (op de werf) of je eigen urenregels
    const now = Date.now();
    const startedAt = new Map();
    const mark = (pid, ts) => { if (pid && (!startedAt.has(pid) || ts < startedAt.get(pid))) startedAt.set(pid, ts); };
    for (const s of [...(st.auto ?? []), ...segs]) {
      if (!['werk', 'atelier'].includes(s.kind) || s.start > now) continue;
      mark(s.projectId, s.start);
      if (s.kind === 'werk' && s.siteId) for (const p of master.projects) if (p.site_id === s.siteId) mark(p.id, s.start);
    }
    return needCardsHtml(ctx, master, username, date, { startedAt });
  };
  /** Afgevinkt materiaal (gedeeld met wie op hetzelfde project staat) in de vakjes zetten */
  const ck = needChecks(el, ctx, username, date, () => { draw(); ck.load(); });
  const showChecks = ck.show;
  const loadChecks = ck.load;

  /**
   * Materiaal dat (nog) bij geen blok hoort: zonder project, of op een project dat niet meer
   * in de blokken staat. Het andere materiaal staat in het blok van zijn project.
   */
  function materialHtml(sortedSegs) {
    const dayProj = [...new Set(sortedSegs.filter((s) => WORKLIKE.has(s.kind) && s.projectId).map((s) => s.projectId))];
    // maar één project vandaag: al het materiaal hoort daarbij
    if (dayProj.length === 1 && !readonly) for (const m of material) if (!m.projectId) m.projectId = dayProj[0];
    const groups = [...new Set(material.map((m) => m.projectId).filter((p) => p && !matHosts.has(p)))];
    const label = (id) => esc(projectLabel(master.projects.find((p) => p.id === id), master) || '?');
    const rows = (list) => list.map(({ m, i }) => matHtml(m, i, dayProj)).join('');
    const all = material.map((m, i) => ({ m, i }));
    const loose = all.filter(({ m }) => !m.projectId);
    const parts = groups.map((pid) => {
      const items = all.filter(({ m }) => m.projectId === pid);
      if (readonly && !items.length) return '';
      return `<div class="mat-proj-group"><h3>${label(pid)}</h3>
        ${rows(items) || '<p class="muted small">Nog geen materiaal op dit project.</p>'}
        ${readonly ? '' : addMatHtml(pid)}</div>`;
    }).join('');
    const looseHtml = loose.length ? `<div class="mat-proj-group"><h3>Materiaal: nog geen project gekozen</h3>${rows(loose)}</div>` : '';
    return parts || looseHtml ? `<div class="mat-rest">${parts}${looseHtml}</div>` : '';
  }

  function draw() {
    const cur = dayState(ctx, username, date, raw);
    // standaardpauze voorstellen: geen pauze en je werkt na de middag (voorbij 12:00 + pauze) → om 12:00 in die regel
    if (merged && !readonly && !cur.pauseSet && pauseMin > 0 && !segs.some((x) => x.kind === 'pauze')) {
      const noon = localToTs(date, '12:00');
      const g = employeeBlocks(segs, rules).groups.find((x) => WORKLIKE.has(segs[x.main].kind)
        && segs[x.members.at(-1)].end >= noon + pauseMin * MIN && segs[x.members[0]].start < noon + pauseMin * MIN);
      if (g) {
        setRowPause(g.members, pauseMin);
        const p = segs.find((x) => x.kind === 'pauze');
        if (p) p.auto = { start: true, end: true };
      }
    }
    const order = [...segs].map((s, i) => ({ s, i })).sort((a, b) => a.s.start - b.s.start);
    // werknemer: ritten bij het project van het aansluitende werk (en het project mee op de rit zetten)
    const blocks = merged ? employeeBlocks(segs, rules).groups : order.map(({ i }) => ({ main: i, members: [i], pauses: [] }));
    if (merged && !readonly) for (const g of blocks) for (const k of g.members) if (k !== g.main && TRAVEL.has(segs[k].kind)) segs[k].projectId = segs[g.main].projectId;
    const shown = blocks.map((g) => ({ g, s: { ...segs[g.main], start: segs[g.members[0]].start, end: segs[g.members.at(-1)].end } }));
    // materiaal staat bij elke regel van zijn project (bij meerdere regels: overal dezelfde lijst)
    matHosts = new Map();
    for (const { g, s } of shown) if (WORKLIKE.has(s.kind) && s.projectId && !matHosts.has(s.projectId)) matHosts.set(s.projectId, g.main);
    // onderaan: de echte opsplitsing (ritten, werk en pauze apart)
    const tot = dayTotals(segs, rules);
    // de zwarte tellers: standaard enkel bij de beheerder; de werknemer kiest zelf (Meer → Instellingen)
    const showCounters = asAdmin || !!ctx.prefs?.().counters;
    const km = tot.km;
    const dayCheck = dayChecks(segs, rules, master);
    const hol = holidayName(date);
    const pill = cur.status === 'bevestigd' ? '<span class="pill ok">Bevestigd</span>'
      : cur.edited ? '<span class="pill warn">Aangepast, nog niet bevestigd</span>' : '<span class="pill warn">Voorstel van de app</span>';
    // eerst de blokken, materiaal en bevestigen; de tellers en de dag in beeld (met de controle) onderaan
    el.innerHTML = `
      ${rawError ? `<div class="card"><p class="muted">⚠ ${esc(rawError)}</p></div>` : ''}
      ${declinedAnswer(raw) && !cur.edited && !readonly ? `<div class="notice">Je antwoordde <b>Nee</b> op "Aan het werk?" (${localTime(declinedAnswer(raw).ts)}). Vandaag wordt niets automatisch geregistreerd. Toch gewerkt? Voeg je blokken hieronder toe of <a href="#vraag/${declinedAnswer(raw).id}">wijzig je antwoord</a>.</div>` : ''}
      ${asAdmin && cur.status === 'bevestigd' ? changesHtml(cur, master) : ''}
      ${asAdmin && cur.status !== 'bevestigd' ? `<div class="notice">Nog niet bevestigd door ${esc(alive(master.employees).find((e) => e.username === username)?.name ?? username)}: dit is het voorstel. Wat je hier aanpast, ziet de werknemer ook.</div>` : ''}
      ${!asAdmin && (!readonly || date >= today()) ? vanSectionHtml(ctx, username) : ''}${!asAdmin && !readonly ? neededHtml() : ''}
      <section class="card mat-card">
        <div class="row spread uren-head"><h2>${merged ? 'Uren' : 'Tijdsblokken'}</h2><span class="row">${pill}${readonly ? '<button class="secondary small" data-act="edit">✎ Uren aanpassen</button>' : ''}</span>${hol ? `<span class="pill red">${esc(hol)}</span>` : ''}</div>
        ${!showCounters && segs.length ? `<p class="day-total">Totaal <b>${fmtHours(tot.work)}</b>${tot.pauze ? ` <span class="muted small">· pauze ${fmtHours(tot.pauze)}</span>` : ''}</p>` : ''}
        ${!readonly && cur.edited ? '<p style="text-align:right;margin:0"><button class="link" data-act="reset">↺ Automatisch voorstel</button></p>' : ''}
        ${!raw && !rawError && !readonly ? '<p class="muted small">Geen automatische gegevens (geen koppeling met de server). Voeg je blokken zelf toe.</p>' : ''}
        ${shown.length ? shown.map(({ g, s }) => (merged ? rowHtml : segHtml)(s, g.main, g.members, g.pauses)).join('') : `<p class="muted">Nog geen ${merged ? 'regels' : 'blokken'} voor deze dag.</p>`}
        ${readonly ? '' : merged ? '<button class="row-add" data-act="addrow"><span aria-hidden="true">＋</span> Regel toevoegen</button>' : `<div class="quick-add">
          <button class="secondary" data-act="add" data-kind="verplaatsing">🚗 + Heenrit</button>
          <button class="secondary" data-act="add" data-kind="werk">⛑️ + Werk</button>
          <button class="secondary" data-act="add" data-kind="atelier">🏭 + Atelier</button>
          <button class="secondary" data-act="add" data-kind="pauze">☕ + Pauze</button>
          <button class="secondary" data-act="add" data-kind="terug">🚗 + Terugrit</button></div>
          ${!asAdmin && date === today() && ctx.badge ? '<p class="small" style="margin:8px 0 0"><button class="link" data-act="badge">🏷 Vergeten te badgen in het atelier? Badge nu met je gsm</button></p>' : ''}`}
        <datalist id="artikels">${articles.map((a) => `<option value="${esc(a.name)}">${esc([a.code, a.unit].filter(Boolean).join(' · '))}</option>`).join('')}</datalist>
        ${materialHtml(order.map((x) => x.s))}
      </section>
      ${readonly && !cur.note && !asAdmin ? '' : `<section class="card">
        ${readonly ? `${cur.note ? `<p>Opmerking: ${esc(cur.note)}</p>` : ''}
          ${asAdmin ? '<div class="row"><button class="link" data-act="reopen">Terug naar de werknemer (heropenen)</button></div>' : ''}`
        : `<div class="err-slot"></div>
          ${dayNote ? `<p class="day-note-show">📝 ${esc(dayNote)}</p>` : ''}
          <div class="confirm-bar">
            <button type="button" class="secondary note-btn ${dayNote ? 'has' : ''}" data-act="daynote" aria-label="Opmerking bij deze dag" title="Opmerking bij deze dag">📝</button>
            <button class="primary big" data-act="confirm">${editingConfirmed ? 'Opnieuw bevestigen' : 'Dag bevestigen'}</button>
          </div>
          ${editingConfirmed ? '<button class="secondary" style="margin-top:8px" data-act="cancel-edit">Annuleren</button>'
            : asAdmin ? '' : '<p class="center"><button class="link" data-act="notworked">Niet gewerkt op deze dag</button></p>'}`}
      </section>`}
      ${showCounters ? `<div class="counters dark day-totals">
        ${counterHtml('Werk', tot.werf + tot.atelier)}
        ${merged ? '' : counterHtml('Verplaatsing', tot.verpl)}
        ${counterHtml('Pauze', tot.pauze ?? 0)}
        ${counterHtml('Netto dag', tot.work, null, { cls: 'red' })}
      </div>` : ''}
      <section class="card day-visual">
        <div class="row spread"><h3>De dag in beeld</h3><span class="muted small">${tot.start ? `${localTime(tot.start)} – ${localTime(tot.end)}` : ''}${km ? ` · ${km} km` : ''}</span></div>
        <div style="margin-top:10px">${trackHtml(merged ? simpleSegs(segs, rules) : segs, date, hourRange([{ segs, date }], date))}</div>
        ${merged ? legendHtml(['werf', 'atelier', 'pauze', 'gat']) : legendHtml()}
        ${order.length ? `<details class="day-split"><summary><b>Opsplitsing</b></summary><ul class="split-list">${order.filter(({ s }) => !merged || !TRAVEL.has(s.kind)).map(({ s }) => {
          const c = CAT[s.kind] ?? 'onbekend';
          const p = s.projectId ? projectLabel(master.projects.find((x) => x.id === s.projectId), master) : '';
          return `<li><span class="split-dot c-${c}" aria-hidden="true"></span><span class="split-time">${localTime(s.start)}–${localTime(s.end)}</span>
            <span class="split-what">${esc(KINDS[s.kind] ?? s.kind)}${p ? ` <span class="muted">· ${esc(p)}</span>` : ''}${TRAVEL.has(s.kind) && s.km ? ` <span class="muted">· ${s.km} km</span>` : ''}</span>
            <b>${fmtHours(Math.round((s.end - s.start) / MIN))}</b></li>`;
        }).join('')}</ul></details>` : ''}
        <div class="day-check">
          <h3>Controle van de dag</h3>
          <ul class="check-list">${dayCheck.length ? dayCheck.map(([k, t]) => `<li class="${k}">${esc(t)}</li>`).join('') : segs.length ? '<li class="ok">Geen overlappingen of gaten.</li>' : '<li class="let">Nog niets ingegeven voor deze dag.</li>'}</ul>
        </div>
      </section>`;
    showChecks();
    el.querySelectorAll('.mat-photos').forEach((box) => loadPhotos(ctx, box));
    if (!asAdmin) wireProjectPanel(el, ctx, { redraw: () => draw() });
    if (!asAdmin) wireVans(el, ctx, username, () => draw());
  }

  /**
   * Stopuur kiezen voor een regel die nog bezig is: pop-up met het voorstel (na de rit terug, of
   * het einde van een kort bezoek aan het atelier). Geeft true als er een stop gekozen werd.
   */
  async function askStop(i, firstIdx, why = '') {
    const first = segs[firstIdx] ?? segs[i];
    if (!first) return false;
    const sug = stopProposal(dayState(ctx, username, date, raw).auto, first.start, { now: date === today() ? Date.now() : null, badges: raw?.badges ?? [] });
    const label = projectLabel(master.projects.find((p) => p.id === segs[i]?.projectId), master) || KINDS[segs[i]?.kind] || 'Regel';
    const v = await stopDialog({
      title: `Stopuur · ${label}`,
      text: why || `Start ${localTime(first.start)}. Het voorstel van de app staat ingevuld: pas het gerust aan.`,
      value: sug.value ? localTime(sug.value) : '',
      note: sug.note,
      home: sug.home ? localTime(sug.home) : '',
    });
    if (!v) return false;
    const inp = el.querySelector(`.blk[data-i="${i}"] input.t[data-f=end]`);
    if (!inp) return false;
    inp.value = v;
    inp.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  }

  /**
   * Nieuwe regel (werknemer): staat altijd apart. Vandaag begint ze nu en vul je de stop in als je
   * klaar bent (tik op Stop = het huidige uur); een andere dag sluit ze aan op de vorige regel.
   */
  /**
   * Startuur vragen voor een nieuw blok of een nieuwe regel (op het kwartier). Voorstel = nu (vandaag)
   * of aansluitend op het vorige blok. Een blok dat over dat uur loopt, stopt op dat uur.
   * Geeft het tijdstip terug, of null bij Annuleren.
   */
  async function askStart(title, proposal, cut = true) {
    const [dayStart, dayEnd] = dayRange(date);
    const v = await stopDialog({ title, text: 'Vanaf welk uur? (afgerond op het kwartier)', value: localTime(proposal), busy: false, ok: 'Toevoegen', label: 'Startuur' });
    if (!v) return null;
    const ts = Math.max(dayStart, Math.min(quarter(localToTs(date, v)), dayEnd - 15 * MIN));
    if (cut) for (const o of segs) {
      if (o.start < ts && o.end > ts) { o.end = ts; delete o.openEnd; delete o.running; delete o.endOpen; if (o.auto) o.auto = { ...o.auto, end: false }; }
    }
    // vandaag: een blok dat nog bezig is, loopt door tot het nieuwe begint (geen gat, geen pauze)
    if (cut && date === today()) extendOpen(segs, ts);
    return ts;
  }
  /** Eerste blok dat na ts begint (het nieuwe blok mag daar niet over lopen) */
  const nextAfter = (ts) => segs.filter((o) => o.start >= ts).sort((x, y) => x.start - y.start)[0] ?? null;

  async function addRow() {
    const sorted = [...segs].filter((x) => x.kind !== 'pauze').sort((a, b) => a.start - b.start);
    const last = sorted.at(-1);
    const [, dayEnd] = dayRange(date);
    const isToday = date === today();
    const nowQ = isToday ? quarter(Date.now()) : null;
    const proposal = isToday ? Math.max(nowQ, last?.end ?? 0) : last ? last.end : localToTs(date, '08:00');
    const start = await askStart('Nieuwe regel', proposal);
    if (start == null) return;
    const next = nextAfter(start);
    const limit = Math.min(next?.start ?? Infinity, dayEnd - MIN);
    const open = isToday && !next;
    const end = Math.max(start + MIN, Math.min(open ? start + 15 * MIN : start + 4 * 60 * MIN, limit));
    const lastWork = [...sorted].reverse().find((x) => WORKLIKE.has(x.kind) && x.start < start) ?? [...sorted].reverse().find((x) => WORKLIKE.has(x.kind));
    const pid = lastWork?.projectId ?? planned[0]?.projectId ?? null;
    segs.push({
      start, end, kind: lastWork?.kind ?? 'werk', candidates: [], siteId: null, row: uid(),
      auto: { start: false, end: true }, ...(open ? { openEnd: true } : {}),
      projectId: pid, workType: projType(pid) ?? lastWork?.workType ?? dfltType,
    });
    persistSegments(); draw();
    const box = el.querySelector(`.blk[data-i="${segs.length - 1}"] input.t[data-f=${open ? 'start' : 'end'}]`);
    box?.scrollIntoView({ block: 'center', behavior: 'smooth' });
    if (!asAdmin) ctx.dayStarted?.(date);
    toast(open ? 'Nieuwe regel toegevoegd. Tik op het einde als je klaar bent.' : 'Nieuwe regel toegevoegd', 'ok');
  }

  /** Nieuw blok: eerst het startuur kiezen (vandaag: nu; anders aansluitend); een gat met het vorige blok wordt pauze (vandaag) */
  async function addBlock(kindKey) {
    const sorted = [...segs].sort((a, b) => a.start - b.start);
    const last = sorted.at(-1);
    const [, dayEnd] = dayRange(date);
    const kind = kindKey === 'terug' ? 'verplaatsing' : kindKey;
    const pz = ctx.me?.()?.pauseMin || 30;
    const dflt = { verplaatsing: 30, terug: 30, werk: 240, atelier: 240, pauze: pz }[kindKey];
    // pauze vergeten: nog geen pauze en er werd over de middag gewerkt → om 12:00 in dat werkblok
    const noon = localToTs(date, '12:00');
    if (kindKey === 'pauze' && !segs.some((s) => s.kind === 'pauze') && segs.some((s) => WORKLIKE.has(s.kind) && s.start <= noon && s.end > noon + pz * MIN)) {
      segs.push({ start: noon, end: noon + pz * MIN, kind: 'pauze', projectId: null, candidates: [], siteId: null });
      const k = segs.length - 1;
      fitPauses(segs);
      persistSegments(); draw();
      const box = el.querySelector(`input.t[data-pi="${k}"][data-f=start], .blk[data-i="${k}"] input.t[data-f=start]`);
      box?.focus(); box?.select();
      toast('Pauze om 12:00 toegevoegd. Pas het uur aan als je op een ander moment pauze nam.', 'ok');
      return;
    }
    const isToday = date === today();
    const nowQ = isToday ? quarter(Date.now()) : null;
    let proposal = last ? last.end : nowQ ?? localToTs(date, kindKey === 'verplaatsing' ? '07:30' : '08:00');
    if (nowQ != null && last && nowQ > last.end) proposal = nowQ;
    const title = { verplaatsing: 'Nieuwe heenrit', terug: 'Nieuwe terugrit', werk: 'Nieuw blok: werk', atelier: 'Nieuw blok: atelier', pauze: 'Nieuwe pauze' }[kindKey] ?? 'Nieuw blok';
    // een pauze midden in een werkblok knipt dat blok in twee (zie fitPauses), andere blokken stoppen het vorige
    const start = await askStart(title, proposal, kind !== 'pauze');
    if (start == null) return;
    // na askStart: een lopend blok kan intussen verlengd zijn tot het nieuwe startuur
    const lastEnd = last?.end ?? null;
    const workLike = (k) => k === 'werk' || k === 'atelier';
    // vandaag: een echt gat tussen het vorige blok en het nieuwe wordt pauze (behalve bij een pauze)
    if (isToday && last && lastEnd != null && start > lastEnd + MIN && kind !== 'pauze' && last.kind !== 'pauze' && start <= (nowQ ?? start)) {
      segs.push({ start: lastEnd, end: start, kind: 'pauze', projectId: null, candidates: [], siteId: null, auto: { start: true, end: true } });
    }
    const prevWork = [...sorted].reverse().find((s) => workLike(s.kind) && s.projectId && s.start < start) ?? [...sorted].reverse().find((s) => workLike(s.kind) && s.projectId);
    const next = kind === 'pauze' ? null : nextAfter(start);
    const limit = Math.min(next?.start ?? Infinity, dayEnd - MIN);
    // vandaag werk of atelier zonder blok erna: "bezig…" tot je stopt
    const open = isToday && WORKLIKE.has(kind) && !next;
    const end = Math.max(start + MIN, Math.min(open ? start + 15 * MIN : start + dflt * MIN, limit));
    const pid = kind === 'pauze' ? null : prevWork?.projectId ?? planned[0]?.projectId ?? null;
    segs.push({
      start, end, kind, candidates: [], siteId: null, auto: { start: false, end: true }, ...(open ? { openEnd: true } : {}),
      projectId: pid,
      workType: WORKLIKE.has(kind) ? projType(pid) ?? [...sorted].reverse().find((s) => s.workType)?.workType ?? dfltType : null,
    });
    if (kind === 'pauze') fitPauses(segs);
    persistSegments(); draw();
    if (!asAdmin && kind !== 'pauze') ctx.dayStarted?.(date);
    if (!open) {
      const box = el.querySelector(`.blk[data-i="${segs.length - 1}"] input.t[data-f=end]`);
      box?.focus(); box?.select();
    }
  }

  /** Hetzelfde materiaal staat bij elke regel van het project: de andere kopieën meteen gelijkzetten */
  const syncMat = (m) => {
    for (const o of el.querySelectorAll(`.mat[data-m="${m.dataset.m}"]`)) {
      if (o === m) continue;
      for (const f of ['description', 'qty', 'unit']) {
        const src = m.querySelector(`[data-mf=${f}]`);
        const dst = o.querySelector(`[data-mf=${f}]`);
        if (src && dst && dst.value !== src.value) dst.value = src.value;
      }
      const nm = o.querySelector('.mat-name');
      if (nm) nm.textContent = m.querySelector('[data-mf=description]')?.value ?? '';
    }
  };

  el.oninput = (e) => {
    const m = e.target.closest('.mat');
    if (m && e.target.dataset.mf === 'description') {
      // eerst het aantal typen: "25 " → 25 gaat naar het aantal en je typt verder aan het artikel
      const pre = /^\s*(\d+(?:[.,]\d+)?)\s+(.*)$/.exec(e.target.value);
      if (pre && !e.target.dataset.qtyFirst) {
        const qty = Number(pre[1].replace(',', '.'));
        material[Number(m.dataset.m)].qty = qty;
        const q = m.querySelector('[data-mf=qty]');
        if (q) q.value = String(qty);
        e.target.value = pre[2];
        e.target.dataset.qtyFirst = '1';
      }
      const nm = e.target.previousElementSibling;
      if (nm?.classList.contains('mat-name')) nm.textContent = e.target.value;
      const art = articles.find((a) => a.name === e.target.value);
      const item = material[Number(m.dataset.m)];
      item.description = e.target.value;
      // zelf verder getypt: niet meer gekoppeld aan een artikel uit een prijslijst
      if (item.code && e.target.value !== item.catalogDesc) { item.code = null; item.supplier = null; item.catalogDesc = null; }
      if (art) {
        item.articleId = art.id;
        item.unit = art.unit ?? item.unit;
        m.querySelector('[data-mf=unit]').value = item.unit ?? '';
      } else item.articleId = null;
      persistMaterial();
      syncMat(m);
    }
    if (e.target.classList.contains('t')) e.target.classList.remove('auto', 'bad');
  };

  // Voorstellen tijdens het typen: eerst de Artikels van de app, dan de prijslijsten (zonder prijzen).
  // Gekozen = juiste naam, eenheid en artikelcode, zodat de prijs bij de facturatie vanzelf klopt.
  suggestOn(el, '.mat[data-m] input[data-mf=description]', (input) => ({
    search: async (q) => {
      const words = queryWords(q);
      const ownAll = articles.filter((a) => hasWords(`${a.code ?? ''} ${a.name}`, words));
      const own = ownAll.slice(0, 6).map((a) => ({ label: a.name, sub: [a.code, a.unit].filter(Boolean).join(' · '), data: { article: a } }));
      const online = navigator.onLine !== false;
      const cat = online ? (await ctx.catalogSearch?.(q).catch(() => [])) ?? [] : [];
      const seen = new Set(own.map((x) => plain(x.label)));
      const all = [...own, ...cat.filter((x) => !seen.has(plain(x.desc))).map((x) => ({ label: x.desc || x.code, sub: [x.supplierName, x.code, x.unit].filter(Boolean).join(' · '), data: { cat: x } }))];
      const more = ownAll.length > 6 || cat.length >= 20 || all.length > 20;
      const note = !online ? 'Offline: enkel je eigen artikels. Typ gerust verder, koppelen kan later.'
        : more ? 'Er is meer gevonden: typ een extra woord om te verfijnen.' : '';
      return { items: all.slice(0, 20), note };
    },
    onPick: ({ data }) => {
      const m = input.closest('.mat[data-m]');
      if (!m) return;
      const item = material[Number(m.dataset.m)];
      if (data.article) {
        Object.assign(item, { description: data.article.name, articleId: data.article.id, unit: data.article.unit || item.unit, code: null, supplier: null, catalogDesc: null });
      } else {
        const c = data.cat;
        Object.assign(item, { description: c.desc || c.code, articleId: null, unit: c.unit || item.unit, code: c.code, supplier: c.supplier, catalogDesc: c.desc || c.code });
      }
      input.value = item.description;
      const nm = input.previousElementSibling;
      if (nm?.classList.contains('mat-name')) nm.textContent = item.description;
      const u = m.querySelector('[data-mf=unit]');
      if (u) u.value = item.unit ?? '';
      persistMaterial();
      syncMat(m);
      m.querySelector('.mat-link')?.remove(); // nu gekoppeld
      // daarna meteen het aantal
      const q = m.querySelector('[data-mf=qty]');
      if (q) { q.focus(); q.select?.(); }
    },
  }));

  el.onchange = (e) => {
    const t = e.target;
    if (t.dataset.ck) { ck.change(t); return; }
    if (t.dataset.mp) { const files = [...(t.files ?? [])]; t.value = ''; addMatPhotos(t.dataset.mp, files); return; }
    if (t.closest('form.need-add') || t.closest('.pp-sec')) return;
    if (t.dataset.f === 'daynote') { if (!editingConfirmed) saveDay(ctx, username, date, { note: t.value, ...(st.edited ? {} : { segments: clean(segs) }) }); return; }
    const box = t.closest('.mat') ? null : t.closest('.blk'); // materiaal staat ook in een blok
    if (box) {
      // pauze binnen een doorlopend blok: die pauze zelf aanpassen
      const pi = t.dataset.pi;
      const i = pi != null ? Number(pi) : Number(box.dataset.i);
      const main = segs[i];
      // samengevoegd blok (rit + werk + pauze + werk): begin hoort bij het eerste deel, einde bij het laatste
      const mem = pi != null ? [main] : (box.dataset.g || String(i)).split(',').map((k) => segs[Number(k)]);
      const f = t.dataset.f;
      let s = main;
      if (f === 'pause') {
        // pauze van de regel (in minuten); 0 = bewust geen pauze (dan niet opnieuw voorstellen)
        const idx = (box.dataset.g || String(i)).split(',').map(Number);
        setRowPause(idx, Number(t.value));
        if (!editingConfirmed) saveDay(ctx, username, date, { pauseSet: true });
        persistSegments(); draw();
        return;
      }
      if (f === 'end') for (const x of mem) { delete x.openEnd; delete x.running; delete x.endOpen; }
      if (f === 'start' || f === 'end') {
        const hhmm = parseTime(t.value);
        if (!hhmm) { t.classList.add('bad'); toast('Tijd niet herkend. Typ bv. 8, 730, 7u30 of 16.45', 'err'); return; }
        const endOfDay = hhmm === '24:00' || (f === 'end' && hhmm === '00:00');
        // uren per kwartier (zoals bij het bevestigen)
        const ts = endOfDay ? dayRange(date)[1] - MIN : quarter(localToTs(date, hhmm));
        if (mem.length > 1) {
          // ritten die buiten de nieuwe tijd vallen, vervallen
          const list = f === 'start' ? mem : [...mem].reverse();
          const drop = [];
          for (const x of list) {
            if (x === main || (f === 'start' ? ts < x.end : ts > x.start)) break;
            drop.push(x);
          }
          if (drop.length) segs = segs.filter((x) => !drop.includes(x));
          s = list.find((x) => !drop.includes(x));
        }
        const old = s[f];
        const pauseMove = s.kind === 'pauze' && f === 'start';
        // begin van een pauze = de pauze verplaatsen (ze houdt haar duur); het einde bepaalt hoe lang ze duurt
        if (pauseMove) {
          // de pauze knipte een blok in twee: eerst weer aan elkaar, zodat er geen gat achterblijft
          const a = segs.find((x) => x !== s && x.kind !== 'pauze' && x.end === s.start);
          const b = segs.find((x) => x !== s && x.kind !== 'pauze' && x.start === s.end);
          if (a && b && a.kind === b.kind && a.projectId === b.projectId) { a.end = b.end; segs = segs.filter((x) => x !== b); }
          s.end = ts + (s.end - s.start);
        }
        s[f] = ts;
        if (s.auto) delete s.auto[f];
        // aansluitend blok schuift mee (einde heenrit = begin werk). Een voorgestelde pauze schuift
        // helemaal op (blijft een halfuur), zodat ook de tweede periode later begint, zoals in Atree.
        if (pauseMove) {
          // het blok ervoor/erna blijft staan; valt de pauze erin, dan wordt het hieronder geknipt
        } else if (f === 'end') {
          let prevEnd = old; let newEnd = ts;
          for (let guard = 0; guard < segs.length; guard++) {
            const o = segs.find((x) => x !== s && x.start === prevEnd);
            if (!o) break;
            if (o.kind === 'pauze' && o.auto?.start && o.auto?.end) {
              const d = o.end - o.start;
              prevEnd = o.end; o.start = newEnd; o.end = newEnd + d; newEnd = o.end;
              continue;
            }
            if (newEnd < o.end) o.start = newEnd;
            break;
          }
        } else {
          for (const o of segs) if (o !== s && o.end === old && ts > o.start) o.end = ts;
        }
        // een pauze midden in een werkblok knipt het in twee
        fitPauses(segs);
        // Werf of Atelier volgt wat de gsm/badge in die tijd zag (tenzij je zelf koos)
        if (merged) autoKind(mem.filter((x) => segs.includes(x)));
      } else if (f === 'km') s.km = t.value === '' ? null : Number(t.value);
      else if (f === 'workType') {
        // soort zonder project (bv. offertes): het project valt weg
        const noProj = workTypeNoProject(master, t.value);
        for (const x of mem) {
          if (x === s || WORKLIKE.has(x.kind)) x.workType = t.value || null;
          if (noProj && x.kind !== 'pauze') x.projectId = null;
        }
      }
      else if (f === 'projectId' && t.value === '__los') {
        // "Onderhoud en losse werken": klant kiezen (standaard de klant van deze plek)
        const site = sitesById.get(s.siteId);
        const cur = master.projects.find((p) => p.id === s.projectId)?.customer_id ?? site?.customer_id ?? null;
        pickCustomerDialog(ctx, { customerId: cur }).then((cid) => {
          if (cid) {
            const pid = standingOf(ctx.master(), cid)?.id ?? standingId(cid);
            for (const x of mem) if (x === s || x.kind !== 'pauze') x.projectId = pid;
            if (s.kind === 'werk') {
              const sorted = [...segs].sort((a, b) => a.start - b.start);
              const k = sorted.indexOf(s);
              for (const n of [sorted[k - 1], sorted[k + 1]]) if (n && TRAVEL.has(n.kind) && !n.projectId) n.projectId = pid;
            }
            persistSegments();
          }
          refreshMaster();
          draw();
        });
        return;
      } else if (f === 'projectId' && t.value === '__new') {
        const site = sitesById.get(s.siteId);
        newProjectDialog(ctx, { customerId: site?.customer_id ?? null, siteId: site?.id ?? null, workType: s.workType }).then((p) => {
          refreshMaster();
          if (p) {
            s.projectId = p.id;
            if (p.work_type) for (const x of mem) if (x === s || WORKLIKE.has(x.kind)) x.workType = p.work_type;
            toast(`Project "${p.name}" aangemaakt`, 'ok');
            persistSegments();
          }
          draw();
        });
        return;
      } else if (f === 'projectId') {
        s.projectId = t.value || null;
        for (const x of mem) if (x.kind !== 'pauze') x.projectId = s.projectId;
        const wt = projType(s.projectId);
        if (wt) for (const x of mem) if (x === s || WORKLIKE.has(x.kind)) x.workType = wt;
        if (s.kind === 'werk' && s.projectId) {
          const sorted = [...segs].sort((a, b) => a.start - b.start);
          const k = sorted.indexOf(s);
          for (const n of [sorted[k - 1], sorted[k + 1]]) if (n && TRAVEL.has(n.kind) && !n.projectId) n.projectId = s.projectId;
        }
      } else if (f === 'kind') {
        s.kind = t.value;
        if (WORKLIKE.has(s.kind) && !s.workType) s.workType = projType(s.projectId) ?? dfltType;
      }
      else s[f] = t.value;
      persistSegments();
      if (f !== 'note' && f !== 'km') draw();
      return;
    }
    const m = t.closest('.mat');
    if (m && t.dataset.mf === 'projectId' && t.value === '__new') {
      const item = material[Number(m.dataset.m)];
      newProjectDialog(ctx, {}).then((p) => {
        refreshMaster();
        if (p) { item.projectId = p.id; persistMaterial(); }
        draw();
      });
      return;
    }
    if (m && t.dataset.mf && t.dataset.mf !== 'description') {
      const item = material[Number(m.dataset.m)];
      item[t.dataset.mf] = t.dataset.mf === 'qty' ? (t.value === '' ? null : Number(t.value)) : t.value || null;
      persistMaterial();
      syncMat(m);
      if (t.dataset.mf === 'projectId') draw();
    }
  };

  // Tijdveld aantikken: alles selecteren (meteen overtypen). Vandaag, einde nog in de toekomst:
  // het huidige uur invullen (je tikt op het einde als je stopt).
  // (addEventListener: "onfocusin" als eigenschap werkt niet in elke browser; de vorige luisteraar eerst weg)
  if (el._focusIn) el.removeEventListener('focusin', el._focusIn);
  el._focusIn = (e) => {
    const t = e.target;
    if (!t.classList?.contains('t') || t.disabled) return;
    const box = t.closest('.blk');
    const i = t.dataset.pi ?? box?.dataset.i;
    const mem = t.dataset.pi != null ? [i] : (box?.dataset.g || String(i ?? '')).split(',').filter(Boolean);
    const s = mem.length ? segs[Number(mem.at(-1))] : null;
    // vandaag, regel nog bezig: tik op Stop = pop-up met het voorgestelde stopuur
    if (t.dataset.f === 'end' && t.dataset.pi == null && date === today() && s && (t.classList.contains('open') || s.end > Date.now() || s.openEnd || s.running || s.endOpen)) {
      t.blur();
      askStop(Number(i), Number(mem[0]));
      return;
    }
    // iPhone zet de cursor na de tik opnieuw: daarom ook na de tik nog eens alles selecteren
    const selAll = () => { try { t.setSelectionRange(0, t.value.length); } catch { t.select(); } };
    setTimeout(selAll, 0);
    setTimeout(selAll, 80);
    t.addEventListener('mouseup', (ev) => ev.preventDefault(), { once: true });
  };
  el.addEventListener('focusin', el._focusIn);

  // Enter in een tijdveld = naar het volgende tijdveld
  el.onkeydown = (e) => {
    if (e.key === 'Enter' && e.target.closest('.mat') && !readonly) return matEnter(e);
    if (e.key !== 'Enter' || !e.target.classList.contains('t')) return;
    e.preventDefault();
    const all = [...el.querySelectorAll('input.t')];
    const next = all[all.indexOf(e.target) + 1];
    e.target.blur();
    setTimeout(() => {
      const again = [...el.querySelectorAll('input.t')];
      const n = again[all.indexOf(e.target) + 1] ?? next;
      n?.focus(); n?.select?.();
    }, 0);
  };

  /**
   * Enter bij gebruikt materiaal: artikel → aantal (geselecteerd, meteen het getal typen);
   * aantal of eenheid → nieuwe lege lijn in hetzelfde blok, met de cursor in het artikel.
   * Hetzelfde materiaal kan bij meerdere regels staan: daarom het blok onthouden.
   */
  function matEnter(e) {
    const t = e.target;
    const row = t.closest('.mat');
    if (!t.matches('input')) return;
    e.preventDefault();
    const hosts = () => [...el.querySelectorAll('.blk-mat, .mat-proj-group')];
    const hostIdx = hosts().indexOf(t.closest('.blk-mat, .mat-proj-group'));
    const inHost = (sel) => { const h = hosts()[hostIdx]; return h?.querySelector(sel) ?? el.querySelector(sel); };
    const i = Number(row.dataset.m);
    // aantal al vooraan getypt ("25 xvb"): meteen een nieuwe lijn
    if (t.classList.contains('mat-desc') && !t.dataset.qtyFirst) {
      // eerst de keuze in de lijst laten verwerken (die kan het scherm opnieuw tekenen)
      setTimeout(() => {
        const q = inHost(`.mat[data-m="${i}"] .mat-qty`);
        q?.focus();
        const selAll = () => { try { q.setSelectionRange(0, q.value.length); } catch { q?.select?.(); } };
        setTimeout(selAll, 0);
      }, 0);
      return;
    }
    // aantal of eenheid: bewaren en een nieuwe lijn
    t.dispatchEvent(new Event('change', { bubbles: true }));
    const item = material[i];
    material.push({ id: uid(), description: '', qty: 1, unit: '', projectId: item?.projectId ?? null, articleId: null });
    persistMaterial(); draw();
    inHost(`.mat[data-m="${material.length - 1}"] .mat-desc`)?.focus();
  }

  /** Materiaal wissen (na vegen); even terugzetten kan via de melding */
  function delMat(i) {
    const [gone] = material.splice(i, 1);
    if (!gone) return;
    persistMaterial(); draw();
    if (gone.description || gone.qty > 1) {
      toast(`${gone.description || 'Materiaal'} gewist`, '', { label: 'Ongedaan maken', fn: () => { material.splice(i, 0, gone); persistMaterial(); draw(); } });
    }
  }
  /**
   * Blok of regel wissen (vegen of de knop), met ongedaan maken. Het gebruikte materiaal blijft standaard
   * staan; was dit het laatste blok van dat project, dan eerst vragen of het materiaal mee weg mag
   * ("Nee" gemarkeerd; naast het venster tikken = niets wissen).
   */
  async function delRow(memStr) {
    const mem = String(memStr).split(',').map(Number);
    const gone = segs.filter((_, k) => mem.includes(k));
    const rest = segs.filter((_, k) => !mem.includes(k));
    const pids = [...new Set(gone.filter((x) => WORKLIKE.has(x.kind) && x.projectId).map((x) => x.projectId))]
      .filter((pid) => !rest.some((x) => WORKLIKE.has(x.kind) && x.projectId === pid));
    const mats = material.filter((m) => m.projectId && pids.includes(m.projectId) && String(m.description ?? '').trim());
    let dropMat = false;
    if (mats.length) {
      const names = pids.filter((pid) => mats.some((m) => m.projectId === pid)).map((pid) => projectLabel(master.projects.find((p) => p.id === pid), master) || 'dit project').join(', ');
      const a = await choiceDialog({
        title: 'Gebruikt materiaal ook wissen?',
        text: `Dit was het laatste blok van ${names} vandaag. Er staat nog gebruikt materiaal bij (${mats.length} ${mats.length === 1 ? 'regel' : 'regels'}). Mag dat materiaal ook gewist worden?`,
        buttons: [{ a: 'ja', label: 'Ja, ook wissen', cls: 'secondary' }, { a: 'nee', label: 'Nee, behouden', cls: 'primary' }],
        focus: 'nee',
      });
      if (!a) { draw(); return; } // naast het venster getikt: niets wissen
      dropMat = a === 'ja';
    }
    const before = segs.map((x) => ({ ...x }));
    const matBefore = material.map((m) => ({ ...m }));
    segs = rest;
    if (dropMat) { material = material.filter((m) => !mats.includes(m)); persistMaterial(); }
    persistSegments(); draw();
    toast(`${merged ? 'Regel' : 'Blok'} gewist${dropMat ? ' (met materiaal)' : ''}`, '', { label: 'Ongedaan maken', fn: () => { segs = before; if (dropMat) { material = matBefore; persistMaterial(); } persistSegments(); draw(); } });
  }
  if (readonly && !asAdmin) wireSwipe(el, (box) => { if (box.dataset.vanItem) removeVanItem(ctx, box.dataset.vanItem, username, () => draw()); });
  if (!readonly) wireSwipe(el, (box) => (box.dataset.vanItem ? removeVanItem(ctx, box.dataset.vanItem, username, () => draw()) : box.dataset.needKey ? deleteNeed(ctx, box, () => { draw(); loadChecks(); }) : box.dataset.usedId ? deleteUsed(ctx, box, () => draw()) : box.dataset.row != null ? delRow(box.dataset.row) : delMat(Number(box.dataset.m))));

  el.onclick = (e) => {
    const ph = e.target.closest('.mat-photos [data-photo]');
    if (ph) {
      const all = [...ph.closest('.mat-photos').querySelectorAll('[data-photo]')].filter((x) => x.dataset.url);
      if (ph.dataset.url) showPhoto(all.map((x) => x.dataset.url), all.indexOf(ph));
      return;
    }
    const btn = e.target.closest('[data-act]');
    const act = btn?.dataset.act;
    if (!act) return;
    if (act === 'add') addBlock(btn.dataset.kind);
    else if (act === 'addrow') addRow();
    else if (act === 'daynote') {
      // opmerking bij de dag in een venster (zoals een notitie)
      const wrap = document.createElement('div');
      wrap.className = 'modal-backdrop';
      wrap.innerHTML = `<form class="modal" role="dialog" aria-modal="true" aria-labelledby="dnTitle">
        <h2 id="dnTitle">📝 Opmerking bij deze dag</h2>
        <textarea name="note" rows="5" placeholder="Bv. sleutel opgehaald bij de buren, langer gebleven voor de keuring…">${esc(dayNote)}</textarea>
        <div class="row modal-actions"><button type="button" class="secondary" data-a="cancel">Annuleren</button><button class="primary">Bewaren</button></div></form>`;
      document.body.append(wrap);
      const f = wrap.querySelector('form');
      setTimeout(() => f.elements.note.focus(), 50);
      wrap.addEventListener('click', (ev) => { if (ev.target === wrap || ev.target.closest('[data-a=cancel]')) wrap.remove(); });
      f.onsubmit = (ev) => {
        ev.preventDefault();
        dayNote = f.elements.note.value.trim();
        if (!editingConfirmed) saveDay(ctx, username, date, { note: dayNote, ...(st.edited ? {} : { segments: clean(segs) }) });
        wrap.remove();
        draw();
      };
    }
    else if (act === 'rowkind') {
      // Werf of Atelier voor de hele regel (ritten blijven ritten)
      const box = btn.closest('.blk');
      const mem = (box.dataset.g || box.dataset.i).split(',').map((k) => segs[Number(k)]);
      for (const x of mem) if (WORKLIKE.has(x.kind)) { x.kind = btn.dataset.k; x.kindSet = true; }
      persistSegments(); draw();
    }
    else if (act === 'badge') {
      confirmDialog({ title: 'Badgen met je gsm', text: `Dit telt als een badge in het atelier om ${localTime(Date.now())}, net zoals aan de deur. De eerste badge van de dag is je begin, de laatste je einde.`, ok: '🏷 Badge nu', cancel: 'Annuleren' })
        .then((ok) => ok && ctx.badge().then(() => toast('Badge geregistreerd', 'ok')).catch((err) => toast(err.message, 'err')));
    }
    else if (act === 'edit') again({ editing: true });
    else if (act === 'cancel-edit') again();
    else if (act === 'pause-' || act === 'pause+') {
      const cur = ctx.me?.()?.pauseMin ?? 30;
      const next = Math.max(0, Math.min(120, cur + (act === 'pause+' ? 5 : -5)));
      ctx.setPauseMin?.(next);
      const v = el.querySelector('#pauseVal');
      if (v) v.textContent = fmtHours(next);
    } else if (act === 'notworked') {
      confirmDialog({ title: 'Niet gewerkt?', text: `Deze dag (${fmtDate(date)}) wordt leeggemaakt en telt als niet gewerkt. Je krijgt voor deze dag geen vragen meer. Je kan dit later nog ongedaan maken.`, ok: 'Ja, niet gewerkt', cancel: 'Terug' })
        .then((ok) => {
          if (!ok) return;
          saveDay(ctx, username, date, { status: 'nietgewerkt', segments: [], segmentsEdited: true });
          ctx.notWorked?.(date, true);
          toast('Aangeduid als niet gewerkt', 'ok');
          again();
          if (!asAdmin) ctx.afterConfirm?.(date);
        });
    } else if (act === 'del-pause') {
      // pauze weg: het werk ervoor loopt door tot het werk erna
      const p = segs[Number(btn.dataset.pi)];
      const before = segs.find((x) => x !== p && Math.abs(x.end - p.start) <= MIN);
      if (before) before.end = p.end;
      segs = segs.filter((x) => x !== p);
      persistSegments(); draw();
    } else if (act === 'del-seg') {
      const b = e.target.closest('.blk');
      delRow(b.dataset.g || b.dataset.i);
    } else if (act === 'reset') {
      // niets wissen: eigen blokken blijven, het voorstel vult aan (en neemt de juiste uren van badges/gsm over)
      segs = mergeProposal(clean(segs), st.auto ?? []);
      persistSegments(); draw();
      toast('Aangevuld met het automatische voorstel. Je eigen blokken bleven staan.', 'ok');
    } else if (act === 'add-mat') {
      material.push({ id: uid(), description: '', qty: 1, unit: '', projectId: btn.dataset.p || null, articleId: null });
      persistMaterial(); draw();
      el.querySelector(`.mat[data-m="${material.length - 1}"] .mat-desc`)?.focus();
    } else if (act === 'mat-link') {
      // de voorstellen openen voor wat er al getypt staat; kiezen = gekoppeld aan de prijslijst
      const inp = btn.closest('.mat')?.querySelector('[data-mf=description]');
      if (inp) { inp.focus(); inp.dispatchEvent(new Event('input', { bubbles: true })); }
    } else if (act === 'own-mat') {
      const item = material[Number(e.target.closest('.mat').dataset.m)];
      if (item) { item.own = !item.own; persistMaterial(); draw(); }
    } else if (act === 'del-mat') {
      delMat(Number(e.target.closest('.mat').dataset.m));
    } else if (act === 'confirm') {
      // vandaag nog een regel bezig: eerst het stopuur kiezen (pop-up met voorstel), daarna opnieuw bevestigen
      if (date === today() && segs.some((x) => x.openEnd || x.running || x.endOpen)) {
        (async () => {
          for (let n = 0; n < 6; n++) {
            const g = (merged ? employeeBlocks(segs, rules).groups : segs.map((_, k) => ({ main: k, members: [k] })))
              .find((x) => x.members.some((k) => segs[k].openEnd || segs[k].running || segs[k].endOpen));
            if (!g) break;
            const ok = await askStop(g.main, g.members[0], 'Je bevestigt de dag. Wanneer ben je gestopt? Het voorstel van de app staat ingevuld.');
            if (!ok) { toast('Nog niet bevestigd: kies eerst je stopuur.', 'err'); return; }
          }
          el.querySelector('[data-act=confirm]')?.click();
        })();
        return;
      }
      // werknemer: eerst de pauze(s) bevestigen in een pop-up (standaard 12:00); Annuleren = niet bevestigd
      if (!asAdmin && !pausesOk) {
        const cur = segs.filter((x) => x.kind === 'pauze').sort((a, b) => a.start - b.start)
          .map((p) => ({ start: localTime(p.start), min: Math.max(5, Math.round((p.end - p.start) / MIN)) }));
        const work = segs.filter((x) => x.kind !== 'pauze' && !TRAVEL.has(x.kind));
        const noon = localToTs(date, '12:00');
        // geen pauze in het voorstel: om 12:00 als je voor en na de middag werkte
        const def = cur.length ? cur : pauseMin > 0 && work.some((x) => x.start < noon) && work.some((x) => x.end > noon + pauseMin * MIN) ? [{ start: '12:00', min: pauseMin }] : [];
        pauseDialog({ pauses: def }).then((list) => {
          if (!list) { toast('Nog niet bevestigd.'); return; }
          applyPauses(list);
          pausesOk = true;
          el.querySelector('[data-act=confirm]')?.click();
        });
        return;
      }
      // bij bevestigen altijd per kwartier afronden (ook manueel aangepaste tijden)
      segs = roundSegments(clean(segs).map(({ openBadge, ...s }) => s), rules);
      const err = validate(segs, date, master) || (material.some((m) => m.description && !m.projectId) ? 'Kies bij elk materiaal een project.' : null);
      const slot = el.querySelector('.err-slot');
      if (err) { slot.innerHTML = `<div class="error">${esc(err)}</div>`; return; }
      if (!segs.length && !emptyOk) {
        confirmDialog({ title: 'Geen blokken', text: 'Er staan geen blokken op deze dag. Toch bevestigen?', ok: 'Toch bevestigen' })
          .then((ok) => { if (ok) { emptyOk = true; el.querySelector('[data-act=confirm]')?.click(); } });
        return;
      }
      material = material.filter((m) => m.description);
      const finalSegs = [...segs].sort((a, b) => a.start - b.start).map(({ candidates, openEnd, running, endOpen, ...s }) => s);
      // automatisch voorstel bewaren (enkel bij de eerste keer bevestigen) om manuele aanpassingen te tonen aan de beheerder
      const proposalSaved = st.savedProposal ?? compactSegments(roundSegments((st.auto ?? []).map(({ openBadge, ...s }) => s), rules));
      const changes = diffSegments(proposalSaved, compactSegments(finalSegs)).length;
      const me = ctx.me?.() ?? {};
      saveDay(ctx, username, date, {
        segments: finalSegs,
        material, segmentsEdited: true, status: 'bevestigd', confirmedAt: Date.now(),
        note: dayNote,
        proposal: proposalSaved, ...(st.savedProposal ? {} : { autoAvailable: !!raw }),
        log: [...st.log, { ts: Date.now(), by: me.username ?? (asAdmin ? 'beheerder' : username), action: editingConfirmed ? 'aangepast na bevestiging' : 'bevestigd', changes }].slice(-30),
      });
      toast(`Dag bevestigd: ${fmtDate(date)}`, 'ok');
      // urenlijst naar de OneDrive van het bedrijf (via de server; lukt het niet, dan later opnieuw)
      ctx.dayConfirmed?.({ username, date, segments: finalSegs, material, note: dayNote, asOther: asAdmin && username !== ctx.me?.()?.username });
      renderDay(el, { ctx, username, date, raw, asAdmin, rawError });
      if (!asAdmin) ctx.afterConfirm?.(date);
    } else if (act === 'reopen') {
      confirmDialog({ title: 'Dag heropenen?', text: 'De werknemer kan deze dag dan opnieuw aanpassen.', ok: 'Heropenen' }).then((ok) => {
        if (!ok) return;
        saveDay(ctx, username, date, { status: 'concept' });
        renderDay(el, { ctx, username, date, raw, asAdmin, rawError });
      });
    }
  };

  onNeedSubmit(el, ctx, date, () => { draw(); loadChecks(); });
  draw();
  loadChecks();
  linkLater();
  // terug verbinding: opnieuw proberen te koppelen (zolang deze dag op het scherm staat)
  if (!readonly && !el._onlineLink) {
    el._onlineLink = true;
    addEventListener('online', () => el._linkLater?.());
  }
  el._linkLater = linkLater;
  // een eigen regel is nog bezig, maar de gsm zag ondertussen een rit (terug): stopuur voorstellen (één keer per rit)
  if (!asAdmin && !readonly && date === today() && st.edited) {
    const open = segs.filter((x) => x.openEnd || x.running).sort((a, b) => a.start - b.start)[0];
    const trip = open && [...(st.auto ?? [])].sort((a, b) => a.start - b.start).find((x) => TRAVEL.has(x.kind) && x.start >= open.start + MIN && x.end < Date.now());
    const key = trip && `enautec.stopAsked.${date}.${trip.start}`;
    let asked = true;
    try { asked = !key || !!sessionStorage.getItem(key); if (key) sessionStorage.setItem(key, '1'); } catch { asked = !key; }
    if (!asked) {
      const g = (merged ? employeeBlocks(segs, rules).groups : segs.map((_, k) => ({ main: k, members: [k] }))).find((x) => x.members.includes(segs.indexOf(open)));
      if (g) setTimeout(() => askStop(g.main, g.members[0], `De app zag een verplaatsing om ${localTime(trip.start)}. Ben je gestopt met deze regel? Het voorstel staat ingevuld.`), 400);
    }
  }
}
