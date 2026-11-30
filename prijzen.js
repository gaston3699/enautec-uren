// Tarieven, prijslijsten (Cebeo, ATS, eigen artikels) en marges. Enkel voor het beheer (Facturatie).
// Alles staat op de OneDrive van het bedrijf, in de map "prijzen" (Instellingen → OneDrive-mappen),
// via de server met beheerrecht. Prijzen komen nooit in de stamgegevens of op de toestellen van werknemers.
import { esc, info, toast, dropFile } from './ui.js';
import { readTable } from './xlsx.js';
import { workTypesOf, workTypeNoProject } from './projects.js';
import { ConflictError } from './drive.js';

export const SUPPLIERS = [{ id: 'cebeo', name: 'Cebeo' }, { id: 'ats', name: 'ATS' }];
export const OWN = { id: 'eigen', name: 'Eigen artikels' };
export const EMPTY_CFG = () => ({ rates: {}, atelier: null, travel: null, km: null, margin: 20, margins: {}, suppliers: {}, updated: 0 });

// ---------- Rekenen (ook getest) ----------
export const round2 = (n) => Math.round(n * 100) / 100;
/** Verkoopprijs = netto + marge (%) */
export const salePrice = (net, margin) => round2(Number(net) * (1 + (Number(margin) || 0) / 100));
export const priceKey = (supplier, code) => `${supplier}|${code}`;
/** Marge van een artikel: eigen marge, anders de standaardmarge */
export const marginOf = (cfg, supplier, code) => cfg.margins?.[priceKey(supplier, code)] ?? cfg.margin ?? 0;

/** "1.234,56", "1234.56", "€ 12,3", "1,234.56" → getal (of null). Excel bewaart getallen met een punt. */
export function parseAmount(v) {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  let s = String(v ?? '').replace(/[€\s ]/g, '').replace(/^EUR|EUR$/i, '');
  if (!s) return null;
  const lc = s.lastIndexOf(',');
  const ld = s.lastIndexOf('.');
  if (lc >= 0 && ld >= 0) s = lc > ld ? s.replace(/\./g, '').replace(',', '.') : s.replace(/,/g, '');
  else if (lc >= 0) s = s.replace(/\./g, '').replace(',', '.');
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

/** Zelf ingetypt bedrag (Belgische schrijfwijze): "1.000" = duizend, "12,5" = twaalf en een half */
export function parseInput(v) {
  const s = String(v ?? '').replace(/[€\s ]/g, '');
  if (/^[1-9]\d{0,2}(\.\d{3})+(,\d+)?$/.test(s)) return Number(s.replace(/\./g, '').replace(',', '.'));
  return parseAmount(s);
}

/** Rij met de kolomnamen: de eerste rij (van de eerste 15) met minstens twee tekstvakken */
export function headerRow(rows) {
  for (let i = 0; i < Math.min(rows.length, 15); i++) {
    const r = rows[i] ?? [];
    if (r.filter((c) => String(c ?? '').trim() && parseAmount(c) === null).length >= 2) return i;
  }
  return 0;
}

/** Kolommen raden aan de hand van de kolomnamen */
export function guessColumns(header) {
  const h = header.map((x) => String(x ?? '').toLowerCase().trim());
  const find = (re, not = null, skip = []) => h.findIndex((x, i) => x && !skip.includes(i) && re.test(x) && !(not && not.test(x)));
  const per = find(/^(prijs ?)?per\b|prijseenheid|per aantal|price ?unit|prijsbasis/);
  const code = find(/art(ikel)?\.? ?(nr|nummer|code)|^code|referentie|^ref|sku|leveranciers? ?code|cebeo/, /ean|barcode|gtin/);
  const desc = find(/omschrijving|beschrijving|description|^naam|benaming|designation|libell/, null, [code]);
  let net = find(/netto|net ?price|uw prijs|klantprijs|nettoprijs/, null, [per]);
  if (net < 0) net = find(/prijs|price|bedrag/, /bruto|brut|list|adviesprijs/, [per]);
  const unit = find(/^eenheid|^unit|^ehd|verkoopeenheid|unité|^eh$/, null, [per, net]);
  return { code, desc, net, unit, per };
}

/** Rijen → prijslijst [[code, omschrijving, eenheid, netto per stuk], …] (de prijs per 100 wordt per stuk) */
export function buildItems(rows, map, start) {
  const out = new Map();
  let skipped = 0;
  for (let i = start; i < rows.length; i++) {
    const r = rows[i] ?? [];
    const code = String(r[map.code] ?? '').trim();
    let net = parseAmount(r[map.net]);
    if (!code || net === null || net < 0) { if (r.some((c) => String(c ?? '').trim())) skipped++; continue; }
    const per = map.per >= 0 ? parseAmount(r[map.per]) : null;
    if (per && per > 1) net /= per;
    out.set(code, [code, String(r[map.desc] ?? '').trim(), map.unit >= 0 ? String(r[map.unit] ?? '').trim() : '', Math.round(net * 10000) / 10000]);
  }
  return { items: [...out.values()], skipped };
}

/** Wat verandert er tegenover de huidige lijst? (artikels die niet in het bestand staan, blijven staan) */
export function compareItems(oldItems = [], newItems = []) {
  const before = new Map(oldItems.map((x) => [x[0], x]));
  const after = new Set(newItems.map((x) => x[0]));
  const changed = [];
  let added = 0;
  for (const x of newItems) {
    const o = before.get(x[0]);
    if (!o) { added++; continue; }
    if (Math.abs(o[3] - x[3]) > 0.00005) changed.push({ code: x[0], desc: x[1], old: o[3], net: x[3], pct: o[3] ? round2(((x[3] - o[3]) / o[3]) * 100) : null });
  }
  const kept = oldItems.filter((x) => !after.has(x[0])).length;
  changed.sort((a, b) => (b.pct ?? 0) - (a.pct ?? 0));
  return { added, kept, changed };
}

/** Nieuwe lijst samenvoegen: wat in het bestand staat, wordt bijgewerkt of toegevoegd; de rest blijft */
export function mergeItems(oldItems = [], newItems = []) {
  const map = new Map(oldItems.map((x) => [x[0], x]));
  for (const x of newItems) map.set(x[0], x);
  return [...map.values()];
}

/** Zoeken in de prijslijsten (code of woorden uit de omschrijving), hoogstens `limit` resultaten */
export function searchItems(lists, q, limit = 50) {
  const words = String(q ?? '').toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return [];
  const out = [];
  for (const [supplier, list] of Object.entries(lists)) {
    for (const x of list?.items ?? []) {
      const hay = `${x[0]} ${x[1]}`.toLowerCase();
      if (words.every((w) => hay.includes(w))) { out.push({ supplier, code: x[0], desc: x[1], unit: x[2], net: x[3] }); if (out.length >= limit) return out; }
    }
  }
  return out;
}

// ---------- Opslag op OneDrive ----------
export class PriceBook {
  constructor(drive, folder) {
    this.drive = drive;
    this.folder = String(folder ?? '').replace(/\/+$/, '');
    this.cfg = null; this.tag = null; this.lists = {}; this.tags = {};
  }
  get cfgPath() { return `${this.folder}/tarieven.json`; }
  listPath(id) { return `${this.folder}/prijslijst-${id}.json`; }

  async load() {
    const r = await this.drive.readJson(this.cfgPath);
    this.cfg = { ...EMPTY_CFG(), ...(r?.data ?? {}) };
    this.tag = r?.eTag ?? null;
    return this.cfg;
  }

  /** Aanpassen en bewaren; werd het intussen elders gewijzigd, dan opnieuw lezen en nog eens proberen */
  async change(fn) {
    for (let i = 0; i < 3; i++) {
      if (!this.cfg) await this.load();
      fn(this.cfg);
      this.cfg.updated = Date.now();
      try {
        const r = await this.drive.writeJson(this.cfgPath, this.cfg, this.tag);
        this.tag = r.eTag;
        return this.cfg;
      } catch (e) {
        if (!(e instanceof ConflictError || e?.conflict)) throw e;
        await this.load();
      }
    }
    throw new Error('Bewaren mislukt: de tarieven werden intussen elders gewijzigd. Probeer opnieuw.');
  }

  async list(id) {
    if (!(id in this.lists)) {
      const r = await this.drive.readJson(this.listPath(id));
      this.lists[id] = r?.data ?? null;
      this.tags[id] = r?.eTag ?? null;
    }
    return this.lists[id];
  }

  async allLists() {
    for (const id of new Set([...Object.keys(this.cfg?.suppliers ?? {}), OWN.id])) await this.list(id);
    return this.lists;
  }

  /** Een prijslijst aanpassen (samenvoegen, prijs wijzigen, eigen artikel toevoegen), met opnieuw proberen bij een conflict */
  async changeList(id, name, fn) {
    for (let i = 0; i < 3; i++) {
      const cur = (await this.list(id)) ?? { supplier: id, name, items: [] };
      const next = { ...cur, name: cur.name || name, items: [...cur.items] };
      fn(next);
      try {
        const r = await this.drive.writeJson(this.listPath(id), next, this.tags[id]);
        this.lists[id] = next;
        this.tags[id] = r.eTag;
        return next;
      } catch (e) {
        if (!(e instanceof ConflictError || e?.conflict)) throw e;
        delete this.lists[id];
      }
    }
    throw new Error('Bewaren mislukt: de prijslijst werd intussen elders gewijzigd. Probeer opnieuw.');
  }
}

// ---------- Schermen ----------
const eur = (n) => (n == null || n === '' ? '' : new Intl.NumberFormat('nl-BE', { style: 'currency', currency: 'EUR', maximumFractionDigits: n < 1 ? 4 : 2 }).format(n));
const num = (v) => parseInput(v);
const nl = (v) => (v == null ? '' : String(v).replace('.', ','));
const dateOf = (ts) => (ts ? new Date(ts).toLocaleDateString('nl-BE', { day: 'numeric', month: 'short', year: 'numeric' }) : '');

/** Prijzenboek openen; zonder OneDrive of zonder gekozen map: uitleg met een link naar de instellingen */
export async function openBook(view, ctx) {
  const drive = ctx.officeDrive?.();
  const msg = (text) => {
    view.innerHTML = `<section class="card"><p class="warn-text">${text}</p>
      <p class="muted">Prijzen en tarieven staan op de OneDrive van het bedrijf, zodat werknemers ze nooit kunnen zien.</p>
      <a class="btn primary" href="#beheer/mappen">Naar OneDrive-mappen</a></section>`;
    return null;
  };
  if (!drive) return msg('Dit toestel heeft geen beheerrechten op de server.');
  view.innerHTML = '<p class="muted">Laden…</p>';
  let folders;
  try { folders = await ctx.msFolders(); } catch (e) { return msg(esc(e.message)); }
  if (!folders.prijzen) return msg('Kies eerst de OneDrive-map voor prijzen en tarieven.');
  const book = new PriceBook(drive, folders.prijzen);
  try { await book.load(); } catch (e) { return msg(esc(e.message)); }
  return book;
}

/** Beheer → Instellingen → Tarieven: uurtarief per soort werk, atelier, verplaatsing, km en standaardmarge */
export async function tariffsView(view, ctx) {
  const book = await openBook(view, ctx);
  if (!book) return;
  const cfg = book.cfg;
  const m = ctx.master();
  const types = workTypesOf(m).filter((w) => !workTypeNoProject(m, w.id));
  const field = (name, label, value, unit, help = '') => `<label class="tar-row"><span>${esc(label)}${help ? info(help) : ''}</span>
    <span class="tar-in"><input name="${esc(name)}" inputmode="decimal" value="${nl(value)}" placeholder="—" autocomplete="off"><small class="muted">${unit}</small></span></label>`;
  view.innerHTML = `<form id="tarForm">
    <section class="card"><h2>Uurtarief per soort werk${info('Eén tarief voor alle werknemers, excl. btw. Leeg = wordt niet aangerekend.')}</h2>
      ${types.map((w) => field(`rate:${w.id}`, w.name, cfg.rates?.[w.id], '€ / u')).join('')}
      ${field('atelier', 'Atelier', cfg.atelier, '€ / u', 'Werk in het atelier. Leeg = het tarief van het soort werk.')}</section>
    <section class="card"><h2>Verplaatsing</h2>
      ${field('travel', 'Verplaatsing', cfg.travel, '€ / u')}
      ${field('km', 'Kilometers', cfg.km, '€ / km')}</section>
    <section class="card"><h2>Materiaal</h2>
      ${field('margin', 'Standaardmarge', cfg.margin, '%', 'Komt op de nettoprijs. Per artikel aan te passen bij Facturatie → Prijslijsten en marges.')}</section>
    <section class="card"><h2>Bedrijfsgegevens op de bijlage${info('Staan rechtsboven op de factuurbijlage en de urenlijst, naast het logo.')}</h2>
      <div class="form-grid">
        <label><span>Naam</span><input name="co_name" value="${esc(cfg.company?.name ?? 'Enautec')}" autocomplete="off"></label>
        <label><span>Btw-nummer</span><input name="co_vat" value="${esc(cfg.company?.vat ?? '')}" autocomplete="off"></label>
        <label style="grid-column:1/-1"><span>Adres</span><textarea name="co_address" rows="2" placeholder="Straat nr&#10;Postcode Gemeente">${esc(cfg.company?.address ?? '')}</textarea></label>
        <label><span>Telefoon</span><input name="co_phone" value="${esc(cfg.company?.phone ?? '')}" autocomplete="off"></label>
        <label><span>E-mail</span><input name="co_email" value="${esc(cfg.company?.email ?? '')}" autocomplete="off"></label>
        <label><span>Website</span><input name="co_web" value="${esc(cfg.company?.web ?? '')}" placeholder="www.enautec.be" autocomplete="off"></label>
      </div></section>
    <div class="row"><button class="primary">Opslaan</button></div></form>
    <p class="muted small">Bewaard op OneDrive (${esc(book.folder)}), enkel voor het beheer.</p>`;
  view.querySelector('#tarForm').onsubmit = async (e) => {
    e.preventDefault();
    const f = e.target.elements;
    const bad = [...f].filter((x) => x.name && !x.name.startsWith('co_') && x.value.trim() && (num(x.value) === null || num(x.value) < 0));
    if (bad.length) { bad[0].focus(); return toast('Vul een geldig bedrag in.', 'err'); }
    try {
      await book.change((c) => {
        c.rates = {};
        for (const w of types) { const v = num(f[`rate:${w.id}`].value); if (v !== null) c.rates[w.id] = v; }
        c.atelier = num(f.atelier.value);
        c.travel = num(f.travel.value);
        c.km = num(f.km.value);
        c.margin = num(f.margin.value) ?? 0;
        c.company = { name: f.co_name.value.trim(), vat: f.co_vat.value.trim(), address: f.co_address.value.trim(), phone: f.co_phone.value.trim(), email: f.co_email.value.trim(), web: f.co_web.value.trim() };
      });
      toast('Tarieven bewaard', 'ok');
    } catch (err) { toast(err.message, 'err'); }
  };
}

/** Beheer → Facturatie → Prijslijsten en marges */
export async function pricesView(view, ctx) {
  const book = await openBook(view, ctx);
  if (!book) return;
  try { await book.allLists(); } catch (e) { view.innerHTML = `<div class="card error">${esc(e.message)}</div>`; return; }
  let query = '';

  const draw = () => {
    const cfg = book.cfg;
    const known = [...SUPPLIERS, ...Object.entries(cfg.suppliers).filter(([id]) => !SUPPLIERS.some((s) => s.id === id) && id !== OWN.id).map(([id, s]) => ({ id, name: s.name }))];
    const own = book.lists[OWN.id]?.items.length ?? 0;
    view.innerHTML = `<section class="card"><h2>Prijslijsten${info('Download je nettoprijzen bij de groothandel als Excel of CSV en lees ze hier in. Enkel de artikels in het bestand worden bijgewerkt of toegevoegd; de andere blijven staan. Je ziet eerst wat er verandert.')}</h2>
      <p class="muted small">Sleep een prijslijst op de juiste leverancier, of tik op Inlezen…</p>
      <ul class="pl-list">${known.map((s) => { const l = book.lists[s.id]; return `<li class="drop-zone-row"><b>${esc(s.name)}</b>
        <span class="muted small">${l ? `${l.items.length.toLocaleString('nl-BE')} artikels · bijgewerkt ${esc(dateOf(l.importedAt))}` : 'nog niet ingelezen'}</span>
        <label class="btn secondary small">Inlezen…<input type="file" hidden accept=".xlsx,.csv,.txt,text/csv" data-import="${esc(s.id)}" data-name="${esc(s.name)}"></label></li>`; }).join('')}
        <li><b>${OWN.name}</b><span class="muted small">${own ? `${own} artikel(s)` : 'zelf toegevoegd, zonder prijslijst'}</span><button type="button" class="btn secondary small" data-act="pl-add">＋ Artikel</button></li>
        <li class="drop-zone-row"><span class="muted small">Andere leverancier</span><label class="btn link small">＋ Inlezen…<input type="file" hidden accept=".xlsx,.csv,.txt,text/csv" data-import="" data-name=""></label></li></ul>
      <div id="plImport"></div></section>
    <section class="card"><h2>Artikels, prijzen en marges${info(`Zoek op artikelcode of omschrijving. Pas de nettoprijs of de marge aan per artikel. Een lege marge = de standaardmarge (${nl(cfg.margin ?? 0)} %, bij Instellingen → Tarieven). Een nieuwe prijslijst zet de prijs van de artikels in dat bestand terug op de lijstprijs.`)}</h2>
      <input type="search" id="plSearch" class="todo-search" placeholder="🔍 Zoek een artikel…" value="${esc(query)}" autocomplete="off" aria-label="Zoek een artikel">
      <div id="plResults"></div></section>`;
    const results = view.querySelector('#plResults');
    const showResults = () => {
      const ownMargins = Object.keys(cfg.margins).length;
      if (!query.trim()) {
        results.innerHTML = `<p class="muted small">${Object.values(book.lists).some((l) => l?.items.length) ? 'Typ om te zoeken.' : 'Nog geen artikels: lees een prijslijst in of voeg een eigen artikel toe.'}${ownMargins ? ` ${ownMargins} artikel(s) met een eigen marge.` : ''}</p>`;
        return;
      }
      const hits = searchItems(book.lists, query);
      results.innerHTML = hits.length ? `<div class="table-wrap"><table class="pl-table"><thead><tr><th>Artikel</th><th class="num">Netto</th><th class="num">Marge</th><th class="num">Verkoop</th></tr></thead><tbody>
        ${hits.map((x) => { const key = priceKey(x.supplier, x.code); const own2 = cfg.margins[key]; const mg = own2 ?? cfg.margin ?? 0; return `<tr data-key="${esc(key)}" data-supplier="${esc(x.supplier)}" data-code="${esc(x.code)}">
          <td><b>${esc(x.desc || x.code)}</b><br><small class="muted">${esc(book.lists[x.supplier]?.name ?? x.supplier)} · ${esc(x.code)}${x.unit ? ` · per ${esc(x.unit)}` : ''}</small></td>
          <td><span class="tar-in"><small class="muted">€</small><input class="pl-net" inputmode="decimal" value="${nl(x.net)}" aria-label="Nettoprijs"></span></td>
          <td><span class="tar-in"><input class="pl-margin ${own2 != null ? 'own' : ''}" inputmode="decimal" value="${nl(own2)}" placeholder="${nl(cfg.margin ?? 0)}" aria-label="Marge in procent"><small class="muted">%</small></span></td>
          <td class="num pl-sale">${eur(salePrice(x.net, mg))}</td></tr>`; }).join('')}</tbody></table></div>
        ${hits.length >= 50 ? '<p class="muted small">Enkel de eerste 50. Zoek verfijnen voor meer.</p>' : ''}`
        : '<p class="muted small">Niets gevonden.</p>';
    };
    showResults();
    const search = view.querySelector('#plSearch');
    search.oninput = () => { query = search.value; showResults(); };
    // nettoprijs of marge per artikel aanpassen (lege marge = standaardmarge)
    results.onchange = async (e) => {
      const tr = e.target.closest('tr[data-key]');
      if (!tr) return;
      const { key, supplier, code } = tr.dataset;
      const netIn = tr.querySelector('.pl-net');
      const mgIn = tr.querySelector('.pl-margin');
      try {
        if (e.target === netIn) {
          const v = num(netIn.value);
          if (v === null || v < 0) return toast('Vul een geldige prijs in.', 'err');
          await book.changeList(supplier, supplier, (l) => { l.items = l.items.map((x) => (x[0] === code ? [x[0], x[1], x[2], v] : x)); });
          toast('Prijs bewaard', 'ok');
        } else if (e.target === mgIn) {
          const v = mgIn.value.trim() === '' ? null : num(mgIn.value);
          if (mgIn.value.trim() && v === null) return toast('Vul een geldige marge in.', 'err');
          await book.change((c) => { if (v === null) delete c.margins[key]; else c.margins[key] = v; });
          mgIn.classList.toggle('own', v !== null);
          toast(v === null ? 'Standaardmarge' : `Marge ${nl(v)} % bewaard`, 'ok');
        }
        tr.querySelector('.pl-sale').textContent = eur(salePrice(num(netIn.value) ?? 0, marginOf(book.cfg, supplier, code)));
      } catch (err) { toast(err.message, 'err'); }
    };
    view.querySelector('[data-act=pl-add]').onclick = () => addOwnFlow(view.querySelector('#plImport'), book, draw);
    view.querySelectorAll('[data-import]').forEach((inp) => inp.onchange = () => {
      const file = inp.files[0];
      if (file) importFlow(view.querySelector('#plImport'), book, file, inp.dataset.import, inp.dataset.name, draw).catch((e) => toast(e.message, 'err'));
      inp.value = '';
    });
    // een bestand op een leverancier slepen = inlezen voor die leverancier
    view.querySelectorAll('.drop-zone-row').forEach((li) => {
      const inp = li.querySelector('[data-import]');
      dropFile(li, (file) => importFlow(view.querySelector('#plImport'), book, file, inp.dataset.import, inp.dataset.name, draw).catch((e) => toast(e.message, 'err')));
    });
  };
  draw();
}

/** Eigen artikel toevoegen (zonder prijslijst) */
function addOwnFlow(box, book, done) {
  box.innerHTML = `<form class="pl-import form-grid" id="plOwn">
    <h3 style="grid-column:1/-1">Eigen artikel</h3>
    <label><span>Omschrijving</span><input name="desc" required autocomplete="off" placeholder="bv. Loxone Miniserver Gen 2"></label>
    <label><span>Artikelcode (mag leeg)</span><input name="code" autocomplete="off"></label>
    <label><span>Eenheid</span><input name="unit" autocomplete="off" placeholder="st, m, …"></label>
    <label><span>Nettoprijs (€)</span><input name="net" required inputmode="decimal" autocomplete="off"></label>
    <label><span>Marge (%)</span><input name="margin" inputmode="decimal" autocomplete="off" placeholder="${nl(book.cfg.margin ?? 0)}"></label>
    <div class="row" style="grid-column:1/-1"><button class="primary">Toevoegen</button><button type="button" class="secondary" data-act="cancel">Annuleren</button></div></form>`;
  const f = box.querySelector('form');
  f.querySelector('[data-act=cancel]').onclick = () => { box.innerHTML = ''; };
  f.elements.desc.focus();
  f.onsubmit = async (e) => {
    e.preventDefault();
    const desc = f.elements.desc.value.trim();
    const net = num(f.elements.net.value);
    const margin = f.elements.margin.value.trim() ? num(f.elements.margin.value) : null;
    if (!desc) return toast('Geef een omschrijving.', 'err');
    if (net === null || net < 0) return toast('Vul een geldige nettoprijs in.', 'err');
    if (f.elements.margin.value.trim() && margin === null) return toast('Vul een geldige marge in.', 'err');
    try {
      let code = f.elements.code.value.trim();
      await book.changeList(OWN.id, OWN.name, (l) => {
        if (!code) { let n = l.items.length + 1; while (l.items.some((x) => x[0] === `E${n}`)) n++; code = `E${n}`; }
        if (l.items.some((x) => x[0] === code)) throw new Error(`Artikelcode ${code} bestaat al bij de eigen artikels.`);
        l.items.push([code, desc, f.elements.unit.value.trim(), net]);
        l.importedAt = Date.now();
      });
      await book.change((c) => { c.suppliers[OWN.id] = { name: OWN.name }; if (margin !== null) c.margins[priceKey(OWN.id, code)] = margin; });
      toast(`"${desc}" toegevoegd`, 'ok');
      done();
    } catch (err) { toast(err.message, 'err'); }
  };
}

/** Prijslijst inlezen: kolommen kiezen, voorbeeld en verschil tonen, dan pas bewaren */
async function importFlow(box, book, file, supplierId, supplierName, done) {
  box.innerHTML = '<p class="muted">Bestand lezen…</p>';
  const rows = (await readTable(file)).filter((r) => r && r.length);
  if (rows.length < 2) { box.innerHTML = '<div class="error">Het bestand bevat geen tabel.</div>'; return; }
  const start = headerRow(rows);
  const header = rows[start].map((x) => String(x ?? '').trim());
  const saved = supplierId ? book.cfg.suppliers[supplierId]?.map : null;
  // bewaarde kolomkeuze van deze leverancier, als de kolomnamen nog kloppen
  let map = saved && saved.headerSig === header.join('|') ? { ...saved } : guessColumns(header);
  const opts = (sel, optional) => `${optional ? '<option value="-1">— geen —</option>' : '<option value="-1">— kies —</option>'}${header.map((h, i) => `<option value="${i}" ${i === sel ? 'selected' : ''}>${esc(h || `Kolom ${i + 1}`)}</option>`).join('')}`;
  const render = async () => {
    const { items, skipped } = map.code >= 0 && map.net >= 0 ? buildItems(rows, map, start + 1) : { items: [], skipped: 0 };
    const prevList = supplierId ? await book.list(supplierId) : null;
    const diff = compareItems(prevList?.items ?? [], items);
    const top = [...diff.changed.slice(0, 8), ...diff.changed.slice(-3).filter((x) => x.pct < 0 && !diff.changed.slice(0, 8).includes(x))];
    box.innerHTML = `<div class="pl-import">
      <h3>${esc(file.name)}</h3>
      <div class="form-grid">
        ${supplierId ? '' : '<label><span>Naam leverancier</span><input id="plName" placeholder="bv. Rexel" autocomplete="off"></label>'}
        <label><span>Artikelcode</span><select data-col="code" data-native>${opts(map.code)}</select></label>
        <label><span>Omschrijving</span><select data-col="desc" data-native>${opts(map.desc, true)}</select></label>
        <label><span>Nettoprijs</span><select data-col="net" data-native>${opts(map.net)}</select></label>
        <label><span>Eenheid</span><select data-col="unit" data-native>${opts(map.unit, true)}</select></label>
        <label><span>Prijs per (aantal)${info('Bv. kabel aan een prijs per 100 m. De app rekent om naar de prijs per stuk of meter.')}</span><select data-col="per" data-native>${opts(map.per, true)}</select></label>
      </div>
      ${items.length ? `<p><b>${items.length.toLocaleString('nl-BE')}</b> artikels in het bestand${skipped ? ` · ${skipped} rij(en) overgeslagen (geen code of prijs)` : ''}.</p>
        <div class="table-wrap"><table class="pl-table"><thead><tr><th>Code</th><th>Omschrijving</th><th>Eenheid</th><th class="num">Netto</th></tr></thead>
        <tbody>${items.slice(0, 5).map((x) => `<tr><td>${esc(x[0])}</td><td>${esc(x[1])}</td><td>${esc(x[2])}</td><td class="num">${eur(x[3])}</td></tr>`).join('')}</tbody></table></div>
        ${prevList?.items.length ? `<p class="pl-diff"><b>${diff.added}</b> nieuw · <b>${diff.changed.length}</b> prijs gewijzigd · <b>${diff.kept}</b> niet in dit bestand (blijven staan).</p>
          ${top.length ? `<details class="pl-changes"><summary>Grootste wijzigingen</summary><ul>${top.map((x) => `<li>${esc(x.desc || x.code)}: ${eur(x.old)} → ${eur(x.net)} <b class="${x.pct > 0 ? 'danger' : 'ok-text'}">${x.pct > 0 ? '+' : ''}${x.pct?.toLocaleString('nl-BE') ?? ''} %</b></li>`).join('')}</ul></details>` : ''}` : ''}`
        : '<p class="warn-text">Kies de kolom met de artikelcode en de nettoprijs.</p>'}
      <div class="row"><button type="button" class="primary" data-act="plsave" ${items.length ? '' : 'disabled'}>Bewaren</button><button type="button" class="secondary" data-act="plcancel">Annuleren</button></div></div>`;
    box.querySelectorAll('[data-col]').forEach((s) => s.onchange = () => { map = { ...map, [s.dataset.col]: Number(s.value) }; render(); });
    box.querySelector('[data-act=plcancel]').onclick = () => { box.innerHTML = ''; };
    box.querySelector('[data-act=plsave]').onclick = async (e) => {
      let id = supplierId;
      let name = supplierName;
      if (!id) {
        name = box.querySelector('#plName').value.trim();
        if (!name) return toast('Geef de naam van de leverancier.', 'err');
        id = name.toLowerCase().normalize('NFD').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'andere';
        if (id === OWN.id) id = 'eigen-lev';
      }
      e.target.disabled = true;
      e.target.textContent = 'Bewaren…';
      try {
        const saved2 = await book.changeList(id, name, (l) => { l.items = mergeItems(l.items, items); l.file = file.name; l.importedAt = Date.now(); });
        await book.change((c) => { c.suppliers[id] = { name, map: { ...map, headerSig: header.join('|') }, importedAt: Date.now(), file: file.name, count: saved2.items.length }; });
        toast(`Prijslijst ${name} bijgewerkt (${items.length} artikels)`, 'ok');
        done();
      } catch (err) { toast(err.message, 'err'); e.target.disabled = false; e.target.textContent = 'Bewaren'; }
    };
  };
  await render();
  box.scrollIntoView({ block: 'start', behavior: 'smooth' });
}

/** Beheer → Instellingen → OneDrive-mappen: facturen (per jaar/kwartaal), offertes, prijzen en tarieven */
export async function foldersView(view, ctx) {
  const drive = ctx.officeDrive?.();
  if (!drive) { view.innerHTML = '<section class="card"><p class="warn-text">Dit toestel heeft geen beheerrechten op de server.</p></section>'; return; }
  view.innerHTML = '<p class="muted">Laden…</p>';
  let folders;
  try { folders = await ctx.msFolders(); } catch (e) { view.innerHTML = `<div class="card error">${esc(e.message)}</div>`; return; }
  const kinds = [
    ['facturen', '🧾 Facturen', 'De factuurbijlagen. De app maakt zelf een map per jaar met daarin Q1 tot Q4, volgens de factuurdatum.'],
    ['offertes', '📄 Offertes', 'Offertes en de nacalculatie van projecten op offerte.'],
    ['prijzen', '🏷 Prijzen en tarieven', 'Prijslijsten, marges en tarieven. Enkel voor het beheer.'],
  ];
  view.innerHTML = `<section class="card"><p class="muted">Kies per soort een map op de OneDrive van het bedrijf. Werknemers hebben hier nooit toegang toe.</p>
    <ul class="pl-list">${kinds.map(([k, l, help]) => `<li><b>${l}</b>${info(help)}<span class="muted small">${folders[k] ? `<code>${esc(folders[k])}</code>` : 'nog niet gekozen'}</span>
      <button type="button" class="btn secondary small" data-pick="${k}">${folders[k] ? 'Wijzigen' : 'Kiezen…'}</button></li>`).join('')}</ul>
    ${folders.facturen ? `<p class="muted small">Voorbeeld: een factuur van 15 november 2026 komt in <code>${esc(folders.facturen)}/2026/Q4</code>.</p>` : ''}</section>`;
  view.querySelectorAll('[data-pick]').forEach((b) => b.onclick = async () => {
    const k = b.dataset.pick;
    const path = await pickFolder(drive, folders[k] || '', kinds.find((x) => x[0] === k)[1]);
    if (path == null) return;
    try { await ctx.saveMsFolders({ [k]: path }); toast('Map bewaard', 'ok'); } catch (e) { toast(e.message, 'err'); }
    foldersView(view, ctx);
  });
}

/** Venster om door de mappen van OneDrive te bladeren; geeft het gekozen pad terug (of null) */
function pickFolder(drive, start, title) {
  return new Promise((resolve) => {
    const wrap = document.createElement('div');
    wrap.className = 'modal-backdrop';
    document.body.append(wrap);
    let path = start.split('/').slice(0, -1).join('/');
    const close = (v) => { wrap.remove(); resolve(v); };
    const draw = async () => {
      wrap.innerHTML = `<div class="modal fp" role="dialog" aria-modal="true"><h2>${esc(title)}: map kiezen</h2>
        <p class="fp-path"><button type="button" class="link" data-go="">OneDrive</button>${path.split('/').filter(Boolean).map((p, i, a) => ` / <button type="button" class="link" data-go="${esc(a.slice(0, i + 1).join('/'))}">${esc(p)}</button>`).join('')}</p>
        <ul class="fp-list"><li class="muted">Laden…</li></ul>
        <form class="row fp-new"><input name="n" placeholder="Nieuwe map hier" autocomplete="off"><button class="secondary small">＋ Maken</button></form>
        <div class="row modal-actions"><button type="button" class="secondary" data-act="x">Annuleren</button><button type="button" class="primary" data-act="ok" ${path ? '' : 'disabled'}>Deze map kiezen</button></div></div>`;
      wrap.querySelector('[data-act=x]').onclick = () => close(null);
      wrap.querySelector('[data-act=ok]').onclick = () => close(path);
      wrap.querySelectorAll('[data-go]').forEach((b) => b.onclick = () => { path = b.dataset.go; draw(); });
      wrap.querySelector('.fp-new').onsubmit = async (e) => {
        e.preventDefault();
        const n = e.target.elements.n.value.trim();
        if (!n) return;
        try { const r = await drive.mkdir(path, n); path = r.path; draw(); } catch (err) { toast(err.message, 'err'); }
      };
      const list = wrap.querySelector('.fp-list');
      try {
        const r = await drive.browse(path);
        const dirs = r.items.filter((x) => x.folder);
        list.innerHTML = dirs.length ? dirs.map((x) => `<li><button type="button" class="fp-dir" data-dir="${esc(x.name)}">📁 ${esc(x.name)}<span class="chev" aria-hidden="true">›</span></button></li>`).join('')
          : `<li class="muted small">${r.missing ? 'Deze map bestaat (nog) niet.' : 'Geen submappen.'}</li>`;
        list.querySelectorAll('[data-dir]').forEach((b) => b.onclick = () => { path = path ? `${path}/${b.dataset.dir}` : b.dataset.dir; draw(); });
      } catch (e) { list.innerHTML = `<li class="error">${esc(e.message)}</li>`; }
    };
    wrap.addEventListener('click', (e) => { if (e.target === wrap) close(null); });
    draw();
  });
}
