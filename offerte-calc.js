// Offertes: rekenen (zonder scherm), zodat het te testen is.
// Een offerte bestaat uit posten (a, b, c, …). Elke post heeft een titel, lijntjes voor de klant
// en daaronder de calculatie: materiaal, uren, verplaatsing, km en forfaits.
import { salePrice, round2 } from './prijzen.js';

export const STATUSES = { concept: 'Concept', verstuurd: 'Verstuurd', aanvaard: 'Aanvaard', geweigerd: 'Geweigerd' };
export const LINE_TYPES = { mat: 'Materiaal', uur: 'Uren', verpl: 'Verplaatsing', km: 'Km', forfait: 'Forfait' };
/** Uren, verplaatsing en km: bij "arbeid in regie" niet in de prijs */
export const LABOUR = new Set(['uur', 'verpl', 'km']);
/** Eerste nummer per jaar (daarna telt het verder; elk jaar opnieuw vanaf 1) */
export const START_NUMBER = { 2026: 84 };

const n = (v) => (v == null || v === '' || Number.isNaN(Number(v)) ? 0 : Number(v));

/** Verkoopbedrag van één calculatieregel */
export function lineSale(l) {
  if (l.type === 'mat') return l.net == null ? 0 : round2(n(l.qty) * salePrice(l.net, l.margin));
  if (l.type === 'forfait') return round2(n(l.amount));
  return round2(n(l.qty) * n(l.rate));
}
/** Kostprijs (enkel materiaal is gekend: de nettoprijs) */
export const lineCost = (l) => (l.type === 'mat' && l.net != null ? round2(n(l.qty) * n(l.net)) : 0);

/** Afronden op een stap (1 = hele euro's, 10 = tientallen); 0 = op de cent */
export const roundTo = (v, step) => (step > 0 ? Math.round(v / step) * step : round2(v));

/** Prijs van een post: zelf ingevuld, of berekend en afgerond */
export function postSums(post, offer) {
  const regie = offer.labour === 'regie';
  let sale = 0; let matCost = 0; let matSale = 0; let labour = 0; let forfait = 0; let hours = 0; let travelHours = 0; let km = 0;
  for (const l of post.calc ?? []) {
    const s = lineSale(l);
    if (l.type === 'mat') { matCost += lineCost(l); matSale += s; }
    if (l.type === 'forfait') forfait += s;
    if (LABOUR.has(l.type)) labour += s;
    if (l.type === 'uur') hours += n(l.qty);
    if (l.type === 'verpl') travelHours += n(l.qty);
    if (l.type === 'km') km += n(l.qty);
    if (!(regie && LABOUR.has(l.type))) sale += s;
  }
  const calc = roundTo(round2(sale), offer.round ?? 1);
  const own = post.price != null && post.price !== '';
  return { sale: round2(sale), calc, price: own ? round2(n(post.price)) : calc, own,
    matCost: round2(matCost), matSale: round2(matSale), labour: round2(labour), forfait: round2(forfait), hours: round2(hours), travelHours: round2(travelHours), km: round2(km) };
}

/** Totalen van de hele offerte (opties apart) */
export function offerTotals(offer) {
  const t = { total: 0, options: 0, matCost: 0, matSale: 0, labour: 0, forfait: 0, hours: 0, travelHours: 0, km: 0, posts: [] };
  for (const p of offer.posts ?? []) {
    const s = postSums(p, offer);
    t.posts.push(s);
    if (p.option) { t.options += s.price; continue; }
    t.total += s.price;
    for (const k of ['matCost', 'matSale', 'labour', 'forfait', 'hours', 'travelHours', 'km']) t[k] += s[k];
  }
  for (const k of ['total', 'options', 'matCost', 'matSale', 'labour', 'forfait', 'hours', 'travelHours', 'km']) t[k] = round2(t[k]);
  t.matMargin = round2(t.matSale - t.matCost);
  t.matPct = t.matCost ? round2((t.matMargin / t.matCost) * 100) : null;
  return t;
}

/** Letter van een post: a, b, … z, aa, ab, … */
export const letter = (i) => (i < 26 ? String.fromCharCode(97 + i) : letter(Math.floor(i / 26) - 1) + letter(i % 26));

/** Volgend nummer van dit jaar uit de teller (eerste keer: START_NUMBER of 1) */
export function takeNumber(index, year) {
  const counter = { ...(index.counter ?? {}) };
  const seq = Number(counter[year]) || START_NUMBER[year] || 1;
  counter[year] = seq + 1;
  return { number: `${year}.${seq}`, seq, counter };
}

/** Lege offerte met de standaardteksten uit de instellingen */
export function newOffer({ id, number, year, seq, date, settings, customerId = null }) {
  const s = { ...OFFER_DEFAULTS(), ...(settings ?? {}) };
  return {
    id, number, year, seq, version: 1, date, kind: 'Budget offerte', status: 'concept', customerId, subject: '',
    showPostPrices: true, labour: 'prijs', showHours: false, round: 1, validMonths: s.validMonths,
    intro: s.intro, notes: '', priceNote: s.priceNote, sections: s.sections.map((x) => ({ ...x })), closing: s.closing, signer: s.signer, withConditions: true,
    posts: [], created: Date.now(), updated: Date.now(),
  };
}

/** Korte samenvatting voor de lijst (index.json) */
export function indexEntry(offer, customerName) {
  const t = offerTotals(offer);
  return { id: offer.id, number: offer.number, year: offer.year, seq: offer.seq, date: offer.date, customer: customerName ?? '', customerId: offer.customerId ?? null,
    subject: offer.subject ?? '', status: offer.status, total: t.total, updated: offer.updated, ...(offer.deleted ? { deleted: true } : {}) };
}

export const OFFER_DEFAULTS = () => ({
  validMonths: 3,
  intro: 'Geachte,\nNaar aanleiding van uw aanvraag, bieden wij u aan:',
  priceNote: 'Prijs exclusief btw.\nMeerwerken die niet vermeld staan in deze aanvraag worden uitgevoerd in regietarief.\nBij werken op verplaatsing worden alle uren gerekend vanaf vertrek atelier Moorslede.',
  sections: [
    { title: 'Levertermijn', text: 'te bespreken' },
    { title: 'Algemene verkoopsvoorwaarden', text: 'Zie bijlage' },
    { title: 'Betaling', text: '30 dagen netto' },
    { title: 'Garantie', text: 'De garantietermijn is 1 jaar vanaf de overname bij de klant.\nSchade aan onderdelen van de installatie die binnen 1 jaar na de overname bij de klant ontstaan, door materiaal-, fabricage- of constructiefouten, wordt zo snel mogelijk verholpen. Voor de gebruiker zijn hieraan geen kosten verbonden indien de fout niet het gevolg is van onjuist gebruik.\nEnautec kan niet aansprakelijk gesteld worden voor gevolgschade voortspruitend uit materiële schade.' },
    { title: 'Prijzen', text: 'In euro' },
  ],
  closing: 'Voor bijkomende inlichtingen staan wij steeds ter uwer beschikking. Wij hopen u van dienst te zijn en verblijven inmiddels,',
  signer: 'Wouter Vanthuyne',
  conditions: '',
});
