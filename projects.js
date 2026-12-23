// Soorten werk en "nieuw project" (overal bruikbaar: tijdsblok, atelier, verplaatsing, pushmelding).
import { PATHS, EMPTY_MASTER } from './store.js';
import { esc, uid, alive, byName, info } from './ui.js';
import { projectNumber } from './time.js';
import { firmForNew, firmSelect, firmOfProject, ownFirm, defaultFirm } from './firms.js';
import { standingId, standingCustomer, isStanding, findStanding } from './engine.js';

export { standingId, standingCustomer, isStanding };

/** Standaard soorten werk (de beheerder kan ze aanpassen bij Beheer → Soorten werk) */
export const DEFAULT_WORK_TYPES = [
  { id: 'elektrisch', name: 'Elektrische werken' },
  { id: 'tekenen', name: 'Elektrisch tekenen' },
  { id: 'software', name: 'Software' },
];

/** Actieve soorten werk uit de stamgegevens (of de standaardlijst zolang er niets is ingesteld) */
/** Vaste soort voor korte bezoeken aan het atelier (minder dan een uur) */
export const LOAD_WORK_TYPE = { id: 'laden', name: 'Laden/lossen' };
export const SHORT_ATELIER_MIN = 60;

/** Alle soorten (ook verwijderde); "Laden/lossen" wordt aangevuld zolang de beheerder ze niet zelf heeft */
export const allWorkTypes = (master) => {
  const list = Array.isArray(master.workTypes) && master.workTypes.length ? master.workTypes : DEFAULT_WORK_TYPES;
  return list.some((w) => w.id === LOAD_WORK_TYPE.id) ? list : [...list, LOAD_WORK_TYPE];
};
export const workTypesOf = (master) => alive(allWorkTypes(master)).filter((w) => w.active !== false);
export const workTypeName = (master, id) => allWorkTypes(master).find((w) => w.id === id)?.name ?? '';
/** Afgerond project = niet meer actief (knop Project afronden, of Actief uit bij Instellingen → Projecten) */
export const isDone = (p) => p?.active === false;
/** Soort werk zonder project (bv. offertes, boekhouding, onderhoud atelier, depannage) */
export const workTypeNoProject = (master, id) => {
  const w = allWorkTypes(master).find((x) => x.id === id);
  return !!w && w.no_project !== false && w.no_project != null && w.no_project !== 0;
};
/** Moet dit blok een project hebben? (werk bij de klant, tenzij het soort werk zonder project is) */
export const needsProject = (s, master) => s.kind === 'werk' && !s.projectId && !(master && workTypeNoProject(master, s.workType));

/** Standaard type werk: "Elektrische werken" (of het eerste actieve type) */
export const defaultWorkType = (master) => {
  const list = workTypesOf(master);
  return (list.find((w) => w.id === 'elektrisch') ?? list.find((w) => /elektrische werken/i.test(w.name)) ?? list[0])?.id ?? null;
};

/** Keuzelijst met soorten werk (standaard: Elektrische werken) */
export const workTypeOptions = (master, sel) => {
  const pick = sel || defaultWorkType(master);
  return workTypesOf(master).map((w) => `<option value="${esc(w.id)}" ${w.id === pick ? 'selected' : ''}>${esc(w.name)}</option>`).join('');
};

/** Naam vergelijkbaar maken: kleine letters, zonder rechtsvorm (bv, bvba, nv, …) en leestekens */
export const normName = (s) => String(s ?? '').toLowerCase()
  .normalize('NFD').replace(/[̀-ͯ]/g, '')
  .replace(/\b(bvba|bv|nv|cv|vof|comm\.?\s?v|commv|gcv|srl|sprl|sa|vzw|bvba)\b\.?/g, ' ')
  .replace(/[^a-z0-9]+/g, ' ').trim();

/** Gelijkenis tussen twee namen (0–1): zelfde naam, de ene zit in de andere, of overlap van lettergroepjes */
export function similarity(a, b) {
  const x = normName(a); const y = normName(b);
  if (!x || !y) return 0;
  if (x === y) return 1;
  if (x.includes(y) || y.includes(x)) return 0.85;
  const grams = (s) => { const g = new Map(); const t = ` ${s} `; for (let i = 0; i < t.length - 1; i++) { const k = t.slice(i, i + 2); g.set(k, (g.get(k) ?? 0) + 1); } return g; };
  const gx = grams(x); const gy = grams(y);
  let common = 0; let total = 0;
  for (const [k, n] of gx) { common += Math.min(n, gy.get(k) ?? 0); total += n; }
  for (const n of gy.values()) total += n;
  return (2 * common) / total;
}

/** Bestaande (bevestigde) records die op `name` lijken, beste eerst */
export const similarTo = (list, name, min = 0.45) => list
  .map((r) => ({ r, score: similarity(r.name, name) })).filter((x) => x.score >= min)
  .sort((a, b) => b.score - a.score).map((x) => x.r);

/** Wie maakt iets aan (voor "te bevestigen" bij de beheerder) */
const creator = (ctx) => ctx.me?.()?.username ?? null;
/**
 * Moet wat deze persoon aanmaakt nog bevestigd worden? Niet bij een beheerder met het vinkje
 * "Nieuwe projecten zonder bevestiging" (Beheer → Personeel).
 */
export const needsConfirm = (ctx) => {
  const u = creator(ctx);
  const e = alive(ctx.master().employees ?? []).find((x) => x.username === u);
  const yes = (v) => v === true || v === 1 || v === 'true';
  return !(e && yes(e.is_admin) && yes(e.no_confirm_projects));
};

/** Nieuwe klant (enkel de naam; de beheerder vult later aan) */
export function createCustomer(ctx, name) {
  // firma: de eigen firma van wie de klant aanmaakt (enkel bewaard als ze niet de standaardfirma is)
  const m = ctx.master();
  const own = ownFirm(m, creator(ctx));
  const firm = own && own.id !== defaultFirm(m)?.id ? own.id : null;
  const c = { id: uid(), name: String(name).trim(), ...(needsConfirm(ctx) ? { pending: true } : {}), ...(firm ? { firm_id: firm } : {}), created_by: creator(ctx), created_at: Date.now(), updated: Date.now() };
  ctx.store.change(PATHS.master, EMPTY_MASTER(), (mm) => { (mm.customers ??= []).push(c); });
  return c;
}

/**
 * Project bewaren in de stamgegevens; geeft het nieuwe project terug.
 * Aangemaakt vanuit de werknemersweergave → "te bevestigen" door de beheerder (samenvoegen of bevestigen).
 */
export function createProject(ctx, { name, customerId = null, siteId = null, code = '', workType = null, stage = null, billing = null, firmId = undefined }) {
  // firma: gekozen in het venster, anders die van de klant of van wie het aanmaakt.
  // Enkel bewaard als ze afwijkt van wat het project vanzelf zou krijgen (klant of standaardfirma).
  const m = ctx.master();
  const chosen = firmId !== undefined ? firmId : firmForNew(m, { customerId, username: creator(ctx) })?.id ?? null;
  const firm = chosen && chosen !== firmOfProject(m, { customer_id: customerId || null })?.id ? chosen : null;
  const p = {
    id: uid(), number: projectNumber({ created_at: Date.now() }), name: name.trim(), code: code.trim(), customer_id: customerId || null, site_id: siteId || null, work_type: workType || null,
    active: true, ...(needsConfirm(ctx) ? { pending: true } : {}), created_by: creator(ctx), created_at: Date.now(), updated: Date.now(),
    // stage 'offerte' = nog een offerte (tabblad Projecten → Offerte); billing = 'regie' of 'offerte'
    ...(stage ? { stage } : {}), ...(billing ? { billing } : {}), ...(firm ? { firm_id: firm } : {}),
  };
  ctx.store.change(PATHS.master, EMPTY_MASTER(), (mm) => { (mm.projects ??= []).push(p); });
  return p;
}

// ---------- Vast project per klant: "Onderhoud en losse werken" ----------
export const STANDING_NAME = 'Onderhoud en losse werken';
/** Het lopende vaste project van een klant in de stamgegevens, of null */
export const standingOf = (master, customerId) => findStanding(alive(master.projects ?? []), customerId);
/** Nog niet bewaard: hoe het vaste project eruit zal zien (voor namen en keuzelijsten) */
export const virtualStanding = (customerId) => ({
  id: standingId(customerId), name: STANDING_NAME, code: '', customer_id: customerId, site_id: null, work_type: null,
  billing: 'regie', standing: true, active: true, virtual: true,
});
/** Project zoeken op id; een vaste id (los-<klant>) die nog niet bestaat geeft het toekomstige vaste project */
export function findProject(master, id) {
  if (id == null) return undefined;
  const p = (master.projects ?? []).find((x) => x.id === id);
  if (p && !p.deleted) return p;
  const cid = standingCustomer(id);
  return cid && (master.customers ?? []).some((c) => c.id === cid) ? virtualStanding(cid) : p;
}
/** Vaste id → het bestaande vaste project van die klant (als dat een andere id heeft) */
export function resolveStanding(master, id) {
  const cid = standingCustomer(id);
  if (!cid || (master.projects ?? []).some((x) => x.id === id && !x.deleted && x.active !== false)) return id;
  return standingOf(master, cid)?.id ?? id;
}
/** Stamgegevens aangevuld met de (nog niet bewaarde) vaste projecten uit `ids`, zodat namen en lijsten kloppen */
export function withStanding(master, ids = []) {
  const have = new Set((master.projects ?? []).filter((p) => !p.deleted).map((p) => p.id));
  const extra = [];
  for (const id of new Set(ids)) {
    if (!id || have.has(id)) continue;
    const p = findProject(master, id);
    if (p?.virtual) { extra.push(p); have.add(id); }
  }
  return extra.length ? { ...master, projects: [...(master.projects ?? []), ...extra] } : master;
}

/**
 * Het vaste project van een klant bewaren (als het nog niet bestaat) en teruggeven.
 * Altijd met de vaste id los-<klant>: maken twee toestellen het tegelijk aan (ook offline), dan blijft het één project.
 * Een verwijderd of afgerond exemplaar met die id wordt terug actief.
 */
export function ensureStanding(ctx, customerId) {
  if (!customerId) return null;
  const have = standingOf(ctx.master(), customerId);
  if (have) return have;
  const id = standingId(customerId);
  let out = null;
  ctx.store.change(PATHS.master, EMPTY_MASTER(), (mm) => {
    mm.projects ??= [];
    const old = mm.projects.find((p) => p.id === id);
    if (old) {
      Object.assign(old, { deleted: false, active: true, standing: true, updated: Date.now() });
      out = old;
      return;
    }
    out = {
      id, number: projectNumber({ created_at: Date.now() }), name: STANDING_NAME, code: '', customer_id: customerId, site_id: null, work_type: null,
      billing: 'regie', standing: true, active: true, created_by: creator(ctx), created_at: Date.now(), updated: Date.now(),
    };
    mm.projects.push(out);
  });
  return out;
}

/**
 * Vaste ids (los-<klant>) in een lijst blokken of materiaal: het vaste project bewaren en de id
 * vervangen door die van het bestaande vaste project. Geeft een nieuwe lijst (of dezelfde als er niets was).
 */
export function materializeStanding(ctx, list) {
  if (!Array.isArray(list) || !list.some((x) => standingCustomer(x?.projectId))) return list;
  const map = new Map();
  for (const x of list) {
    const cid = standingCustomer(x?.projectId);
    if (!cid || map.has(x.projectId)) continue;
    const real = (ctx.master().projects ?? []).find((p) => p.id === x.projectId && !p.deleted && p.active !== false);
    map.set(x.projectId, real?.id ?? ensureStanding(ctx, cid)?.id ?? x.projectId);
  }
  return list.map((x) => (map.has(x?.projectId) && map.get(x.projectId) !== x.projectId ? { ...x, projectId: map.get(x.projectId) } : x));
}

/**
 * Venster "Klant kiezen" (voor "Onderhoud en losse werken" bij een klant).
 * Geeft de id van de gekozen klant, of null bij annuleren.
 */
export function pickCustomerDialog(ctx, { title = 'Onderhoud en losse werken', text = 'Bij welke klant?', customerId = null } = {}) {
  const customers = alive(ctx.master().customers).sort(byName);
  return new Promise((resolve) => {
    const wrap = document.createElement('div');
    wrap.className = 'modal-backdrop';
    wrap.innerHTML = `<form class="modal" role="dialog" aria-modal="true" aria-labelledby="pcTitle">
      <h2 id="pcTitle">🔧 ${esc(title)}${info('Elke klant heeft één vast project voor onderhoud en kleine klusjes zonder eigen project. De uren en het materiaal ervan factureer je per periode (Facturatie → Te factureren).')}</h2>
      <label class="q-field"><span>${esc(text)}</span><select name="customer" required><option value="">— kies een klant —</option>
        ${customers.map((c) => `<option value="${esc(c.id)}" ${c.id === customerId ? 'selected' : ''}>${esc(c.name)}</option>`).join('')}</select></label>
      <div class="err-slot"></div>
      <div class="row modal-actions"><button type="button" class="secondary" data-a="cancel">Annuleren</button><button class="primary">Kiezen</button></div></form>`;
    const done = (v) => { wrap.remove(); document.removeEventListener('keydown', onKey); resolve(v); };
    const onKey = (e) => { if (e.key === 'Escape') done(null); };
    const form = wrap.querySelector('form');
    form.onsubmit = (e) => {
      e.preventDefault();
      const v = form.elements.customer.value;
      if (!v) { wrap.querySelector('.err-slot').innerHTML = '<div class="error">Kies een klant.</div>'; return; }
      done(v);
    };
    wrap.addEventListener('click', (e) => { if (e.target === wrap || e.target.closest('[data-a=cancel]')) done(null); });
    document.addEventListener('keydown', onKey);
    document.body.append(wrap);
    // de keuzelijst wordt een zoekveld (combo.js): daar meteen kunnen typen
    requestAnimationFrame(() => (wrap.querySelector('.combo-input') ?? form.elements.customer).focus());
  });
}

/**
 * Venster "Nieuw project": naam, klant (voorgekozen) en type werk.
 * Geeft het nieuwe project terug, of null bij annuleren.
 */
export function newProjectDialog(ctx, { customerId = null, siteId = null, workType = null, offer = false } = {}) {
  const m = ctx.master();
  const customers = alive(m.customers).sort(byName);
  return new Promise((resolve) => {
    const wrap = document.createElement('div');
    wrap.className = 'modal-backdrop';
    wrap.innerHTML = `<form class="modal" role="dialog" aria-modal="true" aria-labelledby="npTitle">
      <h2 id="npTitle">${offer ? 'Nieuwe offerte aanvraag' : 'Nieuw project'}${offer ? '' : info('Bestaat het project al? Kies het dan liever uit de lijst.')}</h2>
      <div class="form-grid">
        <label><span>${offer ? 'Titel' : 'Naam van het project'}</span><input name="name" required placeholder="bv. Renovatie keuken" autocomplete="off"></label>
        <label><span>Klant</span><span class="sel-plus"><select name="customer"><option value="">— geen klant (bv. intern) —</option>
          ${customers.map((c) => `<option value="${esc(c.id)}" ${c.id === customerId ? 'selected' : ''}>${esc(c.name)}</option>`).join('')}</select>
          <button type="button" class="round-plus" data-a="newcust" aria-label="Nieuwe klant toevoegen" title="Nieuwe klant">+</button></span></label>
        <label class="np-newcust" hidden><span>Naam van de nieuwe klant</span><input name="newCustomer" autocomplete="off" placeholder="bv. Janssens Peter"></label>
        ${firmSelect(m, firmForNew(m, { customerId, username: creator(ctx) })?.id)}
        ${offer ? '' : `<div class="seg-ctl np-billing" role="group" aria-label="Regie of op offerte"><button type="button" class="on" data-billing="regie">In regie</button><button type="button" data-billing="offerte">Op offerte</button></div>
        <label><span>Type werk</span><select name="workType">${workTypeOptions(m, workType)}</select></label>
        <label><span>Projectcode (mag leeg)</span><input name="code" autocomplete="off"></label>`}
      </div>
      <div class="row modal-actions"><button type="button" class="secondary" data-a="cancel">Annuleren</button><button class="primary">${offer ? 'Aanmaken' : 'Project aanmaken'}</button></div>
    </form>`;
    const form = wrap.querySelector('form');
    const done = (v) => { wrap.remove(); resolve(v); };
    let billing = 'regie';
    wrap.addEventListener('click', (e) => {
      if (e.target === wrap || e.target.closest('[data-a=cancel]')) return done(null);
      const b = e.target.closest('[data-billing]');
      if (b) { billing = b.dataset.billing; form.querySelectorAll('[data-billing]').forEach((x) => x.classList.toggle('on', x === b)); }
    });
    // nieuwe klant: naam invullen
    // nieuwe klant: het bolletje + naast de klant toont het veld voor de naam
    const showNew = (nw) => {
      form.querySelector('.np-newcust').hidden = !nw;
      form.elements.newCustomer.required = nw;
      if (nw) { form.elements.customer.value = ''; form.elements.newCustomer.focus(); }
    };
    form.querySelector('[data-a=newcust]').addEventListener('click', (e) => { e.preventDefault(); showNew(form.querySelector('.np-newcust').hidden); });
    form.elements.customer.addEventListener('change', () => {
      if (form.elements.customer.value) showNew(false);
      if (form.elements.firm && !form.elements.firm.dataset.touched) {
        const f = firmForNew(ctx.master(), { customerId: form.elements.customer.value || null, username: creator(ctx) });
        if (f) form.elements.firm.value = f.id;
      }
    });
    form.elements.firm?.addEventListener('change', () => { form.elements.firm.dataset.touched = '1'; });
    form.onsubmit = (e) => {
      e.preventDefault();
      const name = form.elements.name.value.trim();
      if (!name) return;
      let cid = form.elements.customer.value || null;
      if (!form.querySelector('.np-newcust').hidden) {
        const cn = form.elements.newCustomer.value.trim();
        if (!cn) return;
        cid = createCustomer(ctx, cn).id;
      }
      done(createProject(ctx, {
        name, customerId: cid, siteId: cid && cid === customerId ? siteId : null,
        code: form.elements.code?.value ?? '', workType: form.elements.workType?.value || null,
        ...(form.elements.firm ? { firmId: form.elements.firm.value || null } : {}),
        ...(offer ? { stage: 'offerte' } : { billing }),
      }));
    };
    document.body.append(wrap);
    form.elements.name.focus();
  });
}

/**
 * Project aanpassen: naam, klant (of een nieuwe klant) en regie / op offerte.
 * Geeft true terug als er bewaard werd.
 */
export function editProjectDialog(ctx, projectId) {
  const m = ctx.master();
  const p = m.projects.find((x) => x.id === projectId);
  if (!p) return Promise.resolve(false);
  const customers = alive(m.customers).sort(byName);
  const offer = p.stage === 'offerte';
  return new Promise((resolve) => {
    const wrap = document.createElement('div');
    wrap.className = 'modal-backdrop';
    wrap.innerHTML = `<form class="modal" role="dialog" aria-modal="true" aria-labelledby="epTitle">
      <h2 id="epTitle">✎ ${offer ? 'Offerte' : 'Project'} aanpassen</h2>
      <div class="form-grid">
        <label><span>${offer ? 'Titel' : 'Naam van het project'}</span><input name="name" required value="${esc(p.name ?? '')}" autocomplete="off"></label>
        <label><span>Klant</span><span class="sel-plus"><select name="customer"><option value="">— geen klant (bv. intern) —</option>
          ${customers.map((c) => `<option value="${esc(c.id)}" ${c.id === p.customer_id ? 'selected' : ''}>${esc(c.name)}</option>`).join('')}</select>
          <button type="button" class="round-plus" data-a="newcust" aria-label="Nieuwe klant toevoegen" title="Nieuwe klant">+</button></span></label>
        <label class="np-newcust" hidden><span>Naam van de nieuwe klant</span><input name="newCustomer" autocomplete="off" placeholder="bv. Janssens Peter"></label>
        ${firmSelect(m, firmOfProject(m, p)?.id)}
        ${offer ? '' : `<div class="seg-ctl np-billing" role="group" aria-label="Regie of op offerte"><button type="button" class="${p.billing !== 'offerte' ? 'on' : ''}" data-billing="regie">In regie</button><button type="button" class="${p.billing === 'offerte' ? 'on' : ''}" data-billing="offerte">Op offerte</button></div>
        <label><span>Projectcode (mag leeg)</span><input name="code" value="${esc(p.code ?? '')}" autocomplete="off"></label>`}
      </div>
      ${offer || !projectNumber(p) ? '' : `<p class="muted small">Projectnummer: <b>${esc(projectNumber(p))}</b> (map op OneDrive)</p>`}
      <div class="row modal-actions"><button type="button" class="secondary" data-a="cancel">Annuleren</button><button class="primary">Bewaren</button></div>
    </form>`;
    const form = wrap.querySelector('form');
    const done = (v) => { wrap.remove(); resolve(v); };
    let billing = p.billing === 'offerte' ? 'offerte' : 'regie';
    wrap.addEventListener('click', (e) => {
      if (e.target === wrap || e.target.closest('[data-a=cancel]')) return done(false);
      const b = e.target.closest('[data-billing]');
      if (b) { billing = b.dataset.billing; form.querySelectorAll('[data-billing]').forEach((x) => x.classList.toggle('on', x === b)); }
    });
    // nieuwe klant: het bolletje + naast de klant toont het veld voor de naam
    const showNew = (nw) => {
      form.querySelector('.np-newcust').hidden = !nw;
      form.elements.newCustomer.required = nw;
      if (nw) { form.elements.customer.value = ''; form.elements.newCustomer.focus(); }
    };
    form.querySelector('[data-a=newcust]').addEventListener('click', (e) => { e.preventDefault(); showNew(form.querySelector('.np-newcust').hidden); });
    form.elements.customer.addEventListener('change', () => {
      if (form.elements.customer.value) showNew(false);
      if (form.elements.firm && !form.elements.firm.dataset.touched) {
        const f = firmForNew(ctx.master(), { customerId: form.elements.customer.value || null, username: creator(ctx) });
        if (f) form.elements.firm.value = f.id;
      }
    });
    form.elements.firm?.addEventListener('change', () => { form.elements.firm.dataset.touched = '1'; });
    form.onsubmit = (e) => {
      e.preventDefault();
      const name = form.elements.name.value.trim();
      if (!name) return;
      let cid = form.elements.customer.value || null;
      if (!form.querySelector('.np-newcust').hidden) {
        const cn = form.elements.newCustomer.value.trim();
        if (!cn) return;
        cid = createCustomer(ctx, cn).id;
      }
      ctx.store.change(PATHS.master, EMPTY_MASTER(), (mm) => {
        const x = mm.projects.find((q) => q.id === projectId);
        if (!x) return;
        Object.assign(x, { name, customer_id: cid, updated: Date.now(), ...(offer ? {} : { billing, code: form.elements.code.value.trim() }) });
        // firma enkel bewaren als ze afwijkt van wat de app zelf zou kiezen, anders volgt ze de klant
        if (form.elements.firm) {
          const auto = firmOfProject(mm, { customer_id: cid })?.id;
          if (form.elements.firm.value && form.elements.firm.value !== auto) x.firm_id = form.elements.firm.value;
          else delete x.firm_id;
        }
      });
      done(true);
    };
    document.body.append(wrap);
    form.elements.name.focus();
  });
}
