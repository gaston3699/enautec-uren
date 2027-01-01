// Tarieven, prijslijsten (Cebeo, ATS, eigen artikels) en marges. Enkel voor het beheer (Facturatie).
// Alles staat op de OneDrive van het bedrijf, in de map "prijzen" (Instellingen → OneDrive-mappen),
// via de server met beheerrecht. Prijzen komen nooit in de stamgegevens of op de toestellen van werknemers.
import { esc, info, toast, dropFile, queryWords, hasWords, unitOr } from './ui.js';
import { confirmDialog } from './update.js';
import { readTable } from './xlsx.js';
import { workTypesOf, workTypeNoProject } from './projects.js';
import { ConflictError } from './drive.js';
import { today } from './time.js';

export const SUPPLIERS = [{ id: 'cebeo', name: 'Cebeo' }, { id: 'ats', name: 'ATS' }];
export const OWN = { id: 'eigen', name: 'Eigen artikels' };
export const EMPTY_CFG = () => ({ rates: {}, atelier: null, travel: null, km: null, margin: 20, margins: {}, suppliers: {}, updated: 0 });

// ---------- Rekenen (ook getest) ----------
export const round2 = (n) => Math.round(n * 100) / 100;
/** Verkoopprijs = netto + marge (%) */
export const salePrice = (net, margin) => round2(Number(net) * (1 + (Number(margin) || 0) / 100));
export const priceKey = (supplier, code) => `${supplier}|${code}`;
/** Marge van een leverancier (⚙︎ bij de leverancier); null = de standaardmarge */
export const supplierMargin = (cfg, supplier) => {
  const v = cfg?.suppliers?.[supplier]?.margin;
  return v == null || v === '' || !Number.isFinite(Number(v)) ? null : Number(v);
};
/** Marge van een artikel: eigen marge, anders die van de leverancier, anders de standaardmarge */
export const marginOf = (cfg, supplier, code) => cfg.margins?.[priceKey(supplier, code)] ?? supplierMargin(cfg, supplier) ?? cfg.margin ?? 0;

/**
 * Een artikel uit een prijslijst: [code, omschrijving, eenheid, aankoop, verkoop, merk, productref].
 * Verkoop, merk en productref mogen ontbreken; lege velden achteraan vallen weg.
 */
export function makeItem(code, desc, unit, net, sale = null, brand = '', ref = '') {
  const x = [code, desc, unit, net, sale ?? null, brand || '', ref || ''];
  while (x.length > 4 && (x[x.length - 1] == null || x[x.length - 1] === '')) x.pop();
  return x;
}
/** Zelfde artikel met een andere aankoopprijs (de rest, ook merk en productref, blijft) */
const withNet = (x, net) => makeItem(x[0], x[1], x[2], net, x[4], x[5], x[6]);
/** Tekst waarin gezocht wordt: code, omschrijving, merk en productref */
export const itemText = (x) => `${x[0]} ${x[1]} ${x[5] ?? ''} ${x[6] ?? ''}`;

/**
 * Prijs van een artikel uit een prijslijst:
 * - aankoopprijs (netto) bekend, geen verkoopprijs (bv. Cebeo): verkoop = aankoop + marge;
 * - enkel een verkoop- of brutoprijs (bv. Loxone): aankoop = verkoop − korting van die leverancier,
 *   en de verkoopprijs blijft de lijstprijs (de marge is dan wat de korting oplevert);
 * - beide bekend: de verkoopprijs uit de lijst.
 * Een eigen marge op het artikel gaat altijd voor, daarna een marge op de leverancier (die geldt dan ook
 * bij een lijst met verkoopprijzen: verkoop = aankoop + die marge).
 * → { net, list, margin, sale }
 */
export function priceOf(cfg, supplier, x) {
  const list = x?.[4] ?? null;
  const disc = Number(cfg?.suppliers?.[supplier]?.discount) || 0;
  let net = x?.[3] ?? null;
  if (net == null && list != null) net = Math.round(list * (1 - disc / 100) * 10000) / 10000;
  const own = cfg?.margins?.[priceKey(supplier, x?.[0])] ?? supplierMargin(cfg, supplier);
  const margin = own ?? (list != null && net > 0 ? Math.round((list / net - 1) * 1000000) / 10000 : cfg?.margin ?? 0);
  return { net, list, margin, sale: net == null ? null : own == null && list != null ? round2(list) : salePrice(net, margin) };
}
/** Prijs om te vergelijken bij een nieuwe lijst: wat in het bestand stond (aankoop, anders verkoop) */
const basePrice = (x) => x[3] ?? x[4] ?? null;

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
  const code = find(/art(ikel)?\.? ?(nr|nummer|code)|^code|referentie|^ref|sku|leveranciers? ?code|cebeo/, /ean|barcode|gtin|product ?ref|fabr|brand|merk|producent|manufact/);
  const desc = find(/omschrijving|beschrijving|description|^naam|benaming|designation|libell|bezeichnung|artikeltext|produktname|product ?name/, null, [code]);
  // merk (bv. Cebeo "Brand NL") en de referentie van de producent (bv. "GV2ME10"): enkel om op te zoeken
  const brand = find(/^brand|merk|producent|fabrikant|manufacturer|marque|hersteller/, /ref|nr|nummer|code|\bfr\b/, [code, desc]);
  const ref = find(/product ?ref|productreferentie|fabrikant ?ref|ref(erentie)? ?(fabrikant|producent)|manufacturer ?(ref|part)|typeref|^type ?(nr|nummer)?$|bestelnummer fabr/, null, [code, desc, brand]);
  let net = find(/netto|net ?price|uw prijs|klantprijs|nettoprijs|aankoop/, null, [per]);
  // een bruto- of verkoopprijs enkel als er geen nettoprijs is (bv. Loxone); staan ze er allebei (Cebeo),
  // dan telt de nettoprijs + marge. Wie toch de verkoopprijs uit de lijst wil, kiest die kolom zelf.
  const sale = net < 0 ? find(/bruto|brut|list ?price|lijstprijs|adviesprijs|verkoopprijs|consumentenprijs|retail|vkp|\buvp\b/, /netto|aankoop/, [per]) : -1;
  if (net < 0 && sale < 0) net = find(/prijs|price|bedrag|preis/, null, [per]);
  const unit = find(/^eenheid|^unit|^ehd|verkoopeenheid|unité|^eh$|^einheit|^me$/, null, [per, net, sale]);
  return { code, desc, net, sale, unit, per, brand, ref };
}

/**
 * Rijen → prijslijst [[code, omschrijving, eenheid, aankoop, verkoop, merk, productref], …] (de prijs per 100 wordt per stuk).
 * Aankoop of verkoop mag ontbreken (null), niet allebei. Merk en productref mogen ontbreken.
 */
export function buildItems(rows, map, start) {
  const out = new Map();
  let skipped = 0;
  const r4 = (n) => (n == null ? null : Math.round(n * 10000) / 10000);
  for (let i = start; i < rows.length; i++) {
    const r = rows[i] ?? [];
    const code = String(r[map.code] ?? '').trim();
    let net = map.net >= 0 ? parseAmount(r[map.net]) : null;
    let sale = map.sale >= 0 ? parseAmount(r[map.sale]) : null;
    if (net != null && net < 0) net = null;
    if (sale != null && sale < 0) sale = null;
    if (!code || (net === null && sale === null)) { if (r.some((c) => String(c ?? '').trim())) skipped++; continue; }
    const per = map.per >= 0 ? parseAmount(r[map.per]) : null;
    if (per && per > 1) { if (net != null) net /= per; if (sale != null) sale /= per; }
    const txt = (i) => (i >= 0 ? String(r[i] ?? '').trim() : '');
    out.set(code, makeItem(code, txt(map.desc ?? -1), txt(map.unit ?? -1), r4(net), r4(sale), txt(map.brand ?? -1), txt(map.ref ?? -1)));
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
    const a = basePrice(o); const b = basePrice(x);
    if (a != null && b != null && Math.abs(a - b) > 0.00005) changed.push({ code: x[0], desc: x[1], old: a, net: b, pct: a ? round2(((b - a) / a) * 100) : null });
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

/**
 * Zelf aangepaste artikels (cfg.edits, per leverancier|code) toepassen op een lijst:
 * een eigen omschrijving of eenheid blijft staan na een nieuwe prijslijst, een verwijderd artikel komt niet terug.
 */
export function applyEdits(items = [], supplier, edits = {}) {
  const out = [];
  for (const x of items) {
    const e = edits?.[priceKey(supplier, x[0])];
    if (!e) { out.push(x); continue; }
    if (e.removed) continue;
    const y = [...x];
    if (e.desc != null) y[1] = e.desc;
    if (e.unit != null) y[2] = e.unit;
    out.push(y);
  }
  return out;
}

// Kabels (op lengte) en kabelgoten: per meter. Toebehoren ervan (wartel, schoen, bocht, …) en kant-en-klare
// snoeren (patch-, verlengkabel, met stekker) zijn stuks.
const CABLE = /\b(li-?y?c?y|li-?yy|xgb|xvb|exvb|eaxvb|xfvb|vob|vvb|svv|ymvk|vd|nyy|h0[57][a-z0-9-]*|utp|ftp|f\/?utp|s\/?ftp|stp|sftp|cat ?[5-8][ae]?|coax|rg ?\d+)\b|kabel\b|kabels\b|draad\b|goot\b|goten\b|kabelbaan|kabelladder/i;
const PIECE = /eind(stuk|kap|plaat)|bocht|hoek|koppel|verbind|t-stuk|kruis|steun|beugel|ophang|schoen|klem|wartel|binder|mof\b|moffen|doorvoer|stekker|connector|plug|jack|tang|schaar|stripper|label|marker|zadel|clip|patch|verleng|haspel\b|tester|doos|dozen|aansluit|reductie|afsluit|lasdop|wago/i;
/** Eenheid van een Cebeo-artikel: "m" voor kabels en kabelgoten, anders "st" */
export const cebeoUnit = (desc) => (CABLE.test(desc ?? '') && !PIECE.test(desc ?? '') ? 'm' : 'st');

/**
 * Eenheden van een Cebeo-lijst gelijk trekken (st, of m voor kabels en kabelgoten).
 * Een zelf aangepaste eenheid (cfg.edits) blijft. Andere leveranciers: ongewijzigd.
 * → { items, changed }
 */
export function applyUnits(items = [], supplier, edits = {}) {
  if (supplier !== 'cebeo') return { items, changed: 0 };
  let changed = 0;
  const out = items.map((x) => {
    if (edits?.[priceKey(supplier, x[0])]?.unit != null) return x;
    const u = cebeoUnit(x[1]);
    if (x[2] === u) return x;
    changed++;
    const y = [...x]; y[2] = u; return y;
  });
  return { items: out, changed };
}

/**
 * Actuele Cebeo-prijzen (webservice) in een lijst zetten: enkel de aankoopprijs verandert,
 * omschrijving en eenheid blijven zoals ze waren. Artikels zonder antwoord blijven ongewijzigd.
 */
export function applyNetPrices(items = [], prices = []) {
  const by = new Map(prices.filter((p) => p?.net != null && p.net >= 0).map((p) => [String(p.code), p.net]));
  return items.map((x) => (by.has(String(x[0])) ? withNet(x, by.get(String(x[0]))) : x));
}

const hitOf = (supplier, x, cfg) => ({ supplier, code: x[0], desc: x[1], unit: unitOr(x[2]), brand: x[5] || '', ref: x[6] || '', ...priceOf(cfg ?? {}, supplier, x) });

/** Alle artikels van één leverancier (gefilterd op woorden), met prijzen; voor "Alles tonen" */
export function listItems(lists, supplier, q = '', cfg = null) {
  const words = queryWords(q);
  return (lists[supplier]?.items ?? [])
    .filter((x) => !words.length || hasWords(itemText(x), words))
    .map((x) => hitOf(supplier, x, cfg));
}

/**
 * Zoeken in de prijslijsten (code, woorden uit de omschrijving, merk of productref), hoogstens `limit` resultaten.
 * Met cfg: aankoopprijs, marge en verkoopprijs volgens priceOf.
 */
export function searchItems(lists, q, limit = 50, cfg = null) {
  const words = queryWords(q);
  if (!words.length) return [];
  const out = [];
  for (const [supplier, list] of Object.entries(lists)) {
    for (const x of list?.items ?? []) {
      if (hasWords(itemText(x), words)) {
        out.push(hitOf(supplier, x, cfg));
        if (out.length >= limit) return out;
      }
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
    // gewiste leveranciers niet meer laden (en dus niet meer vinden bij zoeken)
    // alle lijsten tegelijk ophalen (niet één na één); twee keer vragen = één keer laden
    this._all ??= Promise.all([...new Set([...Object.keys(this.cfg?.suppliers ?? {}).filter((k) => !this.cfg.suppliers[k]?.deleted), OWN.id])].map((id) => this.list(id)))
      .finally(() => { this._all = null; });
    await this._all;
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

/** Leverancier-id uit een naam: "Rexel België" → "rexel-belgie" */
const toSupplierId = (name) => {
  const id = String(name).toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'andere';
  return id === OWN.id ? 'eigen-lev' : id;
};

/** Alle leveranciers: Cebeo en ATS altijd, daarna de zelf toegevoegde (zonder Eigen artikels) */
export const suppliersOf = (cfg) => [...SUPPLIERS, ...Object.entries(cfg.suppliers ?? {})
  .filter(([id, s]) => !SUPPLIERS.some((x) => x.id === id) && id !== OWN.id && !s.deleted)
  .map(([id, s]) => ({ id, name: s.name }))]
  .map((s) => ({ ...s, name: cfg.suppliers?.[s.id]?.name || s.name }));

/**
 * Artikels zonder prijzen naar de server, zodat werknemers ze bij gebruikt materiaal kunnen kiezen.
 * In delen van 2000; het eerste deel wist de vorige lijst van die leverancier.
 */
export async function syncCatalog(ctx, book, id) {
  if (!ctx.catalogPut) return;
  const list = await book.list(id);
  // [code, omschrijving, eenheid, merk, productref]: zonder prijzen
  const items = (list?.items ?? []).map((x) => (x[5] || x[6] ? [x[0], x[1], unitOr(x[2]), x[5] || '', x[6] || ''] : [x[0], x[1], unitOr(x[2])]));
  const name = book.cfg.suppliers?.[id]?.name || list?.name || id;
  if (!items.length) { await ctx.catalogDelete(id); return; }
  for (let i = 0; i < items.length; i += 2000) {
    await ctx.catalogPut({ supplier: id, name, reset: i === 0, total: items.length, items: items.slice(i, i + 2000) });
  }
}

/** Beheer → Facturatie → Prijslijsten en marges */
export async function pricesView(view, ctx) {
  const book = await openBook(view, ctx);
  if (!book) return;
  try { await book.allLists(); } catch (e) { view.innerHTML = `<div class="card error">${esc(e.message)}</div>`; return; }
  let query = '';
  let editing = null; // leverancier waarvan de instellingen open staan
  let browse = null;  // leverancier waarvan de volledige lijst getoond wordt
  let page = 0;
  const PAGE = 100;
  const supName = (id) => book.cfg.suppliers?.[id]?.name || book.lists[id]?.name || SUPPLIERS.find((s) => s.id === id)?.name || (id === OWN.id ? OWN.name : id);

  // na inlezen, eigen artikel of wissen: de lijst voor werknemers (zonder prijzen) bijwerken
  const publish = async (id) => {
    try { await syncCatalog(ctx, book, id); } catch (e) { toast(`Artikels voor werknemers niet bijgewerkt: ${e.message}`, 'err'); }
  };
  const afterImport = async (id) => { draw(); await publish(id); };
  const importFile = (file, id, name) => importFlow(view.querySelector('#plImport'), book, file, id, name, afterImport).catch((e) => toast(e.message, 'err'));

  /** Een bestand op de kaart (niet op een leverancier) gesleept: vragen bij welke leverancier */
  const askSupplier = (file) => {
    const box = view.querySelector('#plImport');
    const all = suppliersOf(book.cfg);
    box.innerHTML = `<div class="pl-import"><h3>${esc(file.name)}</h3><p>Bij welke leverancier hoort deze prijslijst?</p>
      <div class="row wrap">${all.map((s) => `<button type="button" class="secondary small" data-to="${esc(s.id)}">${esc(s.name)}</button>`).join('')}
        <button type="button" class="secondary small" data-to="">＋ Nieuwe leverancier</button></div>
      <div class="row"><button type="button" class="link" data-act="plcancel">Annuleren</button></div></div>`;
    box.querySelector('[data-act=plcancel]').onclick = () => { box.innerHTML = ''; };
    box.querySelectorAll('[data-to]').forEach((b) => b.onclick = () => importFile(file, b.dataset.to, all.find((s) => s.id === b.dataset.to)?.name ?? ''));
    box.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  };

  const priceKind = (id) => {
    const s = book.cfg.suppliers?.[id] ?? {};
    const items = book.lists[id]?.items ?? [];
    const hasSale = items.some((x) => x[4] != null);
    const hasNet = items.some((x) => x[3] != null);
    if (hasSale && !hasNet) return `verkoopprijzen${s.discount ? ` · ${nl(s.discount)} % korting` : ' · korting nog invullen'}`;
    if (hasSale) return 'aankoop- en verkoopprijzen';
    return items.length ? 'aankoopprijzen + marge' : '';
  };

  const settingsHtml = (s) => {
    const cfgS = book.cfg.suppliers?.[s.id] ?? {};
    const fixed = SUPPLIERS.some((x) => x.id === s.id);
    return `<form class="pl-sup form-grid" data-sup="${esc(s.id)}">
      <label><span>Naam</span><input name="name" value="${esc(s.name)}" autocomplete="off" required></label>
      <label><span>Korting op de verkoopprijs (%)${info('Voor een lijst met verkoop- of brutoprijzen (bv. Loxone): je vaste korting. De app rekent daarmee je aankoopprijs uit voor de nacalculatie. De verkoopprijs blijft de prijs uit de lijst.')}</span>
        <input name="discount" inputmode="decimal" value="${nl(cfgS.discount)}" placeholder="0" autocomplete="off"></label>
      <label><span>Marge (%)${info('Marge op de aankoopprijs voor alle artikels van deze leverancier. Leeg = de standaardmarge. Een eigen marge op één artikel gaat voor.')}</span>
        <input name="margin" inputmode="decimal" value="${nl(supplierMargin(book.cfg, s.id))}" placeholder="${nl(book.cfg.margin ?? 0)}" autocomplete="off"></label>
      <div class="row" style="grid-column:1/-1"><button class="primary small">Bewaren</button><button type="button" class="secondary small" data-act="sup-close">Sluiten</button>
        ${fixed ? '' : '<button type="button" class="link danger small" data-act="sup-del">Leverancier wissen</button>'}</div></form>`;
  };

  const draw = () => {
    const cfg = book.cfg;
    const known = suppliersOf(cfg);
    const own = book.lists[OWN.id]?.items.length ?? 0;
    // marge per leverancier: altijd aan te passen, ook als de prijslijst al ingelezen is
    const supMargin = (id) => `<label class="pl-supmargin tar-in" title="Marge op de aankoopprijs voor alle artikels van deze leverancier. Leeg = de standaardmarge.">
      <small class="muted">Marge</small><input data-supmargin="${esc(id)}" inputmode="decimal" value="${nl(supplierMargin(cfg, id))}" placeholder="${nl(cfg.margin ?? 0)}" autocomplete="off" aria-label="Marge ${esc(supName(id))} in procent"><small class="muted">%</small></label>`;
    view.innerHTML = `<section class="card" id="plCard"><h2>Prijslijsten${info('Download je prijzen bij de groothandel of fabrikant als Excel of CSV en lees ze hier in. Enkel de artikels in het bestand worden bijgewerkt of toegevoegd; de andere blijven staan (of kies bij het inlezen om de lijst te vervangen). Je ziet eerst wat er verandert. Werknemers zien de artikels (zonder prijzen) bij gebruikt materiaal.')}</h2>
      <p class="muted small">Sleep een prijslijst op een leverancier of ergens op deze kaart, of tik op Inlezen…</p>
      <p class="pl-stdmargin"><label class="tar-in"><span>Standaardmarge${info('Geldt voor elke leverancier zonder eigen marge. Een marge op een leverancier of op één artikel gaat voor. Je kan ze altijd wijzigen, ook na het inlezen.')}</span>
        <input id="plStdMargin" inputmode="decimal" value="${nl(cfg.margin ?? 0)}" autocomplete="off" aria-label="Standaardmarge in procent"><small class="muted">%</small></label></p>
      <ul class="pl-list">${known.map((s) => { const l = book.lists[s.id]; const kind = priceKind(s.id); return `<li class="drop-zone-row"><b>${esc(s.name)}</b>
        <span class="muted small">${l?.items.length ? `${l.items.length.toLocaleString('nl-BE')} artikels · ${esc(kind)} · bijgewerkt ${esc(dateOf(l.importedAt))}${l.file ? ` · ${esc(l.file)}` : ''}${l.pricesAt ? ` · prijzen Cebeo ${esc(dateOf(l.pricesAt))}` : ''}` : 'nog niet ingelezen'}</span>
        <span class="row nowrap">${supMargin(s.id)}${s.id === 'cebeo' && ctx.cebeoPrices && l?.items.length ? `<button type="button" class="btn secondary small" data-act="cebeo-upd" title="Actuele prijzen ophalen bij Cebeo">↻ Prijzen</button>` : ''}${l?.items.length ? `<button type="button" class="link small" data-browse="${esc(s.id)}">${browse === s.id ? 'Getoond' : 'Alles tonen'}</button>` : ''}<label class="btn secondary small">${l?.items.length ? 'Nieuw bestand…' : 'Inlezen…'}<input type="file" hidden accept=".xlsx,.csv,.txt,text/csv" data-import="${esc(s.id)}" data-name="${esc(s.name)}"></label>
          <button type="button" class="link small" data-edit="${esc(s.id)}" aria-label="Instellingen ${esc(s.name)}">⚙︎</button></span>
        ${editing === s.id ? settingsHtml(s) : ''}</li>`; }).join('')}
        <li><b>${OWN.name}</b><span class="muted small">${own ? `${own} artikel(s)` : 'zelf toegevoegd, zonder prijslijst'}</span><span class="row nowrap">${supMargin(OWN.id)}${own ? `<button type="button" class="link small" data-browse="${OWN.id}">${browse === OWN.id ? 'Getoond' : 'Alles tonen'}</button>` : ''}<button type="button" class="btn secondary small" data-act="pl-add">＋ Artikel</button></span></li></ul>
      <form class="row pl-newsup" id="plNewSup"><input name="n" placeholder="Nieuwe leverancier, bv. Rexel of Loxone" autocomplete="off" aria-label="Naam nieuwe leverancier"><button class="secondary small">＋ Leverancier</button></form>
      <div id="plImport"></div>
      <p class="muted small pl-pub"><button type="button" class="link small" data-act="pl-pub">↻ Artikels voor werknemers bijwerken</button></p></section>
    <section class="card"><h2>Artikels, prijzen en marges${info(`Zoek op artikelcode, omschrijving, merk (producent) of productref. Pas de prijs of de marge aan per artikel. Een lege marge = de marge van de leverancier, anders de standaardmarge (${nl(cfg.margin ?? 0)} %), of bij een verkoopprijslijst de prijs uit de lijst. Een nieuwe prijslijst zet de prijs van de artikels in dat bestand terug op de lijstprijs.`)}</h2>
      <input type="search" id="plSearch" class="todo-search" placeholder="🔍 ${browse ? `Zoek in ${esc(supName(browse))}…` : 'Zoek een artikel…'}" value="${esc(query)}" autocomplete="off" aria-label="Zoek een artikel">
      <div id="plResults"></div></section>`;
    const results = view.querySelector('#plResults');
    const rowHtml = (x) => {
      const key = priceKey(x.supplier, x.code); const own2 = cfg.margins[key]; const fromList = x.list != null;
      return `<tr data-key="${esc(key)}" data-supplier="${esc(x.supplier)}" data-code="${esc(x.code)}">
          <td><button type="button" class="link pl-open" data-open title="Artikel aanpassen of verwijderen"><b>${esc(x.desc || x.code)}</b> <span class="muted" aria-hidden="true">✎</span></button><br><small class="muted">${esc(supName(x.supplier))} · ${esc(x.code)}${x.brand ? ` · ${esc(x.brand)}` : ''}${x.ref ? ` · ref ${esc(x.ref)}` : ''}${x.unit ? ` · per ${esc(x.unit)}` : ''}${fromList ? ` · lijstprijs ${eur(x.list)}` : ''}</small></td>
          <td>${fromList && book.lists[x.supplier]?.items.find((i) => i[0] === x.code)?.[3] == null
            ? `<span class="muted small" title="Lijstprijs min de korting van de leverancier">${eur(x.net)}</span>`
            : `<span class="tar-in"><small class="muted">€</small><input class="pl-net" inputmode="decimal" value="${nl(x.net)}" aria-label="Aankoopprijs"></span>`}</td>
          <td><span class="tar-in"><input class="pl-margin ${own2 != null ? 'own' : ''}" inputmode="decimal" value="${nl(own2)}" placeholder="${nl(Math.round(x.margin * 10) / 10)}" aria-label="Marge in procent"><small class="muted">%</small></span></td>
          <td class="num pl-sale">${eur(x.sale)}</td></tr>`;
    };
    const table = (rows) => `<div class="table-wrap"><table class="pl-table"><thead><tr><th>Artikel</th><th class="num">Aankoop</th><th class="num">Marge</th><th class="num">Verkoop</th></tr></thead><tbody>${rows.map(rowHtml).join('')}</tbody></table></div>`;
    const showResults = () => {
      const ownMargins = Object.keys(cfg.margins).length;
      // "Alles tonen" van één leverancier: de volledige lijst per PAGE artikels, zoeken binnen die leverancier
      if (browse) {
        const all = listItems(book.lists, browse, query, cfg);
        const pages = Math.max(1, Math.ceil(all.length / PAGE));
        page = Math.min(page, pages - 1);
        const nav = pages > 1 ? `<div class="row pl-pager"><button type="button" class="secondary small" data-page="-1" ${page ? '' : 'disabled'}>‹ Vorige</button>
          <span class="muted small">${page * PAGE + 1}–${Math.min(all.length, (page + 1) * PAGE)} van ${all.length.toLocaleString('nl-BE')}</span>
          <button type="button" class="secondary small" data-page="1" ${page < pages - 1 ? '' : 'disabled'}>Volgende ›</button></div>` : '';
        results.innerHTML = `<p class="pl-browse"><b>${esc(supName(browse))}</b> · ${all.length.toLocaleString('nl-BE')} artikel(s)${query.trim() ? ' gevonden' : ''} <button type="button" class="link small" data-act="browse-close">✕ Sluiten</button></p>
          ${all.length ? `${nav}${table(all.slice(page * PAGE, (page + 1) * PAGE))}${nav}` : '<p class="muted small">Niets gevonden.</p>'}`;
        results.querySelector('[data-act=browse-close]').onclick = () => { browse = null; page = 0; draw(); };
        results.querySelectorAll('[data-page]').forEach((b) => b.onclick = () => { page += Number(b.dataset.page); showResults(); results.scrollIntoView({ block: 'start', behavior: 'smooth' }); });
        return;
      }
      if (!query.trim()) {
        results.innerHTML = `<p class="muted small">${Object.values(book.lists).some((l) => l?.items.length) ? 'Typ om te zoeken, of tik op <b>Alles tonen</b> bij een leverancier.' : 'Nog geen artikels: lees een prijslijst in of voeg een eigen artikel toe.'}${ownMargins ? ` ${ownMargins} artikel(s) met een eigen marge.` : ''}</p>`;
        return;
      }
      const hits = searchItems(book.lists, query, 50, cfg);
      results.innerHTML = hits.length ? `${table(hits)}
        ${hits.length >= 50 ? '<p class="muted small">Enkel de eerste 50. Zoek verfijnen voor meer, of tik op Alles tonen bij een leverancier.</p>' : ''}`
        : '<p class="muted small">Niets gevonden.</p>';
    };
    showResults();
    const search = view.querySelector('#plSearch');
    search.oninput = () => { query = search.value; page = 0; showResults(); };
    // artikel aantikken: venster om omschrijving, eenheid, prijs en marge aan te passen of het artikel te verwijderen
    results.onclick = (e) => {
      const tr = e.target.closest('[data-open]')?.closest('tr[data-key]');
      if (!tr) return;
      editItemDialog(book, tr.dataset.supplier, tr.dataset.code, supName(tr.dataset.supplier)).then(async (changed) => {
        if (!changed) return;
        draw();
        await publish(tr.dataset.supplier);
      });
    };
    // aankoopprijs of marge per artikel aanpassen (lege marge = standaard of de lijstprijs)
    results.onchange = async (e) => {
      const tr = e.target.closest('tr[data-key]');
      if (!tr) return;
      const { key, supplier, code } = tr.dataset;
      const netIn = tr.querySelector('.pl-net');
      const mgIn = tr.querySelector('.pl-margin');
      try {
        if (netIn && e.target === netIn) {
          const v = num(netIn.value);
          if (v === null || v < 0) return toast('Vul een geldige prijs in.', 'err');
          await book.changeList(supplier, supplier, (l) => { l.items = l.items.map((x) => (x[0] === code ? withNet(x, v) : x)); });
          toast('Prijs bewaard', 'ok');
        } else if (e.target === mgIn) {
          const v = mgIn.value.trim() === '' ? null : num(mgIn.value);
          if (mgIn.value.trim() && v === null) return toast('Vul een geldige marge in.', 'err');
          await book.change((c) => { if (v === null) delete c.margins[key]; else c.margins[key] = v; });
          mgIn.classList.toggle('own', v !== null);
          toast(v === null ? 'Standaardmarge' : `Marge ${nl(v)} % bewaard`, 'ok');
        }
        const item = book.lists[supplier]?.items.find((x) => x[0] === code);
        tr.querySelector('.pl-sale').textContent = eur(priceOf(book.cfg, supplier, item).sale);
      } catch (err) { toast(err.message, 'err'); }
    };
    // standaardmarge en marge per leverancier: meteen bewaren bij het wijzigen
    const saveMargin = async (inp, apply, label) => {
      const raw = inp.value.trim();
      const v = raw === '' ? null : num(raw);
      if (raw && (v === null || v < 0)) { toast('Vul een geldige marge in.', 'err'); return; }
      try { await book.change(apply(v)); toast(label(v), 'ok'); draw(); } catch (err) { toast(err.message, 'err'); }
    };
    view.querySelector('#plStdMargin').onchange = (e) => saveMargin(e.target, (v) => (c) => { c.margin = v ?? 0; }, (v) => `Standaardmarge ${nl(v ?? 0)} % bewaard`);
    view.querySelectorAll('[data-supmargin]').forEach((inp) => inp.onchange = () => {
      const id = inp.dataset.supmargin;
      saveMargin(inp, (v) => (c) => { c.suppliers[id] = { ...(c.suppliers[id] ?? {}), ...(c.suppliers[id]?.name ? {} : { name: supName(id) }), margin: v }; },
        (v) => (v === null ? `${supName(id)}: standaardmarge` : `Marge ${supName(id)} ${nl(v)} % bewaard`));
    });
    view.querySelector('[data-act=cebeo-upd]')?.addEventListener('click', () => cebeoFlow(view.querySelector('#plImport'), book, ctx, () => draw()).catch((e) => toast(e.message, 'err')));
    view.querySelector('[data-act=pl-add]').onclick = () => addOwnFlow(view.querySelector('#plImport'), book, () => afterImport(OWN.id));
    view.querySelector('[data-act=pl-pub]').onclick = async (e) => {
      e.target.disabled = true;
      const ids = [...suppliersOf(book.cfg).map((s) => s.id), OWN.id];
      try { for (const id of ids) await syncCatalog(ctx, book, id); toast('Artikels voor werknemers bijgewerkt', 'ok'); } catch (err) { toast(err.message, 'err'); }
      e.target.disabled = false;
    };
    view.querySelectorAll('[data-import]').forEach((inp) => inp.onchange = () => {
      const file = inp.files[0];
      if (file) importFile(file, inp.dataset.import, inp.dataset.name);
      inp.value = '';
    });
    // een bestand op een leverancier slepen = inlezen voor die leverancier; elders op de kaart = vragen welke
    view.querySelectorAll('.drop-zone-row').forEach((li) => {
      const inp = li.querySelector('[data-import]');
      dropFile(li, (file) => importFile(file, inp.dataset.import, inp.dataset.name));
    });
    dropFile(view.querySelector('#plCard'), askSupplier);
    // nieuwe leverancier: meteen in de lijst, klaar om in te lezen
    view.querySelector('#plNewSup').onsubmit = async (e) => {
      e.preventDefault();
      const name = e.target.elements.n.value.trim();
      if (!name) return;
      const id = toSupplierId(name);
      if (suppliersOf(book.cfg).some((s) => s.id === id)) return toast(`${name} staat er al.`, 'err');
      try { await book.change((c) => { c.suppliers[id] = { name }; }); toast(`${name} toegevoegd. Lees nu de prijslijst in.`, 'ok'); draw(); } catch (err) { toast(err.message, 'err'); }
    };
    // instellingen van een leverancier: naam, korting, wissen
    view.querySelectorAll('[data-edit]').forEach((b) => b.onclick = () => { editing = editing === b.dataset.edit ? null : b.dataset.edit; draw(); });
    view.querySelectorAll('[data-browse]').forEach((b) => b.onclick = () => {
      browse = b.dataset.browse; page = 0; query = ''; draw();
      view.querySelector('#plResults').scrollIntoView({ block: 'start', behavior: 'smooth' });
    });
    const form = view.querySelector('form.pl-sup');
    if (form) {
      const id = form.dataset.sup;
      form.querySelector('[data-act=sup-close]').onclick = () => { editing = null; draw(); };
      form.onsubmit = async (e) => {
        e.preventDefault();
        const name = form.elements.name.value.trim();
        const d = form.elements.discount.value.trim() ? num(form.elements.discount.value) : null;
        const mg = form.elements.margin.value.trim() ? num(form.elements.margin.value) : null;
        if (!name) return toast('Geef een naam.', 'err');
        if (form.elements.discount.value.trim() && (d === null || d < 0 || d >= 100)) return toast('Vul een korting tussen 0 en 100 % in.', 'err');
        if (form.elements.margin.value.trim() && (mg === null || mg < 0)) return toast('Vul een geldige marge in.', 'err');
        const renamed = name !== (book.cfg.suppliers?.[id]?.name ?? SUPPLIERS.find((s) => s.id === id)?.name);
        try {
          await book.change((c) => { c.suppliers[id] = { ...(c.suppliers[id] ?? {}), name, discount: d, margin: mg }; });
          editing = null; toast('Bewaard', 'ok'); draw();
          if (renamed) await publish(id);
        } catch (err) { toast(err.message, 'err'); }
      };
      form.querySelector('[data-act=sup-del]')?.addEventListener('click', async () => {
        const name = book.cfg.suppliers?.[id]?.name ?? id;
        if (!(await confirmDialog({ title: `${name} wissen?`, text: 'De leverancier verdwijnt uit de lijst en werknemers zien de artikels niet meer. Het bestand met de prijslijst blijft op OneDrive staan.', ok: 'Wissen', cancel: 'Annuleren' }))) return;
        try {
          await book.change((c) => { c.suppliers[id] = { ...(c.suppliers[id] ?? {}), deleted: true }; });
          delete book.lists[id];
          editing = null; draw();
          if (ctx.catalogDelete) await ctx.catalogDelete(id);
          toast(`${name} gewist`, 'ok');
        } catch (err) { toast(err.message, 'err'); }
      });
    }
  };
  draw();

  // eenmalig: een Cebeo-lijst van vroeger krijgt de vaste eenheden (st, of m voor kabels en kabelgoten)
  const cb = book.lists.cebeo;
  if (cb?.items?.length && applyUnits(cb.items, 'cebeo', book.cfg.edits).changed) {
    try {
      let n = 0;
      await book.changeList('cebeo', supName('cebeo'), (l) => { const r = applyUnits(l.items, 'cebeo', book.cfg.edits); l.items = r.items; n = r.changed; });
      draw();
      toast(`Eenheid aangepast bij ${n.toLocaleString('nl-BE')} Cebeo-artikel(s): st, of m voor kabels en kabelgoten`, 'ok');
      await publish('cebeo');
    } catch (e) { toast(`Eenheden niet aangepast: ${e.message}`, 'err'); }
  }
}

/**
 * Venster: één artikel uit een prijslijst aanpassen (omschrijving, eenheid, prijs, marge) of verwijderen.
 * Een eigen omschrijving of eenheid en een verwijdering worden onthouden in cfg.edits, zodat een nieuwe
 * prijslijst ze niet terugzet. Geeft true terug als er iets bewaard werd.
 */
function editItemDialog(book, supplier, code, supplierName) {
  return new Promise((resolve) => {
    const item = book.lists[supplier]?.items.find((x) => x[0] === code);
    if (!item) { resolve(false); return; }
    const key = priceKey(supplier, code);
    const p = priceOf(book.cfg, supplier, item);
    const own = book.cfg.margins?.[key];
    const hasNet = item[3] != null;
    const hasList = item[4] != null;
    const wrap = document.createElement('div');
    wrap.className = 'modal-backdrop';
    wrap.innerHTML = `<form class="modal pl-edit" role="dialog" aria-modal="true" aria-labelledby="plEditT">
      <h2 id="plEditT">Artikel aanpassen</h2>
      <p class="muted small">${esc(supplierName)} · code ${esc(code)}${item[5] ? ` · ${esc(item[5])}` : ''}${item[6] ? ` · ref ${esc(item[6])}` : ''}</p>
      <div class="form-grid">
        <label style="grid-column:1/-1"><span>Omschrijving</span><input name="desc" value="${esc(item[1])}" autocomplete="off" required></label>
        <label><span>Eenheid</span><input name="unit" value="${esc(item[2])}" placeholder="st, m, …" autocomplete="off"></label>
        ${hasNet || !hasList ? `<label><span>Aankoopprijs (€)</span><input name="net" inputmode="decimal" value="${nl(item[3])}" autocomplete="off" required></label>`
          : `<label><span>Aankoopprijs</span><input value="${esc(eur(p.net))}" disabled title="Lijstprijs min de korting van de leverancier"></label>`}
        ${hasList ? `<label><span>Verkoopprijs / lijstprijs (€)</span><input name="list" inputmode="decimal" value="${nl(item[4])}" autocomplete="off" required></label>` : ''}
        <label><span>Marge (%)${info('Leeg = de standaardmarge, of bij een lijst met verkoopprijzen de prijs uit de lijst.')}</span><input name="margin" inputmode="decimal" value="${nl(own)}" placeholder="${nl(Math.round(p.margin * 10) / 10)}" autocomplete="off"></label>
      </div>
      <p class="muted small">Een aangepaste omschrijving of eenheid blijft behouden als je later een nieuwe prijslijst inleest; de prijs wordt dan wel bijgewerkt.</p>
      <div class="row modal-actions"><button type="button" class="link danger" data-a="del">Verwijderen</button><span style="flex:1"></span>
        <button type="button" class="secondary" data-a="x">Annuleren</button><button class="primary">Bewaren</button></div></form>`;
    const f = wrap.querySelector('form');
    const close = (v) => { wrap.remove(); document.removeEventListener('keydown', onKey); resolve(v); };
    const onKey = (e) => { if (e.key === 'Escape') close(false); };
    document.addEventListener('keydown', onKey);
    wrap.addEventListener('click', (e) => { if (e.target === wrap) close(false); });
    f.querySelector('[data-a=x]').onclick = () => close(false);
    f.querySelector('[data-a=del]').onclick = async () => {
      wrap.style.display = 'none';
      const ok = await confirmDialog({ title: 'Artikel verwijderen?', text: `"${item[1] || code}" verdwijnt uit ${supplierName}. Ook bij een nieuwe prijslijst komt het niet terug.`, ok: 'Verwijderen', cancel: 'Annuleren' });
      wrap.style.display = '';
      if (!ok) return;
      try {
        await book.changeList(supplier, supplierName, (l) => { l.items = l.items.filter((x) => x[0] !== code); });
        await book.change((c) => { c.edits = { ...(c.edits ?? {}), [key]: { removed: true } }; delete c.margins[key]; });
        toast('Artikel verwijderd', 'ok');
        close(true);
      } catch (err) { toast(err.message, 'err'); }
    };
    f.onsubmit = async (e) => {
      e.preventDefault();
      const el = f.elements;
      const desc = el.desc.value.trim();
      const unit = el.unit.value.trim();
      const net = el.net ? num(el.net.value) : undefined;
      const list = el.list ? num(el.list.value) : undefined;
      const margin = el.margin.value.trim() ? num(el.margin.value) : null;
      if (!desc) return toast('Geef een omschrijving.', 'err');
      if (net !== undefined && (net === null || net < 0)) return toast('Vul een geldige aankoopprijs in.', 'err');
      if (list !== undefined && (list === null || list < 0)) return toast('Vul een geldige verkoopprijs in.', 'err');
      if (el.margin.value.trim() && margin === null) return toast('Vul een geldige marge in.', 'err');
      const renamed = desc !== item[1] || unit !== item[2];
      try {
        await book.changeList(supplier, supplierName, (l) => {
          l.items = l.items.map((x) => {
            if (x[0] !== code) return x;
            return makeItem(x[0], desc, unit, net !== undefined ? net : x[3], list !== undefined ? list : x[4], x[5], x[6]);
          });
        });
        await book.change((c) => {
          if (margin === null) delete c.margins[key]; else c.margins[key] = margin;
          if (renamed) c.edits = { ...(c.edits ?? {}), [key]: { desc, unit } };
        });
        toast('Artikel bewaard', 'ok');
        close(true);
      } catch (err) { toast(err.message, 'err'); }
    };
    document.body.append(wrap);
    f.elements.desc.focus();
  });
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

/** Cebeo: actuele aankoopprijzen ophalen via de webservice (ArticleGet), verschil tonen, dan pas bewaren */
async function cebeoFlow(box, book, ctx, done) {
  const ID = 'cebeo';
  const list = await book.list(ID);
  const codes = [...new Set((list?.items ?? []).map((x) => String(x[0]).trim()))];
  const valid = codes.filter((c) => /^\d{1,7}$/.test(c));
  if (!valid.length) {
    box.innerHTML = `<div class="pl-import"><p class="warn-text">Geen enkel artikel in de Cebeo-lijst heeft een Cebeo-artikelnummer (enkel cijfers, bv. 169509). Lees de lijst in met de kolom van het Cebeo-nummer als artikelcode.</p>
      <div class="row"><button type="button" class="secondary" data-act="plcancel">Sluiten</button></div></div>`;
    box.querySelector('[data-act=plcancel]').onclick = () => { box.innerHTML = ''; };
    return;
  }
  const prices = [];
  const missing = [];
  const STEP = 500;
  try {
    for (let i = 0; i < valid.length; i += STEP) {
      box.innerHTML = `<div class="pl-import"><p class="muted">Prijzen ophalen bij Cebeo… ${Math.min(i + STEP, valid.length).toLocaleString('nl-BE')} van ${valid.length.toLocaleString('nl-BE')}</p></div>`;
      const r = await ctx.cebeoPrices(valid.slice(i, i + STEP));
      prices.push(...(r.items ?? []));
      missing.push(...(r.missing ?? []));
    }
  } catch (e) {
    box.innerHTML = `<div class="pl-import"><div class="error">${esc(e.message)}</div><div class="row"><button type="button" class="secondary" data-act="plcancel">Sluiten</button></div></div>`;
    box.querySelector('[data-act=plcancel]').onclick = () => { box.innerHTML = ''; };
    return;
  }
  const before = list.items;
  const after = applyNetPrices(before, prices);
  const diff = compareItems(before, after);
  const top = [...diff.changed.slice(0, 8), ...diff.changed.slice(-3).filter((x) => x.pct < 0 && !diff.changed.slice(0, 8).includes(x))];
  const other = codes.length - valid.length;
  box.innerHTML = `<div class="pl-import"><h3>Cebeo: actuele prijzen${info('Enkel de aankoopprijs verandert. Omschrijving, eenheid en je eigen marges blijven zoals ze zijn. Artikels die Cebeo niet kent, blijven ongewijzigd.')}</h3>
    <p><b>${diff.changed.length.toLocaleString('nl-BE')}</b> prijs gewijzigd · <b>${(prices.length - diff.changed.length).toLocaleString('nl-BE')}</b> ongewijzigd${missing.length ? ` · <b>${missing.length}</b> niet gevonden bij Cebeo` : ''}${other ? ` · <b>${other}</b> zonder Cebeo-nummer (overgeslagen)` : ''}.</p>
    ${top.length ? `<details class="pl-changes" open><summary>Grootste wijzigingen</summary><ul>${top.map((x) => `<li>${esc(x.desc || x.code)}: ${eur(x.old)} → ${eur(x.net)} <b class="${x.pct > 0 ? 'danger' : 'ok-text'}">${x.pct > 0 ? '+' : ''}${x.pct?.toLocaleString('nl-BE') ?? ''} %</b></li>`).join('')}</ul></details>` : ''}
    ${missing.length ? `<details class="pl-changes"><summary>Niet gevonden bij Cebeo</summary><p class="muted small">${missing.slice(0, 50).map(esc).join(', ')}${missing.length > 50 ? ' …' : ''}</p></details>` : ''}
    <div class="row"><button type="button" class="primary" data-act="plsave" ${diff.changed.length ? '' : 'disabled'}>Bewaren</button><button type="button" class="secondary" data-act="plcancel">${diff.changed.length ? 'Annuleren' : 'Sluiten'}</button></div></div>`;
  box.querySelector('[data-act=plcancel]').onclick = () => { box.innerHTML = ''; };
  box.querySelector('[data-act=plsave]').onclick = async (e) => {
    e.target.disabled = true;
    e.target.textContent = 'Bewaren…';
    try {
      // opnieuw toepassen op de lijst zoals ze nu op OneDrive staat
      const saved = await book.changeList(ID, 'Cebeo', (l) => { l.items = applyNetPrices(l.items, prices); l.pricesAt = Date.now(); });
      await book.change((c) => { c.suppliers[ID] = { ...(c.suppliers[ID] ?? {}), name: c.suppliers[ID]?.name || 'Cebeo', count: saved.items.length }; });
      toast(`${diff.changed.length} Cebeo-prijzen bijgewerkt`, 'ok');
      box.innerHTML = '';
      done(ID);
    } catch (err) { toast(err.message, 'err'); e.target.disabled = false; e.target.textContent = 'Bewaren'; }
  };
  box.scrollIntoView({ block: 'start', behavior: 'smooth' });
}

/** Prijslijst inlezen: kolommen kiezen, voorbeeld en verschil tonen, dan pas bewaren */
async function importFlow(box, book, file, supplierId, supplierName, done) {
  if (/\.xls$/i.test(file.name)) {
    box.innerHTML = '<div class="error">Dit is een oud Excel-bestand (.xls). Open het in Excel en bewaar het als <b>Excel-werkmap (.xlsx)</b>, of als CSV. Lees dat bestand dan in.</div>';
    return;
  }
  box.innerHTML = '<p class="muted">Bestand lezen…</p>';
  const rows = (await readTable(file)).filter((r) => r && r.length);
  if (rows.length < 2) { box.innerHTML = '<div class="error">Het bestand bevat geen tabel.</div>'; return; }
  const start = headerRow(rows);
  const header = rows[start].map((x) => String(x ?? '').trim());
  const saved = supplierId ? book.cfg.suppliers[supplierId]?.map : null;
  // bewaarde kolomkeuze van deze leverancier, als de kolomnamen nog kloppen; een nieuw bestand met andere
  // kolommen (bv. een nieuwe export van Cebeo): opnieuw raden, je kan elke kolom zelf nog kiezen
  let map = saved && saved.headerSig === header.join('|') ? { ...guessColumns(header), ...saved } : guessColumns(header);
  let replace = false; // true = enkel de artikels uit dit bestand houden
  const prevFile = supplierId ? book.lists[supplierId]?.file ?? book.cfg.suppliers?.[supplierId]?.file : null;
  const opts = (sel, optional) => `${optional ? '<option value="-1">— geen —</option>' : '<option value="-1">— kies —</option>'}${header.map((h, i) => `<option value="${i}" ${i === sel ? 'selected' : ''}>${esc(h || `Kolom ${i + 1}`)}</option>`).join('')}`;
  const render = async () => {
    map.sale ??= -1;
    const { items, skipped } = map.code >= 0 && (map.net >= 0 || map.sale >= 0) ? buildItems(rows, map, start + 1) : { items: [], skipped: 0 };
    const disc = book.cfg.suppliers?.[supplierId]?.discount;
    const prevList = supplierId ? await book.list(supplierId) : null;
    const diff = compareItems(prevList?.items ?? [], items);
    const top = [...diff.changed.slice(0, 8), ...diff.changed.slice(-3).filter((x) => x.pct < 0 && !diff.changed.slice(0, 8).includes(x))];
    box.innerHTML = `<div class="pl-import">
      <h3>${esc(file.name)}</h3>
      <div class="form-grid">
        ${supplierId ? '' : '<label><span>Naam leverancier</span><input id="plName" placeholder="bv. Rexel" autocomplete="off"></label>'}
        <label><span>Artikelcode</span><select data-col="code" data-native>${opts(map.code)}</select></label>
        <label><span>Omschrijving</span><select data-col="desc" data-native>${opts(map.desc, true)}</select></label>
        <label><span>Aankoopprijs (netto)${info('Wat jij betaalt, bv. de nettoprijs bij Cebeo. De verkoopprijs = aankoop + marge.')}</span><select data-col="net" data-native>${opts(map.net, true)}</select></label>
        <label><span>Verkoopprijs (bruto)${info('De lijst- of brutoprijs, bv. bij Loxone. Die wordt de verkoopprijs. Staat er geen aankoopprijs in het bestand, dan rekent de app die uit met je korting.')}</span><select data-col="sale" data-native>${opts(map.sale, true)}</select></label>
        ${map.sale >= 0 && map.net < 0 ? `<label><span>Korting op de verkoopprijs (%)${info('Je vaste korting bij deze leverancier. Daarmee rekent de app je aankoopprijs uit voor de nacalculatie. Later aan te passen met ⚙︎ bij de leverancier.')}</span><input id="plDisc" inputmode="decimal" value="${nl(disc)}" placeholder="bv. 30" autocomplete="off"></label>` : ''}
        <label><span>Eenheid</span><select data-col="unit" data-native>${opts(map.unit, true)}</select></label>
        <label><span>Prijs per (aantal)${info('Bv. kabel aan een prijs per 100 m. De app rekent om naar de prijs per stuk of meter.')}</span><select data-col="per" data-native>${opts(map.per, true)}</select></label>
        <label><span>Merk / producent${info('Bv. de kolom "Brand NL" bij Cebeo. Zoek je op "wibe", dan vind je alle artikels van dat merk.')}</span><select data-col="brand" data-native>${opts(map.brand ?? -1, true)}</select></label>
        <label><span>Productref${info('De referentie van de producent, bv. GV2ME10. Ook daarop kan je zoeken.')}</span><select data-col="ref" data-native>${opts(map.ref ?? -1, true)}</select></label>
      </div>
      ${prevList?.items.length ? `<fieldset class="pl-mode"><legend>Huidige lijst${prevFile ? ` (${esc(prevFile)})` : ''}: ${prevList.items.length.toLocaleString('nl-BE')} artikels</legend>
        <label><input type="radio" name="plMode" value="merge" ${replace ? '' : 'checked'}> Bijwerken: artikels uit dit bestand bijwerken of toevoegen, de andere blijven staan</label>
        <label><input type="radio" name="plMode" value="replace" ${replace ? 'checked' : ''}> Vervangen: enkel de artikels uit dit nieuwe bestand houden${info('Voor een volledig nieuwe prijslijst van de leverancier. Artikels die niet meer in het bestand staan, verdwijnen. Je eigen marges per artikel blijven bewaard.')}</label></fieldset>` : ''}
      ${items.length ? `<p><b>${items.length.toLocaleString('nl-BE')}</b> artikels in het bestand${skipped ? ` · ${skipped} rij(en) overgeslagen (geen code of prijs)` : ''}.</p>
        <div class="table-wrap"><table class="pl-table"><thead><tr><th>Code</th><th>Omschrijving</th><th>Eenheid</th><th class="num">Aankoop</th><th class="num">Verkoop</th></tr></thead>
        <tbody>${items.slice(0, 5).map((x) => `<tr><td>${esc(x[0])}</td><td>${esc(x[1])}</td><td>${esc(x[2])}</td><td class="num">${x[3] == null ? '<small class="muted">via korting</small>' : eur(x[3])}</td><td class="num">${x[4] == null ? '<small class="muted">+ marge</small>' : eur(x[4])}</td></tr>`).join('')}</tbody></table></div>
        ${prevList?.items.length ? `<p class="pl-diff"><b>${diff.added}</b> nieuw · <b>${diff.changed.length}</b> prijs gewijzigd · <b>${diff.kept}</b> niet in dit bestand (${replace ? '<b class="danger">verdwijnen</b>' : 'blijven staan'}).</p>
          ${top.length ? `<details class="pl-changes"><summary>Grootste wijzigingen</summary><ul>${top.map((x) => `<li>${esc(x.desc || x.code)}: ${eur(x.old)} → ${eur(x.net)} <b class="${x.pct > 0 ? 'danger' : 'ok-text'}">${x.pct > 0 ? '+' : ''}${x.pct?.toLocaleString('nl-BE') ?? ''} %</b></li>`).join('')}</ul></details>` : ''}` : ''}`
        : '<p class="warn-text">Kies de kolom met de artikelcode en minstens één prijs (aankoop of verkoop).</p>'}
      <div class="row"><button type="button" class="primary" data-act="plsave" ${items.length ? '' : 'disabled'}>Bewaren</button><button type="button" class="secondary" data-act="plcancel">Annuleren</button></div></div>`;
    box.querySelectorAll('[data-col]').forEach((s) => s.onchange = () => { map = { ...map, [s.dataset.col]: Number(s.value) }; render(); });
    box.querySelectorAll('input[name=plMode]').forEach((r) => r.onchange = () => { replace = r.value === 'replace' && r.checked; render(); });
    box.querySelector('[data-act=plcancel]').onclick = () => { box.innerHTML = ''; };
    box.querySelector('[data-act=plsave]').onclick = async (e) => {
      let id = supplierId;
      let name = supplierName;
      if (!id) {
        name = box.querySelector('#plName').value.trim();
        if (!name) return toast('Geef de naam van de leverancier.', 'err');
        id = toSupplierId(name);
      }
      const discIn = box.querySelector('#plDisc');
      const d = discIn?.value.trim() ? num(discIn.value) : undefined;
      if (discIn?.value.trim() && (d === null || d < 0 || d >= 100)) return toast('Vul een korting tussen 0 en 100 % in.', 'err');
      e.target.disabled = true;
      e.target.textContent = 'Bewaren…';
      try {
        // zelf aangepaste omschrijvingen en verwijderde artikels blijven zoals ze waren
        if (replace && diff.kept && !(await confirmDialog({ title: 'Lijst vervangen?', text: `${diff.kept.toLocaleString('nl-BE')} artikel(s) die niet in ${file.name} staan, verdwijnen uit ${name}. Werknemers vinden ze dan ook niet meer.`, ok: 'Vervangen', cancel: 'Annuleren' }))) {
          e.target.disabled = false; e.target.textContent = 'Bewaren'; return;
        }
        const saved2 = await book.changeList(id, name, (l) => { l.items = applyUnits(applyEdits(replace ? items : mergeItems(l.items, items), id, book.cfg.edits), id, book.cfg.edits).items; l.file = file.name; l.importedAt = Date.now(); });
        // naam, korting en andere instellingen van de leverancier behouden
        await book.change((c) => { c.suppliers[id] = { ...(c.suppliers[id] ?? {}), name, deleted: false, ...(d !== undefined ? { discount: d } : {}), map: { ...map, headerSig: header.join('|') }, importedAt: Date.now(), file: file.name, count: saved2.items.length }; });
        toast(`Prijslijst ${name} bijgewerkt (${items.length} artikels)`, 'ok');
        done(id);
      } catch (err) { toast(err.message, 'err'); e.target.disabled = false; e.target.textContent = 'Bewaren'; }
    };
  };
  await render();
  box.scrollIntoView({ block: 'start', behavior: 'smooth' });
}

/** Beheer → Instellingen → OneDrive-mappen: facturen (per jaar/kwartaal), offertes, prijzen en tarieven */
export async function foldersView(view, ctx, { loadRegs } = {}) {
  const drive = ctx.officeDrive?.();
  if (!drive) { view.innerHTML = '<section class="card"><p class="warn-text">Dit toestel heeft geen beheerrechten op de server.</p></section>'; return; }
  view.innerHTML = '<p class="muted">Laden…</p>';
  let folders;
  try { folders = await ctx.msFolders(); } catch (e) { view.innerHTML = `<div class="card error">${esc(e.message)}</div>`; return; }
  const kinds = [
    ['facturen', '🧾 Facturen', 'De factuurbijlagen. De app maakt zelf een map per jaar met daarin Q1 tot Q4, volgens de factuurdatum.'],
    ['offertes', '📄 Offertes', 'Offertes en de nacalculatie van projecten op offerte.'],
    ['prijzen', '🏷 Prijzen en tarieven', 'Prijslijsten, marges en tarieven. Enkel voor het beheer.'],
    ['projecten', '🏗 Projecten', 'Per klant een map, daarin per project een map "projectnummer naam" met ToDo.html, Urenlijst.html, Foto\'s en Foto\'s materiaal. Afgesloten projecten schuiven naar _Afgewerkt. Bovenaan Overzicht projecten.html. De server werkt dit om de 5 minuten bij.'],
    ['urenlijsten', '🕒 Urenlijsten', 'Per bevestigde dag een urenlijst per werknemer, in een map per jaar en maand. Leeg laten = de map _Urenlijsten in de map Projecten.'],
  ];
  // per gekozen map: bestaat ze, en het webadres (Openen in OneDrive); meteen ook welk account gekoppeld is
  const infos = Object.fromEntries(await Promise.all(kinds.map(async ([k]) => [k, folders[k] ? await drive.browse(folders[k]).catch(() => null) : null])));
  const account = Object.values(infos).find((x) => x?.account)?.account ?? (await drive.browse('').catch(() => null))?.account ?? null;
  view.innerHTML = `<section class="card"><p class="muted">Kies per soort een map op ${account ? `de OneDrive van <b>${esc(account)}</b>` : 'de gekoppelde OneDrive'}, onder <b>Mijn bestanden</b>. Werknemers hebben hier nooit toegang toe.</p>
    <ul class="pl-list">${kinds.map(([k, l, help]) => `<li><b>${l}</b>${info(help)}<span class="muted small">${folders[k] ? `${pathLabel(folders[k])}${infos[k]?.missing ? ' <span class="warn-text">(bestaat niet meer)</span>' : ''}${infos[k]?.notebook ? '<br><span class="error-text">⚠ Dit is een OneNote-notitieblok, geen gewone map. Bestanden zijn hier moeilijk terug te vinden: kies een gewone map.</span>' : ''}${infos[k]?.webUrl ? ` · <a href="${esc(infos[k].webUrl)}" target="_blank" rel="noopener">Openen in OneDrive ↗</a>` : ''}` : 'nog niet gekozen'}</span>
      <button type="button" class="btn secondary small" data-pick="${k}">${folders[k] ? 'Wijzigen' : 'Kiezen…'}</button></li>`).join('')}</ul>
    ${folders.facturen ? `<p class="muted small">Voorbeeld: een factuur van 15 november 2026 komt in <code>${esc(folders.facturen)}/2026/Q4</code>.</p>` : ''}</section>
    ${folders.projecten && ctx.filesBackfill ? `<section class="card"><h2>Bestaande gegevens naar de projectmappen</h2>
      <p class="muted">Nieuwe foto's, ToDo's en bevestigde dagen gaan vanzelf naar OneDrive. Wat er al was, zet je hier één keer mee in: alle foto's en ToDo's, en de bevestigde dagen vanaf de gekozen datum.</p>
      <div class="row"><label><span>Urenlijsten vanaf</span><input type="date" name="bfFrom" value="${today().slice(0, 7)}-01"></label>
      <button type="button" class="secondary" data-act="backfill">Nu doorzetten</button></div><div id="bfOut"></div></section>` : ''}`;
  view.querySelector('[data-act=backfill]')?.addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    const out = view.querySelector('#bfOut');
    const from = view.querySelector('[name=bfFrom]').value || today();
    btn.disabled = true;
    try {
      out.innerHTML = '<p class="muted">Bevestigde dagen ophalen…</p>';
      const regs = loadRegs ? await loadRegs(from, today()) : [];
      const sel = regs.map((r) => ({ ...r, days: Object.fromEntries(Object.entries(r.days ?? {}).filter(([d]) => d >= from)) }));
      const r = await ctx.filesBackfill({ regs: sel, progress: (t) => { out.innerHTML = `<p class="muted">${esc(t)}</p>`; } });
      out.innerHTML = `<p class="ok-text">✔ ${r.photos} foto's en ${r.days} urenlijst(en) doorgezet${r.fail ? `; ${r.fail} lukten niet (probeer later opnieuw)` : ''}. De server werkt de mappen en het overzicht verder bij.</p>`;
    } catch (err) { out.innerHTML = `<div class="error">${esc(err.message)}</div>`; }
    btn.disabled = false;
  });
  view.querySelectorAll('[data-pick]').forEach((b) => b.onclick = async () => {
    const k = b.dataset.pick;
    const path = await pickFolder(drive, folders[k] || '', kinds.find((x) => x[0] === k)[1]);
    if (path == null) return;
    try { await ctx.saveMsFolders({ [k]: path }); toast('Map bewaard', 'ok'); } catch (e) { toast(e.message, 'err'); }
    foldersView(view, ctx);
  });
}

/** "Enautec/Offertes" → Mijn bestanden › Enautec › Offertes */
const pathLabel = (p) => ['Mijn bestanden', ...String(p).split('/').filter(Boolean)].map(esc).join(' › ');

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
        <p class="fp-acc muted small"></p>
        <p class="fp-path"><button type="button" class="link" data-go="">Mijn bestanden</button>${path.split('/').filter(Boolean).map((p, i, a) => ` › <button type="button" class="link" data-go="${esc(a.slice(0, i + 1).join('/'))}">${esc(p)}</button>`).join('')}</p>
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
        const dirs = r.items.filter((x) => x.folder || x.notebook);
        const ok = wrap.querySelector('[data-act=ok]');
        if (r.notebook && ok) ok.disabled = true;
        // wiens OneDrive is dit, en de map openen in OneDrive (nieuw tabblad)
        const acc = wrap.querySelector('.fp-acc');
        if (acc) acc.innerHTML = [r.account ? `OneDrive van <b>${esc(r.account)}</b>` : '', r.webUrl ? `<a href="${esc(r.webUrl)}" target="_blank" rel="noopener">Openen in OneDrive ↗</a>` : ''].filter(Boolean).join(' · ')
          + (path ? '' : '<br>Tip: maak hier een map, bv. <b>Enautec Uren</b>, met daarin Facturen, Offertes en Prijzen.');
        list.innerHTML = (r.notebook ? '<li class="error-text small">Dit is een OneNote-notitieblok. Kies een gewone map.</li>' : '') + (dirs.length ? dirs.map((x) => x.notebook
          ? `<li><span class="fp-dir muted" title="OneNote-notitieblok: kan niet gekozen worden">📓 ${esc(x.name)} <span class="small">(OneNote-notitieblok)</span></span></li>`
          : `<li><button type="button" class="fp-dir" data-dir="${esc(x.name)}">📁 ${esc(x.name)}<span class="chev" aria-hidden="true">›</span></button></li>`).join('')
          : `<li class="muted small">${r.missing ? 'Deze map bestaat (nog) niet.' : 'Geen submappen.'}</li>`);
        list.querySelectorAll('[data-dir]').forEach((b) => b.onclick = () => { path = path ? `${path}/${b.dataset.dir}` : b.dataset.dir; draw(); });
      } catch (e) { list.innerHTML = `<li class="error">${esc(e.message)}</li>`; }
    };
    wrap.addEventListener('click', (e) => { if (e.target === wrap) close(null); });
    draw();
  });
}
