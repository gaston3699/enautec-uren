// Beheer → Offertes: offertes opbouwen in posten met calculatie, PDF in de eigen opmaak,
// voorbeeld en afdrukken, en bewaren op de OneDrive van het bedrijf (map offertes).
// Gegevens: <map offertes>/Offertes-gegevens/index.json (lijst + teller) en <id>.json per offerte.
import { esc, info, toast, alive, uid, fold, byName, suggestOn, queryWords, hasWords, plain } from './ui.js';
import { today, fmtDate, isDate } from './time.js';
import { workTypesOf, workTypeName, createCustomer } from './projects.js';
import { openBook, salePrice, round2, parseInput, searchItems, marginOf } from './prijzen.js';
import { loadPdf, logoPng } from './factuur.js';
import { confirmDialog } from './update.js';
import { ConflictError } from './drive.js';
import { STATUSES, LINE_TYPES, LABOUR, postSums, offerTotals, letter, lineSale, takeNumber, newOffer, indexEntry, OFFER_DEFAULTS } from './offerte-calc.js';

const eur = (v) => (v == null ? '—' : new Intl.NumberFormat('nl-BE', { style: 'currency', currency: 'EUR' }).format(v));
const nl = (v) => (v == null || v === '' ? '' : String(v).replace('.', ','));
const safeName = (s) => String(s ?? '').replace(/[\\/:*?"<>|#%]+/g, '-').replace(/\s+/g, ' ').trim().slice(0, 80);
const isConflict = (e) => e instanceof ConflictError || e?.conflict;
const ATELIER = '__atelier';

// ---------- Opslag ----------
class OfferStore {
  constructor(drive, folder) {
    this.drive = drive;
    this.dir = `${String(folder).replace(/\/+$/, '')}/Offertes-gegevens`;
    this.tags = {};
  }
  get indexPath() { return `${this.dir}/index.json`; }
  path(id) { return `${this.dir}/${id}.json`; }
  async index() {
    const r = await this.drive.readJson(this.indexPath);
    return { data: { counter: {}, list: [], ...(r?.data ?? {}) }, eTag: r?.eTag ?? null };
  }
  /** Lijst of teller aanpassen; werd ze intussen elders gewijzigd, dan opnieuw lezen en nog eens */
  async changeIndex(fn) {
    for (let i = 0; i < 4; i++) {
      const { data, eTag } = await this.index();
      const out = fn(data);
      try { await this.drive.writeJson(this.indexPath, data, eTag); return out; } catch (e) { if (!isConflict(e)) throw e; }
    }
    throw new Error('De lijst met offertes kon niet bijgewerkt worden. Probeer opnieuw.');
  }
  async read(id) {
    const r = await this.drive.readJson(this.path(id));
    this.tags[id] = r?.eTag ?? null;
    return r?.data ?? null;
  }
  /** Offerte bewaren (enkel de beheerder past offertes aan: bij een conflict wint deze versie) */
  async save(offer, customerName) {
    offer.updated = Date.now();
    let r;
    try { r = await this.drive.writeJson(this.path(offer.id), offer, this.tags[offer.id] ?? null); } catch (e) {
      if (!isConflict(e)) throw e;
      const cur = await this.drive.readJson(this.path(offer.id));
      r = await this.drive.writeJson(this.path(offer.id), offer, cur?.eTag ?? null);
    }
    this.tags[offer.id] = r?.eTag ?? null;
    await this.changeIndex((d) => { d.list = [...d.list.filter((x) => x.id !== offer.id), indexEntry(offer, customerName)]; });
  }
  /** Nieuwe offerte met het volgende nummer van dit jaar */
  async create(settings, from = null, customerName = '') {
    const date = today();
    const year = Number(date.slice(0, 4));
    const id = uid();
    let offer;
    await this.changeIndex((d) => {
      const r = takeNumber(d, year);
      d.counter = r.counter;
      offer = newOffer({ id, number: r.number, year, seq: r.seq, date, settings });
      if (from) {
        const keep = ['customerId', 'subject', 'kind', 'showPostPrices', 'labour', 'showHours', 'round', 'validMonths', 'intro', 'notes', 'priceNote', 'closing', 'signer', 'withConditions'];
        for (const k of keep) if (k in from) offer[k] = from[k];
        offer.sections = (from.sections ?? []).map((s) => ({ ...s }));
        offer.posts = (from.posts ?? []).map((p) => ({ ...p, id: uid(), calc: (p.calc ?? []).map((l) => ({ ...l, id: uid() })) }));
      }
      d.list.push(indexEntry(offer, customerName));
    });
    const r = await this.drive.writeJson(this.path(id), offer, null);
    this.tags[id] = r?.eTag ?? null;
    return offer;
  }
}

/** Boek (tarieven + prijslijsten), opslag en mappen; null = uitleg getoond */
async function open(view, ctx) {
  const book = await openBook(view, ctx);
  if (!book) return null;
  const folders = await ctx.msFolders();
  if (!folders.offertes) {
    view.innerHTML = '<section class="card"><p class="warn-text">Kies eerst de OneDrive-map voor de offertes.</p><a class="btn primary" href="#beheer/mappen">Naar OneDrive-mappen</a></section>';
    return null;
  }
  return { book, folders, drive: ctx.officeDrive(), store: new OfferStore(ctx.officeDrive(), folders.offertes) };
}

const settingsOf = (book) => ({ ...OFFER_DEFAULTS(), ...(book.cfg.offer ?? {}) });
const customerOf = (ctx, id) => (ctx.master().customers ?? []).find((c) => c.id === id) ?? null;

// ---------- PDF ----------
const amountPdf = (v) => `€ ${Number(v ?? 0).toLocaleString('nl-BE', { minimumFractionDigits: v % 1 ? 2 : 0, maximumFractionDigits: 2 })}`;
const ratePdf = (v) => `${Number(v ?? 0).toLocaleString('nl-BE', { maximumFractionDigits: 2 })}`;
const shortDate = (d) => { const [y, m, dd] = d.split('-'); return `${Number(dd)}/${Number(m)}/${y.slice(2)}`; };

/** Regels over arbeid en tarieven onder de prijs (regie, geschatte uren, uurtarieven) */
function rateLines(offer, cfg, master) {
  const t = offerTotals(offer);
  const out = [];
  const types = [...new Set((offer.posts ?? []).flatMap((p) => (p.calc ?? []).filter((l) => l.type === 'uur').map((l) => l.workType)))];
  if (offer.labour === 'regie') {
    out.push('Werkuren en verplaatsing zijn niet inbegrepen in deze prijs en worden aangerekend in regie.');
    if (offer.showHours && (t.hours || t.travelHours)) out.push(`Geschatte werkuren: ± ${ratePdf(t.hours)} u${t.travelHours ? `, verplaatsing ± ${ratePdf(t.travelHours)} u` : ''}`);
  }
  const show = types.length ? types : (cfg.rates?.elektrisch != null ? ['elektrisch'] : []);
  for (const wt of show) {
    const rate = wt === ATELIER ? cfg.atelier : cfg.rates?.[wt];
    if (rate != null) out.push(`${wt === ATELIER ? 'Atelier (elektrische werken)' : workTypeName(master, wt) || wt}: ${ratePdf(rate)} €/u`);
  }
  if (offer.labour === 'regie') {
    if (cfg.travel != null) out.push(`Verplaatsing: ${ratePdf(cfg.travel)} €/u`);
    if (cfg.km != null) out.push(`Kilometers: ${ratePdf(cfg.km)} €/km`);
  }
  return out;
}

export async function offerPdf({ offer, cfg, customer, master, settings }) {
  const jsPDF = await loadPdf();
  const doc = new jsPDF({ unit: 'mm', format: 'a4', compress: true });
  const logo = await logoPng();
  const co = cfg.company ?? {};
  const L = 16; const R = 194; const IN = 46; const BOTTOM = 280;
  let y = 0;
  const head = () => {
    let h = 14;
    if (logo) { const w = Math.min(60, 30 / logo.ratio); doc.addImage(logo.data, 'PNG', L, 12, w, w * logo.ratio, 'logo', 'FAST'); h = 12 + w * logo.ratio; }
    doc.setTextColor(70); doc.setFont('helvetica', 'bold'); doc.setFontSize(10.5);
    doc.text(co.name || 'Enautec', 128, 17);
    doc.setFont('helvetica', 'normal'); doc.setFontSize(9);
    const rows = [String(co.address ?? '').split('\n').map((s) => s.trim()).filter(Boolean).join(' | '), co.phone ? `M: ${co.phone}` : '', [co.email, co.web].filter(Boolean).join(' | '), co.vat ? `Btw ${co.vat}` : ''].filter(Boolean);
    rows.forEach((r, i) => doc.text(r, 128, 22.5 + i * 4.6));
    doc.setTextColor(0);
    y = Math.max(h, 22.5 + rows.length * 4.6) + 12;
  };
  const ensure = (need) => { if (y + need > BOTTOM) { doc.addPage(); head(); } };
  const font = (style = 'normal', size = 10) => { doc.setFont('helvetica', style); doc.setFontSize(size); };
  const para = (text, x, width, { size = 10, style = 'normal', gap = 5 } = {}) => {
    font(style, size);
    for (const raw of String(text ?? '').split('\n')) {
      const parts = raw.trim() ? doc.splitTextToSize(raw, width) : [''];
      for (const p of parts) { ensure(gap); doc.text(p, x, y); y += gap; }
    }
  };
  const underline = (x1, x2) => doc.line(x1, y + 0.9, x2, y + 0.9);

  head();
  // titel, onderwerp en klant
  font('bold', 14);
  doc.text(`${offer.kind || 'Offerte'}: ${offer.number}${offer.version > 1 ? `-${offer.version}` : ''} dd. ${shortDate(offer.date)}`, L, y); y += 7;
  font('normal', 10);
  if (offer.subject) { doc.text(`Klant ref: ${offer.subject}`, L, y); y += 6.5; }
  const cust = [customer?.name, customer?.street, [customer?.postcode, customer?.city].filter(Boolean).join(' '), customer?.vat ? `Btw ${customer.vat}` : ''].filter(Boolean);
  for (const c of cust) { doc.text(c, L, y); y += 6.5; }
  y += 1; doc.setDrawColor(60); doc.line(L, y, 180, y); y += 9;
  para(offer.intro, L, R - L);
  y += 4;

  // posten
  const t = offerTotals(offer);
  font('bold', 10);
  ensure(12);
  doc.text('Inhoud', L, y); doc.text('offerte:', L, y + 4.5);
  (offer.posts ?? []).forEach((p, i) => {
    const s = t.posts[i];
    ensure(12);
    font('bold', 10.5);
    doc.text(`${letter(i)})`, IN, y);
    const price = offer.showPostPrices ? amountPdf(s.price) : '';
    const titleW = R - 20 - (IN + 6) - (price ? doc.getTextWidth(price) + 6 : 0);
    const titleLines = doc.splitTextToSize(`${p.title || ''}${p.option ? ' (optie)' : ''}`, titleW);
    titleLines.forEach((tl, k) => { doc.text(tl, IN + 6, y); if (k < titleLines.length - 1) y += 5; });
    if (price) doc.text(price, R - 20, y, { align: 'right' });
    underline(IN + 6, R - 20);
    y += 5.5;
    font('normal', 10);
    for (const line of String(p.lines ?? '').split('\n').map((x) => x.trim()).filter(Boolean)) {
      const parts = doc.splitTextToSize(line.startsWith('-') ? line : `- ${line}`, R - 20 - (IN + 6));
      for (const part of parts) { ensure(5); doc.text(part, IN + 6, y); y += 5; }
    }
    y += 4;
  });
  if (offer.notes) { y += 1; para(offer.notes, IN + 6, R - 20 - (IN + 6)); y += 3; }

  // prijs
  y += 5; ensure(14);
  const label = t.options ? 'Prijs excl. opties:' : 'Totaalprijs:';
  font('bold', 10.5);
  doc.text(label, L, y); underline(L, L + doc.getTextWidth(label));
  doc.text(amountPdf(t.total), L + doc.getTextWidth(label) + 4, y);
  y += 7;
  if (t.options) {
    font('normal', 10);
    (offer.posts ?? []).forEach((p, i) => { if (p.option) { ensure(5); doc.text(`Optie ${letter(i)}) ${p.title || ''}`, IN, y); doc.text(amountPdf(t.posts[i].price), R - 20, y, { align: 'right' }); y += 5; } });
    y += 3;
  }
  para([offer.priceNote, ...rateLines(offer, cfg, master)].filter(Boolean).join('\n'), IN, R - IN - 10);
  y += 8;

  // vaste rubrieken (levertermijn, betaling, garantie, …)
  const section = (title, text) => {
    ensure(12);
    font('bold', 10);
    doc.text(`${title}:`, L, y); underline(L, L + doc.getTextWidth(`${title}:`));
    const long = String(text ?? '').length > 70 || String(text ?? '').includes('\n');
    if (long) { y += 5.5; para(text, L, R - L, { size: 9.5, gap: 4.6 }); y += 3; } else {
      const x = Math.max(IN + 6, L + doc.getTextWidth(`${title}:`) + 5);
      font('normal', 10); doc.text(String(text ?? ''), x, y); y += 8;
    }
  };
  for (const s of offer.sections ?? []) if (s.title || s.text) section(s.title, s.text);
  section('Geldigheid', `${offer.validMonths || 3} maanden`);
  y += 2;
  para(offer.closing, L, R - L);
  y += 5;
  if (offer.signer) { para(offer.signer, L, R - L); y += 5; }
  ensure(14);
  font('normal', 10);
  doc.text('Voor akkoord:', L, y); y += 5; doc.text('Datum:', L, y);

  // algemene verkoopsvoorwaarden
  if (offer.withConditions && settings?.conditions?.trim()) {
    doc.addPage(); head();
    font('bold', 11); doc.text('ALGEMENE VERKOOPSVOORWAARDEN', 105, y, { align: 'center' }); y += 9;
    para(settings.conditions, L, R - L, { size: 8.5, gap: 3.9 });
  }
  return doc.output('blob');
}

const isIOS = () => /iP(hone|ad|od)/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const fileName = (offer) => `Offerte ${offer.number}${offer.version > 1 ? `-${offer.version}` : ''}${offer.subject ? ` - ${safeName(offer.subject)}` : ''}.pdf`;

/**
 * PDF tonen of afdrukken. Computer: nieuw tabblad of meteen het afdrukvenster.
 * iPhone/iPad: het deelmenu (Afdrukken, Bewaar in Bestanden, …); lukt dat niet, dan een link.
 */
async function showPdf(make, { print = false, name, out }) {
  const ios = isIOS();
  const win = !ios && !print ? window.open('', '_blank') : null;
  try {
    const blob = await make();
    const url = URL.createObjectURL(blob);
    const link = () => { if (out) out.innerHTML = `<a class="btn secondary small" href="${url}" target="_blank" rel="noopener">📄 ${esc(name)} openen</a>`; };
    if (ios) {
      const file = new File([blob], name, { type: 'application/pdf' });
      try { if (navigator.canShare?.({ files: [file] })) { await navigator.share({ files: [file], title: name }); return; } } catch (e) { if (e?.name === 'AbortError') return; }
      link();
      return;
    }
    if (print) {
      const fr = Object.assign(document.createElement('iframe'), { src: url });
      fr.style.cssText = 'position:fixed;right:0;bottom:0;width:1px;height:1px;border:0;opacity:0';
      fr.onload = () => { try { fr.contentWindow.focus(); fr.contentWindow.print(); } catch { window.open(url, '_blank'); } setTimeout(() => fr.remove(), 60000); };
      document.body.append(fr);
      return;
    }
    if (win) win.location.href = url; else link();
  } catch (e) { win?.close(); toast(e.message, 'err'); }
}

// ---------- Scherm: lijst ----------
let filter = { status: '', q: '' };

export async function offersView(view, ctx, sub = '') {
  const o = await open(view, ctx);
  if (!o) return;
  if (sub) return editorView(view, ctx, o, sub);
  const { book, store } = o;
  view.innerHTML = '<p class="muted">Offertes laden…</p>';
  const { data } = await store.index();
  const list = data.list.filter((x) => !x.deleted).sort((a, b) => (b.year - a.year) || (b.seq - a.seq));
  const year = Number(today().slice(0, 4));
  const next = Number(data.counter?.[year]) || takeNumber({}, year).seq;
  const st = settingsOf(book);

  const rowsHtml = () => {
    const words = filter.q.toLowerCase().split(/\s+/).filter(Boolean);
    const rows = list.filter((x) => (!filter.status || x.status === filter.status) && words.every((w) => `${x.number} ${x.customer} ${x.subject}`.toLowerCase().includes(w)));
    if (!rows.length) return `<p class="muted">${list.length ? 'Geen offertes gevonden.' : 'Nog geen offertes. Maak je eerste offerte met ＋ Nieuwe offerte.'}</p>`;
    return rows.map((x) => `<div class="of-row" data-id="${esc(x.id)}">
        <a class="of-row-main" href="#beheer/offertes/${esc(x.id)}"><b>${esc(x.number)}</b> <span>${esc(x.customer || 'Geen klant')}</span>
          <small class="muted">${esc(x.subject || '—')} · ${esc(fmtDate(x.date, { day: 'numeric', month: 'short', year: 'numeric' }))}</small></a>
        <span class="of-row-total">${eur(x.total)}</span>
        <span class="pill of-st-${esc(x.status)}">${esc(STATUSES[x.status] ?? x.status)}</span>
        <span class="of-row-acts"><button type="button" class="icon-btn" data-act="view" title="Voorbeeld" aria-label="Voorbeeld">👁</button><button type="button" class="icon-btn" data-act="print" title="Afdrukken" aria-label="Afdrukken">🖨</button></span>
      </div>`).join('');
  };

  view.innerHTML = `<section class="card">
      <div class="row spread"><span class="muted small">${list.length} offerte${list.length === 1 ? '' : 's'}</span><button type="button" class="primary" data-act="new">＋ Nieuwe offerte</button></div>
      <input type="search" class="todo-search" id="ofSearch" placeholder="🔍 Zoek op nummer, klant of onderwerp…" value="${esc(filter.q)}" autocomplete="off" aria-label="Zoek een offerte">
      <div class="of-seg of-filter">${[['', 'Alle'], ...Object.entries(STATUSES)].map(([k, v]) => `<button type="button" data-st="${k}" class="${filter.status === k ? 'on' : ''}">${v}</button>`).join('')}</div>
      <div id="ofList" class="of-list">${rowsHtml()}</div>
      <div id="ofOut"></div>
    </section>
    <section class="card fold-card">${fold('of-settings', `Instellingen offertes${info('Het volgende nummer en de standaardteksten voor nieuwe offertes. In een offerte kan je de teksten nog aanpassen.')}`, `
      <form class="form-grid" id="ofSet">
        <label><span>Volgend nummer ${year}</span><input name="next" inputmode="numeric" value="${next}"></label>
        <label><span>Geldigheid (maanden)</span><input name="validMonths" inputmode="numeric" value="${esc(st.validMonths)}"></label>
        <label style="grid-column:1/-1"><span>Aanhef</span><textarea name="intro" rows="2">${esc(st.intro)}</textarea></label>
        <label style="grid-column:1/-1"><span>Onder de prijs</span><textarea name="priceNote" rows="3">${esc(st.priceNote)}</textarea></label>
        <div style="grid-column:1/-1" id="ofSetSections"></div>
        <label style="grid-column:1/-1"><span>Slot</span><textarea name="closing" rows="2">${esc(st.closing)}</textarea></label>
        <label><span>Ondertekend door</span><input name="signer" value="${esc(st.signer)}" autocomplete="off"></label>
        <label style="grid-column:1/-1"><span>Algemene verkoopsvoorwaarden (laatste pagina)</span><textarea name="conditions" rows="8" placeholder="Plak hier je algemene verkoopsvoorwaarden">${esc(st.conditions)}</textarea></label>
        <div class="row" style="grid-column:1/-1"><button class="primary">Bewaren</button></div>
      </form>`)}</section>`;

  let sections = st.sections.map((s) => ({ ...s }));
  const drawSections = () => {
    view.querySelector('#ofSetSections').innerHTML = `<span class="of-lbl">Vaste rubrieken</span>${sections.map((s, i) => `<div class="of-sec" data-s="${i}">
      <input data-sf="title" value="${esc(s.title)}" placeholder="Titel, bv. Betaling" aria-label="Titel"><textarea data-sf="text" rows="${String(s.text).length > 60 ? 3 : 1}" aria-label="Tekst">${esc(s.text)}</textarea>
      <button type="button" class="link danger small" data-sdel="${i}">Weg</button></div>`).join('')}
      <button type="button" class="link small" data-sadd>＋ Rubriek</button>`;
  };
  drawSections();
  const setForm = view.querySelector('#ofSet');
  setForm.oninput = (e) => { const s = e.target.closest('[data-s]'); if (s && e.target.dataset.sf) sections[Number(s.dataset.s)][e.target.dataset.sf] = e.target.value; };
  setForm.onclick = (e) => {
    if (e.target.closest('[data-sadd]')) { sections.push({ title: '', text: '' }); drawSections(); }
    const d = e.target.closest('[data-sdel]');
    if (d) { sections.splice(Number(d.dataset.sdel), 1); drawSections(); }
  };
  setForm.onsubmit = async (e) => {
    e.preventDefault();
    const f = setForm.elements;
    const nr = Number(f.next.value);
    if (!Number.isInteger(nr) || nr < 1) return toast('Vul een geldig volgend nummer in.', 'err');
    try {
      await book.change((c) => {
        c.offer = { validMonths: Number(f.validMonths.value) || 3, intro: f.intro.value, priceNote: f.priceNote.value, closing: f.closing.value, signer: f.signer.value.trim(),
          conditions: f.conditions.value, sections: sections.filter((s) => s.title.trim() || s.text.trim()) };
      });
      if (nr !== next) await store.changeIndex((d) => { d.counter = { ...(d.counter ?? {}), [year]: nr }; });
      toast('Instellingen offertes bewaard', 'ok');
    } catch (err) { toast(err.message, 'err'); }
  };

  view.querySelector('#ofSearch').oninput = (e) => { filter.q = e.target.value; view.querySelector('#ofList').innerHTML = rowsHtml(); };
  view.querySelectorAll('[data-st]').forEach((b) => b.onclick = () => {
    filter.status = b.dataset.st;
    view.querySelectorAll('[data-st]').forEach((x) => x.classList.toggle('on', x === b));
    view.querySelector('#ofList').innerHTML = rowsHtml();
  });
  view.querySelector('[data-act=new]').onclick = async (e) => {
    e.target.disabled = true;
    try { const offer = await store.create(settingsOf(book)); location.hash = `#beheer/offertes/${offer.id}`; } catch (err) { toast(err.message, 'err'); e.target.disabled = false; }
  };
  view.querySelector('#ofList').onclick = (e) => {
    const b = e.target.closest('[data-act]');
    if (!b) return;
    const id = b.closest('[data-id]').dataset.id;
    const make = async () => {
      const offer = await store.read(id);
      if (!offer) throw new Error('Offerte niet gevonden.');
      return offerPdf({ offer, cfg: book.cfg, customer: customerOf(ctx, offer.customerId), master: ctx.master(), settings: settingsOf(book) });
    };
    const x = list.find((r) => r.id === id);
    showPdf(make, { print: b.dataset.act === 'print', name: fileName(x ?? { number: '' }), out: view.querySelector('#ofOut') });
  };
}

// ---------- Scherm: één offerte ----------
async function editorView(view, ctx, { book, store, drive, folders }, id) {
  view.innerHTML = '<p class="muted">Offerte laden…</p>';
  const offer = await store.read(id);
  if (!offer) { view.innerHTML = '<section class="card"><p>Offerte niet gevonden.</p><a class="btn secondary" href="#beheer/offertes">Terug naar de offertes</a></section>'; return; }
  await book.allLists().catch(() => {});
  const cfg = book.cfg;
  const settings = settingsOf(book);
  const master = () => ctx.master();
  let finding = null; // post waarvoor materiaal gezocht wordt
  let saveTimer = null;
  let saving = Promise.resolve();
  let newCust = false;

  const custName = () => customerOf(ctx, offer.customerId)?.name ?? '';
  const status = (txt) => { const s = view.querySelector('#ofSaved'); if (s) s.textContent = txt; };
  const saveNow = () => {
    clearTimeout(saveTimer);
    saving = saving.then(() => store.save(offer, custName())).then(() => status('✓ Bewaard')).catch((e) => { status('⚠ Niet bewaard'); toast(e.message, 'err'); });
    return saving;
  };
  const save = () => { status('Bewaren…'); clearTimeout(saveTimer); saveTimer = setTimeout(saveNow, 1200); };
  // weg van dit scherm: wat nog moest bewaard worden meteen bewaren
  window.addEventListener('hashchange', () => { if (saveTimer) saveNow(); }, { once: true });

  const wtOptions = (sel) => `${workTypesOf(master()).filter((w) => w.id !== 'laden').map((w) => `<option value="${esc(w.id)}" ${w.id === sel ? 'selected' : ''}>${esc(w.name)}${cfg.rates?.[w.id] != null ? ` · ${nl(cfg.rates[w.id])} €/u` : ''}</option>`).join('')}
    <option value="${ATELIER}" ${sel === ATELIER ? 'selected' : ''}>Atelier (elektrische werken)${cfg.atelier != null ? ` · ${nl(cfg.atelier)} €/u` : ''}</option>`;
  const numIn = (f, v, ph = '', w = '') => `<input data-lf="${f}" inputmode="decimal" value="${nl(v)}" placeholder="${ph}" autocomplete="off"${w ? ` style="width:${w}"` : ''}>`;

  const lineHtml = (l, j) => {
    const sale = lineSale(l);
    const regie = offer.labour === 'regie' && LABOUR.has(l.type);
    const body = {
      mat: `<input data-lf="desc" class="of-l-desc" value="${esc(l.desc)}" placeholder="Typ om een artikel te zoeken…" autocomplete="off">
        <label><small>Aantal</small>${numIn('qty', l.qty, '1')}</label><label><small>Eenh.</small><input data-lf="unit" value="${esc(l.unit ?? '')}" placeholder="st" autocomplete="off"></label>
        <label><small>Netto</small>${numIn('net', l.net, '0,00')}</label><label><small>Marge %</small>${numIn('margin', l.margin, '')}</label>`,
      uur: `<select data-lf="workType" data-native class="of-l-desc" aria-label="Soort werk">${wtOptions(l.workType)}</select>
        <label><small>Uren</small>${numIn('qty', l.qty, '0')}</label><label><small>€/u</small>${numIn('rate', l.rate, '')}</label>`,
      verpl: `<span class="of-l-desc">Verplaatsing</span><label><small>Uren</small>${numIn('qty', l.qty, '0')}</label><label><small>€/u</small>${numIn('rate', l.rate, '')}</label>`,
      km: `<span class="of-l-desc">Kilometers</span><label><small>Km</small>${numIn('qty', l.qty, '0')}</label><label><small>€/km</small>${numIn('rate', l.rate, '')}</label>`,
      forfait: `<input data-lf="desc" class="of-l-desc" value="${esc(l.desc)}" placeholder="Omschrijving, bv. keuring" autocomplete="off"><label><small>Bedrag</small>${numIn('amount', l.amount, '0')}</label>`,
    }[l.type];
    return `<div class="of-line of-l-${l.type}${l.type === 'mat' && l.net == null ? ' bad' : ''}" data-l="${j}">
      <span class="of-l-type">${LINE_TYPES[l.type]}${l.code ? `<small class="muted"> · ${esc(l.code)}</small>` : ''}</span>${body}
      <b class="of-l-amt" data-out="amt">${regie ? '<small class="muted">regie</small> ' : ''}${eur(sale)}</b>
      <button type="button" class="link danger small" data-act="del-line" aria-label="Regel wissen">✕</button></div>`;
  };

  const postHtml = (p, i) => {
    const s = postSums(p, offer);
    const hasLabour = (p.calc ?? []).some((l) => LABOUR.has(l.type));
    return `<section class="card of-post${p.option ? ' option' : ''}" data-p="${i}">
      <div class="of-post-head"><span class="of-letter">${letter(i)})</span>
        <input data-pf="title" class="of-title" value="${esc(p.title)}" placeholder="Titel van de post, bv. Verdeelbord" autocomplete="off" aria-label="Titel van de post">
        <b class="of-price" data-out="price">${eur(s.price)}</b></div>
      <textarea data-pf="lines" rows="${Math.max(3, String(p.lines ?? '').split('\n').length + 1)}" placeholder="Wat zit erin? Eén punt per lijn (komt met een streepje op de offerte)" aria-label="Inhoud van de post">${esc(p.lines)}</textarea>
      ${fold(`of-calc-${p.id}`, `🧮 Calculatie`, `
        <div class="of-lines">${(p.calc ?? []).map(lineHtml).join('') || '<p class="muted small">Nog geen regels. Voeg materiaal, uren of een forfait toe.</p>'}</div>
        ${finding === i ? `<div class="fb-search of-find"><input type="search" placeholder="Zoek in de prijslijsten (code of omschrijving)…" autocomplete="off" aria-label="Zoek materiaal"><ul></ul></div>` : ''}
        <div class="of-add">
          <button type="button" class="secondary small" data-add="mat">＋ Materiaal</button>
          <button type="button" class="secondary small" data-add="uur">＋ Uren</button>
          <button type="button" class="secondary small" data-add="verpl">＋ Verplaatsing</button>
          <button type="button" class="secondary small" data-add="km">＋ Km</button>
          <button type="button" class="secondary small" data-add="forfait">＋ Forfait</button>
        </div>
        <div class="of-post-sum" data-out="sum">${postSumHtml(p, s, hasLabour)}</div>
        <label class="of-own"><span>Prijs zelf invullen <small class="muted">(leeg = berekend: ${eur(s.calc)})</small></span>${`<input data-pf="price" inputmode="decimal" value="${nl(p.price)}" placeholder="${nl(s.calc)}" autocomplete="off">`}</label>`,
      { open: !(p.calc ?? []).length || finding === i, extra: `<span data-out="calcx">${(p.calc ?? []).length} regel${(p.calc ?? []).length === 1 ? '' : 's'}</span>` })}
      <div class="row spread of-post-foot">
        <label class="check"><input type="checkbox" data-pf="option" ${p.option ? 'checked' : ''}> Optie <small class="muted">(telt niet mee in de prijs)</small></label>
        <span class="row"><button type="button" class="link small" data-act="up" ${i ? '' : 'disabled'} aria-label="Post naar boven">↑</button><button type="button" class="link small" data-act="down" ${i < offer.posts.length - 1 ? '' : 'disabled'} aria-label="Post naar onder">↓</button><button type="button" class="link danger small" data-act="del-post">Post wissen</button></span>
      </div></section>`;
  };
  const postSumHtml = (p, s, hasLabour) => `<span>Materiaal ${eur(s.matSale)}${s.matCost ? ` <small class="muted">(kost ${eur(s.matCost)})</small>` : ''}</span>
    ${hasLabour ? `<span>Arbeid ${eur(s.labour)}${s.hours ? ` <small class="muted">(${nl(s.hours)} u)</small>` : ''}${offer.labour === 'regie' ? ' <small class="muted">in regie</small>' : ''}</span>` : ''}
    ${s.forfait ? `<span>Forfait ${eur(s.forfait)}</span>` : ''}<span><b>Berekend ${eur(s.calc)}</b></span>`;

  const summaryHtml = () => {
    const t = offerTotals(offer);
    return `<h2>Samenvatting${info('Enkel voor jou. De marge is die op het materiaal (verkoopprijs min nettoprijs). Opties tellen niet mee.')}</h2>
      <div class="fb-totals">
        <div><span>Materiaal: kost</span><b>${eur(t.matCost)}</b></div>
        <div><span>Materiaal: verkoop</span><b>${eur(t.matSale)}</b></div>
        <div><span>Marge materiaal</span><b>${eur(t.matMargin)}${t.matPct != null ? ` · ${nl(t.matPct)} %` : ''}</b></div>
        <div><span>Arbeid${offer.labour === 'regie' ? ' (in regie, niet in de prijs)' : ''}</span><b>${eur(t.labour)} · ${nl(t.hours)} u${t.travelHours ? ` + ${nl(t.travelHours)} u verpl.` : ''}</b></div>
        ${t.forfait ? `<div><span>Forfaits</span><b>${eur(t.forfait)}</b></div>` : ''}
        ${t.options ? `<div><span>Opties (niet in de prijs)</span><b>${eur(t.options)}</b></div>` : ''}
        <div class="fb-total"><span>${t.options ? 'Prijs excl. opties' : 'Totaalprijs'} (excl. btw)</span><b>${eur(t.total)}</b></div>
      </div>`;
  };

  const draw = () => {
    const m = master();
    const customers = alive(m.customers).sort(byName);
    const c = customerOf(ctx, offer.customerId);
    view.innerHTML = `
      <div class="of-bar"><span class="of-bar-title"><b>${esc(offer.number)}</b> <span class="muted" id="ofSaved">✓ Bewaard</span></span>
        <span class="row"><button type="button" class="secondary small" data-act="view" title="Voorbeeld">👁<span class="of-bl"> Voorbeeld</span></button><button type="button" class="secondary small" data-act="print" title="Afdrukken">🖨<span class="of-bl"> Afdrukken</span></button><button type="button" class="primary small" data-act="upload" title="PDF op OneDrive bewaren">📄<span class="of-bl"> Op OneDrive</span></button></span></div>
      <div id="ofOut"></div>
      <section class="card"><div class="row spread"><h2>${esc(offer.kind)} ${esc(offer.number)}${offer.version > 1 ? `-${offer.version}` : ''}</h2>
          <select data-of="status" data-native class="of-status of-st-${esc(offer.status)}" aria-label="Status">${Object.entries(STATUSES).map(([k, v]) => `<option value="${k}" ${offer.status === k ? 'selected' : ''}>${v}</option>`).join('')}</select></div>
        <div class="form-grid">
          <label style="grid-column:1/-1"><span>Klant</span><span class="sel-plus"><select data-of="customerId" aria-label="Klant"><option value="">— kies een klant —</option>${customers.map((x) => `<option value="${esc(x.id)}" ${x.id === offer.customerId ? 'selected' : ''}>${esc(x.name)}${x.city ? ` · ${esc(x.city)}` : ''}</option>`).join('')}</select>
            <button type="button" class="round-plus" data-act="new-cust" aria-label="Nieuwe klant toevoegen" title="Nieuwe klant">+</button></span></label>
          ${newCust ? `<div class="row" style="grid-column:1/-1"><input id="ofNewCust" placeholder="Naam van de nieuwe klant" autocomplete="off" aria-label="Naam van de nieuwe klant" style="flex:1"><button type="button" class="primary small" data-act="add-cust">Toevoegen</button><button type="button" class="link small" data-act="cancel-cust">Annuleren</button></div>` : ''}
          ${c ? `<p class="muted small" style="grid-column:1/-1;margin:0">${esc([c.street, [c.postcode, c.city].filter(Boolean).join(' '), c.vat ? `btw ${c.vat}` : ''].filter(Boolean).join(' · ') || 'Nog geen adres: vul het aan bij Instellingen → Klanten.')}</p>` : ''}
          <label style="grid-column:1/-1"><span>Onderwerp</span><input data-of="subject" value="${esc(offer.subject)}" placeholder="bv. Nieuw verdeelbord 250A – prismaset" autocomplete="off"></label>
          <label><span>Datum</span><input type="date" data-of="date" value="${esc(offer.date)}"></label>
          <label><span>Soort</span><select data-of="kind" data-native>${['Budget offerte', 'Offerte'].map((k) => `<option ${offer.kind === k ? 'selected' : ''}>${k}</option>`).join('')}</select></label>
        </div></section>
      <section class="card"><h2>Weergave en prijs</h2>
        <div class="of-opts">
          <label class="check"><input type="checkbox" data-of="showPostPrices" ${offer.showPostPrices ? 'checked' : ''}> Prijs per post tonen <small class="muted">(uit = enkel de totaalprijs)</small></label>
          <div class="of-seg" role="radiogroup" aria-label="Arbeid"><button type="button" data-labour="prijs" class="${offer.labour !== 'regie' ? 'on' : ''}">Arbeid in de prijs</button><button type="button" data-labour="regie" class="${offer.labour === 'regie' ? 'on' : ''}">Arbeid in regie</button></div>
          ${offer.labour === 'regie' ? `<label class="check"><input type="checkbox" data-of="showHours" ${offer.showHours ? 'checked' : ''}> Geschatte uren tonen</label>` : ''}
          <label class="of-round"><span>Afronden per post</span><select data-of="round" data-native>${[[0, 'Niet (op de cent)'], [1, 'Op hele euro'], [10, 'Op 10 euro'], [50, 'Op 50 euro']].map(([v, l]) => `<option value="${v}" ${Number(offer.round ?? 1) === v ? 'selected' : ''}>${l}</option>`).join('')}</select></label>
        </div></section>
      <h2 class="section-title">Posten</h2>
      <div id="ofPosts">${offer.posts.map(postHtml).join('')}</div>
      <button type="button" class="row-add" data-act="add-post"><span aria-hidden="true">＋</span> Post toevoegen</button>
      <section class="card"><h2>Tekst onder de posten${info('Bv. "Budget in veronderstelling dat bestaande kabels herbruikt kunnen worden" of "Graafwerken niet inbegrepen".')}</h2>
        <textarea data-of="notes" rows="3" placeholder="Veronderstellingen, uitsluitingen, …">${esc(offer.notes)}</textarea></section>
      <section class="card" id="ofSummary">${summaryHtml()}</section>
      <section class="card fold-card">${fold(`of-slot-${offer.id}`, 'Aanhef en slotteksten', `
        <div class="form-grid">
          <label style="grid-column:1/-1"><span>Aanhef</span><textarea data-of="intro" rows="2">${esc(offer.intro)}</textarea></label>
          <label style="grid-column:1/-1"><span>Onder de prijs${info('De uurtarieven komen er automatisch onder (uit Tarieven). Bij arbeid in regie ook de vermelding regie, en de geschatte uren als je dat aanvinkt.')}</span><textarea data-of="priceNote" rows="3">${esc(offer.priceNote)}</textarea></label>
          ${(offer.sections ?? []).map((s, k) => `<div class="of-sec" data-s="${k}" style="grid-column:1/-1"><input data-sf="title" value="${esc(s.title)}" aria-label="Titel"><textarea data-sf="text" rows="${String(s.text).length > 60 ? 3 : 1}" aria-label="Tekst">${esc(s.text)}</textarea><button type="button" class="link danger small" data-act="del-sec" data-k="${k}">Weg</button></div>`).join('')}
          <button type="button" class="link small" data-act="add-sec" style="grid-column:1/-1;justify-self:start">＋ Rubriek</button>
          <label><span>Geldigheid (maanden)</span><input data-of="validMonths" inputmode="numeric" value="${esc(offer.validMonths)}"></label>
          <label><span>Ondertekend door</span><input data-of="signer" value="${esc(offer.signer)}" autocomplete="off"></label>
          <label style="grid-column:1/-1"><span>Slot</span><textarea data-of="closing" rows="2">${esc(offer.closing)}</textarea></label>
          <label class="check" style="grid-column:1/-1"><input type="checkbox" data-of="withConditions" ${offer.withConditions ? 'checked' : ''}> Algemene verkoopsvoorwaarden als laatste pagina${settings.conditions?.trim() ? '' : ' <small class="warn-text">(nog niet ingevuld bij Instellingen offertes)</small>'}</label>
        </div>`)}</section>
      <div class="row of-end"><button type="button" class="secondary" data-act="copy">Kopie als nieuwe offerte</button><button type="button" class="link danger" data-act="delete">Offerte wissen</button></div>`;
  };

  /** Bedragen bijwerken zonder het scherm opnieuw te tekenen (de cursor blijft staan) */
  const refresh = () => {
    view.querySelectorAll('[data-p]').forEach((el) => {
      const p = offer.posts[Number(el.dataset.p)];
      if (!p) return;
      const s = postSums(p, offer);
      el.querySelector('[data-out=price]').textContent = eur(s.price);
      el.querySelector('[data-out=sum]').innerHTML = postSumHtml(p, s, (p.calc ?? []).some((l) => LABOUR.has(l.type)));
      const own = el.querySelector('[data-pf=price]');
      if (own) { own.placeholder = nl(s.calc); own.previousElementSibling.querySelector('small').textContent = `(leeg = berekend: ${eur(s.calc)})`; }
      el.querySelectorAll('[data-l]').forEach((le) => {
        const l = p.calc[Number(le.dataset.l)];
        if (!l) return;
        le.querySelector('[data-out=amt]').innerHTML = `${offer.labour === 'regie' && LABOUR.has(l.type) ? '<small class="muted">regie</small> ' : ''}${eur(lineSale(l))}`;
        le.classList.toggle('bad', l.type === 'mat' && l.net == null);
      });
    });
    view.querySelector('#ofSummary').innerHTML = summaryHtml();
  };

  const postOf = (el) => offer.posts[Number(el.closest('[data-p]')?.dataset.p)];
  const redraw = () => { const y = window.scrollY; draw(); window.scrollTo(0, y); };

  const newLine = (type) => {
    const base = { id: uid(), type };
    if (type === 'mat') return { ...base, desc: '', qty: 1, unit: 'st', net: null, margin: cfg.margin ?? 0 };
    if (type === 'uur') { const wt = workTypesOf(master()).find((w) => w.id === 'elektrisch')?.id ?? workTypesOf(master())[0]?.id ?? 'elektrisch'; return { ...base, workType: wt, qty: null, rate: cfg.rates?.[wt] ?? null }; }
    if (type === 'verpl') return { ...base, qty: null, rate: cfg.travel ?? null };
    if (type === 'km') return { ...base, qty: null, rate: cfg.km ?? null };
    return { ...base, desc: '', amount: null };
  };

  const showFind = (box, q) => {
    const ul = box.querySelector('ul');
    const hits = searchItems(book.lists, q, 25, cfg);
    ul.innerHTML = q.trim() ? (hits.length ? hits.map((h, k) => `<li><button type="button" data-hit="${k}"><b>${esc(h.desc)}</b><small class="muted">${esc(book.lists[h.supplier]?.name ?? h.supplier)} · ${esc(h.code)} · ${eur(h.net)}${h.unit ? `/${esc(h.unit)}` : ''}</small></button></li>`).join('')
      : '<li class="muted small">Niets gevonden in de prijslijsten.</li>') : '';
    ul._hits = hits;
  };

  draw();

  // Materiaal: voorstellen tijdens het typen uit de prijslijsten (met prijs) en de Artikels van de app
  suggestOn(view, '.of-l-mat input[data-lf=desc]', (input) => ({
    search: async (q) => {
      const hits = searchItems(book.lists, q, 15, cfg).map((h) => ({ label: h.desc || h.code, sub: `${book.lists[h.supplier]?.name ?? h.supplier} · ${h.code} · ${eur(h.sale)}${h.unit ? `/${h.unit}` : ''}`, data: h }));
      const words = queryWords(q);
      const seen = new Set(hits.map((x) => plain(x.label)));
      const own = alive(master().articles).filter((a) => a.active !== false && !seen.has(plain(a.name)) && hasWords(`${a.code ?? ''} ${a.name}`, words))
        .slice(0, 5).map((a) => ({ label: a.name, sub: [a.code, a.unit, 'zonder prijs'].filter(Boolean).join(' · '), data: { desc: a.name, unit: a.unit, code: a.code || null, supplier: null, net: null, margin: cfg.margin ?? 0 } }));
      return [...hits, ...own].slice(0, 20);
    },
    onPick: ({ data: h }) => {
      const p = postOf(input);
      const le = input.closest('[data-l]');
      if (!p || !le) return;
      const l = p.calc[Number(le.dataset.l)];
      Object.assign(l, { desc: h.desc || h.code, pickedDesc: h.desc || h.code, code: h.code, supplier: h.supplier, unit: h.unit || l.unit || 'st', net: h.net ?? l.net, margin: h.net != null ? h.margin : l.margin });
      save(); redraw();
      const q = view.querySelector(`[data-p="${offer.posts.indexOf(p)}"] [data-l="${le.dataset.l}"] [data-lf=qty]`);
      q?.focus(); q?.select?.();
    },
  }));

  view.oninput = (e) => {
    const t = e.target;
    if (t.dataset.of && ['subject', 'notes', 'intro', 'priceNote', 'closing', 'signer'].includes(t.dataset.of)) { offer[t.dataset.of] = t.value; save(); return; }
    if (t.dataset.of === 'validMonths') { offer.validMonths = Number(t.value) || 3; save(); return; }
    if (t.dataset.sf) { offer.sections[Number(t.closest('[data-s]').dataset.s)][t.dataset.sf] = t.value; save(); return; }
    const p = postOf(t);
    if (!p) return;
    if (t.dataset.pf === 'title' || t.dataset.pf === 'lines') { p[t.dataset.pf] = t.value; save(); return; }
    if (t.dataset.pf === 'price') { const v = parseInput(t.value); p.price = t.value.trim() === '' ? null : v; save(); refresh(); return; }
    if (t.closest('.of-find')) { showFind(t.closest('.of-find'), t.value); return; }
    const le = t.closest('[data-l]');
    if (le && t.dataset.lf) {
      const l = p.calc[Number(le.dataset.l)];
      if (['desc', 'unit'].includes(t.dataset.lf)) l[t.dataset.lf] = t.value;
      // zelf verder getypt: niet meer gekoppeld aan het gekozen artikel (de prijs blijft staan)
      if (t.dataset.lf === 'desc' && l.code && t.value !== l.pickedDesc) { l.code = null; l.supplier = null; l.pickedDesc = null; }
      else l[t.dataset.lf] = t.value.trim() === '' ? null : parseInput(t.value);
      save(); refresh();
    }
  };

  view.onchange = (e) => {
    const t = e.target;
    const k = t.dataset.of;
    if (k === 'customerId') {
      offer.customerId = t.value || null; save(); redraw(); return;
    }
    if (k === 'status') { offer.status = t.value; t.className = `of-status of-st-${t.value}`; saveNow(); return; }
    if (k === 'date') { if (isDate(t.value)) { offer.date = t.value; save(); } return; }
    if (k === 'kind') { offer.kind = t.value; save(); redraw(); return; }
    if (k === 'round') { offer.round = Number(t.value); save(); refresh(); return; }
    if (['showPostPrices', 'showHours', 'withConditions'].includes(k)) { offer[k] = t.checked; save(); return; }
    const p = postOf(t);
    if (p && t.dataset.pf === 'option') { p.option = t.checked; t.closest('.of-post').classList.toggle('option', t.checked); save(); refresh(); return; }
    if (p && t.dataset.lf === 'workType') {
      const l = p.calc[Number(t.closest('[data-l]').dataset.l)];
      l.workType = t.value;
      l.rate = (t.value === ATELIER ? cfg.atelier : cfg.rates?.[t.value]) ?? l.rate;
      save(); redraw();
    }
  };

  view.onclick = async (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    const hit = b.dataset.hit;
    if (hit != null) {
      const p = postOf(b);
      const h = b.closest('ul')._hits[Number(hit)];
      p.calc.push({ id: uid(), type: 'mat', desc: h.desc, code: h.code, supplier: h.supplier, unit: h.unit || 'st', qty: 1, net: h.net, margin: h.margin });
      save(); redraw();
      const box = view.querySelector('.of-find input');
      box?.focus();
      return;
    }
    if (b.dataset.labour) { offer.labour = b.dataset.labour; save(); redraw(); return; }
    if (b.dataset.add) { const p = postOf(b); p.calc.push(newLine(b.dataset.add)); finding = null; save(); redraw(); view.querySelector(`[data-p="${offer.posts.indexOf(p)}"] [data-l="${p.calc.length - 1}"] input`)?.focus(); return; }
    const act = b.dataset.act;
    if (!act) return;
    const p = postOf(b);
    const pi = p ? offer.posts.indexOf(p) : -1;
    if (act === 'add-post') {
      offer.posts.push({ id: uid(), title: '', lines: '', option: false, price: null, calc: [] });
      save(); redraw();
      view.querySelector(`[data-p="${offer.posts.length - 1}"] [data-pf=title]`)?.focus();
    } else if (act === 'del-post') {
      if (await confirmDialog({ title: `Post ${letter(pi)}) wissen?`, text: `${p.title || 'Deze post'} en de calculatie eronder verdwijnen.`, ok: 'Wissen', cancel: 'Annuleren' })) { offer.posts.splice(pi, 1); save(); redraw(); }
    } else if (act === 'up' || act === 'down') {
      const to = act === 'up' ? pi - 1 : pi + 1;
      [offer.posts[pi], offer.posts[to]] = [offer.posts[to], offer.posts[pi]];
      save(); redraw();
    } else if (act === 'del-line') {
      p.calc.splice(Number(b.closest('[data-l]').dataset.l), 1); save(); redraw();
    } else if (act === 'find') {
      finding = finding === pi ? null : pi; redraw();
      view.querySelector('.of-find input')?.focus();
    } else if (act === 'add-sec') {
      offer.sections.push({ title: '', text: '' }); save(); redraw();
    } else if (act === 'del-sec') {
      offer.sections.splice(Number(b.dataset.k), 1); save(); redraw();
    } else if (act === 'new-cust') {
      newCust = true; redraw(); view.querySelector('#ofNewCust')?.focus();
    } else if (act === 'add-cust') {
      const name = view.querySelector('#ofNewCust').value.trim();
      if (!name) return toast('Typ de naam van de klant.', 'err');
      const c = createCustomer(ctx, name);
      offer.customerId = c.id; newCust = false; save(); redraw();
      toast('Klant toegevoegd. Het adres vul je aan bij Instellingen → Klanten.', 'ok');
    } else if (act === 'cancel-cust') {
      newCust = false; redraw();
    } else if (act === 'view' || act === 'print') {
      showPdf(() => offerPdf({ offer, cfg, customer: customerOf(ctx, offer.customerId), master: master(), settings }), { print: act === 'print', name: fileName(offer), out: view.querySelector('#ofOut') });
    } else if (act === 'upload') {
      b.disabled = true;
      try {
        await saveNow();
        const blob = await offerPdf({ offer, cfg, customer: customerOf(ctx, offer.customerId), master: master(), settings });
        const path = `${folders.offertes.replace(/\/+$/, '')}/${offer.year}/${fileName(offer)}`;
        await drive.upload(path, blob, 'application/pdf');
        offer.pdf = path; offer.pdfAt = Date.now();
        await saveNow();
        view.querySelector('#ofOut').innerHTML = `<p class="ok-text small">✔ Bewaard op OneDrive: <code>${esc(path)}</code></p>`;
        toast('Offerte op OneDrive gezet', 'ok');
      } catch (err) { toast(err.message, 'err'); } finally { b.disabled = false; }
    } else if (act === 'copy') {
      await saveNow();
      try { const copy = await store.create(settings, offer, custName()); toast(`Kopie gemaakt: ${copy.number}`, 'ok'); location.hash = `#beheer/offertes/${copy.id}`; } catch (err) { toast(err.message, 'err'); }
    } else if (act === 'delete') {
      if (!(await confirmDialog({ title: `Offerte ${offer.number} wissen?`, text: 'Ze verdwijnt uit de lijst. Het nummer wordt niet opnieuw gebruikt. Een PDF op OneDrive blijft staan.', ok: 'Wissen', cancel: 'Annuleren' }))) return;
      offer.deleted = true;
      await saveNow();
      location.hash = '#beheer/offertes';
    }
  };

  view.onkeydown = (e) => {
    // Enter in het zoekveld: het eerste resultaat toevoegen
    if (e.key === 'Enter' && e.target.closest('.of-find')) { e.preventDefault(); e.target.closest('.of-find').querySelector('[data-hit]')?.click(); }
    if (e.key === 'Enter' && e.target.id === 'ofNewCust') { e.preventDefault(); view.querySelector('[data-act=add-cust]')?.click(); }
  };
}
