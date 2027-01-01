// Factuurbijlage voor projecten in regie: uren per soort werk, verplaatsing, km en materiaal met prijzen.
// Concept → nakijken en aanpassen → afronden: PDF-bijlage en materiaallijst (met prijzen) en urenlijst (zonder prijzen)
// naar OneDrive in <map facturen>/<jaar>/Q<kwartaal> volgens de factuurdatum. Enkel voor het beheer.
import { esc, info, toast, alive, projectLabel, suggestOn, unitOr } from './ui.js';
import { parseNeedLine } from './needs.js';
import { today, localTime, fmtDate, isDate, datesBetween, shiftDate } from './time.js';
import { workTypeName, workTypesOf, isDone } from './projects.js';
import { KINDS } from './engine.js';
import { invoiceFolder } from './msdrive.js';
import { openBook, salePrice, marginOf, priceKey, round2, parseInput, searchItems, priceOf } from './prijzen.js';
import { confirmDialog } from './update.js';

export const WORK_KINDS = new Set(['werk', 'atelier']);
export const TRAVEL_KINDS = new Set(['verplaatsing', 'woon-werk', 'leverancier']);
const ATELIER_TYPE = 'elektrisch';
const norm = (s) => String(s ?? '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/\s+/g, ' ').trim();
const h2 = (min) => round2(min / 60);

// ---------- Berekenen (ook getest) ----------
/**
 * Uren van bevestigde dagen en al het gebruikte materiaal van één project in een periode.
 * Materiaal telt ook op een dag die (nog) niet bevestigd of als "niet gewerkt" aangeduid is: bv. materiaal dat het beheer bij het project toevoegde.
 * Open dagen met uren op dit project apart (die uren tellen nog niet mee).
 */
export function gatherProject(master, regs, pid, from, to) {
  const emp = new Map(alive(master.employees).map((e) => [e.username, e.name]));
  const p = master.projects.find((x) => x.id === pid);
  const dates = new Set(datesBetween(from, to));
  const segs = [];
  const mats = [];
  const open = [];
  for (const reg of regs) {
    for (const [date, d] of Object.entries(reg.days ?? {})) {
      if (!dates.has(date)) continue;
      // "niet gewerkt": geen uren, maar materiaal dat die dag bij het project kwam, telt wel
      const mine = d.status === 'nietgewerkt' ? [] : (d.segments ?? []).filter((s) => s.projectId === pid);
      const mm = (d.material ?? []).filter((x) => x.projectId === pid && !x.own);
      if (!mine.length && !mm.length) continue;
      const employee = emp.get(reg.username) ?? reg.username;
      // gekozen uit een prijslijst: leverancier en code mee (zo is de juiste prijs meteen gekend)
      for (const x of mm) mats.push({ date, employee, articleId: x.articleId ?? null, description: x.description ?? '', qty: Number(x.qty) || 0, unit: x.unit ?? '', code: x.code ?? null, supplier: x.supplier ?? null });
      if (d.status !== 'bevestigd') { if (mine.some((s) => s.kind !== 'pauze')) open.push({ date, employee }); continue; }
      for (const s of mine) {
        if (s.kind === 'pauze') continue;
        segs.push({ date, employee, start: s.start, end: s.end, kind: s.kind, workType: s.workType ?? p?.work_type ?? null, km: Number(s.km) || 0, note: s.note ?? '' });
      }
    }
  }
  const k = (r) => `${r.date}|${r.employee}|${r.start ?? ''}`;
  segs.sort((a, b) => k(a).localeCompare(k(b)));
  open.sort((a, b) => (a.date + a.employee).localeCompare(b.date + b.employee));
  return { segs, mats, open };
}

/** Uurregel waar een stuk werk bij hoort: 'atelier' of 'type:<soort werk>' */
export function hourKey(s, cfg) {
  const atelier = s.kind === 'atelier' && s.workType === ATELIER_TYPE && cfg.atelier != null;
  return atelier ? 'atelier' : `type:${s.workType ?? ''}`;
}

/** Uren per soort werk. Atelier-tarief enkel voor elektrische werken in het atelier. */
export function hourLines(master, segs, cfg) {
  const groups = new Map();
  for (const s of segs) {
    if (!WORK_KINDS.has(s.kind)) continue;
    const key = hourKey(s, cfg);
    const atelier = key === 'atelier';
    const g = groups.get(key) ?? { key, label: atelier ? 'Atelier' : (workTypeName(master, s.workType) || 'Werkuren'), min: 0, rate: atelier ? cfg.atelier : cfg.rates?.[s.workType] ?? null };
    g.min += Math.round((s.end - s.start) / 60000);
    groups.set(key, g);
  }
  return [...groups.values()].map((g) => ({ key: g.key, label: g.label, qty: h2(g.min), rate: g.rate }));
}

export function travelLines(segs, cfg) {
  let min = 0; let km = 0;
  for (const s of segs) {
    if (TRAVEL_KINDS.has(s.kind)) min += Math.round((s.end - s.start) / 60000);
    km += s.km || 0;
  }
  return { travel: { qty: h2(min), rate: cfg.travel ?? null }, km: { qty: Math.round(km * 10) / 10, rate: cfg.km ?? null } };
}

/** Materiaal samentellen per artikel (of per omschrijving + eenheid) */
export function matGroups(master, mats) {
  const arts = new Map((master.articles ?? []).map((a) => [a.id, a]));
  const groups = new Map();
  for (const m of mats) {
    const art = arts.get(m.articleId);
    const desc = (m.description || art?.name || '').trim();
    // gekozen uit een prijslijst (bij Dag): per leverancier + code, zo is de prijs meteen gekend
    const key = art ? `art:${art.id}` : m.code && m.supplier ? `cat:${m.supplier}|${m.code}` : `txt:${norm(desc)}|${norm(m.unit)}`;
    const g = groups.get(key) ?? { key, desc, unit: m.unit || art?.unit || '', code: art?.code ?? m.code ?? '', supplier: art ? null : m.supplier ?? null, qty: 0 };
    g.qty = round2(g.qty + m.qty);
    groups.set(key, g);
  }
  return [...groups.values()].sort((a, b) => a.desc.localeCompare(b.desc, 'nl'));
}

/**
 * Prijs zoeken: eerder gekoppeld, dan het gekozen artikel (leverancier + code), dan op artikelcode,
 * dan op exacte omschrijving. → { supplier, code, desc, unit, net, list, margin, sale } (zie priceOf)
 */
export function findPrice(cfg, lists, g) {
  const hit = (supplier, x) => ({ supplier, code: x[0], desc: x[1], unit: x[2], ...priceOf(cfg, supplier, x) });
  const get = (supplier, code) => { const x = lists[supplier]?.items.find((i) => i[0] === code); return x ? hit(supplier, x) : null; };
  const al = cfg.aliases?.[g.key];
  if (al) { const r = get(al.supplier, al.code); if (r) return r; }
  if (g.supplier && g.code) { const r = get(g.supplier, g.code); if (r) return r; }
  const ids = Object.keys(lists).filter((id) => lists[id]?.items?.length);
  if (g.code) for (const id of ids) { const r = get(id, g.code); if (r) return r; }
  const d = norm(g.desc);
  if (d) for (const id of ids) { const x = lists[id].items.find((i) => norm(i[1]) === d || norm(i[0]) === d); if (x) return hit(id, x); }
  return null;
}

export const lineAmount = (qty, rate) => (rate == null || qty == null ? 0 : round2(Number(qty) * Number(rate)));
export const matPrice = (l) => (l.net == null ? null : salePrice(l.net, l.margin));

/** Totalen van een concept */
export function totals(c) {
  const hours = round2(c.hours.reduce((t, l) => t + lineAmount(l.qty, l.rate), 0));
  const travel = round2(lineAmount(c.travel.qty, c.travel.rate) + lineAmount(c.km.qty, c.km.rate));
  const material = round2(c.mats.reduce((t, l) => t + lineAmount(l.qty, matPrice(l)), 0));
  return { hours, travel, material, total: round2(hours + travel + material) };
}

/** Concept opbouwen uit de verzamelde gegevens, de tarieven en de prijslijsten */
export function buildConcept(master, data, cfg, lists) {
  const { travel, km } = travelLines(data.segs, cfg);
  const mats = matGroups(master, data.mats).map((g) => {
    const match = findPrice(cfg, lists, g);
    // eenheid: zoals ingegeven, anders die van het gekoppelde artikel, anders st
    return { ...g, rawUnit: g.unit, unit: unitOr(g.unit, match?.unit), match, net: match?.net ?? null, margin: match ? match.margin : cfg.margin ?? 0 };
  });
  return { hours: hourLines(master, data.segs, cfg), travel, km, mats };
}

// ---------- Concept bewaren en later afwerken ----------
// Een concept bewaart enkel wat je zelf aanpaste (ov). Bij het openen wordt het concept opnieuw opgebouwd uit
// de bevestigde uren (zo komen nieuwe dagen mee) en daarna komen je aanpassingen er weer op.
/** Sleutel van één stuk werk (om het soort werk ervan te onthouden) */
export const segKey = (s) => `${s.date}|${s.employee}|${s.start}`;
/** Gekozen soort werk toepassen op de uren; ook de urenlijst toont dan het nieuwe soort werk */
export function applySegTypes(data, segTypes = {}, segKinds = {}) {
  return { ...data, segs: data.segs.map((s) => {
    const k = segKey(s);
    if (!segTypes[k] && !segKinds[k]) return s;
    return { ...s, ...(segTypes[k] ? { workType: segTypes[k] } : {}), ...(segKinds[k] && WORK_KINDS.has(s.kind) ? { kind: segKinds[k] } : {}) };
  }) };
}
/** Keuze in de keuzelijst van een uurregel: een soort werk, of ATELIER (= aanrekenen aan het ateliertarief) */
export const ATELIER = '__atelier';
/** Alle uren van een uurregel een andere keuze geven (soort werk of atelier). Past ov.segTypes en ov.segKinds aan. */
export function setLineChoice(data, cfg, ov, lineKey, value) {
  const types = { ...(ov.segTypes ?? {}) };
  const kinds = { ...(ov.segKinds ?? {}) };
  for (const s of applySegTypes(data, ov.segTypes, ov.segKinds).segs) {
    if (!WORK_KINDS.has(s.kind) || hourKey(s, cfg) !== lineKey) continue;
    const k = segKey(s);
    if (value === ATELIER) { types[k] = ATELIER_TYPE; kinds[k] = 'atelier'; } else { types[k] = value; kinds[k] = 'werk'; }
  }
  ov.segTypes = types;
  ov.segKinds = kinds;
  return ov;
}
/** Alle uren van een uurregel een ander soort werk geven → nieuwe segTypes */
export function setLineType(data, cfg, segTypes, lineKey, workType) {
  const out = { ...segTypes };
  for (const s of applySegTypes(data, segTypes).segs) if (WORK_KINDS.has(s.kind) && hourKey(s, cfg) === lineKey) out[segKey(s)] = workType;
  return out;
}
/**
 * Concept opbouwen en de eigen aanpassingen erop zetten. → { data, concept }
 * ov: segTypes (soort werk), hours/mats per regel (aanpassingen of removed), travel, km,
 * extraHours [{ id, workType, label, qty, rate }] en extraMats [{ id, desc, unit, qty, net, margin, match }]: zelf toegevoegd.
 * Een verwijderde uurregel staat ook niet meer op de urenlijst.
 */
export function composeConcept(master, data0, cfg, lists, ov = {}) {
  const typed = applySegTypes(data0, ov.segTypes, ov.segKinds);
  const removed = (group) => new Set(Object.entries(ov[group] ?? {}).filter(([, v]) => v?.removed).map(([k]) => k));
  const goneH = removed('hours');
  const goneM = removed('mats');
  const data = { ...typed, segs: typed.segs.filter((s) => !(WORK_KINDS.has(s.kind) && goneH.has(hourKey(s, cfg)))) };
  const c = buildConcept(master, data, cfg, lists);
  c.hours.push(...(ov.extraHours ?? []).map((x) => ({ key: `extra:${x.id}`, extra: true, workType: x.workType ?? null, label: x.label || workTypeName(master, x.workType) || 'Werkuren', qty: x.qty ?? null, rate: x.rate !== undefined ? x.rate : cfg.rates?.[x.workType] ?? null })));
  c.mats = c.mats.filter((l) => !goneM.has(l.key));
  c.mats.push(...(ov.extraMats ?? []).map((x) => ({ key: `extra:${x.id}`, extra: true, desc: x.desc ?? '', unit: x.unit ?? '', code: x.match?.code ?? '', supplier: x.match?.supplier ?? null, qty: x.qty ?? null, net: x.net ?? null, margin: x.margin ?? cfg.margin ?? 0, match: x.match ?? null })));
  // eigen aanpassingen erop. Een zelf aangepast aantal vervalt als het geregistreerde aantal intussen veranderde
  // (bv. materiaal aangepast bij het project): dan geldt weer wat geregistreerd is.
  const apply = (l, src) => {
    const { removed: _r, base, ...o } = src ?? {};
    if (!l.extra) {
      l.baseQty = l.qty;
      l.origDesc = l.desc; // zoals geregistreerd (een eigen omschrijving komt in o.desc)
      if ('qty' in o && base !== undefined && base !== l.qty) delete o.qty;
    }
    Object.assign(l, o);
  };
  for (const l of c.hours) apply(l, ov.hours?.[l.key]);
  Object.assign(c.travel, ov.travel ?? {});
  Object.assign(c.km, ov.km ?? {});
  // nooit zonder eenheid; een zelf gekozen artikel kan een andere eenheid geven dan het gevonden artikel
  for (const l of c.mats) { apply(l, ov.mats?.[l.key]); l.unit = unitOr(l.rawUnit ?? l.unit, l.match?.unit); }
  c.removed = goneH.size + goneM.size;
  return { data, concept: c };
}
/** Regel verwijderen: een eigen regel verdwijnt, een regel uit de uren of het materiaal wordt gemarkeerd */
export function removeLine(ov, group, l) {
  const id = l.key.slice(6);
  if (l.extra) { const list = group === 'hours' ? 'extraHours' : 'extraMats'; ov[list] = (ov[list] ?? []).filter((x) => x.id !== id); delete ov[group]?.[l.key]; return ov; }
  ov[group] = { ...(ov[group] ?? {}), [l.key]: { ...(ov[group]?.[l.key] ?? {}), removed: true } };
  return ov;
}
/** Verwijderde regels terugzetten */
export function restoreLines(ov) {
  for (const g of ['hours', 'mats']) for (const [k, v] of Object.entries(ov[g] ?? {})) if (v?.removed) { const { removed: _r, ...o } = v; if (Object.keys(o).length) ov[g][k] = o; else delete ov[g][k]; }
  return ov;
}
/**
 * Zelf toegevoegde materiaalregel: een artikel uit de prijslijsten gekozen (zoals bij Materiaal gebruikt van een project).
 * Omschrijving, eenheid, prijs en marge komen van het artikel; een vooraan getypt aantal ("10 m kabel") gaat naar Aantal.
 */
export function pickExtraMat(ov, key, hit, qty = null) {
  ov.extraMats = (ov.extraMats ?? []).map((x) => (`extra:${x.id}` === key
    ? { ...x, desc: hit.desc || hit.code, unit: hit.unit || x.unit || '', match: hit, net: hit.net ?? null, margin: hit.margin, ...(qty != null ? { qty } : {}) } : x));
  if (ov.mats?.[key]) {
    const { match: _m, net: _n, margin: _g, ...rest } = ov.mats[key];
    if (qty != null) delete rest.qty;
    if (Object.keys(rest).length) ov.mats[key] = rest; else delete ov.mats[key];
  }
  return ov;
}
/** Omschrijving van een materiaalregel op deze factuur (terug naar de geregistreerde omschrijving = de aanpassing weg) */
export function setMatDesc(ov, key, desc, orig) {
  const cur = { ...(ov.mats?.[key] ?? {}) };
  if (desc === orig) delete cur.desc; else cur.desc = desc;
  ov.mats = { ...(ov.mats ?? {}) };
  if (Object.keys(cur).length) ov.mats[key] = cur; else delete ov.mats[key];
  return ov;
}
/** Toont het concept verplaatsing en km? Enkel als er verplaatsing of km is, of als je die zelf toevoegde. */
export const showTravel = (c, ov = {}) => !!(ov.showTravel || c.travel.qty || c.km.qty);

// ---------- Register van de facturen (OneDrive) ----------
const registerPath = (folders) => `${folders.facturen}/facturen.json`;
async function readRegister(drive, folders) {
  const r = await drive.readJson(registerPath(folders));
  return { list: r?.data?.invoices ?? [], eTag: r?.eTag ?? null };
}
let invMemo = null; // { at, p }
/** Alle factuurbijlagen uit het register (beheer); kort onthouden. [] zonder OneDrive of zonder map. */
export async function invoicesOf(ctx, { fresh = false } = {}) {
  const drive = ctx.officeDrive?.();
  if (!drive) return [];
  if (fresh || !invMemo || Date.now() - invMemo.at > 60000) {
    invMemo = { at: Date.now(), p: (async () => { const folders = await ctx.msFolders(); return folders.facturen ? (await readRegister(drive, folders)).list : []; })() };
    invMemo.p.catch(() => { invMemo = null; });
  }
  return invMemo.p;
}
async function addToRegister(drive, folders, entry) {
  for (let i = 0; i < 3; i++) {
    const { list, eTag } = await readRegister(drive, folders);
    try { await drive.writeJson(registerPath(folders), { invoices: [...list, entry] }, eTag); return; } catch (e) { if (!e.conflict) throw e; }
  }
  throw new Error('Het register van de facturen kon niet bijgewerkt worden. Probeer opnieuw.');
}

// ---------- Concepten (OneDrive, naast het register) ----------
const draftsPath = (folders) => `${folders.facturen}/concepten.json`;
async function readDrafts(drive, folders) {
  const r = await drive.readJson(draftsPath(folders));
  return { map: r?.data?.drafts ?? {}, eTag: r?.eTag ?? null };
}
/** Concepten per project aanpassen (fn(map)), met opnieuw proberen als het intussen elders gewijzigd werd */
async function changeDrafts(drive, folders, fn) {
  for (let i = 0; i < 3; i++) {
    const { map, eTag } = await readDrafts(drive, folders);
    fn(map);
    try { await drive.writeJson(draftsPath(folders), { drafts: map }, eTag); return map; } catch (e) { if (!e.conflict) throw e; }
  }
  throw new Error('Het concept kon niet bewaard worden. Probeer opnieuw.');
}
/** Alle concepten (per project) */
export async function draftsOf(ctx) {
  const drive = ctx.officeDrive?.();
  if (!drive) return {};
  const folders = await ctx.msFolders();
  return folders.facturen ? (await readDrafts(drive, folders)).map : {};
}

// ---------- PDF ----------
const JSPDF = 'https://cdn.jsdelivr.net/npm/jspdf@2.5.1/dist/jspdf.umd.min.js';
const AUTOTABLE = 'https://cdn.jsdelivr.net/npm/jspdf-autotable@3.8.2/dist/jspdf.plugin.autotable.min.js';
const loadScript = (src) => new Promise((ok, fail) => {
  if (document.querySelector(`script[src="${src}"]`)) { ok(); return; }
  const s = Object.assign(document.createElement('script'), { src });
  s.onload = ok; s.onerror = () => fail(new Error('PDF-module kon niet geladen worden (internet nodig).'));
  document.head.append(s);
});
export async function loadPdf() {
  if (!window.jspdf) await loadScript(JSPDF);
  if (!window.jspdf.jsPDF.API.autoTable) await loadScript(AUTOTABLE);
  return window.jspdf.jsPDF;
}
export async function logoPng() {
  try {
    const img = new Image();
    img.src = './logo.svg';
    await img.decode();
    const c = document.createElement('canvas');
    // klein houden: ~600 px breed volstaat voor 50 mm op papier
    const w0 = img.naturalWidth || 300; const h0 = img.naturalHeight || 80;
    c.width = 600; c.height = Math.round((600 * h0) / w0);
    c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
    return { data: c.toDataURL('image/png'), ratio: c.height / c.width };
  } catch { return null; }
}
// jsPDF kent geen smalle spaties: gewone spaties gebruiken
const eurPdf = (n) => new Intl.NumberFormat('nl-BE', { style: 'currency', currency: 'EUR' }).format(n ?? 0).replace(/[\u00a0\u202f]/g, ' ');
const numPdf = (n, d = 2) => Number(n ?? 0).toLocaleString('nl-BE', { minimumFractionDigits: d, maximumFractionDigits: d });
const dLong = (d) => fmtDate(d, { day: 'numeric', month: 'long', year: 'numeric' });

async function pdfHead(doc, cfg, title, info2) {
  const logo = await logoPng();
  let y = 16;
  if (logo) { doc.addImage(logo.data, 'PNG', 14, 10, 30, 30 * logo.ratio, 'logo', 'FAST'); y = 10 + 30 * logo.ratio + 6; }
  const co = cfg.company ?? {};
  doc.setFontSize(8.5); doc.setTextColor(90);
  const coLines = [co.name || 'Enautec', ...(co.address ? String(co.address).split('\n') : []), co.vat ? `Btw ${co.vat}` : '', [co.phone, co.email].filter(Boolean).join(' · ')].filter(Boolean);
  doc.text(coLines, 196, 14, { align: 'right' });
  doc.setTextColor(0); doc.setFontSize(16); doc.setFont('helvetica', 'bold');
  y = Math.max(y, 14 + coLines.length * 4) + 4;
  doc.text(title, 14, y);
  doc.setFont('helvetica', 'normal'); doc.setFontSize(10);
  doc.text(info2, 14, y + 7);
  return y + 7 + info2.length * 4.5 + 2;
}

/** PDF-bijlage met prijzen (excl. btw) */
export async function invoicePdf({ cfg, concept, customer, project, from, to, date }) {
  const jsPDF = await loadPdf();
  const doc = new jsPDF({ unit: 'mm', format: 'a4', compress: true });
  const cust = [customer?.name, customer?.street, [customer?.postcode, customer?.city].filter(Boolean).join(' '), customer?.vat ? `Btw ${customer.vat}` : ''].filter(Boolean);
  let y = await pdfHead(doc, cfg, 'Factuurbijlage', [`Klant: ${cust[0] ?? '—'}`, ...cust.slice(1).map((x) => `        ${x}`), `Project: ${project}`, `Periode: ${dLong(from)} tot ${dLong(to)}`, `Factuurdatum: ${dLong(date)}`]);
  const t = totals(concept);
  const table = (head, body, foot) => {
    doc.autoTable({ startY: y, head: [head], body, foot: foot ? [foot] : undefined, theme: 'striped', styles: { fontSize: 9, cellPadding: 1.6 },
      headStyles: { fillColor: [17, 17, 17] }, footStyles: { fillColor: [235, 235, 235], textColor: 0, fontStyle: 'bold' },
      columnStyles: { 0: { cellWidth: 82 } }, margin: { left: 14, right: 14 },
      didParseCell: (c) => { if (c.column.index > 0) c.cell.styles.halign = 'right'; } });
    y = doc.lastAutoTable.finalY + 6;
  };
  const hours = concept.hours.filter((l) => l.qty);
  if (hours.length) table(['Uren', 'Aantal', 'Tarief', 'Bedrag'], hours.map((l) => [l.label, `${numPdf(l.qty)} u`, eurPdf(l.rate), eurPdf(lineAmount(l.qty, l.rate))]), ['Subtotaal uren', '', '', eurPdf(t.hours)]);
  const tr = [];
  if (concept.travel.qty) tr.push(['Verplaatsing', `${numPdf(concept.travel.qty)} u`, eurPdf(concept.travel.rate), eurPdf(lineAmount(concept.travel.qty, concept.travel.rate))]);
  if (concept.km.qty) tr.push(['Kilometers', `${numPdf(concept.km.qty, 1)} km`, eurPdf(concept.km.rate), eurPdf(lineAmount(concept.km.qty, concept.km.rate))]);
  if (tr.length) table(['Verplaatsing', 'Aantal', 'Tarief', 'Bedrag'], tr, ['Subtotaal verplaatsing', '', '', eurPdf(t.travel)]);
  const mats = concept.mats.filter((l) => l.qty);
  if (mats.length) table(['Materiaal', 'Aantal', 'Eenheidsprijs', 'Bedrag'], mats.map((l) => [l.desc, `${numPdf(l.qty, l.qty % 1 ? 2 : 0)} ${l.unit}`.trim(), eurPdf(matPrice(l)), eurPdf(lineAmount(l.qty, matPrice(l)))]), ['Subtotaal materiaal', '', '', eurPdf(t.material)]);
  doc.autoTable({ startY: y, body: [['Totaal excl. btw', eurPdf(t.total)]], theme: 'plain', styles: { fontSize: 12, fontStyle: 'bold', halign: 'right' }, columnStyles: { 0: { cellWidth: 140 } }, margin: { left: 14, right: 14 } });
  return doc.output('blob');
}

/** Urenlijst zonder prijzen: elke regel per dag en werknemer */
export async function hoursPdf({ cfg, master, data, customer, project, from, to }) {
  const jsPDF = await loadPdf();
  const doc = new jsPDF({ unit: 'mm', format: 'a4', compress: true });
  const y = await pdfHead(doc, cfg, 'Urenlijst', [`Klant: ${customer?.name ?? '—'}`, `Project: ${project}`, `Periode: ${dLong(from)} tot ${dLong(to)}`]);
  const body = data.segs.map((s) => [fmtDate(s.date, { weekday: 'short', day: 'numeric', month: 'short' }), s.employee, `${localTime(s.start)}–${localTime(s.end)}`,
    WORK_KINDS.has(s.kind) ? `${workTypeName(master, s.workType) || 'Werk'}${s.kind === 'atelier' ? ' (atelier)' : ''}` : KINDS[s.kind] ?? s.kind,
    `${numPdf(h2(Math.round((s.end - s.start) / 60000)))} u`, s.km ? `${numPdf(s.km, 1)}` : '']);
  const work = round2(data.segs.filter((s) => WORK_KINDS.has(s.kind)).reduce((t, s) => t + h2(Math.round((s.end - s.start) / 60000)), 0));
  const trav = round2(data.segs.filter((s) => TRAVEL_KINDS.has(s.kind)).reduce((t, s) => t + h2(Math.round((s.end - s.start) / 60000)), 0));
  const km = round2(data.segs.reduce((t, s) => t + (s.km || 0), 0));
  doc.autoTable({ startY: y, head: [['Datum', 'Werknemer', 'Van–tot', 'Soort', 'Uren', 'Km']], body,
    foot: [['Totaal', '', '', `werk ${numPdf(work)} u · verpl. ${numPdf(trav)} u`, `${numPdf(round2(work + trav))} u`, km ? numPdf(km, 1) : '']],
    theme: 'striped', styles: { fontSize: 8.5, cellPadding: 1.4 }, headStyles: { fillColor: [17, 17, 17] }, footStyles: { fillColor: [235, 235, 235], textColor: 0, fontStyle: 'bold' },
    margin: { left: 14, right: 14 }, didParseCell: (c) => { if (c.column.index >= 4) c.cell.styles.halign = 'right'; } });
  return doc.output('blob');
}

/** Regels van de materiaallijst: het materiaal zoals in het concept (met je aanpassingen), met verkoopprijs en bedrag (— = nog geen prijs) */
export const materialRows = (concept) => concept.mats.filter((l) => l.qty).map((l) => [l.desc, numPdf(l.qty, l.qty % 1 ? 2 : 0), unitOr(l.unit),
  ...(l.net == null ? ['—', '—'] : [eurPdf(matPrice(l)), eurPdf(lineAmount(l.qty, matPrice(l)))])]);

/** Materiaallijst: enkel het gebruikte materiaal, met prijzen en het totaal (excl. btw), zoals op de factuurbijlage */
export async function materialPdf({ cfg, concept, customer, project, from, to }) {
  const jsPDF = await loadPdf();
  const doc = new jsPDF({ unit: 'mm', format: 'a4', compress: true });
  const y = await pdfHead(doc, cfg, 'Materiaallijst', [`Klant: ${customer?.name ?? '—'}`, `Project: ${project}`, `Periode: ${dLong(from)} tot ${dLong(to)}`]);
  doc.autoTable({ startY: y, head: [['Materiaal', 'Aantal', 'Eenheid', 'Eenheidsprijs', 'Bedrag']], body: materialRows(concept),
    foot: [['Totaal materiaal excl. btw', '', '', '', eurPdf(totals(concept).material)]], showFoot: 'lastPage',
    theme: 'striped', styles: { fontSize: 9, cellPadding: 1.6 }, headStyles: { fillColor: [17, 17, 17] }, footStyles: { fillColor: [235, 235, 235], textColor: 0, fontStyle: 'bold' },
    columnStyles: { 1: { cellWidth: 20 }, 2: { cellWidth: 20 }, 3: { cellWidth: 28 }, 4: { cellWidth: 28 } }, margin: { left: 14, right: 14 },
    didParseCell: (c) => { if ([1, 3, 4].includes(c.column.index)) c.cell.styles.halign = 'right'; } });
  return doc.output('blob');
}

// ---------- Scherm: Facturatie → Factuurbijlage ----------
const eur = (n) => (n == null ? '—' : new Intl.NumberFormat('nl-BE', { style: 'currency', currency: 'EUR' }).format(n));
const nl = (v) => (v == null ? '' : String(v).replace('.', ','));
const safeName = (s) => String(s ?? '').replace(/[\\/:*?"<>|#%]+/g, '-').replace(/\s+/g, ' ').trim().slice(0, 80);
let form = null; // onthouden tussen het hertekenen: { pid, from, to, date }
let preset = null; // { pid, from } vanuit Te factureren
/** Factuurbijlage openen met een project al gekozen (vanuit Te factureren) */
export const presetInvoice = (pid, from) => { preset = { pid, from }; };

export async function invoiceView(view, ctx, { loadRegs }) {
  const book = await openBook(view, ctx);
  if (!book) return;
  const drive = ctx.officeDrive();
  const folders = await ctx.msFolders();
  if (!folders.facturen) {
    view.innerHTML = `<section class="card"><p class="warn-text">Kies eerst de OneDrive-map voor de facturen.</p><a class="btn primary" href="#beheer/mappen">Naar OneDrive-mappen</a></section>`;
    return;
  }
  // prijslijsten al op de achtergrond laden terwijl je het project en de periode kiest
  const listsP = book.allLists().catch(() => null);
  const m = ctx.master();
  // enkel projecten in regie (offertes en projecten op offerte krijgen een nacalculatie); lopende eerst, afgeronde apart
  const byLabel = (a, b) => projectLabel(a, m).localeCompare(projectLabel(b, m), 'nl');
  const regie = alive(m.projects).filter((p) => p.stage !== 'offerte' && p.billing !== 'offerte');
  const running = regie.filter((p) => !isDone(p)).sort(byLabel);
  const done = regie.filter(isDone).sort(byLabel);
  let register = [];
  let drafts = {};
  try {
    [register, drafts] = await Promise.all([readRegister(drive, folders).then((r) => r.list), readDrafts(drive, folders).then((r) => r.map)]);
  } catch (e) { toast(e.message, 'err'); }
  const lastOf = (pid) => register.filter((r) => r.projectId === pid).sort((a, b) => b.to.localeCompare(a.to))[0] ?? null;
  // periode van een concept: zelfde begin; tot vandaag, tenzij je zelf een einddatum koos
  const periodOf = (pid, from) => {
    const d = drafts[pid];
    const l = lastOf(pid);
    return { pid, from: d?.from ?? from ?? (l ? shiftDate(l.to, 1) : `${today().slice(0, 7)}-01`), to: d && !d.toAuto ? d.to : today(), date: d?.date ?? today() };
  };
  form ??= { pid: '', from: `${today().slice(0, 7)}-01`, to: today(), date: today() };
  // vanuit "Te factureren": dat project meteen kiezen, vanaf de dag na de vorige bijlage tot vandaag, en meteen het concept maken
  let autoOpen = false;
  if (preset?.pid) {
    form = periodOf(preset.pid, preset.from);
    preset = null;
    autoOpen = true;
  }
  const opt = (p) => `<option value="${esc(p.id)}" ${p.id === form.pid ? 'selected' : ''}>${esc(projectLabel(p, m))}</option>`;

  view.innerHTML = `<section class="card"><h2>Factuurbijlage maken${info('Voor projecten in regie. Enkel bevestigde dagen. Je ziet eerst een concept dat je kan aanpassen; het concept wordt bewaard, zodat je het later kan afwerken (bij Te factureren). Pas bij Afronden komen de bijlage, de urenlijst en de materiaallijst op OneDrive.')}</h2>
    <form class="form-grid" id="fbForm">
      <label style="grid-column:1/-1"><span>Project</span><select name="pid" required><option value="">— kies een project —</option>${running.map(opt).join('')}${done.length ? `<optgroup label="Afgerond">${done.map(opt).join('')}</optgroup>` : ''}</select></label>
      <label><span>Van</span><input type="date" name="from" value="${form.from}" required></label>
      <label><span>Tot</span><input type="date" name="to" value="${form.to}" required></label>
      <label><span>Factuurdatum</span><input type="date" name="date" value="${form.date}" required></label>
      <div class="row" style="grid-column:1/-1"><button class="primary">Concept maken</button></div>
    </form><p class="muted small" id="fbLast"></p></section>
    <div id="fbConcept"></div>`;
  const f = view.querySelector('#fbForm');
  const last = view.querySelector('#fbLast');
  const showLast = () => {
    const pid = f.elements.pid.value;
    const l = lastOf(pid);
    const d = drafts[pid];
    last.innerHTML = [l ? `Vorige bijlage voor dit project: ${esc(fmtDate(l.from, { day: 'numeric', month: 'short' }))} tot ${esc(dLong(l.to))} (factuurdatum ${esc(dLong(l.date))}).` : '',
      d ? `📝 Er is een concept voor dit project (bewaard ${esc(new Date(d.updated).toLocaleString('nl-BE', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }))}): Concept maken opent het, met je aanpassingen.` : ''].filter(Boolean).join('<br>');
  };
  showLast();
  f.elements.pid.onchange = () => {
    const p2 = periodOf(f.elements.pid.value);
    f.elements.from.value = p2.from; f.elements.to.value = p2.to; f.elements.date.value = p2.date;
    showLast();
  };
  f.onsubmit = async (e) => {
    e.preventDefault();
    form = { pid: f.elements.pid.value, from: f.elements.from.value, to: f.elements.to.value, date: f.elements.date.value };
    if (!form.pid) return toast('Kies een project.', 'err');
    if (!isDate(form.from) || !isDate(form.to) || form.from > form.to || !isDate(form.date)) return toast('Kies een geldige periode en factuurdatum.', 'err');
    const box = view.querySelector('#fbConcept');
    box.innerHTML = '<p class="muted">Uren en materiaal ophalen…</p>';
    try {
      const [regs] = await Promise.all([loadRegs(form.from, form.to), listsP.then(() => book.allLists())]);
      const data0 = gatherProject(ctx.master(), regs, form.pid, form.from, form.to);
      const overlap = register.filter((r) => r.projectId === form.pid && r.from <= form.to && r.to >= form.from);
      // het concept meteen bewaren (met de aanpassingen van vroeger, als die er zijn)
      const fm = { ...form };
      const draft = { ...(drafts[fm.pid] ?? {}), pid: fm.pid, from: fm.from, to: fm.to, date: fm.date, toAuto: fm.to === today(), ov: drafts[fm.pid]?.ov ?? {} };
      const save = async () => {
        draft.updated = Date.now(); draft.by = ctx.me?.()?.username ?? 'beheer';
        try { drafts = await changeDrafts(drive, folders, (mp) => { mp[fm.pid] = { ...draft }; }); } catch (err) { toast(`Concept niet bewaard: ${err.message}`, 'err'); }
      };
      const remove = async () => { drafts = await changeDrafts(drive, folders, (mp) => { delete mp[fm.pid]; }); };
      save();
      conceptView(box, { ctx, book, drive, folders, data0, draft, save, remove, overlap, form: fm, onDone: () => invoiceView(view, ctx, { loadRegs }) });
    } catch (err) { box.innerHTML = `<div class="card error">${esc(err.message)}</div>`; }
  };
  if (autoOpen) f.requestSubmit();
}

function conceptView(box, { ctx, book, drive, folders, data0, draft, save, remove, overlap, form: fm, onDone }) {
  const ov = draft.ov;
  let data; let concept;
  const compose = () => { ({ data, concept } = composeConcept(ctx.master(), data0, book.cfg, book.lists, ov)); };
  compose();
  // aanpassingen kort na elkaar: één keer bewaren
  let saveT = null;
  const saveSoon = () => { clearTimeout(saveT); saveT = setTimeout(save, 600); };
  const m = ctx.master();
  const p = m.projects.find((x) => x.id === fm.pid);
  const customer = m.customers.find((c) => c.id === p?.customer_id) ?? null;
  const pname = projectLabel(p, m);
  const num = (v) => parseInput(v);
  const inp = (attrs, v, w = '5em') => `<input ${attrs} inputmode="decimal" value="${nl(v)}" style="width:${w}" autocomplete="off">`;
  let search = null; // materiaalregel waarvoor een prijs gezocht wordt

  const draw = () => {
    const t = totals(concept);
    const missingRate = [...concept.hours, ...(concept.travel.qty ? [concept.travel] : []), ...(concept.km.qty ? [concept.km] : [])].filter((l) => l.qty && l.rate == null);
    const unpriced = concept.mats.filter((l) => l.net == null);
    box.innerHTML = `<section class="card fb-concept"><h2>Concept · ${esc(pname)}</h2>
      <p class="muted small">${esc(customer?.name ?? 'Geen klant')} · ${esc(dLong(fm.from))} tot ${esc(dLong(fm.to))} · factuurdatum ${esc(dLong(fm.date))} → OneDrive <code>${esc(invoiceFolder(folders.facturen, fm.date))}</code></p>
      ${data.open.length ? `<div class="notice">⚠ ${data.open.length} dag(en) met uren op dit project zijn nog niet bevestigd; die uren tellen niet mee (het materiaal wel): ${data.open.slice(0, 6).map((o) => `${esc(o.employee)} ${esc(fmtDate(o.date, { day: 'numeric', month: 'short' }))}`).join(', ')}${data.open.length > 6 ? ', …' : ''}.</div>` : ''}
      ${overlap.length ? `<div class="notice">⚠ Er bestaat al een bijlage voor dit project die deze periode overlapt (${overlap.map((r) => `${esc(dLong(r.from))} – ${esc(dLong(r.to))}`).join('; ')}).</div>` : ''}
      ${!data.segs.length && !data.mats.length ? '<p class="warn-text">Geen bevestigde uren of materiaal voor dit project in deze periode.</p>' : ''}
      <h3>Uren</h3>
      ${concept.hours.length ? `<table class="fb-table"><thead><tr><th>Soort werk</th><th class="num">Uren</th><th class="num">Tarief</th><th class="num">Bedrag</th><th></th></tr></thead><tbody>
        ${concept.hours.map((l, i) => `<tr><td>${typeSelect(l, i)}${l.extra ? ' <small class="muted">zelf toegevoegd</small>' : ''}</td><td class="num">${inp(`data-h="${i}" data-f="qty"`, l.qty)}${regHint('h', i, l)}</td><td class="num">${inp(`data-h="${i}" data-f="rate" class="${l.rate == null ? 'bad' : ''}"`, l.rate)}</td><td class="num">${eur(lineAmount(l.qty, l.rate))}</td><td>${delBtn('h', i)}</td></tr>`).join('')}
        </tbody></table>` : '<p class="muted small">Geen werkuren.</p>'}
      <p><button type="button" class="link small" data-act="add-hour">＋ Uurregel toevoegen</button></p>
      ${showTravel(concept, ov) ? `<h3>Verplaatsing</h3>
      <table class="fb-table"><tbody>
        <tr><td>Verplaatsing (u)</td><td class="num">${inp('data-t="travel" data-f="qty"', concept.travel.qty)}</td><td class="num">${inp(`data-t="travel" data-f="rate" class="${concept.travel.qty && concept.travel.rate == null ? 'bad' : ''}"`, concept.travel.rate)}</td><td class="num">${eur(lineAmount(concept.travel.qty, concept.travel.rate))}</td></tr>
        <tr><td>Kilometers</td><td class="num">${inp('data-t="km" data-f="qty"', concept.km.qty)}</td><td class="num">${inp(`data-t="km" data-f="rate" class="${concept.km.qty && concept.km.rate == null ? 'bad' : ''}"`, concept.km.rate)}</td><td class="num">${eur(lineAmount(concept.km.qty, concept.km.rate))}</td></tr>
      </tbody></table>` : `<p class="muted small">Geen verplaatsing of km in deze periode. <button type="button" class="link small" data-act="add-travel">＋ Verplaatsing of km toevoegen</button></p>`}
      <h3>Materiaal${info('Netto = prijslijst (of zelf ingevuld). De marge kan je hier per regel aanpassen voor deze factuur; met 📌 bewaar je ze als marge van dat artikel.')}</h3>
      ${concept.mats.length ? `<div class="table-wrap"><table class="fb-table fb-mats"><thead><tr><th>Omschrijving</th><th class="num">Aantal</th><th class="num">Netto</th><th class="num">Marge %</th><th class="num">Prijs</th><th class="num">Bedrag</th><th></th></tr></thead><tbody>
        ${concept.mats.map((l, i) => `<tr class="${l.net == null ? 'fb-bad' : ''}"><td>${l.extra ? `<input data-xd="${i}" value="${esc(l.desc)}" placeholder="Artikel zoeken of omschrijving typen" autocomplete="off" style="width:100%;text-align:left">` : `<input class="fb-desc" data-dd="${i}" value="${esc(l.desc)}" aria-label="Omschrijving op de factuur" title="Tik om de omschrijving aan te passen (enkel op deze factuur)" autocomplete="off">`}<br><small class="muted">${l.match ?`${esc(book.lists[l.match.supplier]?.name ?? l.match.supplier)} · ${esc(l.match.code)}${norm(l.match.desc) !== norm(l.desc) ? ` · ${esc(l.match.desc)}` : ''}` : 'geen prijs gevonden'}</small>
            <button type="button" class="link small" data-find="${i}">${l.match ? 'Ander artikel' : '🔍 Prijs zoeken'}</button>
            ${search === i ? `<div class="fb-search"><input type="search" placeholder="Zoek in de prijslijsten…" autocomplete="off" value="${esc(l.desc)}"><ul></ul></div>` : ''}</td>
          <td class="num" data-l="Aantal${l.unit ? ` (${esc(l.unit)})` : ''}">${inp(`data-m="${i}" data-f="qty"`, l.qty, '4.5em')} <small class="muted fb-unit">${esc(l.unit)}</small>${regHint('m', i, l)}</td>
          <td class="num" data-l="Netto">${inp(`data-m="${i}" data-f="net"`, l.net, '5.5em')}</td>
          <td class="num" data-l="Marge %">${inp(`data-m="${i}" data-f="margin"`, l.margin, '4em')}${l.match && l.margin !== l.match.margin ? `<button type="button" class="link small" data-pin="${i}" title="Als marge van dit artikel bewaren">📌</button>` : ''}</td>
          <td class="num" data-l="Prijs">${eur(matPrice(l))}</td><td class="num" data-l="Bedrag"><b>${eur(lineAmount(l.qty, matPrice(l)))}</b></td><td>${delBtn('m', i)}</td></tr>`).join('')}
        </tbody></table></div>` : '<p class="muted small">Geen materiaal.</p>'}
      <p><button type="button" class="link small" data-act="add-mat">＋ Materiaalregel toevoegen</button></p>
      ${concept.removed ? `<p class="muted small">${concept.removed} regel${concept.removed === 1 ? '' : 's'} verwijderd uit dit concept. <button type="button" class="link small" data-act="restore">Terugzetten</button></p>` : ''}
      <div class="fb-totals">
        <div><span>Uren</span><b>${eur(t.hours)}</b></div><div><span>Verplaatsing en km</span><b>${eur(t.travel)}</b></div><div><span>Materiaal</span><b>${eur(t.material)}</b></div>
        <div class="fb-total"><span>Totaal excl. btw</span><b>${eur(t.total)}</b></div></div>
      ${missingRate.length || unpriced.length ? `<p class="warn-text small">Nog in te vullen: ${[missingRate.length ? `${missingRate.length} tarief/tarieven` : '', unpriced.length ? `${unpriced.length} materiaalprijs/-prijzen` : ''].filter(Boolean).join(' en ')} (rood).</p>` : ''}
      <div class="row"><button type="button" class="primary" data-act="finish" ${data.segs.length || concept.hours.length || concept.mats.length ? '' : 'disabled'}>Afronden en op OneDrive zetten</button><button type="button" class="secondary" data-act="preview">PDF bekijken</button>
        <span style="flex:1"></span><button type="button" class="link danger small" data-act="drop">Concept wissen</button></div>
      <p class="muted small">📝 Concept bewaard: je kan het later verder afwerken bij <a href="#beheer/tefactureren">Te factureren</a>. Nieuwe bevestigde dagen tot vandaag komen er dan vanzelf bij.</p>
      <div id="fbOut"></div></section>`;
    wire();
  };
  // soort werk per uurregel: andere keuze = alle uren van die regel krijgen dat soort werk (ook in de urenlijst)
  const delBtn = (g, i) => `<button type="button" class="link danger small" data-del="${g}${i}" title="Regel verwijderen" aria-label="Regel verwijderen">✕</button>`;
  const newId = () => Math.random().toString(36).slice(2, 10);
  // zelf een ander aantal ingevuld dan geregistreerd: tonen, met terugzetten
  const regHint = (g, i, l) => (!l.extra && l.baseQty != null && l.qty !== l.baseQty
    ? `<br><button type="button" class="link small" data-reg="${g}${i}" title="Het geregistreerde aantal nemen">geregistreerd: ${nl(l.baseQty)} ↺</button>` : '');
  const typeSelect = (l, i) => {
    const types = workTypesOf(m);
    const cur = l.extra ? l.workType ?? '' : l.key === 'atelier' ? ATELIER : l.key.slice(5);
    const known = cur === ATELIER || types.some((w) => w.id === cur);
    // Atelier = aanrekenen aan het ateliertarief; kies een soort werk om het als gewoon werk aan te rekenen
    const atelierOpt = !l.extra && book.cfg.atelier != null ? `<option value="${ATELIER}" ${cur === ATELIER ? 'selected' : ''}>Atelier</option>` : '';
    return `<select class="fb-type" data-type="${i}" data-native aria-label="Soort werk">
      ${known ? '' : `<option value="${esc(cur)}" selected>${esc(l.label)}</option>`}${atelierOpt}${types.map((w) => `<option value="${esc(w.id)}" ${w.id === cur ? 'selected' : ''}>${esc(w.name)}</option>`).join('')}</select>`;
  };

  const wire = () => {
    box.querySelectorAll('input[data-f]').forEach((el) => el.onchange = () => {
      const v = el.value.trim() === '' ? null : num(el.value);
      if (el.value.trim() && (v === null || v < 0)) { toast('Vul een geldig getal in.', 'err'); return; }
      const f = el.dataset.f;
      // onthouden in het concept (per uurregel, verplaatsing/km of materiaalregel)
      // bij een aantal: ook onthouden wat er toen geregistreerd was (verandert dat, dan vervalt je aantal)
      const put = (group, l, val) => { ov[group] ??= {}; ov[group][l.key] = { ...(ov[group][l.key] ?? {}), [f]: val, ...(f === 'qty' && !l.extra ? { base: l.baseQty } : {}) }; };
      if (el.dataset.h != null) put('hours', concept.hours[Number(el.dataset.h)], v);
      else if (el.dataset.t) { ov[el.dataset.t] = { ...(ov[el.dataset.t] ?? {}), [f]: v }; ov.showTravel = true; }
      else if (el.dataset.m != null) put('mats', concept.mats[Number(el.dataset.m)], f === 'margin' ? v ?? 0 : v);
      compose(); draw(); saveSoon();
    });
    box.querySelectorAll('select[data-type]').forEach((s) => s.onchange = () => {
      const l = concept.hours[Number(s.dataset.type)];
      if (l.extra) {
        // eigen uurregel: enkel die regel, met het tarief van het nieuwe soort werk
        ov.extraHours = (ov.extraHours ?? []).map((x) => (`extra:${x.id}` === l.key ? { ...x, workType: s.value, label: null } : x));
        if (ov.hours?.[l.key]) delete ov.hours[l.key].rate;
        compose(); draw(); saveSoon();
        return;
      }
      setLineChoice(data0, book.cfg, ov, l.key, s.value);
      // aangepaste uren of tarief van die regel horen niet meer bij het nieuwe soort werk
      if (ov.hours) { delete ov.hours[l.key]; delete ov.hours[s.value === ATELIER ? 'atelier' : `type:${s.value}`]; }
      compose(); draw(); saveSoon();
      toast('Soort werk aangepast, ook in de urenlijst', 'ok');
    });
    box.querySelector('[data-act=add-travel]')?.addEventListener('click', () => { ov.showTravel = true; draw(); saveSoon(); });
    // regels verwijderen en toevoegen
    box.querySelectorAll('[data-del]').forEach((b) => b.onclick = () => {
      const g = b.dataset.del[0] === 'h' ? 'hours' : 'mats';
      const l = concept[g][Number(b.dataset.del.slice(1))];
      removeLine(ov, g, l);
      if (search != null) search = null;
      compose(); draw(); saveSoon();
      toast(l.extra ? 'Regel verwijderd' : g === 'hours' ? 'Regel verwijderd, ook van de urenlijst' : 'Regel verwijderd', 'ok');
    });
    box.querySelectorAll('[data-reg]').forEach((b) => b.onclick = () => {
      const g = b.dataset.reg[0] === 'h' ? 'hours' : 'mats';
      const l = concept[g][Number(b.dataset.reg.slice(1))];
      const o = ov[g]?.[l.key];
      if (o) { delete o.qty; delete o.base; }
      compose(); draw(); saveSoon();
    });
    box.querySelector('[data-act=restore]')?.addEventListener('click', () => { restoreLines(ov); compose(); draw(); saveSoon(); });
    box.querySelector('[data-act=add-hour]').onclick = () => {
      const wt = workTypesOf(m)[0]?.id ?? null;
      ov.extraHours = [...(ov.extraHours ?? []), { id: newId(), workType: wt }];
      compose(); draw(); saveSoon();
      box.querySelectorAll('input[data-h][data-f=qty]')[concept.hours.length - 1]?.focus();
    };
    box.querySelector('[data-act=add-mat]').onclick = () => {
      ov.extraMats = [...(ov.extraMats ?? []), { id: newId(), desc: '' }];
      compose(); draw(); saveSoon();
      box.querySelector(`input[data-xd="${concept.mats.length - 1}"]`)?.focus();
    };
    // eigen materiaalregel: voorstellen uit de prijslijsten tijdens het typen, zoals bij Materiaal gebruikt van een project
    suggestOn(box, 'input[data-xd]', (input) => ({
      search: (q) => {
        const hits = searchItems(book.lists, parseNeedLine(q).description, 21, book.cfg);
        return {
          items: hits.slice(0, 20).map((x) => ({ label: x.desc || x.code, sub: [x.brand, x.ref, book.lists[x.supplier]?.name ?? x.supplier, x.code, `${eur(x.net)}${x.unit ? ` / ${x.unit}` : ''}`].filter(Boolean).join(' · '), data: x })),
          note: hits.length > 20 ? 'Er is meer gevonden: typ een extra woord om te verfijnen.' : '',
        };
      },
      onPick: ({ data }) => {
        const i = Number(input.dataset.xd);
        const l = concept.mats[i];
        if (!l?.extra) return;
        input.onchange = null; // het gekozen artikel gaat voor op wat er getypt stond
        pickExtraMat(ov, l.key, data, parseNeedLine(input.value).qty);
        compose(); draw(); saveSoon();
        setTimeout(() => { const q = box.querySelector(`input[data-m="${i}"][data-f=qty]`); q?.focus(); try { q?.select(); } catch { /* */ } }, 0);
      },
    }));
    box.querySelectorAll('input[data-xd]').forEach((el) => el.onkeydown = (e) => {
      // Enter → naar het aantal (niet als er een voorstel in de lijst gekozen is: dat gaat voor)
      if (e.key !== 'Enter' || !el.value.trim() || document.querySelector('.sugg li.on')) return;
      e.preventDefault();
      const i = el.dataset.xd;
      el.dispatchEvent(new Event('change'));
      setTimeout(() => box.querySelector(`input[data-m="${i}"][data-f=qty]`)?.focus(), 0);
    });
    // omschrijving van een regel uit het materiaal aanpassen (bv. een typfout): enkel op deze factuur
    box.querySelectorAll('input[data-dd]').forEach((el) => {
      el.onkeydown = (e) => { if (e.key === 'Enter') { e.preventDefault(); el.blur(); } };
      el.onchange = () => {
        const l = concept.mats[Number(el.dataset.dd)];
        const v = el.value.trim();
        if (!l || !v) { el.value = l?.desc ?? ''; return; }
        setMatDesc(ov, l.key, v, l.origDesc ?? l.desc);
        compose(); draw(); saveSoon();
      };
    });
    box.querySelectorAll('input[data-xd]').forEach((el) => el.onchange = () => {
      const l = concept.mats[Number(el.dataset.xd)];
      ov.extraMats = (ov.extraMats ?? []).map((x) => (`extra:${x.id}` === l.key ? { ...x, desc: el.value.trim() } : x));
      compose(); draw(); saveSoon();
    });
    box.querySelector('[data-act=drop]').onclick = async () => {
      if (!(await confirmDialog({ title: 'Concept wissen?', text: 'Je aanpassingen in dit concept gaan verloren. De uren en het materiaal zelf blijven.', ok: 'Wissen', cancel: 'Annuleren' }))) return;
      clearTimeout(saveT);
      try { await remove(); toast('Concept gewist', 'ok'); onDone(); } catch (e) { toast(e.message, 'err'); }
    };
    box.querySelectorAll('[data-pin]').forEach((b) => b.onclick = async () => {
      const l = concept.mats[Number(b.dataset.pin)];
      try { await book.change((c) => { c.margins[priceKey(l.match.supplier, l.match.code)] = l.margin; }); toast(`Marge ${nl(l.margin)} % bewaard voor dit artikel`, 'ok'); draw(); } catch (e) { toast(e.message, 'err'); }
    });
    box.querySelectorAll('[data-find]').forEach((b) => b.onclick = () => { search = search === Number(b.dataset.find) ? null : Number(b.dataset.find); draw(); });
    const sb = box.querySelector('.fb-search');
    if (sb) {
      const q = sb.querySelector('input');
      const ul = sb.querySelector('ul');
      const show = () => {
        const hits = searchItems(book.lists, q.value, 12, book.cfg);
        ul.innerHTML = hits.length ? hits.map((x, k) => `<li><button type="button" class="link" data-hit="${k}">${esc(x.desc || x.code)} <small class="muted">${esc(book.lists[x.supplier]?.name ?? x.supplier)} · ${esc(x.code)} · ${eur(x.net)}${x.unit ? ` / ${esc(x.unit)}` : ''}</small></button></li>`).join('') : '<li class="muted small">Niets gevonden. Vul anders zelf een nettoprijs in.</li>';
        ul.querySelectorAll('[data-hit]').forEach((h) => h.onclick = async () => {
          const x = hits[Number(h.dataset.hit)];
          const l = concept.mats[search];
          ov.mats ??= {};
          ov.mats[l.key] = { ...(ov.mats[l.key] ?? {}), match: x, net: x.net, margin: x.margin };
          Object.assign(l, { match: x, net: x.net, margin: x.margin });
          saveSoon();
          // onthouden: deze omschrijving hoort voortaan bij dit artikel
          if (l.extra) {
            // eigen regel: omschrijving en eenheid van het artikel overnemen als die nog leeg zijn
            ov.extraMats = (ov.extraMats ?? []).map((y) => (`extra:${y.id}` === l.key ? { ...y, desc: y.desc || x.desc || x.code, unit: y.unit || x.unit || '' } : y));
            compose();
          } else try { await book.change((c) => { c.aliases = { ...(c.aliases ?? {}), [l.key]: { supplier: x.supplier, code: x.code } }; }); } catch (e) { toast(e.message, 'err'); }
          search = null;
          draw();
        });
      };
      q.oninput = show;
      show();
      q.focus();
    }
    box.querySelector('[data-act=preview]').onclick = () => run(false);
    box.querySelector('[data-act=finish]').onclick = () => run(true);
  };

  const run = async (finish) => {
    const out = box.querySelector('#fbOut');
    const missing = concept.mats.filter((l) => l.qty && l.net == null).length + [...concept.hours, concept.travel, concept.km].filter((l) => l.qty && l.rate == null).length;
    if (finish && missing && !(await confirmDialog({ title: 'Nog niet alles ingevuld', text: `${missing} regel(s) zonder prijs of tarief tellen als € 0. Toch afronden?`, ok: 'Toch afronden', cancel: 'Terug' }))) return;
    const t = totals(concept);
    if (finish && !(await confirmDialog({ title: 'Factuurbijlage afronden?', text: `${pname}: totaal ${eur(t.total)} excl. btw. De bijlage${materialRows(concept).length ? ', de urenlijst en de materiaallijst' : ' en de urenlijst'} komen op OneDrive in ${invoiceFolder(folders.facturen, fm.date)}.`, ok: 'Afronden', cancel: 'Annuleren' }))) return;
    out.innerHTML = '<p class="muted">PDF maken…</p>';
    try {
      const base = { cfg: book.cfg, customer, project: pname, from: fm.from, to: fm.to };
      const bijlage = await invoicePdf({ ...base, concept, date: fm.date });
      const uren = await hoursPdf({ ...base, master: ctx.master(), data });
      // materiaallijst: enkel als er materiaal is
      const materiaal = materialRows(concept).length ? await materialPdf({ ...base, concept }) : null;
      const tag = `${safeName(customer?.name ?? 'Zonder klant')} - ${safeName(p?.code ? `${p.code} ${p.name}` : p?.name)} - ${fm.date}`;
      const names = { bijlage: `Factuurbijlage ${tag}.pdf`, uren: `Urenlijst ${tag}.pdf`, materiaal: `Materiaallijst ${tag}.pdf` };
      if (!finish) {
        const url = URL.createObjectURL(bijlage);
        const url2 = URL.createObjectURL(uren);
        out.innerHTML = `<p><a href="${url}" target="_blank" rel="noopener" download="${esc(names.bijlage)}">📄 Factuurbijlage (voorbeeld)</a> · <a href="${url2}" target="_blank" rel="noopener" download="${esc(names.uren)}">🕒 Urenlijst (voorbeeld)</a>${materiaal ? ` · <a href="${URL.createObjectURL(materiaal)}" target="_blank" rel="noopener" download="${esc(names.materiaal)}">📦 Materiaallijst (voorbeeld)</a>` : ''}</p>`;
        return;
      }
      out.innerHTML = '<p class="muted">Op OneDrive zetten…</p>';
      const folder = invoiceFolder(folders.facturen, fm.date);
      const r1 = await drive.upload(`${folder}/${names.bijlage}`, bijlage, 'application/pdf');
      const r2 = await drive.upload(`${folder}/${names.uren}`, uren, 'application/pdf');
      const r3 = materiaal ? await drive.upload(`${folder}/${names.materiaal}`, materiaal, 'application/pdf') : null;
      await addToRegister(drive, folders, {
        id: `${fm.pid}|${fm.from}|${fm.to}|${Date.now()}`, projectId: fm.pid, project: pname, customer: customer?.name ?? '', from: fm.from, to: fm.to, date: fm.date,
        total: t.total, hours: t.hours, travel: t.travel, material: t.material, files: [`${folder}/${names.bijlage}`, `${folder}/${names.uren}`, ...(materiaal ? [`${folder}/${names.materiaal}`] : [])], at: Date.now(), by: ctx.me?.()?.username ?? 'beheer',
      });
      invMemo = null;
      // afgerond: het concept is niet meer nodig
      clearTimeout(saveT);
      try { await remove(); } catch { /* blijft staan; verdwijnt bij de volgende keer wissen */ }
      toast('Factuurbijlage afgerond', 'ok');
      box.innerHTML = `<section class="card"><p class="ok-text">✔ Bewaard op OneDrive in <b>${esc(folder)}</b>:</p>
        <ul><li>${r1?.webUrl ? `<a href="${esc(r1.webUrl)}" target="_blank" rel="noopener">${esc(names.bijlage)}</a>` : esc(names.bijlage)}</li>
        <li>${r2?.webUrl ? `<a href="${esc(r2.webUrl)}" target="_blank" rel="noopener">${esc(names.uren)}</a>` : esc(names.uren)}</li>
        ${materiaal ? `<li>${r3?.webUrl ? `<a href="${esc(r3.webUrl)}" target="_blank" rel="noopener">${esc(names.materiaal)}</a>` : esc(names.materiaal)}</li>` : ''}</ul>
        <p>Totaal excl. btw: <b>${eur(t.total)}</b>. Neem dit bedrag over in Furoo en voeg de bijlage toe.</p>
        <p class="muted small">Een volgende bijlage voor dit project begint vanaf ${esc(dLong(shiftDate(fm.to, 1)))}.</p>
        <button type="button" class="secondary" data-act="again">Nieuwe bijlage</button></section>`;
      box.querySelector('[data-act=again]').onclick = onDone;
    } catch (e) { out.innerHTML = `<div class="error">${esc(e.message)}</div>`; }
  };

  draw();
}

// ---------- Te factureren ----------
/**
 * Projecten in regie met bevestigde uren of materiaal na de laatste factuurbijlage (binnen from–to).
 * → [{ project, since, lastTo, hours, mats, open }] (oudste eerst)
 */
export function toInvoice(master, regs, invoices, from, to) {
  const out = [];
  for (const p of alive(master.projects)) {
    if (p.stage === 'offerte' || p.billing === 'offerte') continue;
    const last = invoices.filter((x) => x.projectId === p.id).sort((a, b) => b.to.localeCompare(a.to))[0] ?? null;
    const start = last && shiftDate(last.to, 1) > from ? shiftDate(last.to, 1) : from;
    if (start > to) continue;
    const d = gatherProject(master, regs, p.id, start, to);
    if (!d.segs.length && !d.mats.length && !d.open.length) continue;
    const min = d.segs.filter((s) => WORK_KINDS.has(s.kind) || TRAVEL_KINDS.has(s.kind)).reduce((t, s) => t + Math.round((s.end - s.start) / 60000), 0);
    const dates = [...d.segs.map((s) => s.date), ...d.mats.map((x) => x.date), ...d.open.map((x) => x.date)].sort();
    out.push({ project: p, since: dates[0], start, lastTo: last?.to ?? null, hours: h2(min), mats: d.mats.length, open: d.open.length });
  }
  return out.sort((a, b) => a.since.localeCompare(b.since));
}

const TO_INVOICE_MONTHS = 6;
/** Facturatie → Te factureren */
export async function toInvoiceView(view, ctx, { loadRegs }) {
  if (!ctx.officeDrive?.()) { view.innerHTML = '<section class="card"><p class="warn-text">Dit toestel heeft geen beheerrechten op de server.</p></section>'; return; }
  const to = today();
  const from = `${shiftDate(`${to.slice(0, 7)}-15`, -30 * (TO_INVOICE_MONTHS - 1)).slice(0, 7)}-01`;
  view.innerHTML = '<p class="muted">Uren en facturen ophalen…</p>';
  let rows; let drafts = {};
  try {
    const [invoices, regs, dr] = await Promise.all([invoicesOf(ctx, { fresh: true }), loadRegs(from, to), draftsOf(ctx).catch(() => ({}))]);
    rows = toInvoice(ctx.master(), regs, invoices, from, to);
    drafts = dr;
  } catch (e) { view.innerHTML = `<div class="card error">${esc(e.message)}</div>`; return; }
  const m = ctx.master();
  const d = (x) => fmtDate(x, { day: 'numeric', month: 'short' });
  // projecten met een concept bovenaan
  rows.sort((a, b) => Number(!!drafts[b.project.id]) - Number(!!drafts[a.project.id]));
  view.innerHTML = `<section class="card"><h2>Te factureren${info(`Projecten in regie met uren of materiaal na de laatste factuurbijlage. Er wordt gekeken vanaf ${dLong(from)}. Bijlage maken maakt meteen een concept, van de dag na de vorige bijlage tot vandaag. Het concept blijft bewaard (📝) tot je het afrondt; dan verdwijnt het project hier.`)}</h2>
    ${rows.length ? `<ul class="pl-list ti-list">${rows.map((r, i) => { const dr2 = drafts[r.project.id]; return `<li><b>${esc(projectLabel(r.project, m))}</b>${isDone(r.project) ? ' <span class="pill">afgerond</span>' : ''}${dr2 ? ' <span class="pill">📝 concept</span>' : ''}
      <span class="muted small">${r.hours ? `${nl(r.hours)} u` : 'geen uren'}${r.mats ? ` · ${r.mats} materiaalregel${r.mats === 1 ? '' : 's'}` : ''} · sinds ${esc(d(r.since))}${r.lastTo ? ` · vorige bijlage tot ${esc(d(r.lastTo))}` : ' · nog nooit gefactureerd'}${r.open ? ` · <span class="warn-text">${r.open} dag(en) nog niet bevestigd</span>` : ''}${dr2 ? ` · concept bewaard ${esc(d(new Date(dr2.updated).toISOString().slice(0, 10)))}` : ''}</span>
      <a class="btn ${dr2 ? 'primary' : 'secondary'} small" href="#beheer/bijlage" data-ti="${i}">${dr2 ? 'Concept afwerken' : 'Bijlage maken'}</a></li>`; }).join('')}</ul>`
      : '<p class="ok-text">✔ Alles is gefactureerd.</p>'}</section>`;
  // nog nooit gefactureerd: vanaf de eerste dag met uren of materiaal (minder maanden op te halen)
  view.querySelectorAll('[data-ti]').forEach((a) => a.onclick = () => { const r = rows[Number(a.dataset.ti)]; presetInvoice(r.project.id, r.lastTo ? r.start : r.since ?? r.start); });
}

// ---------- Nacalculatie (projecten op offerte) ----------
/** Wat het project zou kosten in regie (verkooptarieven en verkoopprijzen) tegenover het offertebedrag */
export function postCalc(concept, offer) {
  const t = totals(concept);
  const materialNet = round2(concept.mats.reduce((s, l) => s + lineAmount(l.qty, l.net), 0));
  const diff = offer == null ? null : round2(offer - t.total);
  return { ...t, materialNet, offer: offer ?? null, diff, pct: offer ? round2((diff / offer) * 100) : null };
}

const offersPath = (folders) => `${folders.offertes}/offertebedragen.json`;
async function readOffers(drive, folders) {
  const r = await drive.readJson(offersPath(folders));
  return { map: r?.data?.projects ?? {}, eTag: r?.eTag ?? null };
}
async function saveOffer(drive, folders, pid, amount) {
  for (let i = 0; i < 3; i++) {
    const { map, eTag } = await readOffers(drive, folders);
    const next = { ...map, [pid]: { amount, updated: Date.now() } };
    if (amount == null) delete next[pid];
    try { await drive.writeJson(offersPath(folders), { projects: next }, eTag); return next; } catch (e) { if (!e.conflict) throw e; }
  }
  throw new Error('Het offertebedrag kon niet bewaard worden. Probeer opnieuw.');
}

/** PDF (intern): nacalculatie */
export async function postCalcPdf({ cfg, concept, calc, customer, project, from, to }) {
  const jsPDF = await loadPdf();
  const doc = new jsPDF({ unit: 'mm', format: 'a4', compress: true });
  let y = await pdfHead(doc, cfg, 'Nacalculatie (intern)', [`Klant: ${customer?.name ?? '—'}`, `Project: ${project}`, `Periode: ${dLong(from)} tot ${dLong(to)}`, `Opgemaakt: ${dLong(today())}`]);
  const table = (head, body, foot) => {
    doc.autoTable({ startY: y, head: [head], body, foot: foot ? [foot] : undefined, theme: 'striped', styles: { fontSize: 9, cellPadding: 1.6 },
      headStyles: { fillColor: [17, 17, 17] }, footStyles: { fillColor: [235, 235, 235], textColor: 0, fontStyle: 'bold' },
      columnStyles: { 0: { cellWidth: 70 } }, margin: { left: 14, right: 14 }, didParseCell: (c) => { if (c.column.index > 0) c.cell.styles.halign = 'right'; } });
    y = doc.lastAutoTable.finalY + 6;
  };
  const hours = concept.hours.filter((l) => l.qty);
  if (hours.length) table(['Uren', 'Aantal', 'Tarief', 'Bedrag'], hours.map((l) => [l.label, `${numPdf(l.qty)} u`, eurPdf(l.rate), eurPdf(lineAmount(l.qty, l.rate))]), ['Uren', '', '', eurPdf(calc.hours)]);
  const tr = [];
  if (concept.travel.qty) tr.push(['Verplaatsing', `${numPdf(concept.travel.qty)} u`, eurPdf(concept.travel.rate), eurPdf(lineAmount(concept.travel.qty, concept.travel.rate))]);
  if (concept.km.qty) tr.push(['Kilometers', `${numPdf(concept.km.qty, 1)} km`, eurPdf(concept.km.rate), eurPdf(lineAmount(concept.km.qty, concept.km.rate))]);
  if (tr.length) table(['Verplaatsing', 'Aantal', 'Tarief', 'Bedrag'], tr, ['Verplaatsing', '', '', eurPdf(calc.travel)]);
  const mats = concept.mats.filter((l) => l.qty);
  if (mats.length) table(['Materiaal', 'Aantal', 'Netto', 'Verkoop', 'Bedrag'], mats.map((l) => [l.desc, `${numPdf(l.qty, l.qty % 1 ? 2 : 0)} ${l.unit}`.trim(), eurPdf(l.net), eurPdf(matPrice(l)), eurPdf(lineAmount(l.qty, matPrice(l)))]),
    ['Materiaal', '', eurPdf(calc.materialNet), '', eurPdf(calc.material)]);
  const rows = [['Volgens regie (verkooptarieven)', eurPdf(calc.total)], ['Offertebedrag', calc.offer == null ? '—' : eurPdf(calc.offer)]];
  if (calc.diff != null) rows.push([calc.diff >= 0 ? 'Onder de offerte (winst t.o.v. regie)' : 'Boven de offerte (verlies t.o.v. regie)', `${eurPdf(Math.abs(calc.diff))} (${numPdf(Math.abs(calc.pct), 1)} %)`]);
  doc.autoTable({ startY: y, body: rows, theme: 'plain', styles: { fontSize: 11, fontStyle: 'bold' }, columnStyles: { 0: { cellWidth: 130 }, 1: { halign: 'right' } }, margin: { left: 14, right: 14 } });
  return doc.output('blob');
}

let ncForm = null;
/** Facturatie → Nacalculatie: projecten op offerte */
export async function postCalcView(view, ctx, { loadRegs }) {
  const book = await openBook(view, ctx);
  if (!book) return;
  const drive = ctx.officeDrive();
  const folders = await ctx.msFolders();
  if (!folders.offertes) {
    view.innerHTML = `<section class="card"><p class="warn-text">Kies eerst de OneDrive-map voor de offertes.</p><a class="btn primary" href="#beheer/mappen">Naar OneDrive-mappen</a></section>`;
    return;
  }
  const m = ctx.master();
  const projects = alive(m.projects).filter((p) => p.stage !== 'offerte' && p.billing === 'offerte').sort((a, b) => projectLabel(a, m).localeCompare(projectLabel(b, m), 'nl'));
  let offers = {};
  try { offers = (await readOffers(drive, folders)).map; } catch (e) { toast(e.message, 'err'); }
  const startOf = (p) => (p?.created_at ? new Date(p.created_at).toISOString().slice(0, 10) : `${today().slice(0, 4)}-01-01`);
  ncForm ??= { pid: '', from: '', to: today() };

  view.innerHTML = `<section class="card"><h2>Regie tegenover offerte${info('Voor projecten op offerte: wat het project zou kosten tegen jullie verkooptarieven en verkoopprijzen (zoals in regie), tegenover het offertebedrag. Enkel bevestigde dagen. Intern, niet voor de klant.')}</h2>
    ${projects.length ? '' : '<p class="muted">Nog geen projecten op offerte. Een offerte wordt een project op offerte met "Offerte aanvaard → naar Actueel".</p>'}
    <form class="form-grid" id="ncForm">
      <label style="grid-column:1/-1"><span>Project op offerte</span><select name="pid" required><option value="">— kies een project —</option>${projects.map((p) => `<option value="${esc(p.id)}" ${p.id === ncForm.pid ? 'selected' : ''}>${esc(projectLabel(p, m))}</option>`).join('')}</select></label>
      <label><span>Offertebedrag (excl. btw)</span><input name="offer" inputmode="decimal" autocomplete="off" placeholder="bv. 12.500"></label>
      <label><span>Van</span><input type="date" name="from" value="${ncForm.from}" required></label>
      <label><span>Tot</span><input type="date" name="to" value="${ncForm.to}" required></label>
      <div class="row" style="grid-column:1/-1"><button class="primary">Berekenen</button></div>
    </form></section><div id="ncOut"></div>`;
  const f = view.querySelector('#ncForm');
  // ander project: offertebedrag invullen en "Van" op de start van het project zetten
  const fill = (changed) => {
    const p = projects.find((x) => x.id === f.elements.pid.value);
    f.elements.offer.value = nl(offers[f.elements.pid.value]?.amount ?? null);
    if (p && (changed || !f.elements.from.value)) f.elements.from.value = startOf(p);
  };
  fill(false);
  f.elements.pid.onchange = () => fill(true);
  f.onsubmit = async (e) => {
    e.preventDefault();
    ncForm = { pid: f.elements.pid.value, from: f.elements.from.value, to: f.elements.to.value };
    if (!ncForm.pid) return toast('Kies een project.', 'err');
    if (!isDate(ncForm.from) || !isDate(ncForm.to) || ncForm.from > ncForm.to) return toast('Kies een geldige periode.', 'err');
    const raw = f.elements.offer.value.trim();
    const offer = raw ? parseInput(raw) : null;
    if (raw && (offer === null || offer < 0)) return toast('Vul een geldig offertebedrag in.', 'err');
    const out = view.querySelector('#ncOut');
    out.innerHTML = '<p class="muted">Uren en materiaal ophalen…</p>';
    try {
      if ((offers[ncForm.pid]?.amount ?? null) !== offer) offers = await saveOffer(drive, folders, ncForm.pid, offer);
      const regs = await loadRegs(ncForm.from, ncForm.to);
      await book.allLists();
      const data = gatherProject(ctx.master(), regs, ncForm.pid, ncForm.from, ncForm.to);
      const concept = buildConcept(ctx.master(), data, book.cfg, book.lists);
      resultView(out, { ctx, book, drive, folders, data, concept, offer, fm: { ...ncForm } });
    } catch (err) { out.innerHTML = `<div class="card error">${esc(err.message)}</div>`; }
  };
}

function resultView(box, { ctx, book, drive, folders, data, concept, offer, fm }) {
  const m = ctx.master();
  const p = m.projects.find((x) => x.id === fm.pid);
  const customer = m.customers.find((c) => c.id === p?.customer_id) ?? null;
  const pname = projectLabel(p, m);
  const draw = () => {
    const c = postCalc(concept, offer);
    const unpriced = concept.mats.filter((l) => l.net == null);
    const noRate = [...concept.hours, concept.travel, concept.km].filter((l) => l.qty && l.rate == null).length;
    box.innerHTML = `<section class="card fb-concept"><h2>${esc(pname)}</h2>
      <p class="muted small">${esc(customer?.name ?? 'Geen klant')} · ${esc(dLong(fm.from))} tot ${esc(dLong(fm.to))}</p>
      ${data.open.length ? `<div class="notice">⚠ ${data.open.length} dag(en) met uren op dit project zijn nog niet bevestigd; die uren tellen niet mee.</div>` : ''}
      ${noRate ? `<div class="notice">⚠ ${noRate} soort(en) uren zonder tarief tellen als € 0. Vul ze in bij Instellingen → Tarieven.</div>` : ''}
      <div class="nc-sum">
        <div><span>Uren (${esc(nl(round2(concept.hours.reduce((s, l) => s + (l.qty || 0), 0))))} u)</span><b>${eur(c.hours)}</b></div>
        <div><span>Verplaatsing en km</span><b>${eur(c.travel)}</b></div>
        <div><span>Materiaal (netto ${eur(c.materialNet)})</span><b>${eur(c.material)}</b></div>
        <div class="fb-total"><span>Volgens regie</span><b>${eur(c.total)}</b></div>
        <div><span>Offertebedrag</span><b>${offer == null ? '—' : eur(offer)}</b></div>
        ${c.diff != null ? `<div class="nc-diff ${c.diff >= 0 ? 'ok' : 'bad'}"><span>${c.diff >= 0 ? 'Onder de offerte' : 'Boven de offerte'}</span><b>${c.diff >= 0 ? '' : '−'}${eur(Math.abs(c.diff))} · ${nl(Math.abs(c.pct))} %</b></div>` : '<p class="muted small">Vul het offertebedrag in om te vergelijken.</p>'}
      </div>
      <details class="nc-detail"><summary>Detail</summary>
        <table class="fb-table"><tbody>
          ${concept.hours.map((l) => `<tr><td>${esc(l.label)}</td><td class="num">${nl(l.qty)} u</td><td class="num">${eur(l.rate)}</td><td class="num">${eur(lineAmount(l.qty, l.rate))}</td></tr>`).join('')}
          <tr><td>Verplaatsing</td><td class="num">${nl(concept.travel.qty)} u</td><td class="num">${eur(concept.travel.rate)}</td><td class="num">${eur(lineAmount(concept.travel.qty, concept.travel.rate))}</td></tr>
          <tr><td>Kilometers</td><td class="num">${nl(concept.km.qty)} km</td><td class="num">${eur(concept.km.rate)}</td><td class="num">${eur(lineAmount(concept.km.qty, concept.km.rate))}</td></tr>
        </tbody></table>
        ${concept.mats.length ? `<table class="fb-table"><thead><tr><th>Materiaal</th><th class="num">Aantal</th><th class="num">Netto</th><th class="num">Verkoop</th></tr></thead><tbody>
          ${concept.mats.map((l, i) => `<tr class="${l.net == null ? 'fb-bad' : ''}"><td>${esc(l.desc)}</td><td class="num">${nl(l.qty)} ${esc(l.unit)}</td>
            <td class="num">${l.net == null ? `<input data-net="${i}" inputmode="decimal" style="width:5.5em" placeholder="netto">` : eur(l.net)}</td><td class="num">${eur(lineAmount(l.qty, matPrice(l)))}</td></tr>`).join('')}</tbody></table>` : ''}
      </details>
      ${unpriced.length ? `<p class="warn-text small">${unpriced.length} materiaalregel(s) zonder prijs tellen als € 0. Vul hierboven bij Detail een nettoprijs in, of koppel ze bij een factuurbijlage of in Prijslijsten.</p>` : ''}
      <div class="row"><button type="button" class="primary" data-act="save">PDF bewaren in de map offertes</button><button type="button" class="secondary" data-act="preview">PDF bekijken</button></div>
      <div id="ncPdf"></div></section>`;
    box.querySelectorAll('[data-net]').forEach((el) => el.onchange = () => {
      const v = parseInput(el.value);
      if (v === null || v < 0) return toast('Vul een geldige prijs in.', 'err');
      concept.mats[Number(el.dataset.net)].net = v;
      draw();
      box.querySelector('.nc-detail').open = true;
    });
    const pdf = async (save) => {
      const out = box.querySelector('#ncPdf');
      out.innerHTML = '<p class="muted">PDF maken…</p>';
      try {
        const blob = await postCalcPdf({ cfg: book.cfg, concept, calc: postCalc(concept, offer), customer, project: pname, from: fm.from, to: fm.to });
        const name = `Nacalculatie ${safeName(customer?.name ?? 'Zonder klant')} - ${safeName(p?.code ? `${p.code} ${p.name}` : p?.name)} - ${today()}.pdf`;
        if (!save) { out.innerHTML = `<p><a href="${URL.createObjectURL(blob)}" target="_blank" rel="noopener" download="${esc(name)}">📄 Nacalculatie (voorbeeld)</a></p>`; return; }
        const path = `${folders.offertes}/Nacalculaties/${name}`;
        const r = await drive.upload(path, blob, 'application/pdf');
        out.innerHTML = `<p class="ok-text">✔ Bewaard op OneDrive: ${r?.webUrl ? `<a href="${esc(r.webUrl)}" target="_blank" rel="noopener">${esc(path)}</a>` : `<b>${esc(path)}</b>`}</p>`;
      } catch (e) { out.innerHTML = `<div class="error">${esc(e.message)}</div>`; }
    };
    box.querySelector('[data-act=preview]').onclick = () => pdf(false);
    box.querySelector('[data-act=save]').onclick = () => pdf(true);
  };
  draw();
}
