// Beheer: dagoverzicht, stamgegevens, planning, facturatie en instellingen.
import { PATHS, EMPTY_MASTER } from './store.js';
import { renderDay, dayState, emptyReg, manualChanges, rulesFrom } from './day.js';
import { today, shiftDate, fmtDate, fmtHours, localTime, isDate, localDate as localDateOf } from './time.js';
import { parseLatLon, distance } from './geo.js';
import { geocode, addressLine, splitAddress } from './geocode.js';
import { readTable } from './xlsx.js';
import { tariffsView, pricesView, foldersView } from './prijzen.js';
import { invoiceView, postCalcView, toInvoiceView } from './factuur.js';
import { offersView } from './offerte.js';
import { workTypesOf, DEFAULT_WORK_TYPES, LOAD_WORK_TYPE, similarTo, workTypeOptions, newProjectDialog, STANDING_NAME, pickCustomerDialog, ensureStanding, findProject } from './projects.js';
import { todoToConfirm, todoItems, waitsForConfirm } from './todo.js';
import { weekStart, weekNumber, monthDays, shiftMonth, isoDay, holidayName } from './periods.js';
import { planningHtml, visibleDays, needOf, LEAVE, enableChipDrag, projectNeedLines, setProjectNeed, addProjectNeed, copyPlanned, nextWorkday } from './calendar.js';
import { renderProjects } from './projecten.js';
import { confirmDialog } from './update.js';
import { FIRM_COLORS, firmsOf, firmTag, defaultFirm, firmOfProject } from './firms.js';
import { adminRole, canSetDeveloper, viewAs, setViewAs, seesEmployee, ownsProject, ownsCustomer, canOpenTab, STATUTES, managesEmployee, employeeChangeError, employeeDeleteError, devFlag, OWNER_DEVELOPER } from './roles.js';
import { trackHtml, dayTotals } from './report.js';
import { hue } from './calendar.js';
import { esc, uid, alive, byName, projectLabel, toast, copyText, sha256, personPickHtml, info, fold, iosGroup, iosRow, matRowHtml, matAddHtml, wireSwipe, dropFile, listFilterHtml, LIST_SEARCH_MIN } from './ui.js';

/**
 * Wie badgede, volgens de tekst van Loxone:
 *  "…: Uitgang Deurgebruiker Hanne met toegangscode" → "Hanne"
 *  "…: Uitgang Deur met Algemeen" → "Algemeen";  "Codetoegang geweigerd" → "Codetoegang geweigerd"
 */
export function badgeIdentity(raw) {
  const t = String(raw ?? '').replace(/^\s*\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(:\d{2})?:?\s*/, '').trim();
  const user = t.match(/gebruiker\s*(.+?)\s+met\b/i);
  if (user) return user[1].trim();
  const via = t.match(/\bmet\s+(.+)$/i);
  if (via) return via[1].replace(/^(NFC-Tag\s+)+/i, '').trim();
  return t;
}

const SITE_TYPES = { klant: 'Klant / werf', atelier: 'Atelier', leverancier: 'Leverancier', thuis: 'Thuisadres werknemer' };

// ---------- Stamgegevens: veldbeschrijvingen ----------
const ENTITIES = {
  employees: {
    title: 'Werknemers', newLabel: 'Nieuwe werknemer',
    help: 'Iedereen opent dezelfde link (de app) en meldt zich aan met gebruikersnaam en wachtwoord. Geef bij een nieuwe werknemer een startwachtwoord (min. 8 tekens); de werknemer kan het zelf wijzigen bij Meer. "Nieuw wachtwoord" leeg laten = ongewijzigd; een nieuw wachtwoord meldt die werknemer overal af. "Loxone-gebruiker" = exact dezelfde naam als in Loxone Config. Een beheerder is ook gewoon werknemer, maar kan via de knop "Beheer" bovenaan ook het beheer openen. Firma (werkgever): een beheerder met een firma beheert enkel die firma; de beheerder van de standaardfirma is hoofdbeheerder. Ontwikkelaar: ziet alles en kan met "Bekijk als" het beheer van elke firma testen.',
    fields: [
      { k: 'name', label: 'Naam', req: true },
      { k: 'username', label: 'Gebruikersnaam', req: true, help: 'kleine letters, bv. ruben' },
      { k: 'password', label: 'Nieuw wachtwoord', type: 'password', noList: true, help: 'leeg = ongewijzigd (vergeten? stel hier een nieuw in)' },
      { k: 'loxone_user', label: 'Loxone-gebruiker' },
      { k: 'start_date', label: 'Uren tellen vanaf', type: 'date', noList: true, help: 'leeg = eerste ingegeven dag' },
      { k: 'statute', label: 'Statuut', type: 'select', options: () => STATUTES },
      { k: 'is_admin', label: 'Beheerder', type: 'bool', def: false },
      { k: 'no_confirm_projects', label: 'Nieuwe projecten zonder bevestiging', type: 'bool', def: false, noList: true, help: 'enkel voor een beheerder: projecten en klanten die hij aanmaakt hoeven niet meer bevestigd te worden' },
      { k: 'own_material', label: 'Eigen materiaal (zelfstandige)', type: 'bool', def: false, noList: true, help: 'bij gebruikt materiaal een vinkje "eigen materiaal": dat rekent hij zelf aan' },
      { k: 'firm_id', label: 'Firma (werkgever)', type: 'select', options: (m) => firmsOf(m), help: 'bij welke firma hij hoort; een beheerder met een firma beheert enkel die firma' },
      { k: 'is_developer', label: 'Ontwikkelaar', type: 'bool', def: false, help: 'de baas: ziet in het beheer alles, kan wisselen met "Bekijk als" en als enige een beheerder afzetten of verwijderen' },
      { k: 'has_password', label: 'Wachtwoord', type: 'bool', def: false, noForm: true },
      { k: 'active', label: 'Actief', type: 'bool' },
    ],
  },
  customers: {
    title: 'Klanten', newLabel: 'Nieuwe klant',
    help: 'Met een adres maakt de app zelf een locatie (zone) voor deze klant en zoekt de coördinaten op. Een volledige lijst inlezen kan onderaan met "Klanten importeren".',
    fields: [
      { k: 'name', label: 'Naam', req: true },
      { k: 'street', label: 'Adres', help: 'straat en nummer' },
      { k: 'postcode', label: 'Postcode' },
      { k: 'city', label: 'Gemeente' },
      { k: 'phone', label: 'Telefoon', noList: true },
      { k: 'vat', label: 'BTW-nummer' },
      { k: 'firm_id', label: 'Standaardfirma', type: 'select', options: (m) => firmsOf(m), help: 'nieuwe projecten van deze klant krijgen deze firma' },
      { k: 'note', label: 'Opmerking', noList: true },
    ],
  },
  sites: {
    title: 'Locaties', newLabel: 'Nieuwe locatie',
    help: 'Elke locatie krijgt een zone met een straal in meter. Coördinaten leeg laten = de app zoekt ze zelf op bij het adres (of tik "Zoek bij adres"). Klopt het niet? Rechtsklik op de plek in Google Maps → klik op de coördinaten (ze worden gekopieerd) en plak ze hier, of sta ter plaatse en tik "Mijn locatie". Klanten met een adres krijgen automatisch een locatie.',
    fields: [
      { k: 'type', label: 'Soort', type: 'select', req: true, options: () => Object.entries(SITE_TYPES).map(([id, name]) => ({ id, name })) },
      { k: 'name', label: 'Naam', req: true },
      { k: 'address', label: 'Adres' },
      { k: 'coords', label: 'Coördinaten', type: 'coords' },
      { k: 'radius_m', label: 'Straal (m)', type: 'number', def: 150 },
      { k: 'customer_id', label: 'Klant', type: 'select', options: (m) => alive(m.customers).sort(byName) },
      { k: 'employee_id', label: 'Werknemer (bij thuisadres)', type: 'select', options: (m) => alive(m.employees).map((e) => ({ id: e.username, name: e.name })).sort(byName) },
      { k: 'active', label: 'Actief', type: 'bool' },
    ],
  },
  projects: {
    title: 'Projecten', newLabel: 'Nieuw project',
    help: 'Koppel een project aan een klant en (optioneel) aan een werf. Heeft een klant maar één actief project, dan wordt het automatisch gekozen. Geen lopend project: dan komt het werk op het vaste project "Onderhoud en losse werken" van die klant.',
    fields: [
      { k: 'code', label: 'Projectcode' },
      { k: 'name', label: 'Naam', req: true },
      { k: 'customer_id', label: 'Klant', type: 'select', options: (m) => alive(m.customers).sort(byName) },
      { k: 'site_id', label: 'Werf', type: 'select', options: (m) => alive(m.sites).filter((s) => s.type === 'klant').sort(byName) },
      { k: 'work_type', label: 'Type werk', type: 'select', options: (m) => workTypesOf(m) },
      { k: 'firm_id', label: 'Voor (firma)', type: 'select', options: (m) => firmsOf(m), help: 'leeg = standaardfirma van de klant' },
      { k: 'standing', label: 'Vast project voor onderhoud en losse werken', type: 'bool', def: false, help: 'Werk bij deze klant zonder eigen project komt hierop. De app maakt dit vanzelf aan als het nog niet bestaat.' },
      { k: 'active', label: 'Actief', type: 'bool' },
    ],
  },
  firms: {
    title: "Firma's", newLabel: 'Nieuwe firma',
    help: 'Elke zelfstandige heeft een eigen firma met eigen projecten. Een project krijgt automatisch de standaardfirma van de klant; maakt een zelfstandige zelf een project zonder klant, dan zijn eigen firma. Projecten zonder firma (en zonder klant met een firma) horen bij de standaardfirma. De afkorting en kleur komen als labeltje in de projectlijst.',
    fields: [
      { k: 'tag', label: '', noForm: true, render: (r) => firmTag(r) },
      { k: 'name', label: 'Naam', req: true, help: 'bv. de naam van de firma' },
      { k: 'short', label: 'Afkorting', help: 'bv. W, PJ (leeg = beginletters)' },
      { k: 'owner', label: 'Zelfstandige', type: 'select', options: (m) => alive(m.employees).map((e) => ({ id: e.username, name: e.name })).sort(byName) },
      { k: 'color', label: 'Kleur', type: 'select', options: () => FIRM_COLORS, noList: true },
      { k: 'is_default', label: 'Standaardfirma', type: 'bool', def: false },
      { k: 'vat', label: 'BTW-nummer' },
      { k: 'address', label: 'Adres', noList: true, help: 'straat nr, postcode gemeente' },
      { k: 'phone', label: 'Telefoon', noList: true },
      { k: 'email', label: 'E-mail', noList: true },
      { k: 'active', label: 'Actief', type: 'bool' },
    ],
  },
  workTypes: {
    title: 'Soorten werk', newLabel: 'Nieuw soort werk',
    help: 'Werknemers kiezen bij elk tijdsblok welk soort werk ze deden (bv. elektrische werken, elektrisch tekenen, software). Dat komt mee in de export. "Zonder project": bv. onderhoud atelier, offertes, boekhouding of depannage; dan hoeft de werknemer geen project te kiezen.',
    fields: [{ k: 'name', label: 'Naam', req: true }, { k: 'no_project', label: 'Zonder project', type: 'bool', def: false }, { k: 'active', label: 'Actief', type: 'bool' }],
  },
  vans: {
    title: 'Bestelwagens', newLabel: 'Nieuwe bestelwagen',
    help: 'Elke bestelwagen krijgt op Dag een lijst "Aanvullen bestelwagen". Iedereen ziet alle bestelwagens; die van de gekozen werknemer staat bij hem open.',
    fields: [
      { k: 'name', label: 'Naam', req: true, help: 'bv. Caddy of 1-ABC-123' },
      { k: 'employee_id', label: 'Werknemer', type: 'select', options: (m) => alive(m.employees).map((e) => ({ id: e.username, name: e.name })).sort(byName) },
      { k: 'active', label: 'Actief', type: 'bool' },
    ],
  },
  articles: {
    title: 'Artikels', newLabel: 'Nieuw artikel',
    help: 'Artikellijst voor het materiaal. Werknemers kunnen ook vrije tekst ingeven.',
    fields: [
      { k: 'code', label: 'Artikelcode' },
      { k: 'name', label: 'Omschrijving', req: true },
      { k: 'unit', label: 'Eenheid', help: 'st, m, rol, …' },
      { k: 'active', label: 'Actief', type: 'bool' },
    ],
  },
};

/** Ja/nee-veld: niet ingevuld = standaardwaarde van het veld (meestal ja, bij "Beheerder" nee) */
const boolOf = (v, f) => {
  const val = v ?? f.def ?? true;
  return val !== false && val !== 0;
};

const fieldValue = (f, row, m) => {
  if (f.render) return f.render(row, m);
  if (f.type === 'bool') return boolOf(f.value ? f.value(row) : row[f.k], f) ? '✔' : '—';
  if (f.type === 'coords') {
    if (row.lat == null) return `<span class="pill warn">${row.geo === 'niet gevonden' ? 'adres niet gevonden' : 'ontbreekt'}</span>`;
    return `<a href="https://www.google.com/maps?q=${row.lat},${row.lon}" target="_blank" rel="noopener">kaart</a>${row.geo === 'straat' ? ' <span class="pill warn" title="Enkel de straat werd gevonden, niet het huisnummer">controleer</span>' : ''}${row.overlap && row.active === false ? ` <span class="pill warn" title="Zelfde plaats als ${esc(row.overlap)}: deze zone staat uit">= ${esc(row.overlap)}</span>` : ''}`;
  }
  if (f.type === 'select') { const v = f.value ? f.value(row) : row[f.k]; return esc(f.options(m, row).find((o) => o.id === v)?.name ?? ''); }
  return esc(row[f.k] ?? '');
};

/** Velden die in het formulier de volle breedte krijgen (tekstvak met knoppen ernaast) */
const WIDE_FIELDS = new Set(['password', 'coords']);

/** Aan/uit-keuze als regel in een iOS-lijst: tekst (en uitleg) links, schakelaar rechts */
function boolRow(f, row) {
  const v = f.value ? f.value(row) : row?.[f.k];
  const off = f.disabled?.(row);
  const sub = off && f.disabledWhy ? f.disabledWhy : f.help;
  return `<label class="check-row${off ? ' is-off' : ''}"><span>${f.label}${sub ? `<small>${esc(sub)}</small>` : ''}</span>
    <input type="checkbox" class="ios-switch" name="${f.k}" ${boolOf(v, f) ? 'checked' : ''} ${off ? `disabled title="${esc(f.disabledWhy ?? '')}"` : ''}></label>`;
}

function fieldInput(f, row, m) {
  const v = f.value ? f.value(row) : row?.[f.k];
  if (f.type === 'select') {
    return `<select name="${f.k}" ${f.req ? 'required' : ''}><option value="">—</option>${f.options(m, row).map((o) => `<option value="${esc(o.id)}" ${o.id === v ? 'selected' : ''}>${esc(o.name)}</option>`).join('')}</select>`;
  }
  if (f.type === 'coords') {
    return `<span class="row"><input name="coords" placeholder="leeg = zelf opzoeken bij het adres" value="${row?.lat != null ? `${row.lat}, ${row.lon}` : ''}"><button type="button" class="secondary" data-act="lookup">Zoek bij adres</button><button type="button" class="secondary" data-act="here">Mijn locatie</button></span>`;
  }
  if (f.type === 'password') {
    // zichtbaar voor de beheerder, zodat die het meteen kan doorgeven
    return `<span class="row"><input name="${f.k}" type="text" autocomplete="off" autocapitalize="none" spellcheck="false" minlength="8" placeholder="${esc(f.help ?? '')}"><button type="button" class="secondary" data-act="genpw">Genereer</button></span>`;
  }
  return `<input name="${f.k}" ${f.type === 'number' ? 'type="number" step="any"' : f.type === 'date' ? 'type="date"' : ''} value="${esc(v ?? f.def ?? '')}" ${f.req ? 'required' : ''} placeholder="${esc(f.help ?? '')}">`;
}

const PLAN_ONLY = 'enautec.planOnly'; // aangevinkte agenda's in het beheer (per toestel)

export class Admin {
  constructor(ctx) {
    this.ctx = ctx;
    this.date = today();
    this.planDate = today();
  }

  // ---------- Server ----------
  /** Beheerverzoek aan de server (met beheersleutel of als werknemer met beheerrecht) */
  server(path, opts = {}) {
    return this.ctx.serverAdmin(path, opts);
  }

  /** Heeft dit toestel toegang tot het beheer op de server? */
  hasServer() {
    return !!(this.ctx.serverUrl() && this.ctx.adminHeaders());
  }

  /** Rol in het beheer (ontwikkelaar, hoofdbeheerder of firmabeheerder), met "Bekijk als" van de ontwikkelaar */
  role() {
    const username = this.ctx.hasOwn?.() ? this.ctx.me?.()?.username ?? null : null;
    return adminRole(this.ctx.master(), username, { view: viewAs() });
  }

  /** Ontwikkelaar: keuzelijst "Bekijk als" bovenaan het beheer */
  viewAsBar() {
    const role = this.role();
    const firms = firmsOf(this.ctx.master());
    // firmabeheerder: enkel een regel met de eigen firma
    if (!role.developer && !role.all) return `<div class="viewas-bar"><label><span>Beheer van</span>${firmTag(role.firm)}<b>${esc(role.firm.name)}</b></label></div>`;
    if (!role.developer || !firms.length) return '';
    const main = defaultFirm(this.ctx.master());
    return `<div class="viewas-bar ${role.viewing ? 'on' : ''}"><label><span>🛠 Bekijk als${info('Enkel voor de ontwikkelaar: het beheer tonen zoals de beheerder van die firma het ziet. "Alles" = alles zien, zoals ontwikkelaar. Geldt enkel op dit toestel.')}</span>
      <select data-viewas aria-label="Bekijk als"><option value="">Alles (ontwikkelaar)</option>${firms.map((f) => `<option value="${esc(f.id)}" ${role.firm?.id === f.id ? 'selected' : ''}>${esc(f.name)}${f.id === main?.id ? ' (hoofdbeheer)' : ''}</option>`).join('')}</select></label></div>`;
  }

  /** Groep (balk onderaan) van een tabblad: agenda, projecten, facturatie of instellingen */
  groupOf(tab) {
    if (['overzicht', 'planning'].includes(tab)) return 'agenda';
    if (tab === 'todo' || tab === 'nieuw') return 'projecten';
    if (tab === 'tekort') return 'tekort';
    if (['export', 'prijzen', 'bijlage', 'nacalculatie', 'tefactureren'].includes(tab)) return 'facturatie';
    if (tab === 'offertes') return 'offertes';
    return 'instellingen';
  }

  /** Rode bolletjes: wat nog bevestigd moet worden per groep */
  counts() {
    // nieuwe klanten en projecten staan nu bij Projecten (niet meer bij Instellingen)
    const role = this.role();
    const m = this.ctx.master();
    const todos = role.all ? todoToConfirm(this.ctx)
      : todoItems(this.ctx).filter((t) => { const p = m.projects.find((x) => x.id === t.projectId); return waitsForConfirm(this.ctx, t) && (p ? ownsProject(m, role, p) : role.main); }).length;
    return { projecten: todos + this.pendingCount(), instellingen: role.main && this.msAlert?.level === 'err' ? 1 : 0 };
  }

  /** Waarschuwing van OneDrive (koppeling weg, geheim vervalt) ophalen; ververst de bolletjes */
  async loadMsAlert() {
    if (this.ctx.storage === 'test' || !this.ctx.msStatus) return null;
    try {
      const ms = await this.ctx.msStatus();
      this.msAlert = ms?.alert ?? null;
      this.ctx.refreshNav?.();
      return ms;
    } catch { return null; }
  }

  /** Melding bovenaan (Instellingen, OneDrive, Facturatie) */
  msAlertHtml() {
    const a = this.msAlert;
    return a ? `<div class="${a.level === 'err' ? 'error' : 'notice'} ms-alert">⚠ ${esc(a.text)} <a href="#beheer/instellingen" data-act="page:onedrive">Naar OneDrive</a></div>` : '';
  }

  render(el, tab = 'planning', subId = '') {
    this.el = el;
    this.tab = tab;
    if (tab !== 'overzicht') clearInterval(this.ovTimer);
    if (tab !== 'instellingen') this.setPage = '';
    // één keer per opstart: OneDrive-status (rood bolletje en melding bij een probleem)
    if (!this.msChecked) {
      this.msChecked = true;
      this.loadMsAlert().then(() => { if (this.msAlert && this.tab === 'export' && this.el?.isConnected) this.render(this.el, 'export'); });
    }
    const titles = { nieuw: 'Te bevestigen', firms: "Firma's", customers: 'Klanten', projects: 'Projecten', sites: 'Locaties', workTypes: 'Soorten werk', articles: 'Artikels',
      employees: 'Werknemers', vans: 'Bestelwagens', leveranciers: 'Leveranciers', andere: 'Andere', badges: 'Badges', toestellen: 'Toestellen', export: 'Facturatie', tarieven: 'Tarieven', prijzen: 'Prijslijsten en marges', mappen: 'OneDrive-mappen', bijlage: 'Factuurbijlage', tefactureren: 'Te factureren', nacalculatie: 'Nacalculatie', offertes: 'Offertes' };
    // een lijst uit Instellingen: terugknop linksboven
    const sub = this.groupOf(tab) === 'instellingen' && tab !== 'instellingen';
    el.innerHTML = `${sub ? `<a class="ios-back" href="#beheer/instellingen"><span aria-hidden="true">‹</span> Instellingen</a><h1 class="page-title">${esc(titles[tab] ?? '')}</h1>`
      : tab === 'nieuw' ? `<a class="ios-back" href="#beheer/todo"><span aria-hidden="true">‹</span> Projecten</a><h1 class="page-title">${titles[tab]}</h1>`
      // een concept afwerken: terug naar Te factureren (daar staan de concepten)
      : tab === 'bijlage' ? `<a class="ios-back" href="#beheer/tefactureren"><span aria-hidden="true">‹</span> Te factureren</a><h1 class="page-title">${titles[tab]}</h1>`
      : ['prijzen', 'bijlage', 'nacalculatie', 'tefactureren'].includes(tab) ? `<a class="ios-back" href="#beheer/export"><span aria-hidden="true">‹</span> Facturatie</a><h1 class="page-title">${titles[tab]}</h1>`
      : tab === 'offertes' && subId ? '<a class="ios-back" href="#beheer/offertes"><span aria-hidden="true">‹</span> Offertes</a>'
      : titles[tab] && (tab === 'export' || tab === 'offertes') ? `<h1 class="page-title">${titles[tab]}</h1>` : ''}<div id="adminView"></div>`;
    el.insertAdjacentHTML('afterbegin', this.viewAsBar());
    el.querySelector('[data-viewas]')?.addEventListener('change', (e) => {
      setViewAs(e.target.value);
      toast(e.target.value ? `Je bekijkt het beheer als ${e.target.selectedOptions[0].text}` : 'Je ziet weer alles', 'ok');
      this.ctx.refreshNav?.();
      this.render(el, tab, subId);
    });
    const view = el.querySelector('#adminView');
    // firmabeheerder: facturatie, offertes en de algemene instellingen zijn enkel voor de hoofdbeheerder
    if (!canOpenTab(this.role(), tab)) {
      view.innerHTML = `<section class="card"><h2>Enkel voor de hoofdbeheerder</h2><p class="muted">Dit deel van het beheer (facturatie, offertes en de algemene instellingen) is enkel voor ${esc(defaultFirm(this.ctx.master())?.name ?? 'de hoofdbeheerder')}.</p><p><a href="#beheer/planning">Naar de agenda ›</a></p></section>`;
      return;
    }
    const fn = {
      overzicht: this.overview, nieuw: this.review, badges: this.badgesView, planning: this.planning, toestellen: this.devices,
      leveranciers: (v) => this.badgeGroupView(v, 'leverancier'), andere: (v) => this.badgeGroupView(v, 'andere'), export: this.exportView, instellingen: this.settings,
      tarieven: (v) => tariffsView(v, this.ctx), prijzen: (v) => pricesView(v, this.ctx), mappen: (v) => foldersView(v, this.ctx, { loadRegs: (from, to) => this.loadRegs(from, to) }),
      bijlage: (v) => invoiceView(v, this.ctx, { loadRegs: (from, to) => this.loadRegs(from, to) }),
      tefactureren: (v) => toInvoiceView(v, this.ctx, { loadRegs: (from, to) => this.loadRegs(from, to) }),
      offertes: (v) => offersView(v, this.ctx, subId),
      nacalculatie: (v) => postCalcView(v, this.ctx, { loadRegs: (from, to) => this.loadRegs(from, to) }),
      // Projecten: zelfde scherm als de werknemer, met bovenaan de afgevinkte puntjes om te bevestigen
      todo: (v) => { this.ctx.store.sync([PATHS.todos]).catch(() => {}).then(() => this.projectsView(v)); },
      // Te kort: aanvullen bestelwagen en stock
      tekort: (v) => { this.ctx.store.sync([PATHS.todos]).catch(() => {}).then(() => this.projectsView(v, 'tekort')); },
    }[tab];
    Promise.resolve().then(() => (fn ? fn.call(this, view) : this.entity(view, tab)))
      .catch((e) => { view.innerHTML = `<div class="card error">${esc(e.message)}</div>`; });
  }

  /** Projecten (beheer): zelfde scherm als de werknemer; wat te bevestigen is staat rood bovenaan */
  projectsView(view, kind = 'projecten') {
    view.innerHTML = '<div class="pp-root"></div>';
    const role = this.role();
    const m = this.ctx.master();
    renderProjects(view.firstElementChild, {
      ctx: this.ctx, admin: true, main: role.main, view: kind,
      ...(role.all ? {} : { owns: (p) => ownsProject(this.ctx.master(), role, p), ownsCustomer: (c) => ownsCustomer(m, role, c) }),
    });
  }

  // ---------- Stamgegevens ----------
  entity(view, name, edit = null) {
    const base = ENTITIES[name];
    if (!base) { view.innerHTML = '<p>Onbekend tabblad.</p>'; return; }
    // firmabeheerder: enkel de klanten en projecten van de eigen firma; firma kiezen uit de eigen (of de huidige)
    const role = this.role();
    const scoped = !role.all && (name === 'customers' || name === 'projects');
    const curFirm = (r) => (!r ? role.firm?.id : name === 'projects' ? firmOfProject(this.ctx.master(), r)?.id : r.firm_id || defaultFirm(this.ctx.master())?.id);
    let ent = !scoped ? base : {
      ...base,
      fields: base.fields.map((f) => (f.k !== 'firm_id' ? f : {
        ...f, req: true, value: curFirm,
        options: (mm, r) => firmsOf(mm).filter((x) => x.id === role.firm.id || x.id === curFirm(r)),
      })),
    };
    // werknemers: firmabeheerder enkel de eigen mensen (nieuwe krijgen zijn firma); de ontwikkelaar is de baas
    const empScoped = name === 'employees' && !role.main;
    if (name === 'employees') {
      const mm0 = this.ctx.master();
      const isAdm = (r) => boolOf(r?.is_admin, { def: false });
      ent = {
        ...ent,
        fields: ent.fields.map((f) => {
          if (f.k === 'firm_id' && empScoped) {
            return { ...f, req: true, value: (r) => r?.firm_id || role.firm.id, options: (mm, r) => firmsOf(mm).filter((x) => x.id === role.firm.id || x.id === r?.firm_id) };
          }
          if (f.k === 'is_developer') {
            if (!canSetDeveloper(mm0, role)) return { ...f, noForm: true, value: (r) => devFlag(r) };
            return { ...f, value: (r) => devFlag(r), disabled: (r) => r?.username === OWNER_DEVELOPER, disabledWhy: 'Gaston blijft altijd ontwikkelaar' };
          }
          if (f.k === 'is_admin' && !role.developer) {
            return { ...f, disabled: (r) => !!r && isAdm(r), disabledWhy: 'Enkel de ontwikkelaar kan het beheerrecht afnemen' };
          }
          if (f.k === 'password' && !role.developer && edit && (isAdm(edit) || devFlag(edit))) return { ...f, noForm: true };
          return f;
        }),
      };
    }
    // eerste keer: de standaard soorten werk in de stamgegevens zetten, zodat ze aanpasbaar zijn
    if (name === 'workTypes' && !(this.ctx.master().workTypes ?? []).length) {
      this.ctx.store.change(PATHS.master, EMPTY_MASTER(), (mm) => { mm.workTypes = DEFAULT_WORK_TYPES.map((w) => ({ ...w, active: true, updated: Date.now() })); });
    }
    // "Laden/lossen" (korte bezoeken aan het atelier) mee in de lijst zetten, zodat ze aanpasbaar is
    if (name === 'workTypes' && !(this.ctx.master().workTypes ?? []).some((w) => w.id === LOAD_WORK_TYPE.id)) {
      this.ctx.store.change(PATHS.master, EMPTY_MASTER(), (mm) => { mm.workTypes = [...(mm.workTypes ?? []), { ...LOAD_WORK_TYPE, active: true, updated: Date.now() }]; });
    }
    const m = this.ctx.master();
    const formFields = ent.fields.filter((f) => !f.noForm);
    const rows = alive(m[name]).filter((r) => (!scoped || (name === 'customers' ? ownsCustomer(m, role, r) : ownsProject(m, role, r)))
      && (!empScoped || managesEmployee(m, role, r))).sort(byName);
    // alles dichtgeklapt; open blijft open als je een ander deel opent (geen accordeon)
    view.innerHTML = `
      <section class="card fold-card">
        ${fold(edit ? `ent-${name}-edit` : `ent-${name}-new`, `${edit ? `Wijzigen: ${esc(edit.name ?? '')}` : `＋ ${ent.newLabel}`}${ent.help ? info(ent.help) : ''}`, `
        <form class="ent-form" id="entForm">
          <div class="form-grid">${formFields.filter((f) => f.type !== 'bool').map((f) => `<label${WIDE_FIELDS.has(f.type) ? ' class="wide"' : ''}><span>${f.label}</span>${fieldInput(f, edit, m)}</label>`).join('')}</div>
          ${formFields.some((f) => f.type === 'bool') ? `<div class="switch-list">${formFields.filter((f) => f.type === 'bool').map((f) => boolRow(f, edit)).join('')}</div>` : ''}
          <div class="row form-actions"><button class="primary">${edit ? 'Opslaan' : 'Toevoegen'}</button>${edit ? '<button type="button" class="secondary" data-act="cancel">Annuleren</button>' : ''}</div>
        </form>`, { force: !!edit })}
        <div id="entErr"></div>
        <div id="entExtra"></div>
      </section>
      <section class="card fold-card">
        ${fold(`ent-${name}-list`, ent.title, `<div class="table-wrap">
        <table><thead><tr>${ent.fields.filter((f) => !f.noList).map((f) => `<th>${f.label}</th>`).join('')}<th></th></tr></thead>
        <tbody>${rows.map((r) => `<tr>${ent.fields.filter((f) => !f.noList).map((f) => `<td>${fieldValue(f, r, m)}</td>`).join('')}
          <td class="actions"><button class="link" data-edit="${esc(r.id)}">Wijzig</button><button class="link danger" data-del="${esc(r.id)}">Verwijder</button></td></tr>`).join('')}</tbody></table></div>`, { extra: String(rows.length) })}
      </section>
      ${name === 'customers' ? `<section class="card fold-card" id="importCard">${fold('ent-customers-import', `Klanten importeren${info('Kies een Excel- (.xlsx) of CSV-bestand met kolommen zoals Naam, Adres, Postcode, Gemeente, Telefoonnummer, BTW-nummer (bv. de export uit de boekhouding). Bestaande klanten (zelfde btw-nummer of naam) worden bijgewerkt, niet dubbel gemaakt. Per klant met adres maakt de app een locatie en zoekt ze de coördinaten op. Nieuwe klanten krijgen de gekozen firma; bestaande klanten houden hun firma.')}`, `
        ${role.all && firmsOf(m).length > 1 ? `<label class="import-firm"><span>Firma voor nieuwe klanten</span><select id="importFirm">${firmsOf(m).map((f) => `<option value="${esc(f.id)}" ${f.id === defaultFirm(m)?.id ? 'selected' : ''}>${esc(f.name)}</option>`).join('')}</select></label>`
          : !role.all ? `<p class="muted small">Nieuwe klanten komen bij <b>${esc(role.firm.name)}</b>.</p>` : ''}
        <label class="drop-zone" id="importDrop"><span>📄 Sleep hier je Excel- of CSV-bestand, of <u>kies een bestand</u></span><input type="file" id="importFile" hidden accept=".xlsx,.csv,text/csv"></label>
        <div id="importOut"></div>`)}</section>` : ''}
      ${name === 'sites' ? '<div id="geoBox"></div>' : ''}`;

    const form = view.querySelector('#entForm');
    const err = (msg) => { view.querySelector('#entErr').innerHTML = msg ? `<div class="error">${esc(msg)}</div>` : ''; };
    form.onsubmit = async (e) => {
      e.preventDefault();
      const rec = { ...(edit ?? { id: uid() }) };
      for (const f of ent.fields.filter((x) => !x.noForm)) {
        const inp = form.elements[f.k];
        if (f.type === 'bool') rec[f.k] = inp.checked;
        else if (f.type === 'coords') {
          const c = parseLatLon(inp.value);
          if (inp.value && !c) return err('Coördinaten niet herkend. Gebruik bv. 50.8631, 3.0694');
          rec.lat = c?.lat ?? null; rec.lon = c?.lon ?? null;
        } else if (f.type === 'number') rec[f.k] = inp.value === '' ? null : Number(inp.value);
        else rec[f.k] = inp.value.trim() || null;
      }
      if (name === 'employees') {
        rec.username = String(rec.username ?? '').toLowerCase();
        if (!/^[a-z0-9._-]{2,40}$/.test(rec.username)) return err('Gebruikersnaam: enkel kleine letters, cijfers, punt, - of _.');
        if (alive(m.employees).some((x) => x.username === rec.username && x.id !== rec.id)) return err('Deze gebruikersnaam bestaat al.');
        if (edit && edit.username !== rec.username) return err('De gebruikersnaam kan niet gewijzigd worden. Maak eventueel een nieuwe werknemer aan.');
        rec.id = rec.username;
      }
      if (name === 'sites' && rec.type === 'thuis' && !rec.employee_id) return err('Kies de werknemer bij een thuisadres.');
      if (name === 'employees') {
        if (rec.username === OWNER_DEVELOPER) rec.is_developer = true;
        const problem = employeeChangeError(m, role, edit ?? null, rec, { password: !!rec.password });
        if (problem) return err(problem);
      }
      if (name === 'sites') {
        const coordsText = form.elements.coords.value.trim();
        if (rec.lat != null && coordsText !== (edit?.lat != null ? `${edit.lat}, ${edit.lon}` : '')) {
          rec.geo = form.dataset.lookup === coordsText ? form.dataset.geo : 'manueel';
        }
        if (rec.lat == null && rec.address) {
          // geen coördinaten ingevuld: zelf opzoeken bij het adres
          const btn = form.querySelector('button.primary');
          btn.disabled = true;
          try {
            const g = await geocode(splitAddress(rec.address));
            if (g) Object.assign(rec, g);
            else { rec.geo = 'niet gevonden'; toast('Adres niet gevonden. Vul de coördinaten zelf in (Google Maps of "Mijn locatie").', 'err'); }
          } catch (e2) { toast(e2.message, 'err'); } finally { btn.disabled = false; }
        }
      }
      let newPassword = null;
      if (name === 'employees') {
        const me = this.ctx.me();
        if (me?.username === rec.username && me.isAdmin && !rec.is_admin && !this.ctx.adminKey()
          && !(await confirmDialog({ title: 'Eigen beheerrecht afnemen?', text: 'Daarna kan je het beheer op dit toestel niet meer openen.', ok: 'Ja, afnemen', danger: true }))) return;
        // wachtwoord en beheerrecht worden door de server bewaakt: eerst daar bewaren (wachtwoord nooit in de opslag)
        const password = rec.password;
        delete rec.password;
        if (password && password.length < 8) return err('Het wachtwoord moet minstens 8 tekens lang zijn.');
        if (password && edit && !(await confirmDialog({ title: 'Nieuw wachtwoord instellen?', text: `${rec.name} wordt dan op al zijn of haar toestellen afgemeld.`, ok: 'Instellen' }))) return;
        if (this.hasServer()) {
          try {
            const out = await this.server(`/api/admin/employees/${encodeURIComponent(rec.username)}`, {
              method: 'PUT', body: JSON.stringify({ name: rec.name, loxone_user: rec.loxone_user, is_admin: !!rec.is_admin, is_developer: devFlag(rec), ...(password ? { password } : {}) }),
            });
            rec.has_password = !!out?.has_password;
            newPassword = password || null;
          } catch (e2) {
            if (password || rec.is_admin !== boolOf(edit?.is_admin, { def: false })) return err(`Niet bewaard: ${e2.message}`);
            toast(`Bewaard, maar niet doorgegeven aan de server: ${e2.message}`, 'err');
          }
        } else if (rec.is_admin || password) {
          return err('Beheerders en wachtwoorden instellen kan enkel als de server bereikbaar is.');
        }
        if (!edit && !rec.has_password) toast('Let op: zonder wachtwoord kan deze werknemer zich niet aanmelden.', 'err');
      }
      rec.updated = Date.now();
      this.ctx.store.change(PATHS.master, EMPTY_MASTER(), (mm) => {
        mm[name] = (mm[name] ?? []).filter((x) => x.id !== rec.id);
        // maar één standaardfirma
        if (name === 'firms' && rec.is_default) for (const f of mm[name]) if (f.is_default) Object.assign(f, { is_default: false, updated: rec.updated });
        mm[name].push(rec);
      });
      toast('Bewaard', 'ok');
      if (name === 'customers') this.syncCustomerSite(rec);
      this.entity(view, name);
      if (name === 'employees' && newPassword) {
        // eenmalig tonen: het wachtwoord wordt nergens leesbaar bewaard
        const box = view.querySelector('#entExtra');
        box.innerHTML = `<div class="notice"><p><b>Geef deze gegevens door aan ${esc(rec.name ?? rec.username)}</b> (worden maar één keer getoond):</p>
          <div class="copy-list">${[['Link', location.origin + location.pathname], ['Gebruikersnaam', rec.username], ['Wachtwoord', newPassword]].map(([l, v]) => `
            <div class="copy-row"><span class="muted small">${l}</span><code>${esc(v)}</code><button class="secondary" data-copy="${esc(v)}">Kopieer</button></div>`).join('')}</div></div>`;
        box.querySelectorAll('[data-copy]').forEach((b) => b.onclick = async () => {
          try { await navigator.clipboard.writeText(b.dataset.copy); b.textContent = '✔ Gekopieerd'; } catch { /* niet toegelaten */ }
        });
        box.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }
    };
    form.querySelector('[data-act=lookup]')?.addEventListener('click', async (e) => {
      const btn = e.currentTarget;
      const addr = form.elements.address?.value.trim();
      if (!addr) return err('Vul eerst het adres in, bv. Ieperseweg 112, 8800 Roeselare.');
      btn.disabled = true;
      try {
        const g = await geocode(splitAddress(addr));
        if (!g) return err('Adres niet gevonden. Controleer het adres of vul de coördinaten zelf in.');
        err('');
        form.elements.coords.value = `${g.lat}, ${g.lon}`;
        form.dataset.lookup = form.elements.coords.value;
        form.dataset.geo = g.geo;
        toast(g.geo === 'adres' ? 'Coördinaten gevonden' : 'Enkel de straat gevonden: controleer op de kaart', g.geo === 'adres' ? 'ok' : 'err');
      } catch (e2) { err(e2.message); } finally { btn.disabled = false; }
    });
    if (name === 'customers') {
      view.querySelector('#importFile').onchange = (e) => { if (e.target.files[0]) this.importCustomers(view, e.target.files[0]); };
      dropFile(view.querySelector('#importDrop'), (file) => this.importCustomers(view, file));
    }
    if (name === 'sites') this.geoMissingBox(view.querySelector('#geoBox'));
    form.querySelector('[data-act=genpw]')?.addEventListener('click', () => {
      // goed leesbaar en makkelijk over te typen: geen 0/O, 1/l/I
      const chars = 'abcdefghjkmnpqrstuvwxyz23456789';
      const rnd = crypto.getRandomValues(new Uint32Array(10));
      form.elements.password.value = Array.from(rnd, (n) => chars[n % chars.length]).join('').replace(/^(.{5})/, '$1-');
    });
    form.querySelector('[data-act=here]')?.addEventListener('click', () => {
      if (!navigator.geolocation) return err('Locatie niet beschikbaar op dit toestel.');
      navigator.geolocation.getCurrentPosition(
        (p) => { form.elements.coords.value = `${p.coords.latitude.toFixed(6)}, ${p.coords.longitude.toFixed(6)}`; toast(`Nauwkeurigheid ±${Math.round(p.coords.accuracy)} m`); },
        (e2) => err(`Locatie ophalen mislukt: ${e2.message}`),
        { enableHighAccuracy: true, timeout: 15000 },
      );
    });
    view.querySelector('[data-act=cancel]')?.addEventListener('click', () => this.entity(view, name));
    view.querySelectorAll('[data-edit]').forEach((b) => b.onclick = () => { this.entity(view, name, rows.find((r) => r.id === b.dataset.edit)); window.scrollTo({ top: 0, behavior: 'smooth' }); });
    view.querySelectorAll('[data-del]').forEach((b) => b.onclick = async () => {
      const id = b.dataset.del;
      if (name === 'employees') {
        const problem = employeeDeleteError(m, role, rows.find((r) => r.id === id));
        if (problem) { toast(problem, 'err'); return; }
      }
      if (!(await confirmDialog({ title: 'Verwijderen?', text: 'Tip: zet liever "Actief" uit, dan blijft de geschiedenis kloppen.', ok: 'Verwijderen', danger: true }))) return;
      this.ctx.store.change(PATHS.master, EMPTY_MASTER(), (mm) => {
        const r = mm[name].find((x) => x.id === id);
        if (r) Object.assign(r, { deleted: true, updated: Date.now() });
        // klant weg → ook de locatie die de app voor die klant maakte
        if (name === 'customers') for (const s of mm.sites ?? []) if (s.from_customer && s.customer_id === id) Object.assign(s, { deleted: true, updated: Date.now() });
      });
      if (name === 'employees' && this.hasServer()) {
        try { await this.server(`/api/admin/employees/${encodeURIComponent(id)}`, { method: 'DELETE' }); } catch { /* server niet bereikbaar */ }
      }
      this.entity(view, name);
    });
    if (name === 'employees' && !edit) this.syncAdminFlags(view);
  }

  // ---------- Badges: logboek van alle meldingen van Loxone ----------
  async badgesView(view) {
    this.bKind ??= 'week';
    this.bDate ??= today();
    this.bFilter ??= { who: '', type: '', q: '' };
    const kind = this.bKind;
    const d = this.bDate;
    const from = kind === 'dag' ? d : kind === 'week' ? weekStart(d) : `${d.slice(0, 7)}-01`;
    const to = kind === 'dag' ? d : kind === 'week' ? shiftDate(from, 6) : monthDays(d.slice(0, 7)).at(-1);
    const title = kind === 'dag' ? fmtDate(d) : kind === 'week' ? `Week ${weekNumber(from)} · ${fmtDate(from, { day: 'numeric', month: 'short' })} – ${fmtDate(to, { day: 'numeric', month: 'short' })}`
      : new Date(`${from}T12:00:00Z`).toLocaleDateString('nl-BE', { month: 'long', year: 'numeric' });
    const step = (n) => (kind === 'dag' ? shiftDate(d, n) : kind === 'week' ? shiftDate(d, 7 * n) : `${shiftMonth(d.slice(0, 7), n)}-01`);
    view.innerHTML = `<section class="card">
      <nav class="subtabs" aria-label="Periode">${['dag', 'week', 'maand'].map((k) => `<a href="#" data-kind="${k}" class="${k === kind ? 'active' : ''}">${k[0].toUpperCase() + k.slice(1)}</a>`).join('')}</nav>
      <div class="period-head"><button class="icon" data-step="-1" aria-label="Vorige">‹</button><div><h2 class="cap">${esc(title)}</h2></div><button class="icon" data-step="1" aria-label="Volgende">›</button></div>
      ${to < today() || from > today() ? '<p class="center"><a href="#" data-act="now">Naar vandaag</a></p>' : ''}
      <div id="bBody"><p class="muted center">Laden…</p></div></section>`;
    view.querySelectorAll('[data-kind]').forEach((a) => a.onclick = (e) => { e.preventDefault(); this.bKind = a.dataset.kind; this.badgesView(view); });
    view.querySelectorAll('[data-step]').forEach((b) => b.onclick = () => { this.bDate = step(Number(b.dataset.step)); this.badgesView(view); });
    view.querySelector('[data-act=now]')?.addEventListener('click', (e) => { e.preventDefault(); this.bDate = today(); this.badgesView(view); });
    const body = view.querySelector('#bBody');
    if (!this.hasServer()) { body.innerHTML = '<p class="muted">Geen verbinding met de server.</p>'; return; }
    let rows;
    try { rows = await this.server(`/api/admin/badges?from=${from}&to=${to}`); } catch (e) { body.innerHTML = `<div class="error">${esc(e.message)}</div>`; return; }
    if (!body.isConnected) return;
    const typeOf = (raw) => (/nfc|tag|badge/i.test(raw ?? '') ? 'Badge' : /code/i.test(raw ?? '') ? 'Code' : 'Andere');
    const dirOf = (raw) => (/uitgang|exit/i.test(raw ?? '') ? 'Uit' : /ingang|entry/i.test(raw ?? '') ? 'In' : '');
    // groepen voor wie geen werknemer is (leveranciers, andere) — bewaard in de stamgegevens
    const GROUPS = { leverancier: 'Leverancier', andere: 'Andere' };
    const groups = () => this.ctx.master().settings?.badgeGroups ?? {};
    const all = rows.map((r) => ({ ...r, date: localDateOf(r.ts), type: typeOf(r.raw), dir: dirOf(r.raw), id: badgeIdentity(r.raw) }))
      .sort((a, b) => b.ts - a.ts || b.id - a.id); // recentste bovenaan
    const people = [...new Set(all.filter((r) => r.username).map((r) => r.name ?? r.username))].sort((a, b) => a.localeCompare(b, 'nl'));
    const draw = () => {
      const g = groups();
      for (const r of all) {
        r.group = r.username ? null : g[r.id] ?? null;
        r.who = r.username ? (r.name ?? r.username) : r.id;
      }
      const f = this.bFilter;
      const q = f.q.trim().toLowerCase();
      const matchWho = (r) => !f.who || (f.who === 'g:onbekend' ? !r.username && !r.group : f.who.startsWith('g:') ? r.group === f.who.slice(2) : r.username && r.who === f.who);
      const list = all.filter((r) => matchWho(r) && (!f.type || r.type === f.type) && (!q || `${r.who} ${r.raw ?? ''}`.toLowerCase().includes(q)));
      const byDay = new Map();
      for (const r of list) { if (!byDay.has(r.date)) byDay.set(r.date, []); byDay.get(r.date).push(r); }
      const unknown = list.filter((r) => !r.username && !r.group).length;
      const whoCell = (r) => (r.username ? esc(r.who)
        : `<span class="pill ${r.group === 'leverancier' ? 'ok' : r.group ? '' : 'warn'}">${r.group ? GROUPS[r.group] : 'Onbekend'}</span> ${esc(r.id)}`);
      body.querySelector('#bList').innerHTML = `
        <div class="counters light">
          <div class="counter"><span>Meldingen</span><b>${list.length}</b></div>
          <div class="counter"><span>Werknemers</span><b>${new Set(list.filter((r) => r.username).map((r) => r.username)).size}</b></div>
          <div class="counter"><span>Leveranciers</span><b>${list.filter((r) => r.group === 'leverancier').length}</b></div>
          <div class="counter"><span>Andere</span><b>${list.filter((r) => r.group === 'andere').length}</b></div>
          <div class="counter ${unknown ? 'warn' : ''}"><span>Onbekend</span><b>${unknown}</b></div>
        </div>
        ${list.length ? `<div class="table-wrap" style="margin-top:12px"><table class="badge-log"><thead><tr><th>Tijd</th><th>Wie</th><th>Soort</th><th>In/uit</th><th>Melding van Loxone</th></tr></thead><tbody>
          ${[...byDay.entries()].map(([date, rs]) => `${kind === 'dag' ? '' : `<tr class="day-row"><td colspan="5">${esc(fmtDate(date))} · ${rs.length}</td></tr>`}
            ${rs.map((r) => `<tr class="${r.username ? '' : r.group ? 'grouped' : 'unknown'}"><td>${esc(localTime(r.ts))}</td><td>${whoCell(r)}</td>
              <td>${esc(r.type)}</td><td>${esc(r.dir)}</td><td class="muted small">${esc(r.raw ?? '')}</td></tr>`).join('')}`).join('')}
        </tbody></table></div>` : '<p class="muted">Geen meldingen in deze periode.</p>'}`;
      this._bList = list;
    };
    const f0 = this.bFilter.who;
    body.innerHTML = `<div class="badge-filters">
        <select data-f="who" aria-label="Wie"><option value="">Iedereen</option>
          <optgroup label="Groepen">${[['g:onbekend', 'Onbekend'], ['g:leverancier', 'Leveranciers'], ['g:andere', 'Andere']].map(([v, l]) => `<option value="${v}" ${v === f0 ? 'selected' : ''}>${l}</option>`).join('')}</optgroup>
          <optgroup label="Werknemers">${people.map((p) => `<option ${p === f0 ? 'selected' : ''}>${esc(p)}</option>`).join('')}</optgroup></select>
        <select data-f="type" aria-label="Soort"><option value="">Alle soorten</option>${['Badge', 'Code', 'Andere'].map((t) => `<option ${t === this.bFilter.type ? 'selected' : ''}>${t}</option>`).join('')}</select>
        <input data-f="q" placeholder="Zoeken in de meldingen" value="${esc(this.bFilter.q)}" aria-label="Zoeken">
        <button class="secondary" data-act="csv">⬇ CSV</button>${info('Alle meldingen die Loxone doorstuurt (badges, codes en onbekende). Ze worden 400 dagen bewaard.')}</div>
      <div id="bList"></div>`;
    body.querySelectorAll('[data-f]').forEach((el) => {
      el.addEventListener(el.tagName === 'INPUT' ? 'input' : 'change', () => { this.bFilter[el.dataset.f] = el.value; draw(); });
    });
    body.querySelector('[data-act=csv]').onclick = () => {
      const esc2 = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
      const csv = ['Datum;Tijd;Werknemer;Gebruikersnaam;Soort;In/uit;Melding',
        ...(this._bList ?? []).map((r) => [r.date, localTime(r.ts), r.who, r.username ?? '', r.type, r.dir, r.raw].map(esc2).join(';'))].join('\r\n');
      const a = document.createElement('a');
      a.href = URL.createObjectURL(new Blob([`﻿${csv}`], { type: 'text/csv;charset=utf-8' }));
      a.download = `badges_${from}${to !== from ? `_${to}` : ''}.csv`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 2000);
    };
    draw();
  }

  // ---------- Leveranciers en andere: wie een badge/code heeft maar geen werknemer is ----------
  async badgeGroupView(view, group) {
    const LABEL = { leverancier: ['Leveranciers', 'leverancier'], andere: ['Andere', 'andere persoon'] }[group];
    const setGroup = (id, value) => {
      this.ctx.store.change(PATHS.master, EMPTY_MASTER(), (mm) => {
        mm.settings ??= {};
        mm.settings.badgeGroups = { ...(mm.settings.badgeGroups ?? {}) };
        if (value) mm.settings.badgeGroups[id] = value; else delete mm.settings.badgeGroups[id];
        mm.settings.updated = Date.now();
      });
    };
    // onbekende namen/codes van de laatste 2 maanden, om snel toe te voegen
    let seen = this._badgeSeen;
    if (!seen && this.hasServer()) {
      try {
        const rows = await this.server(`/api/admin/badges?from=${shiftDate(today(), -60)}&to=${today()}`);
        seen = new Map();
        for (const r of rows) {
          if (r.username) continue;
          const id = badgeIdentity(r.raw);
          if (!id) continue;
          const s = seen.get(id) ?? { n: 0, last: 0 };
          s.n++; s.last = Math.max(s.last, r.ts);
          seen.set(id, s);
        }
        this._badgeSeen = seen;
        setTimeout(() => { this._badgeSeen = null; }, 5 * 60000);
      } catch { seen = new Map(); }
    }
    seen ??= new Map();
    const draw = () => {
      const g = this.ctx.master().settings?.badgeGroups ?? {};
      const members = Object.keys(g).filter((id) => g[id] === group).sort((a, b) => a.localeCompare(b, 'nl'));
      const unknown = [...seen.entries()].filter(([id]) => !g[id]).sort((a, b) => b[1].last - a[1].last);
      const last = (id) => { const s = seen.get(id); return s ? `${s.n}× · laatst ${esc(fmtDate(localDateOf(s.last), { day: 'numeric', month: 'short' }))} ${esc(localTime(s.last))}` : '<span class="muted">niet in de laatste 2 maanden</span>'; };
      view.innerHTML = `
        <section class="card fold-card">
          ${fold(`grp-${group}-new`, `＋ ${LABEL[0]} toevoegen${info(`Vul de naam of code in zoals Loxone ze meldt (zie Badges). Alle meldingen met die naam staan dan bij ${LABEL[0].toLowerCase()} in plaats van bij onbekend.`)}`, `
          <form class="row" id="grpForm"><input name="id" list="grpSeen" placeholder="Naam of code" required style="flex:1">
            <datalist id="grpSeen">${unknown.map(([id]) => `<option value="${esc(id)}">`).join('')}</datalist>
            <button class="primary">Toevoegen</button></form>`)}
        </section>
        <section class="card fold-card">
          ${fold(`grp-${group}-list`, LABEL[0], members.length ? `<div class="table-wrap"><table><thead><tr><th>Naam / code</th><th>Meldingen</th><th></th></tr></thead><tbody>
            ${members.map((id) => `<tr><td>${esc(id)}</td><td class="small">${last(id)}</td><td class="actions"><button class="link danger" data-rm="${esc(id)}">Verwijder</button></td></tr>`).join('')}
          </tbody></table></div>` : `<p class="muted">Nog geen ${LABEL[0].toLowerCase()}.</p>`, { extra: String(members.length) })}
        </section>
        ${unknown.length ? `<section class="card fold-card">
          ${fold(`grp-${group}-unknown`, 'Onbekend (laatste 2 maanden)', `<div class="table-wrap"><table><thead><tr><th>Naam / code</th><th>Meldingen</th><th></th></tr></thead><tbody>
            ${unknown.map(([id]) => `<tr><td>${esc(id)}</td><td class="small">${last(id)}</td><td class="actions"><button class="link" data-add="${esc(id)}">+ ${LABEL[0]}</button></td></tr>`).join('')}
          </tbody></table></div>`, { extra: String(unknown.length) })}</section>` : ''}`;
      view.querySelector('#grpForm').onsubmit = async (e) => {
        e.preventDefault();
        const id = e.target.elements.id.value.trim();
        if (!id) return;
        const other = g[id] && g[id] !== group;
        if (other && !(await confirmDialog({ title: 'Verplaatsen?', text: `"${id}" staat nu bij ${g[id] === 'leverancier' ? 'Leveranciers' : 'Andere'}. Verplaatsen naar ${LABEL[0]}?`, ok: 'Verplaatsen' }))) return;
        setGroup(id, group);
        toast(`"${id}" toegevoegd`, 'ok');
        draw();
      };
      view.querySelectorAll('[data-add]').forEach((b) => b.onclick = () => { setGroup(b.dataset.add, group); toast(`"${b.dataset.add}" toegevoegd`, 'ok'); draw(); });
      view.querySelectorAll('[data-rm]').forEach((b) => b.onclick = async () => {
        if (!(await confirmDialog({ title: 'Verwijderen?', text: `"${b.dataset.rm}" verwijderen? De meldingen staan dan terug bij onbekend.`, ok: 'Verwijderen', danger: true }))) return;
        setGroup(b.dataset.rm, null);
        draw();
      });
    };
    draw();
  }

  // ---------- Te bevestigen: nieuwe klanten en projecten van werknemers ----------
  pendingCount() {
    const m = this.ctx.master();
    const role = this.role();
    return alive(m.customers).filter((c) => c.pending && ownsCustomer(m, role, c)).length + alive(m.projects).filter((p) => p.pending && ownsProject(m, role, p)).length;
  }

  review(view) {
    const m = this.ctx.master();
    const emps = alive(m.employees);
    const who = (r) => `${esc(emps.find((e) => e.username === r.created_by)?.name ?? r.created_by ?? 'onbekend')}${r.created_at ? ` · ${esc(fmtDate(localDateOf(r.created_at), { day: 'numeric', month: 'short' }))}` : ''}`;
    const role = this.role();
    const pc = alive(m.customers).filter((c) => c.pending && ownsCustomer(m, role, c)).sort(byName);
    const pp = alive(m.projects).filter((p) => p.pending && ownsProject(m, role, p)).sort(byName);
    const okCust = alive(m.customers).filter((c) => !c.pending).sort(byName);
    const okProj = alive(m.projects).filter((p) => !p.pending);
    const custOpts = (sel) => alive(m.customers).sort(byName).map((c) => `<option value="${esc(c.id)}" ${c.id === sel ? 'selected' : ''}>${esc(c.name)}${c.pending ? ' (nieuw)' : ''}</option>`).join('');
    const mergeSelect = (list, name, label) => {
      const sim = similarTo(list, name);
      const rest = list.filter((x) => !sim.includes(x)).sort((a, b) => label(a).localeCompare(label(b), 'nl'));
      return `<select data-f="target"><option value="">— samenvoegen met… —</option>
        ${sim.length ? `<optgroup label="Lijkt op">${sim.map((x) => `<option value="${esc(x.id)}">${esc(label(x))}</option>`).join('')}</optgroup>` : ''}
        <optgroup label="Alle">${rest.map((x) => `<option value="${esc(x.id)}">${esc(label(x))}</option>`).join('')}</optgroup></select>`;
    };
    const card = (kind, r, body, sim) => `<div class="review" data-kind="${kind}" data-id="${esc(r.id)}">
      <div class="row spread"><b>${esc(r.name)}</b><span class="muted small">aangemaakt door ${who(r)}</span></div>
      ${sim.length ? `<p class="warn-text">Lijkt op: ${sim.slice(0, 3).map((x) => `<b>${esc(kind === 'projects' ? projectLabel(x, m) : x.name)}</b>`).join(', ')}</p>` : ''}
      <div class="form-grid">${body}</div>
      <div class="row" style="margin-top:8px"><button class="primary" data-act="confirm">✔ Bevestigen</button>
        ${kind === 'projects' ? mergeSelect(okProj, r.name, (x) => projectLabel(x, m)) : mergeSelect(okCust, r.name, (x) => x.name)}
        <button class="secondary" data-act="merge">Samenvoegen</button></div></div>`;
    view.innerHTML = `<section class="card"><h2>Te bevestigen${info('Klanten en projecten die werknemers zelf aanmaakten (in de app of via een melding). Pas de naam aan of vul aan en bevestig, of voeg samen met een bestaande klant of een bestaand project: dan worden alle uren, materiaal en planning mee omgezet.')}</h2>
      ${pc.length + pp.length ? '' : '<p class="ok-text">✓ Niets te bevestigen.</p>'}</section>
      ${pc.length ? `<section class="card"><h2>Nieuwe klanten (${pc.length})</h2>${pc.map((c) => card('customers', c,
        `<label><span>Naam klant</span><input data-f="name" value="${esc(c.name)}"></label>
         <label><span>Opmerking</span><input data-f="note" value="${esc(c.note ?? '')}"></label>`, similarTo(okCust, c.name))).join('')}</section>` : ''}
      ${pp.length ? `<section class="card"><h2>Nieuwe projecten (${pp.length})</h2>${pp.map((p) => card('projects', p,
        `<label><span>Naam project</span><input data-f="name" value="${esc(p.name)}"></label>
         <label><span>Projectcode</span><input data-f="code" value="${esc(p.code ?? '')}"></label>
         <label><span>Klant</span><select data-f="customer_id"><option value="">— geen klant —</option>${custOpts(p.customer_id)}</select></label>
         <label><span>Type werk</span><select data-f="work_type">${workTypeOptions(m, p.work_type)}</select></label>`,
        similarTo(okProj.filter((x) => !p.customer_id || x.customer_id === p.customer_id || !x.customer_id), p.name))).join('')}</section>` : ''}`;

    view.onclick = async (e) => {
      const btn = e.target.closest('[data-act]');
      const box = e.target.closest('.review');
      if (!btn || !box) return;
      const kind = box.dataset.kind;
      const id = box.dataset.id;
      const val = (f) => box.querySelector(`[data-f=${f}]`)?.value.trim() ?? '';
      if (btn.dataset.act === 'confirm') {
        if (!val('name')) return toast('Geef een naam.', 'err');
        this.ctx.store.change(PATHS.master, EMPTY_MASTER(), (mm) => {
          const r = mm[kind].find((x) => x.id === id);
          if (!r) return;
          r.name = val('name');
          if (kind === 'customers') r.note = val('note') || null;
          else { r.code = val('code'); r.customer_id = val('customer_id') || null; r.work_type = val('work_type') || null; }
          // de locatie die bij een nieuwe klant gemaakt werd, krijgt de nieuwe naam mee
          if (kind === 'customers') for (const s of mm.sites ?? []) if (s.from_customer && s.customer_id === id) s.name = r.name;
          delete r.pending;
          r.confirmed_at = Date.now();
          r.updated = Date.now();
        });
        toast('Bevestigd', 'ok');
        this.render(this.el, 'nieuw');
      } else if (btn.dataset.act === 'merge') {
        const target = val('target');
        if (!target) return toast('Kies eerst met wie je wil samenvoegen.', 'err');
        const tName = kind === 'projects' ? projectLabel(m.projects.find((x) => x.id === target), m) : m.customers.find((x) => x.id === target)?.name;
        if (!(await confirmDialog({ title: 'Samenvoegen?', text: `"${box.querySelector('b').textContent}" samenvoegen met "${tName}"? Alle uren, materiaal en planning gaan naar "${tName}".`, ok: 'Samenvoegen' }))) return;
        btn.disabled = true;
        try {
          const n = await this.mergeInto(kind, id, target);
          toast(`Samengevoegd${n ? ` (${n} dag${n > 1 ? 'en' : ''} aangepast)` : ''}`, 'ok');
        } catch (e2) { toast(e2.message, 'err'); }
        this.render(this.el, 'nieuw');
      }
    };
  }

  /**
   * Klant of project samenvoegen met een bestaande: alle verwijzingen omzetten (uren, materiaal, planning,
   * projecten en locaties van de klant). Het oude record blijft bewaard met merged_into (doorverwijzing).
   */
  async mergeInto(kind, fromId, toId) {
    const m = this.ctx.master();
    const from = m[kind].find((x) => x.id === fromId);
    const startMonth = localDateOf(Math.min(from?.created_at ?? Date.now(), Date.now()) - 7 * 86400000).slice(0, 7);
    const months = [];
    for (let mo = startMonth; mo <= today().slice(0, 7); mo = shiftDate(`${mo}-01`, 32).slice(0, 7)) months.push(mo);
    const paths = alive(m.employees).flatMap((e) => months.map((mo) => PATHS.reg(mo, e.username)));
    await this.ctx.store.sync([PATHS.master, PATHS.planning, ...paths]);
    let days = 0;
    if (kind === 'projects') {
      const fix = (x) => { if (x.projectId === fromId) { x.projectId = toId; return true; } return false; };
      for (const p of paths) {
        if (!this.ctx.store.has(p)) continue;
        const reg = this.ctx.store.get(p, null);
        const hit = Object.values(reg?.days ?? {}).some((d) => [...(d.segments ?? []), ...(d.material ?? [])].some((x) => x.projectId === fromId));
        if (!hit) continue;
        this.ctx.store.change(p, null, (r) => {
          for (const d of Object.values(r.days ?? {})) {
            let changed = false;
            for (const x of [...(d.segments ?? []), ...(d.material ?? [])]) changed = fix(x) || changed;
            if (changed) { d.updated = Date.now(); days++; }
          }
        });
      }
      if (this.ctx.store.has(PATHS.planning)) {
        this.ctx.store.change(PATHS.planning, { items: [] }, (pl) => {
          for (const it of pl.items ?? []) if (it.projectId === fromId) { it.projectId = toId; it.updated = Date.now(); }
        });
      }
    }
    this.ctx.store.change(PATHS.master, EMPTY_MASTER(), (mm) => {
      const r = mm[kind].find((x) => x.id === fromId);
      if (r) Object.assign(r, { deleted: true, merged_into: toId, pending: false, updated: Date.now() });
      if (kind === 'customers') {
        const target = mm.customers.find((x) => x.id === toId);
        for (const p of mm.projects ?? []) if (p.customer_id === fromId) { p.customer_id = toId; p.updated = Date.now(); }
        // de locatie op de plek van de werknemer blijft, als extra zone van de bestaande klant
        for (const s of mm.sites ?? []) if (s.customer_id === fromId) { s.customer_id = toId; s.name = target?.name ?? s.name; s.updated = Date.now(); }
      }
    });
    return days;
  }

  // ---------- Klanten: locatie en import ----------
  /**
   * Klant met adres → één locatie (zone) "van de klant". Adres gewijzigd → coördinaten opnieuw opzoeken.
   * Extra werven van dezelfde klant maak je zelf bij Locaties; die blijven ongemoeid.
   * Geeft de id van de locatie terug als die opnieuw opgezocht moet worden.
   */
  customerSite(mm, cust) {
    const line = addressLine(cust);
    if (!cust.street || (!cust.postcode && !cust.city)) return null;
    mm.sites = mm.sites ?? [];
    let site = mm.sites.find((s) => !s.deleted && s.from_customer && s.customer_id === cust.id);
    if (site && site.address === line) {
      if (site.name !== cust.name) Object.assign(site, { name: cust.name, updated: Date.now() });
      return site.lat == null && site.geo !== 'niet gevonden' ? site.id : null;
    }
    if (!site) {
      site = { id: uid(), type: 'klant', from_customer: true, customer_id: cust.id, radius_m: 150, active: true };
      mm.sites.push(site);
    }
    Object.assign(site, { name: cust.name, address: line, lat: null, lon: null, geo: null, updated: Date.now() });
    return site.id;
  }

  syncCustomerSite(cust) {
    let id = null;
    this.ctx.store.change(PATHS.master, EMPTY_MASTER(), (mm) => { id = this.customerSite(mm, cust); });
    if (id) this.geocodeSites([id]).then(({ found, missing }) => {
      if (found) toast(`Coördinaten gevonden voor ${cust.name}`, 'ok');
      if (missing) toast(`Adres van ${cust.name} niet gevonden: vul de coördinaten aan bij Locaties.`, 'err');
    });
  }

  /** Coördinaten opzoeken voor de gegeven locaties (1 per seconde). onProgress(i, n) */
  async geocodeSites(ids, onProgress = () => {}, shouldStop = () => false) {
    let found = 0;
    let missing = 0;
    for (let i = 0; i < ids.length; i++) {
      if (shouldStop()) break;
      onProgress(i, ids.length);
      const site = alive(this.ctx.master().sites).find((s) => s.id === ids[i]);
      if (!site?.address || site.lat != null) continue;
      let g = null;
      try { g = await geocode(splitAddress(site.address)); } catch (e) { toast(e.message, 'err'); break; }
      if (g) found++; else missing++;
      // zelfde plek als het atelier, een thuisadres of leverancier? Dan uitschakelen, anders "wint" de klant daar
      const clash = g && alive(this.ctx.master().sites).find((o) => o.id !== site.id && o.type !== 'klant' && o.lat != null
        && distance(o, g) <= (o.radius_m ?? 150));
      this.ctx.store.change(PATHS.master, EMPTY_MASTER(), (mm) => {
        const s = mm.sites.find((x) => x.id === site.id);
        if (s && s.lat == null) {
          Object.assign(s, g ?? { geo: 'niet gevonden' }, clash ? { active: false, overlap: clash.name } : {}, { updated: Date.now() });
        }
      });
    }
    onProgress(ids.length, ids.length);
    return { found, missing };
  }

  /** Locaties: knop om alle ontbrekende coördinaten op te zoeken */
  geoMissingBox(box) {
    if (!box) return;
    const todo = alive(this.ctx.master().sites).filter((s) => s.address && s.lat == null);
    if (!todo.length) { box.innerHTML = ''; return; }
    const notFound = todo.filter((s) => s.geo === 'niet gevonden').length;
    box.innerHTML = `<section class="card"><h2>Coördinaten ontbreken (${todo.length})${info('De app zoekt ze op bij het adres via OpenStreetMap (ongeveer 1 per seconde).')}</h2>
      ${notFound ? `<p class="muted">${notFound} adres(sen) werden eerder niet gevonden: controleer die adressen of vul de coördinaten zelf in.</p>` : ''}
      <div class="row"><button class="primary" data-act="geoall">Coördinaten opzoeken</button></div><div class="geo-progress"></div></section>`;
    box.querySelector('[data-act=geoall]').onclick = async (e) => {
      e.currentTarget.disabled = true;
      const out = box.querySelector('.geo-progress');
      const { found, missing } = await this.geocodeSites(todo.map((s) => s.id), (i, n) => { out.innerHTML = `<p class="muted">Bezig: ${i} / ${n}…</p>`; });
      toast(`${found} gevonden${missing ? `, ${missing} niet gevonden` : ''}`, missing ? 'err' : 'ok');
      this.entity(box.closest('#adminView') ?? this.el.querySelector('#adminView'), 'sites');
    };
  }

  /** Excel/CSV met klanten inlezen: voorbeeld tonen, daarna importeren en coördinaten opzoeken */
  async importCustomers(view, file) {
    const out = view.querySelector('#importOut');
    let rows;
    try { rows = await readTable(file); } catch (e) { out.innerHTML = `<div class="error">${esc(e.message)}</div>`; return; }
    const norm = (s) => String(s ?? '').trim();
    const hi = rows.findIndex((r) => r.some((c) => /^naam$/i.test(norm(c))));
    if (hi < 0) { out.innerHTML = '<div class="error">Geen kolom "Naam" gevonden in de eerste rijen.</div>'; return; }
    const head = rows[hi].map((c) => norm(c).toLowerCase());
    const col = (re) => head.findIndex((h) => re.test(h));
    const C = { name: col(/^naam/), street: col(/^(adres|straat)/), postcode: col(/^post/), city: col(/^(gemeente|plaats|stad|woonplaats)/), phone: col(/^(telefoon|tel|gsm)/), vat: col(/^(btw|vat|ondernemingsnummer)/) };
    const vatKey = (v) => norm(v).replace(/[^0-9a-z]/gi, '').toUpperCase();
    const m = this.ctx.master();
    // firma voor nieuwe klanten: de gekozen (ontwikkelaar/hoofdbeheerder) of de eigen firma; standaardfirma = niets bewaren
    const role = this.role();
    const pickFirm = role.all ? view.querySelector('#importFirm')?.value || null : role.firm?.id ?? null;
    const newFirm = pickFirm && pickFirm !== defaultFirm(m)?.id ? pickFirm : null;
    const existing = alive(m.customers);
    const items = [];
    const skipped = [];
    for (const r of rows.slice(hi + 1)) {
      const get = (k) => (C[k] >= 0 ? norm(r[C[k]]).replace(/\s+/g, ' ') : '');
      const rec = { name: get('name'), street: get('street'), postcode: get('postcode'), city: get('city'), phone: get('phone'), vat: get('vat') };
      if (!rec.name) continue;
      if (rec.postcode && !/^\d{4,5}$/.test(rec.postcode)) {
        // kapotte rij (alles in één kolom): klant wel overnemen, adres niet
        skipped.push(`${rec.name}: adres onleesbaar, zonder locatie overgenomen`);
        rec.note = `Adres uit import: ${rec.street}`;
        rec.street = ''; rec.postcode = ''; rec.city = '';
      }
      // "MOORSLEDE", "izegem" → "Moorslede", "Izegem"
      if (rec.city === rec.city.toUpperCase() || rec.city === rec.city.toLowerCase()) {
        rec.city = rec.city.toLowerCase().replace(/(^|[\s-])\p{L}/gu, (x) => x.toUpperCase());
      }
      const match = (rec.vat && existing.find((c) => c.vat && vatKey(c.vat) === vatKey(rec.vat)))
        || existing.find((c) => c.name.trim().toLowerCase() === rec.name.toLowerCase())
        || items.find((x) => x.rec.name.toLowerCase() === rec.name.toLowerCase())?.match;
      // firmabeheerder: een klant van een andere firma niet aanpassen
      if (match && !ownsCustomer(m, role, match)) { skipped.push(`${rec.name}: klant van een andere firma, niet aangepast`); continue; }
      items.push({ rec, match });
    }
    const nNew = items.filter((x) => !x.match).length;
    const withAddr = items.filter((x) => x.rec.street && (x.rec.postcode || x.rec.city)).length;
    out.innerHTML = `<div class="notice">
      <p><b>${items.length}</b> klanten gevonden: <b>${nNew}</b> nieuw, <b>${items.length - nNew}</b> bestaand (worden bijgewerkt). ${withAddr} met adres → locatie + coördinaten.</p>
      ${skipped.length ? `<details><summary>Opmerkingen (${skipped.length})</summary><ul>${skipped.map((s) => `<li>${esc(s)}</li>`).join('')}</ul></details>` : ''}
      <div class="row"><button class="primary" data-act="doimport">Importeren</button><button class="secondary" data-act="cancelimport">Annuleren</button></div></div>`;
    out.querySelector('[data-act=cancelimport]').onclick = () => { out.innerHTML = ''; view.querySelector('#importFile').value = ''; };
    out.querySelector('[data-act=doimport]').onclick = async () => {
      const geoIds = [];
      this.ctx.store.change(PATHS.master, EMPTY_MASTER(), (mm) => {
        mm.customers = mm.customers ?? [];
        for (const { rec, match } of items) {
          let cust = match && mm.customers.find((c) => c.id === match.id);
          if (!cust) { cust = { id: uid(), ...(newFirm ? { firm_id: newFirm } : {}) }; mm.customers.push(cust); }
          for (const [k, v] of Object.entries(rec)) if (v || !cust[k]) cust[k] = v || cust[k] || '';
          cust.updated = Date.now();
          const id = this.customerSite(mm, cust);
          if (id) geoIds.push(id);
        }
      });
      let stop = false;
      out.innerHTML = `<div class="notice"><p>✔ ${items.length} klanten bewaard. Coördinaten opzoeken: <b class="geo-count">0 / ${geoIds.length}</b> <span class="muted small">(ongeveer ${Math.ceil(geoIds.length * 1.2 / 60)} min; je mag verder werken in de app, maar laat ze open)</span></p>
        <div class="row"><button class="secondary" data-act="stopgeo">Stoppen</button></div></div>`;
      out.querySelector('[data-act=stopgeo]').onclick = () => { stop = true; };
      const { found, missing } = await this.geocodeSites(geoIds, (i, n) => {
        const el = document.querySelector('.geo-count');
        if (el) el.textContent = `${i} / ${n}`;
      }, () => stop);
      toast(`Import klaar: ${found} locaties gevonden${missing ? `, ${missing} niet gevonden (zie Locaties)` : ''}`, missing ? 'err' : 'ok');
      if (out.isConnected) this.entity(view, 'customers');
    };
  }

  /** Beheerrecht en "wachtwoord ingesteld" staan op de server: neem ze over in de lijst als ze verschillen */
  async syncAdminFlags(view) {
    if (!this.hasServer()) return;
    let list;
    try { list = await this.server('/api/admin/employees'); } catch { return; }
    const srv = new Map(list.map((e) => [e.username, { is_admin: !!e.is_admin, has_password: !!e.has_password }]));
    const differs = (e) => srv.has(e.username) && (srv.get(e.username).is_admin !== !!e.is_admin || srv.get(e.username).has_password !== !!e.has_password);
    if (!alive(this.ctx.master().employees).some(differs)) return;
    this.ctx.store.change(PATHS.master, EMPTY_MASTER(), (mm) => {
      for (const e of mm.employees) if (differs(e)) Object.assign(e, srv.get(e.username), { updated: Date.now() });
    });
    if (view.isConnected) this.entity(view, 'employees');
  }

  // ---------- Toestellen: waar is iedereen aangemeld ----------
  async devices(view) {
    view.innerHTML = `<section class="card"><h2>Aangemelde toestellen${info('Alle toestellen waarop een werknemer aangemeld is. Een toestel afmelden: de werknemer moet zich daar opnieuw aanmelden. Gsm kwijt? Meld het toestel af én geef bij Werknemers een nieuw wachtwoord.')}</h2>
      <div id="devList"><p class="muted">Laden…</p></div></section>`;
    const box = view.querySelector('#devList');
    if (!this.hasServer()) { box.innerHTML = '<p class="muted">Geen verbinding met de server ingesteld.</p>'; return; }
    try {
      const list = await this.server('/api/admin/sessions');
      // één toestel = het toestel dat de werknemer koos bij het aanmelden (meerdere browsers of app + browser);
      // oudere aanmeldingen zonder keuze: per soort toestel (iPhone, Windows, …)
      const osOf = (s) => String(s.device ?? 'Onbekend').split(' · ')[0];
      const browserOf = (s) => (String(s.device ?? '').split(' · ')[1] ?? '');
      const groups = new Map();
      for (const s of list) {
        const key = `${s.username}|${s.deviceKey ?? `os:${osOf(s)}`}`;
        if (!groups.has(key)) groups.set(key, { username: s.username, name: s.name ?? s.username, os: s.deviceName ?? osOf(s), type: s.type, sessions: [] });
        groups.get(key).sessions.push(s);
        if (s.type === 'mobiel') groups.get(key).type = 'mobiel';
      }
      const all = [...groups.values()].sort((a, b) => a.name.localeCompare(b.name, 'nl') || a.os.localeCompare(b.os));
      const people = [...new Map(all.map((g) => [g.username, g.name])).entries()];
      const fmt = (ts) => new Date(ts).toLocaleString('nl-BE', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
      // alle namen onder elkaar; tik = toestellen eronder, een andere naam openen klapt de vorige dicht
      const draw = () => {
        box.innerHTML = people.length ? `<div class="dev-people">${people.map(([u, n]) => {
          const mine = all.map((g, i) => ({ g, i })).filter(({ g }) => g.username === u);
          return fold(`dev-${u}`, esc(n), `<ul class="dev-list">${mine.map(({ g, i }) => `<li>
              <span class="dev-ico" aria-hidden="true">${g.type === 'mobiel' ? '📱' : '💻'}</span>
              <span class="dev-main"><b>${esc(g.os)}</b><small class="muted">${esc([...new Set(g.sessions.map(browserOf).filter(Boolean))].join(', ') || '—')}${g.sessions.length > 1 ? ` (${g.sessions.length}×)` : ''}
                · sinds ${fmt(Math.min(...g.sessions.map((s) => s.createdAt)))} · laatst ${fmt(Math.max(...g.sessions.map((s) => s.lastSeen)))}</small></span>
              <button class="link danger" data-revoke="${i}">Afmelden</button></li>`).join('')}</ul>`,
          { group: 'devices', extra: String(mine.length) });
        }).join('')}</div>` : '<p class="muted">Geen aangemelde toestellen.</p>';
        box.querySelectorAll('[data-revoke]').forEach((b) => b.onclick = async () => {
          const g = all[Number(b.dataset.revoke)];
          if (!(await confirmDialog({ title: 'Toestel afmelden?', text: `${g.name} afmelden op ${g.os}${g.sessions.length > 1 ? ` (${g.sessions.length} browsers)` : ''}?`, ok: 'Afmelden', danger: true }))) return;
          for (const s of g.sessions) {
            try { await this.server(`/api/admin/sessions/${s.id}`, { method: 'DELETE' }); } catch (e) { toast(e.message, 'err'); }
          }
          this.devices(view);
        });
      };
      draw();
    } catch (e) {
      box.innerHTML = `<div class="error">${esc(e.message)}</div>`;
    }
  }

  // ---------- Dagoverzicht ----------
  async overview(view) {
    const date = this.date;
    const m = this.ctx.master();
    const role = this.role();
    const emps = alive(m.employees).filter((e) => e.active !== false && seesEmployee(m, role, e)).sort(byName);
    view.innerHTML = `<h1 class="page-title">Agenda</h1>
      <nav class="subtabs" aria-label="Weergave"><a href="#beheer/overzicht" class="active">Dag</a><a href="#beheer/planning" data-pv="week">Week</a><a href="#beheer/planning" data-pv="maand">Maand</a></nav>
      <section class="card"><div class="datebar">
        <button class="icon" data-act="prev" aria-label="Vorige dag">‹</button>
        <div><b>${esc(fmtDate(date))}</b><input type="date" id="ovDate" value="${date}"></div>
        <button class="icon" data-act="next" aria-label="Volgende dag">›</button></div></section>
      <nav class="ov-who" id="ovWho" aria-label="Dag van"></nav>
      <div id="ovOwn"></div><div id="ovDay"></div>
      <section class="card fold-card" id="ovTable"><p class="muted">Laden…</p></section>
      <div id="ovLent"></div>
      <div id="ovBadges"></div>`;
    // naar week of maand van deze dag
    view.querySelectorAll('[data-pv]').forEach((a) => a.onclick = () => { this.planView = a.dataset.pv; this.planDate = this.date; });
    view.querySelector('[data-act=prev]').onclick = () => { this.date = shiftDate(date, -1); this.overview(view); };
    view.querySelector('[data-act=next]').onclick = () => { this.date = shiftDate(date, 1); this.overview(view); };
    view.querySelector('#ovDate').onchange = (e) => { if (isDate(e.target.value)) { this.date = e.target.value; this.overview(view); } };
    this.ovView = view;
    // bovenaan de dag van wie gekozen is ("Dag van"): standaard de eigen dag, zoals bij de werknemer
    const me = this.ctx.hasOwn?.() ? this.ctx.me?.()?.username ?? null : null;
    if (!this.openEmp && !me) this.openEmp = emps[0]?.username ?? null;
    if (!this.openEmp) this.ctx.ownDay?.(view.querySelector('#ovOwn'), date);
    // eerst meteen tonen wat al op dit toestel staat, daarna de nieuwste versies ophalen
    await this.refreshOverview(view, { pull: false });
    await this.refreshOverview(view, { pull: true });

    // Live: elke 20 seconden nieuwe registraties (Google Drive) en badges/locaties (server) ophalen
    clearInterval(this.ovTimer);
    this.ovTimer = setInterval(() => {
      if (!view.isConnected) { clearInterval(this.ovTimer); return; }
      if (document.visibilityState !== 'visible') return;
      this.refreshOverview(view, { pull: true });
    }, 20000);
  }

  /** Iets veranderde in de opslag (bv. een werknemer bevestigde zijn dag): het open beheerscherm bijwerken */
  remoteChanged() {
    if (this.tab === 'overzicht' && this.ovView?.isConnected) { this.refreshOverview(this.ovView, { pull: false }); return true; }
    return false;
  }

  /** Tabel van het dagoverzicht (en de open dag) opnieuw opbouwen, zonder de rest van het scherm te storen */
  async refreshOverview(view, { pull }) {
    if (this.ovBusy) return;
    this.ovBusy = true;
    try {
      await this._refreshOverview(view, pull);
    } finally {
      this.ovBusy = false;
    }
  }

  async _refreshOverview(view, pull) {
    const date = this.date;
    const m = this.ctx.master();
    const role = this.role();
    const everyone = alive(m.employees).filter((e) => e.active !== false).sort(byName);
    // firmabeheerder: enkel de eigen mensen; de anderen enkel in "Ingeleend" (uren op de eigen projecten)
    const emps = everyone.filter((e) => seesEmployee(m, role, e));
    const month = date.slice(0, 7);
    if (pull) await this.ctx.store.sync([PATHS.master, PATHS.planning, ...everyone.map((e) => PATHS.reg(month, e.username))]);
    // ook nog niet bevestigde dagen tonen: het voorstel van gsm en badges (van de server)
    let raws = {};
    let rawErr = '';
    if (this.hasServer() && date <= today()) {
      try { raws = (await this.server(`/api/admin/raw?date=${date}`)) ?? {}; } catch (e) { rawErr = `Voorstel niet opgehaald: ${e.message}`; }
    }
    if (!view.isConnected || date !== this.date) return;
    const typing = () => { const a = document.activeElement; return a && ['INPUT', 'SELECT', 'TEXTAREA'].includes(a.tagName) && view.contains(a); };
    if (typing()) return; // niet storen tijdens het typen; volgende ronde opnieuw

    const rows = emps.map((e) => ({ e, st: dayState(this.ctx, e.username, date, raws[e.username]) }));
    const nOk = rows.filter(({ st }) => st.status === 'bevestigd').length;
    view.querySelector('#ovTable').innerHTML = fold('ov-emps', 'Werknemers', `
      ${rawErr ? `<p class="muted">⚠ ${esc(rawErr)}</p>` : ''}
      <p class="muted small live-note">● Live · bijgewerkt ${localTime(Date.now())}</p>
      <div class="table-wrap"><table><thead><tr><th>Werknemer</th><th>Status</th><th>Van – tot</th><th>Arbeidstijd</th><th>Km</th><th>Materiaal</th><th>Manueel aangepast</th></tr></thead><tbody>
      ${rows.map(({ e, st }) => {
        const ok = st.status === 'bevestigd';
        return `<tr class="click" data-emp="${esc(e.username)}">
        <td>${esc(e.name)}</td>
        <td>${ok ? '<span class="pill ok">Bevestigd</span>' : st.status === 'nietgewerkt' ? '<span class="pill">Niet gewerkt</span>' : '<span class="pill warn">Nog niet bevestigd</span>'}</td>
        <td>${st.summary.start ? `${localTime(st.summary.start)} – ${localTime(st.summary.end)}` : ''}</td>
        <td>${st.summary.workMinutes ? `${fmtHours(st.summary.workMinutes)}${ok ? '' : ' <small class="muted">voorstel</small>'}` : ''}</td>
        <td>${st.summary.km || ''}</td>
        <td>${ok ? st.material.length || '' : ''}</td>
        <td>${(() => { const ch = ok ? manualChanges(st, rulesFrom(st.master)) : null; return ch == null ? '' : ch.length ? `<span class="pill warn">${ch.length}</span>` : '<span class="muted">nee</span>'; })()}</td></tr>`;
      }).join('')}
      </tbody></table></div>`, { open: true, extra: `${nOk}/${rows.length} bevestigd` });
    const showDay = (u, scroll) => {
      const box = view.querySelector('#ovDay');
      box.innerHTML = `<h2 class="section-title">${esc(alive(m.employees).find((x) => x.username === u)?.name ?? u)} · ${esc(fmtDate(date))}</h2><div></div>`;
      renderDay(box.lastElementChild, { ctx: this.ctx, username: u, date, raw: raws[u], asAdmin: true });
      if (scroll) view.querySelector('#ovWho').scrollIntoView({ behavior: 'smooth', block: 'start' });
    };
    // "Dag van": Ik (eigen dag, zoals de werknemer) of een werknemer, met een bolletje voor de stand
    const me = this.ctx.hasOwn?.() ? this.ctx.me?.()?.username ?? null : null;
    const dot = (st) => (st.status === 'bevestigd' ? 'ok' : st.status === 'nietgewerkt' ? 'off' : 'warn');
    const who = view.querySelector('#ovWho');
    const others = rows.filter(({ e }) => e.username !== me);
    who.innerHTML = `<span class="muted small">Dag van</span>${others.length > LIST_SEARCH_MIN ? listFilterHtml('.ov-chip[data-who]:not([data-who=""])', '🔍 Zoek…', '.ov-who') : ''}${me ? `<button type="button" class="ov-chip ${!this.openEmp ? 'on' : ''}" data-who="">Ik</button>` : ''}
      ${rows.filter(({ e }) => e.username !== me).map(({ e, st }) => `<button type="button" class="ov-chip ${this.openEmp === e.username ? 'on' : ''}" data-who="${esc(e.username)}"><i class="ov-dot ${dot(st)}" aria-hidden="true"></i>${esc(e.name.split(' ')[0])}</button>`).join('')}`;
    const pick = (u, scroll) => {
      this.openEmp = u || null;
      who.querySelectorAll('[data-who]').forEach((b) => b.classList.toggle('on', (b.dataset.who || null) === this.openEmp));
      const own = view.querySelector('#ovOwn');
      if (!this.openEmp) { view.querySelector('#ovDay').innerHTML = ''; this.ctx.ownDay?.(own, date); return; }
      own.innerHTML = '';
      showDay(this.openEmp, scroll);
    };
    who.querySelectorAll('[data-who]').forEach((b) => b.onclick = () => pick(b.dataset.who, false));
    view.querySelectorAll('[data-emp]').forEach((tr) => tr.onclick = () => pick(tr.dataset.emp === me ? '' : tr.dataset.emp, true));
    // Was er een werknemer gekozen? Die dag ook bijwerken (de scrollpositie blijft behouden)
    if (this.openEmp) showDay(this.openEmp, false);
    view.querySelector('#ovLent').innerHTML = role.all ? '' : this.lentHtml(m, role, everyone.filter((e) => !seesEmployee(m, role, e)), date, raws);

    if (this.hasServer() && role.main) {
      try {
        const unknown = await this.server('/api/admin/badges/unknown');
        if (unknown.length) {
          view.querySelector('#ovBadges').innerHTML = `<section class="card fold-card">${fold('ov-unknown', `Onbekende badges${info('Deze tekst kwam van Loxone, maar hoort bij geen enkele werknemer. Vul bij Werknemers het veld "Loxone-gebruiker" aan.')}`,
            `<div class="table-wrap"><table>${unknown.slice(0, 15).map((u) => `<tr><td>${new Date(u.ts).toLocaleString('nl-BE')}</td><td><code>${esc(u.raw)}</code></td></tr>`).join('')}</table></div>`, { extra: String(unknown.length) })}</section>`;
        }
      } catch { /* niet erg */ }
    }
  }

  /** Ingeleend: uren van mensen van een andere firma op de projecten van deze firma (die dag) */
  lentHtml(m, role, others, date, raws) {
    const rows = [];
    for (const e of others) {
      const st = dayState(this.ctx, e.username, date, raws[e.username]);
      const proj = (x) => findProject(m, x.projectId);
      const segs = (st.segments ?? []).filter((x) => x.kind !== 'pauze' && proj(x) && ownsProject(m, role, proj(x)));
      const min = segs.reduce((t, x) => t + Math.max(0, (x.end - x.start) / 60000), 0);
      if (!min) continue;
      const names = [...new Set(segs.map((x) => projectLabel(proj(x), m)))];
      rows.push({ e, st, min, names });
    }
    if (!rows.length) return '';
    const ok = (st) => st.status === 'bevestigd';
    return `<section class="card fold-card">${fold('ov-lent', `Ingeleend${info(`Mensen van een andere firma die vandaag op een project van ${role.firm.name} werkten: enkel die uren. De rest van hun dag zie je niet.`)}`, `
      <div class="table-wrap"><table><thead><tr><th>Werknemer</th><th>Status</th><th>Project</th><th>Uren</th></tr></thead><tbody>
      ${rows.map(({ e, st, min, names }) => `<tr><td>${esc(e.name)}</td><td>${ok(st) ? '<span class="pill ok">Bevestigd</span>' : '<span class="pill warn">Nog niet bevestigd</span>'}</td>
        <td>${names.map(esc).join('<br>')}</td><td>${fmtHours(min)}${ok(st) ? '' : ' <small class="muted">voorstel</small>'}</td></tr>`).join('')}
      </tbody></table></div>`, { open: true, extra: fmtHours(rows.reduce((t, r) => t + r.min, 0)) })}</section>`;
  }

  // ---------- Planning ----------
  /**
   * Planning als kalender (zelfde beeld als de werknemer, maar voor iedereen).
   * Dagen aantikken = selecteren; daarna project + werknemers kiezen en in één keer inplannen.
   * Bv. ma–vr Tomas en Gaston, daarna di–do ook Philippe.
   */
  async planning(view, { employee = false } = {}) {
    let m = this.ctx.master();
    // wie wijzigt (bewaard bij elk blokje dat ingepland of gewijzigd wordt)
    const me = this.ctx.me?.()?.username ?? 'beheer';
    const emps = alive(m.employees).filter((e) => e.active !== false).sort(byName);
    const projects = alive(m.projects).filter((p) => p.active !== false).sort((a, b) => projectLabel(a, m).localeCompare(projectLabel(b, m), 'nl'));
    this.planView ??= 'week';
    this.planSel ??= new Set();
    const sel = this.planSel;
    // null = iedereen; de laatste keuze blijft bewaard op dit toestel (ook na het sluiten van de app)
    if (this.planOnly === undefined) {
      let saved = null;
      try { saved = JSON.parse(localStorage.getItem(PLAN_ONLY) ?? 'null'); } catch { /* geblokkeerd */ }
      const list = Array.isArray(saved) ? saved.filter((u) => emps.some((e) => e.username === u)) : [];
      this.planOnly = list.length && list.length < emps.length ? new Set(list) : null;
    }
    view.innerHTML = `${employee ? `<a class="ios-back" href="#agenda/${this.planView === 'maand' ? 'maand' : 'week'}/${this.planDate ?? today()}"><span aria-hidden="true">‹</span> Agenda</a><h1 class="page-title">Agenda wijzigen</h1>` : '<h1 class="page-title">Agenda</h1>'}<div class="plan-admin">
      <div>${personPickHtml({ id: 'plWho', label: "Agenda's", empty: 'Niemand',
        people: emps.map((e) => ({ value: e.username, label: e.name })),
        selected: emps.filter((e) => !this.planOnly || this.planOnly.has(e.username)).map((e) => e.username) })}
      <div id="plCal"></div></div>
      <section class="card plan-panel">
        <h2>Inplannen${info('Tik de dagen aan in de kalender, kies het project en de werknemers en tik op Inplannen. Werkt iemand maar een deel van die dagen mee, selecteer dan enkel die dagen en plan hem apart in. Een dag kiezen: tik op de datum (het bolletje eronder wordt rood). Iets aanpassen dat al ingepland is (ander project, iemand bijzetten of weghalen)? Tik op het blokje. Uitplannen: veeg het blokje opzij.')}</h2>
        <div class="plan-sel"><b id="plSelText"></b><ul class="plan-who" id="plSelWho"></ul>
          <div class="row"><button type="button" class="secondary small" data-act="workdays">Werkdagen in beeld</button>
          <button type="button" class="secondary small" data-act="clear">Selectie wissen</button>
          <button type="button" class="secondary small" data-act="copyweek" title="De planning van de week in beeld (van de aangevinkte personen) ook in de week erna zetten">📋 Week kopiëren → volgende week</button></div></div>
        <form id="plForm" class="plan-form">
          <label class="q-field"><span>Project</span><span class="sel-plus"><select name="projectId" required><option value="">— kies een project —</option>
            <option value="${LEAVE}">🏖 Verlof / niet beschikbaar</option>
            ${projects.map((p) => `<option value="${esc(p.id)}">${esc(projectLabel(p, m))}</option>`).join('')}
            <option value="__new">+ Nieuw project…</option><option value="__los">🔧 ${STANDING_NAME} bij een klant…</option></select>
            <button type="button" class="round-plus" data-act="new-project" aria-label="Nieuw project aanmaken" title="Nieuw project">+</button></span></label>
          <label class="q-field"><span>Uur (mag leeg)</span><input name="time" type="time" step="900" style="max-width:9em"></label>
          ${personPickHtml({ name: 'who', label: 'Werknemers', empty: 'Kies werknemers', people: emps.map((e) => ({ value: e.username, label: e.name })) })}
          <label class="q-field"><span>Opmerking (mag leeg)</span><input name="note" placeholder="bv. sleutel bij buren"></label>
          <fieldset class="plan-need"><legend>Materiaal nodig (mag leeg)${info("Staat in de planning en op het dagscherm van wie op dit project staat. Hoort bij het project: staat bij elke geplande dag van dat project.")}</legend>
            <div class="need-lines" id="plNeed"></div>
            ${matAddHtml('need-add')}</fieldset>
          <div class="row"><button class="primary">Inplannen</button><button type="button" class="secondary danger-text" data-act="unplan">Uitplannen</button></div>
        </form>
      </section></div>
      <datalist id="plArt">${alive(m.articles).filter((a) => a.active !== false).sort(byName).map((a) => `<option value="${esc(a.name)}">${esc([a.code, a.unit].filter(Boolean).join(' · '))}</option>`).join('')}</datalist>`;

    const days = () => (sel.size ? [...sel].sort() : this.planView === 'dag' && this.planDate ? [this.planDate] : []);
    // materiaal nodig: regels (artikel, aantal, eenheid)
    // zelfde regel als bij Gebruikt materiaal op Dag (één regel, wissen = opzij vegen)
    const needRow = (l = {}) => matRowHtml({ desc: l.description, qty: l.qty, unit: l.unit, list: 'plArt', cls: 'need-row', del: 'need-del', mf: false });
    const addNeedRow = (box) => {
      box.insertAdjacentHTML('beforeend', needRow());
      box.querySelector('.need-row:last-child .nd-desc')?.focus();
    };
    const readNeed = (box) => [...box.querySelectorAll('.need-row')].map((r) => {
      const q = r.querySelector('.nd-qty').value;
      return { description: r.querySelector('.nd-desc').value.trim(), qty: q === '' ? null : Number(q), unit: r.querySelector('.nd-unit').value.trim() || null };
    }).filter((l) => l.description);
    // materiaal nodig hoort bij het project (staat bij elke geplande dag); de datum doet er niet meer toe
    const setNeed = (pl, _date, projectId, lines) => setProjectNeed(pl, projectId, lines);
    wireSwipe(view.querySelector('#plNeed') ?? view, (box) => box.remove());
    view.addEventListener('input', (e) => {
      if (!e.target.classList.contains('nd-desc')) return;
      const art = alive(m.articles).find((a) => a.name === e.target.value);
      const unit = e.target.closest('.need-row').querySelector('.nd-unit');
      if (art?.unit && !unit.value) unit.value = art.unit;
    });
    const editNeed = (date, projectId) => {
      const cur = projectNeedLines(this.ctx.planning(), projectId, { from: today() < date ? today() : date });
      const wrap = document.createElement('div');
      wrap.className = 'modal-backdrop';
      wrap.innerHTML = `<form class="modal" role="dialog" aria-modal="true" aria-labelledby="ndTitle">
        <h2 id="ndTitle">🧰 Materiaal nodig</h2>
        <p class="muted small">${esc(projectLabel(m.projects.find((p) => p.id === projectId), m))} · voor alle geplande dagen van dit project</p>
        <div class="need-lines">${cur.map(needRow).join('') || needRow()}</div>
        ${matAddHtml('need-add')}
        <div class="row modal-actions"><button type="button" class="secondary" data-act="cancel">Annuleren</button><button class="primary">Bewaren</button></div>
      </form>`;
      // artikels voorstellen ook in de popup (de lijst staat in het beheerscherm)
      wrap.append(view.querySelector('#plArt').cloneNode(true));
      document.body.append(wrap);
      const f = wrap.querySelector('form');
      wireSwipe(f, (box) => box.remove());
      f.addEventListener('input', (e) => {
        if (!e.target.classList.contains('nd-desc')) return;
        const art = alive(m.articles).find((a) => a.name === e.target.value);
        const unit = e.target.closest('.need-row').querySelector('.nd-unit');
        if (art?.unit && !unit.value) unit.value = art.unit;
      });
      f.onclick = (e) => {
        const a = e.target.closest('[data-act]')?.dataset.act;
        if (a === 'need-add') addNeedRow(f.querySelector('.need-lines'));
        if (a === 'need-del') e.target.closest('.need-row').remove();
        if (a === 'cancel') wrap.remove();
      };
      f.onsubmit = (e) => {
        e.preventDefault();
        const lines = readNeed(f);
        save((pl) => setProjectNeed(pl, projectId, lines));
        wrap.remove();
        toast(lines.length ? 'Materiaal bewaard (voor alle geplande dagen van dit project)' : 'Materiaal verwijderd', 'ok');
      };
    };
    /**
     * Een ingepland blokje aanpassen (tik op het blokje): project wisselen, uur, opmerking,
     * wie er op staat (bijzetten of weghalen) en het materiaal. Of het hele blokje uitplannen.
     */
    const projOptions = (cur) => `<option value="${LEAVE}" ${cur === LEAVE ? 'selected' : ''}>🏖 Verlof / niet beschikbaar</option>
      ${alive(this.ctx.master().projects).filter((p) => p.active !== false || p.id === cur).sort((a, b) => projectLabel(a, m).localeCompare(projectLabel(b, m), 'nl'))
        .map((p) => `<option value="${esc(p.id)}" ${p.id === cur ? 'selected' : ''}>${esc(projectLabel(p, this.ctx.master()))}</option>`).join('')}
      <option value="__new">+ Nieuw project…</option><option value="__los">🔧 ${STANDING_NAME} bij een klant…</option>`;
    /** "Onderhoud en losse werken" bij een klant kiezen in een projectlijst (het vaste project wordt bewaard als het nog niet bestaat) */
    const pickStanding = async (sel, back) => {
      sel.value = back;
      const cid = await pickCustomerDialog(this.ctx, {});
      if (!cid) return;
      const p = ensureStanding(this.ctx, cid);
      m = this.ctx.master();
      if (!p) return;
      if (![...sel.options].some((o) => o.value === p.id)) sel.querySelector('option[value="__new"]').insertAdjacentHTML('beforebegin', `<option value="${esc(p.id)}">${esc(projectLabel(p, m))}</option>`);
      sel.value = p.id;
      sel.dispatchEvent(new Event('change', { bubbles: true }));
    };
    const editPlanned = (date, projectId) => {
      const items = alive(this.ctx.planning().items).filter((it) => it.date === date && it.projectId === projectId);
      if (!items.length) return;
      const need = needOf(this.ctx.planning(), date, projectId);
      const time = items.map((i) => i.time).filter(Boolean).sort()[0] ?? '';
      const note = items.find((i) => i.note)?.note ?? '';
      const lastIt = [...items].sort((a, b) => (b.updated ?? 0) - (a.updated ?? 0)).find((i) => i.by);
      const lastBy = lastIt ? `${alive(m.employees).find((e) => e.username === lastIt.by)?.name ?? (lastIt.by === 'beheer' ? 'het beheer' : lastIt.by)}${lastIt.updated ? `, ${new Date(lastIt.updated).toLocaleString('nl-BE', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}` : ''}` : '';
      const wrap = document.createElement('div');
      wrap.className = 'modal-backdrop';
      wrap.innerHTML = `<form class="modal plan-edit" role="dialog" aria-modal="true" aria-labelledby="peTitle">
        <h2 id="peTitle">✎ ${esc(fmtDate(date, { weekday: 'long', day: 'numeric', month: 'long' }))}</h2>
        ${lastBy ? `<p class="muted small">Laatst gewijzigd door ${esc(lastBy)}</p>` : ''}
        <label class="q-field"><span>Project</span><span class="sel-plus"><select name="projectId" required>${projOptions(projectId)}</select>
          <button type="button" class="round-plus" data-act="pe-new" aria-label="Nieuw project aanmaken" title="Nieuw project">+</button></span></label>
        <label class="q-field"><span>Datum</span><input name="date" type="date" required value="${esc(date)}" style="max-width:11em"></label>
        ${personPickHtml({ name: 'who', label: 'Werknemers', empty: 'Niemand (= uitplannen)', people: emps.map((e) => ({ value: e.username, label: e.name })), selected: items.map((i) => i.username) })}
        <label class="q-field"><span>Uur (mag leeg)</span><input name="time" type="time" step="900" value="${esc(time)}" style="max-width:9em"></label>
        <label class="q-field"><span>Opmerking (mag leeg)</span><input name="note" value="${esc(note)}" placeholder="bv. sleutel bij buren"></label>
        <fieldset class="plan-need"><legend>Materiaal nodig</legend>
          <div class="need-lines">${(need?.lines ?? []).map(needRow).join('')}</div>${matAddHtml('need-add')}</fieldset>
        <div class="row modal-actions"><button type="button" class="secondary danger-text" data-act="pe-unplan">Uitplannen</button>
          <button type="button" class="secondary" data-act="cancel">Annuleren</button><button class="primary">Bewaren</button></div>
      </form>`;
      wrap.append(view.querySelector('#plArt').cloneNode(true));
      document.body.append(wrap);
      const f = wrap.querySelector('form');
      wireSwipe(f, (box) => box.remove());
      const sel = f.elements.projectId;
      const mkNew = async () => {
        sel.value = projectId;
        const p = await newProjectDialog(this.ctx, {});
        m = this.ctx.master();
        if (!p) return;
        sel.querySelector('option[value="__new"]').insertAdjacentHTML('beforebegin', `<option value="${esc(p.id)}">${esc(projectLabel(p, this.ctx.master()))}</option>`);
        sel.value = p.id;
        sel.dispatchEvent(new Event('change', { bubbles: true }));
      };
      sel.onchange = () => { if (sel.value === '__new') mkNew(); else if (sel.value === '__los') pickStanding(sel, projectId); };
      f.addEventListener('input', (e) => {
        if (!e.target.classList.contains('nd-desc')) return;
        const art = alive(m.articles).find((a) => a.name === e.target.value);
        const unit = e.target.closest('.need-row').querySelector('.nd-unit');
        if (art?.unit && !unit.value) unit.value = art.unit;
      });
      const close = () => wrap.remove();
      const label = (pid) => (pid === LEAVE ? 'Verlof' : projectLabel(this.ctx.master().projects.find((p) => p.id === pid), this.ctx.master()));
      f.onclick = (e) => {
        const a = e.target.closest('[data-act]')?.dataset.act;
        if (a === 'need-add') addNeedRow(f.querySelector('.need-lines'));
        if (a === 'need-del') e.target.closest('.need-row').remove();
        if (a === 'pe-new') { e.preventDefault(); mkNew(); }
        if (a === 'cancel') close();
        if (a === 'pe-unplan') {
          // venster in de stijl van de app (niet het grijze venster van de browser)
          confirmDialog({ title: 'Uitplannen?', text: `${label(projectId)} op ${fmtDate(date, { weekday: 'long', day: 'numeric', month: 'short' })} uitplannen voor iedereen (${items.length})?`, ok: 'Uitplannen', cancel: 'Annuleren' }).then((ok) => {
            if (!ok) return;
            save((pl) => {
              for (const it of pl.items) if (!it.deleted && it.date === date && it.projectId === projectId) Object.assign(it, { deleted: true, updated: Date.now() });
            });
            close();
            toast(`${label(projectId)} uitgepland`, 'ok');
          });
        }
      };
      f.onsubmit = (e) => {
        e.preventDefault();
        const pid = sel.value;
        if (!pid || pid === '__new') return toast('Kies een project.', 'err');
        // andere datum: het blokje verhuist naar die dag
        const nd = /^\d{4}-\d{2}-\d{2}$/.test(f.elements.date.value) ? f.elements.date.value : date;
        const who = new Set([...f.querySelectorAll('[name=who]:checked')].map((x) => x.value));
        const t = f.elements.time.value;
        const n = f.elements.note.value.trim();
        const lines = readNeed(f);
        save((pl) => {
          const now = Date.now();
          for (const it of pl.items) {
            if (it.deleted || it.date !== date || it.projectId !== projectId) continue;
            if (!who.has(it.username)) { Object.assign(it, { deleted: true, updated: now }); continue; }
            who.delete(it.username);
            // stond die persoon op de (nieuwe) dag al op het (nieuwe) project: dit dubbel blokje weg
            if ((pid !== projectId || nd !== date) && pl.items.some((x) => !x.deleted && x !== it && x.date === nd && x.username === it.username && x.projectId === pid)) {
              Object.assign(it, { deleted: true, updated: now }); continue;
            }
            Object.assign(it, { projectId: pid, date: nd, note: n, updated: now });
            if (t) it.time = t; else delete it.time;
          }
          for (const username of who) {
            if (pl.items.some((x) => !x.deleted && x.date === nd && x.username === username && x.projectId === pid)) continue;
            pl.items.push({ id: uid(), date: nd, username, projectId: pid, note: n, ...(t ? { time: t } : {}), updated: now });
          }
          // materiaal hoort bij het project: bij een ander project de regels daar bijvoegen
          if (pid !== LEAVE) { if (pid !== projectId) addProjectNeed(pl, pid, lines, today()); else setNeed(pl, nd, pid, lines); }
        });
        close();
        const moved = nd !== date ? `verplaatst naar ${fmtDate(nd, { weekday: 'long', day: 'numeric', month: 'long' })}` : '';
        toast(pid !== projectId ? `Aangepast: nu ${label(pid)}${moved ? `, ${moved}` : ''}` : moved ? moved[0].toUpperCase() + moved.slice(1) : 'Aangepast', 'ok');
      };
    };
    /**
     * Voorbije dagen: per werknemer hoe er gewerkt werd (dagbalk), ook als het nog niet bevestigd is
     * (dan het voorstel van gsm en badges), en welke ingeplande projecten niet aangepakt werden.
     */
    const adminPast = async () => {
      const t = today();
      const past = visibleDays(this.planView, this.planDate ?? t).filter((d) => d < t);
      const users = emps.filter((e) => !this.planOnly || this.planOnly.has(e.username)).map((e) => e.username);
      if (!past.length || !users.length) return null;
      const months = [...new Set(past.map((d) => d.slice(0, 7)))];
      const need = users.flatMap((u) => months.map((mo) => PATHS.reg(mo, u))).filter((p) => !this.ctx.store.has(p));
      if (need.length) await this.ctx.store.sync(need).catch(() => {});
      this.rawByDate ??= new Map();
      if (this.hasServer()) {
        const open = past.filter((d) => !this.rawByDate.has(d) && users.some((u) => dayState(this.ctx, u, d, null).status !== 'bevestigd'));
        await Promise.all(open.map(async (d) => { try { this.rawByDate.set(d, await this.server(`/api/admin/raw?date=${d}`)); } catch { this.rawByDate.set(d, {}); } }));
      }
      const rules = rulesFrom(m);
      const planned = alive(this.ctx.planning().items);
      const first = (u) => (alive(m.employees).find((e) => e.username === u)?.name ?? u).split(' ')[0];
      const pname = (pid) => projectLabel(m.projects.find((p) => p.id === pid), m) || 'Project';
      const label = (seg) => { const p = findProject(m, seg.projectId); return m.customers.find((c) => c.id === p?.customer_id)?.name ?? p?.name ?? ''; };
      return (d, mode) => {
        const parts = []; let total = 0; let open = 0; let missedAll = 0;
        for (const u of users) {
          const st = dayState(this.ctx, u, d, this.rawByDate.get(d)?.[u] ?? null);
          const segs = (st.segments ?? []).map((x) => ({ ...x, label: label(x) }));
          const plan = [...new Set(planned.filter((p) => p.date === d && p.username === u && p.projectId !== LEAVE).map((p) => p.projectId))];
          const did = new Set(segs.map((x) => x.projectId).filter(Boolean));
          const missed = plan.filter((pid) => !did.has(pid));
          missedAll += missed.length;
          if (!segs.length && !missed.length && st.status !== 'nietgewerkt') continue;
          const work = dayTotals(segs, rules).work;
          total += work;
          const ok = st.status === 'bevestigd';
          if (!ok && segs.length) open++;
          if (mode === 'week') {
            parts.push(`<span class="ag-adm"><span class="ag-who">${esc(first(u))} · ${segs.length ? fmtHours(work) : st.status === 'nietgewerkt' ? 'niet gewerkt' : 'geen uren'}
              ${ok ? '<em class="ag-ok">✓ bevestigd</em>' : segs.length ? '<em class="ag-prop">voorstel</em>' : ''}</span>
              ${segs.length ? trackHtml(segs, d, [6, 19], { labels: false, status: ok ? '' : 'concept' }) : ''}
              ${missed.map((pid) => `<span class="cal-chip mini missed" style="--h:${hue(pid)}" title="Ingepland maar niet aangepakt">${esc(pname(pid))}</span>`).join('')}</span>`);
          }
        }
        if (mode === 'maand') return total || missedAll ? `<span class="ag-past ${open ? 'open' : 'ok'}">${fmtHours(total)}</span>${missedAll ? `<span class="ag-missed" title="Ingepland maar niet aangepakt">${missedAll}✕</span>` : ''}` : '';
        return parts.join('') || '<span class="muted small">—</span>';
      };
    };
    const refreshPast = async () => {
      // werknemers: enkel de planning, niet de uren van iedereen
      if (employee) return;
      const key = `${this.planView}|${this.planDate}|${[...(this.planOnly ?? [])].join(',')}`;
      this.pastKey = key;
      const cell = await adminPast();
      if (this.pastKey !== key || !view.isConnected) return;
      this.pastCell = cell;
      drawCal();
    };
    this.pastCell = null;
    const drawCal = () => {
      view.querySelector('#plCal').innerHTML = planningHtml({ master: m, planning: this.ctx.planning(), view: this.planView, date: this.planDate, admin: true, selected: sel, only: this.planOnly, pastHtml: this.pastCell });
      const d = days();
      view.querySelector('#plSelText').textContent = !d.length ? 'Nog geen dagen gekozen: tik op een datum.'
        : `${d.length} dag${d.length === 1 ? '' : 'en'}: ${d.map((x) => fmtDate(x, { weekday: 'short', day: 'numeric', month: 'short' })).join(', ')}`;
      // per gekozen dag: wie staat er al ingepland (en waar), en wie is nog vrij
      const firstName = (u) => (emps.find((e) => e.username === u)?.name ?? u).split(' ')[0];
      const where = (pid) => (pid === LEAVE ? 'verlof' : projectLabel(m.projects.find((p) => p.id === pid), m).split(' · ')[0] || '?');
      const planned = alive(this.ctx.planning().items);
      view.querySelector('#plSelWho').innerHTML = d.length && d.length <= 7 ? d.map((x) => {
        const busy = new Map();
        for (const p of planned.filter((it) => it.date === x)) busy.set(p.username, [...new Set([...(busy.get(p.username) ?? []), where(p.projectId)])]);
        const free = emps.filter((e) => !busy.has(e.username));
        return `<li><b>${esc(fmtDate(x, { weekday: 'short', day: 'numeric' }))}</b>${[...busy].map(([u, w]) => `<span class="pw-busy">${esc(firstName(u))} · ${esc(w.join(', '))}</span>`).join('')}${free.length ? `<span class="pw-free">vrij: ${free.map((e) => esc(firstName(e.username))).join(', ')}</span>` : ''}</li>`;
      }).join('') : '';
    };
    drawCal();
    refreshPast();
    // bewaren; bij elk blokje dat nu gewijzigd wordt: wie en wanneer
    const save = (fn) => {
      const t0 = Date.now();
      this.ctx.store.change(PATHS.planning, { items: [] }, (pl) => { fn(pl); for (const it of pl.items ?? []) if ((it.updated ?? 0) >= t0) it.by = me; });
      drawCal();
    };
    // blokje naar een andere dag slepen: het hele blokje (alle mensen, uur, opmerking en materiaal) verhuist
    const nameOfProject = (projectId) => (projectId === LEAVE ? 'Verlof' : projectLabel(m.projects.find((p) => p.id === projectId), m));
    const dayName = (d) => fmtDate(d, { weekday: 'long', day: 'numeric', month: 'short' });
    /** Kopie maken (Ctrl-slepen of naar rechts vegen), met ongedaan maken */
    const copyTo = (ids, projectId, to) => {
      let res = { n: 0, dates: [] }; const before = new Set(this.ctx.planning().items.map((x) => x.id));
      save((pl) => { res = copyPlanned(pl, ids, to, uid); });
      if (!res.n) return toast(`${nameOfProject(projectId)} staat daar al ingepland`, 'err');
      toast(`${nameOfProject(projectId)} ook op ${res.dates.map(dayName).join(', ')} (${res.n} ${res.n === 1 ? 'persoon' : 'personen'})`, 'ok', {
        label: 'Ongedaan maken',
        fn: () => save((pl) => { for (const it of pl.items) if (!before.has(it.id) && !it.deleted) Object.assign(it, { deleted: true, updated: Date.now() }); }),
      });
    };
    const dragged = enableChipDrag(view.querySelector('#plCal'), ({ from, projectId, ids, to, copy }) => {
      if (copy) return copyTo(ids, projectId, to);
      let n = 0;
      save((pl) => {
        for (const it of pl.items) {
          if (it.deleted || !ids.includes(it.id)) continue;
          const dup = pl.items.find((x) => !x.deleted && x !== it && x.date === to && x.username === it.username && x.projectId === it.projectId);
          if (dup) Object.assign(it, { deleted: true, updated: Date.now() });
          else Object.assign(it, { date: to, updated: Date.now() });
          n++;
        }
      });
      const nm = projectId === LEAVE ? 'Verlof' : projectLabel(m.projects.find((p) => p.id === projectId), m);
      toast(`${nm} verplaatst naar ${fmtDate(to, { weekday: 'long', day: 'numeric', month: 'short' })} (${n} ${n === 1 ? 'persoon' : 'personen'})`, 'ok');
   }, ({ from, projectId, ids }) => {
      // blokje opzij geveegd: uitplannen (iedereen op dat project die dag), met ongedaan maken
      save((pl) => { for (const it of pl.items) if (!it.deleted && ids.includes(it.id)) Object.assign(it, { deleted: true, updated: Date.now() }); });
      const nm = nameOfProject(projectId);
      toast(`${nm} uitgepland op ${fmtDate(from, { weekday: 'short', day: 'numeric', month: 'short' })}`, '', {
        label: 'Ongedaan maken',
        fn: () => save((pl) => { for (const it of pl.items) if (ids.includes(it.id)) Object.assign(it, { deleted: false, updated: Date.now() }); }),
      });
    }, ({ projectId, ids }) => {
      // naar rechts geveegd: een dag erbij (volgende werkdag, per persoon zonder verlof)
      const pl = this.ctx.planning();
      copyTo(ids, projectId, (it) => nextWorkday(pl, it.date, it.username));
    });

    // agenda's per persoon aan- of uitvinken
    view.querySelector('#plWho').onchange = () => {
      const on = [...view.querySelectorAll('#plWho input:checked')].map((x) => x.value);
      this.planOnly = on.length === emps.length ? null : new Set(on);
      try { this.planOnly ? localStorage.setItem(PLAN_ONLY, JSON.stringify([...this.planOnly])) : localStorage.removeItem(PLAN_ONLY); } catch { /* geblokkeerd */ }
      this.pastCell = null;
      drawCal();
      refreshPast();
    };
    // nieuw project vanuit de planning
    const projSel = view.querySelector('#plForm').elements.projectId;
    const newProject = async () => {
      projSel.value = '';
      const p = await newProjectDialog(this.ctx, {});
      m = this.ctx.master();
      if (!p) return;
      projSel.querySelector('option[value="__new"]').insertAdjacentHTML('beforebegin', `<option value="${esc(p.id)}">${esc(projectLabel(p, this.ctx.master()))}</option>`);
      projSel.value = p.id;
      projSel.dispatchEvent(new Event('change', { bubbles: true }));
      toast(`Project "${p.name}" aangemaakt`, 'ok');
    };
    projSel.onchange = (e) => { if (e.target.value === '__new') newProject(); else if (e.target.value === '__los') pickStanding(projSel, ''); };
    // het bolletje met + rechts van het project
    view.querySelector('#plForm [data-act=new-project]').onclick = (e) => { e.preventDefault(); e.stopPropagation(); newProject(); };
    view.onclick = (e) => {
      if (dragged() && e.target.closest('#plCal')) { e.preventDefault(); return; }
      const nb = e.target.closest('[data-need]');
      if (nb) {
        e.preventDefault();
        e.stopPropagation();
        const [date, projectId] = nb.dataset.need.split('|');
        return editNeed(date, projectId);
      }
      // tik op een ingepland blokje (of ✎ in de dagweergave): aanpassen
      const ed = e.target.closest('[data-edit]') ?? (e.target.closest('button') ? null : e.target.closest('#plCal [data-move]:not(.mini)'));
      if (ed) {
        e.preventDefault();
        e.stopPropagation();
        const [date, projectId] = (ed.dataset.edit ?? ed.dataset.move).split('|');
        return editPlanned(date, projectId);
      }
      const del = e.target.closest('[data-del]');
      if (del) {
        return save((pl) => { const it = pl.items.find((x) => x.id === del.dataset.del); if (it) Object.assign(it, { deleted: true, updated: Date.now() }); });
      }
      const go = e.target.closest('[data-v]');
      if (go && view.querySelector('#plCal').contains(go)) {
        e.preventDefault();
        // Dag = het dagoverzicht van die dag (alle werknemers)
        if (go.dataset.v === 'dag' && !employee) { this.date = go.dataset.d; location.hash = '#beheer/overzicht'; return; }
        this.planView = go.dataset.v; this.planDate = go.dataset.d;
        this.pastCell = null;
        drawCal();
        return refreshPast();
      }
      const day = e.target.closest('[data-day]');
      if (day) {
        e.preventDefault();
        if (sel.has(day.dataset.day)) sel.delete(day.dataset.day); else sel.add(day.dataset.day);
        return drawCal();
      }
      const act = e.target.closest('[data-act]')?.dataset.act;
      if (act === 'need-add') addNeedRow(view.querySelector('#plNeed'));
      if (act === 'need-del') e.target.closest('.need-row').remove();
      if (act === 'clear') { sel.clear(); drawCal(); }
      if (act === 'copyweek') {
        const ws = weekStart(this.planDate ?? today());
        const src = Array.from({ length: 7 }, (_, i) => shiftDate(ws, i));
        const who = (u) => !this.planOnly || this.planOnly.has(u);
        const items = alive(this.ctx.planning().items).filter((it) => src.includes(it.date) && who(it.username));
        if (!items.length) return toast('Niets om te kopiëren in deze week.', 'err');
        confirmDialog({ title: 'Week kopiëren?', text: `${items.length} keer ingepland in week ${fmtDate(ws, { day: 'numeric', month: 'short' })} kopiëren naar de week erna?`, ok: 'Kopiëren', cancel: 'Annuleren' }).then((ok) => {
        if (!ok) return;
        let n = 0;
        save((pl) => {
          pl.needs ??= [];
          for (const it of items) {
            const date = shiftDate(it.date, 7);
            if (pl.items.some((x) => !x.deleted && x.date === date && x.username === it.username && x.projectId === it.projectId)) continue;
            pl.items.push({ id: uid(), date, username: it.username, projectId: it.projectId, note: it.note ?? '', ...(it.time ? { time: it.time } : {}), updated: Date.now() });
            n++;
          }
        });
        this.planDate = shiftDate(ws, 7);
        drawCal();
        toast(`${n} gekopieerd naar de week erna`, 'ok');
        });
      }
      if (act === 'workdays') {
        for (const d of visibleDays(this.planView, this.planDate ?? today())) if (isoDay(d) <= 5 && !holidayName(d)) sel.add(d);
        drawCal();
      }
      if (act === 'unplan') {
        const f = view.querySelector('#plForm').elements;
        const d = days();
        const who = [...view.querySelectorAll('[name=who]:checked')].map((x) => x.value);
        if (!d.length || !f.projectId.value) return toast('Kies eerst de dagen en het project.', 'err');
        let n = 0;
        save((pl) => {
          for (const it of pl.items) {
            if (!it.deleted && d.includes(it.date) && it.projectId === f.projectId.value && (!who.length || who.includes(it.username))) {
              Object.assign(it, { deleted: true, updated: Date.now() }); n++;
            }
          }
        });
        toast(`${n} uitgepland`, 'ok');
      }
    };
    view.querySelector('#plForm').onsubmit = (e) => {
      e.preventDefault();
      const f = e.target.elements;
      const d = days();
      const who = [...view.querySelectorAll('[name=who]:checked')].map((x) => x.value);
      if (!d.length) return toast('Tik eerst de dagen aan in de kalender.', 'err');
      if (!who.length) return toast('Kies minstens één werknemer.', 'err');
      let n = 0;
      const already = [];
      const others = []; // stond die dag al op een ander project (mag, maar melden)
      const lines = readNeed(view.querySelector('#plNeed'));
      save((pl) => {
        for (const date of d) {
          if (lines.length) addProjectNeed(pl, f.projectId.value, lines, today());
          for (const username of who) {
            const same = pl.items.find((x) => !x.deleted && x.date === date && x.username === username && x.projectId === f.projectId.value);
            if (same) {
              already.push({ date, username });
              if (f.note.value.trim() || f.time.value) Object.assign(same, { ...(f.note.value.trim() ? { note: f.note.value.trim() } : {}), ...(f.time.value ? { time: f.time.value } : {}), updated: Date.now() });
              continue;
            }
            for (const o of pl.items) if (!o.deleted && o.date === date && o.username === username && o.projectId !== f.projectId.value) others.push({ date, username, projectId: o.projectId });
            pl.items.push({ id: uid(), date, username, projectId: f.projectId.value, note: f.note.value.trim(), ...(f.time.value ? { time: f.time.value } : {}), updated: Date.now() });
            n++;
          }
        }
      });
      sel.clear();
      view.querySelector('#plNeed').innerHTML = '';
      drawCal();
      // stond al ingepland: dat zeggen in plaats van '0 keer ingepland'
      const nm = (u) => emps.find((e) => e.username === u)?.name ?? u;
      const al = already.length ? `${[...new Set(already.map((a) => nm(a.username)))].join(', ')} stond${new Set(already.map((a) => a.username)).size > 1 ? 'en' : ''} al ingepland op ${projSel.options[projSel.selectedIndex]?.text ?? 'dit project'} (${[...new Set(already.map((a) => fmtDate(a.date, { weekday: 'short', day: 'numeric', month: 'short' })))].join(', ')})` : '';
      // ook op een ander project die dag: gewoon ingepland, maar wel melden
      const pname = (pid) => (pid === LEAVE ? 'verlof' : projectLabel(m.projects.find((p) => p.id === pid), m) || 'een ander project');
      const day = (x) => fmtDate(x, { weekday: 'short', day: 'numeric', month: 'short' });
      const ot = others.length ? `Let op: ${others.map((o) => `${nm(o.username)} stond ${day(o.date)} al op ${pname(o.projectId)}`).filter((v, i, a) => a.indexOf(v) === i).join('; ')}` : '';
      const msg = n ? `${n} keer ingepland${lines.length ? ', met materiaal' : ''}${al ? `. ${al}` : ''}${ot ? `. ${ot}` : ''}` : al || 'Niets ingepland.';
      if (ot) toast(msg, '', { label: 'OK', fn: () => {} });
      else toast(msg, n ? 'ok' : 'err');
    };
  }
  // ---------- Facturatie ----------
  // (de export van alle uren naar één Excel-bestand is weg: er wordt altijd per project gefactureerd)
  async exportView(view) {
    view.innerHTML = `${this.msAlertHtml()}${iosGroup([
        iosRow({ icon: '⏳', color: '#ff9500', label: 'Te factureren', sub: 'projecten in regie met uren of materiaal na de laatste bijlage', href: '#beheer/tefactureren' }),
        iosRow({ icon: '🧾', color: '#ff3b30', label: 'Factuurbijlage maken', sub: 'projecten in regie · uren, verplaatsing en materiaal met prijzen', href: '#beheer/bijlage' }),
        iosRow({ icon: '📊', color: '#5856d6', label: 'Nacalculatie', sub: 'projecten op offerte · regie tegenover offertebedrag', href: '#beheer/nacalculatie' }),
      ])}
      ${iosGroup([
        iosRow({ icon: '🏷', color: '#ff9500', label: 'Prijslijsten en marges', sub: 'Cebeo, Loxone, … · alle artikels, marge per artikel', href: '#beheer/prijzen' }),
        iosRow({ icon: '💶', color: '#34c759', label: 'Tarieven', sub: 'uurtarieven, verplaatsing, km, standaardmarge', href: '#beheer/tarieven' }),
      ], { header: 'Prijzen (enkel beheer)' })}`;
    view.querySelector('.ms-alert a')?.addEventListener('click', () => { this.setPage = 'onedrive'; });
  }

  /** Alle registratiebestanden van de maanden in een periode ophalen */
  async loadRegs(from, to) {
    const months = [];
    for (let mth = from.slice(0, 7); mth <= to.slice(0, 7);) {
      months.push(mth);
      const [y, mm] = mth.split('-').map(Number);
      mth = mm === 12 ? `${y + 1}-01` : `${y}-${String(mm + 1).padStart(2, '0')}`;
    }
    // eerst van alle maanden tegelijk de lijst van bestanden, dan alles in één keer ophalen
    // (wat niet gewijzigd is, wordt niet opnieuw gedownload)
    const emps = alive(this.ctx.master().employees).map((e) => e.username);
    const paths = (await Promise.all(months.map(async (mth) => {
      let names = [];
      try { names = await this.ctx.store.list(PATHS.regFolder(mth)); } catch (e) { if (!e.needsLogin) throw e; }
      return [...new Set([...names.filter((n) => n.endsWith('.json')).map((n) => n.slice(0, -5)), ...emps])].map((u) => PATHS.reg(mth, u));
    }))).flat();
    await this.ctx.store.sync(paths);
    return paths.map((p) => this.ctx.store.get(p, null)).filter(Boolean);
  }

  // ---------- Instellingen ----------
  async settings(view) {
    const m = this.ctx.master();
    const s = m.settings ?? {};
    const rules = s.rules ?? {};
    const google = this.ctx.storage === 'google';
    let gs = null;
    let gsErr = '';
    if (google) { try { gs = await this.ctx.googleStatus(); } catch (e) { gsErr = e.message; } }
    let ms = null;
    let msErr = '';
    if (this.ctx.storage !== 'test') {
      try { ms = await this.ctx.msStatus(); const had = this.msAlert; this.msAlert = ms?.alert ?? null; if (JSON.stringify(had) !== JSON.stringify(this.msAlert)) this.ctx.refreshNav?.(); } catch (e) { msErr = e.message; }
    }
    const since = (c) => (c?.connectedAt ? ` · sinds ${new Date(c.connectedAt).toLocaleDateString('nl-BE')}` : '');
    // zoals Instellingen op de iPhone: lijst met rijen, tik = subpagina met terugknop
    const page = this.setPage ?? '';
    const host = (() => { try { return new URL(this.ctx.serverUrl()).host; } catch { return 'niet ingesteld'; } })();
    const role = this.role();
    if (!page && !role.main) {
      // firmabeheerder: eigen instellingen, en enkel de klanten en projecten van de eigen firma
      const own = this.ctx.hasOwn?.();
      view.innerHTML = `<h1 class="page-title">Instellingen</h1>
        ${own ? '<div id="ownSettings"></div><h2 class="section-title">Beheer</h2>' : ''}
        ${iosGroup([
          iosRow({ icon: '👤', color: '#007aff', label: 'Klanten', value: String(alive(m.customers).filter((c) => ownsCustomer(m, role, c)).length), href: '#beheer/customers' }),
          iosRow({ icon: '🏗', color: '#ff9500', label: 'Projecten', value: String(alive(m.projects).filter((p) => ownsProject(m, role, p)).length), href: '#beheer/projects' }),
          iosRow({ icon: '👷', color: '#ff2d55', label: 'Werknemers', sub: 'ook flexi- en vakantiejobbers', value: String(alive(m.employees).filter((e) => managesEmployee(m, role, e)).length), href: '#beheer/employees' }),
        ], { header: `Gegevens van ${esc(role.firm.name)}` })}
        <p class="muted small center">De algemene instellingen (badges, bestelwagens, verbindingen, regels, tarieven, …) zijn enkel voor de hoofdbeheerder.</p>`;
      this.ctx.ownSettings?.(view.querySelector('#ownSettings'));
      return;
    }
    if (page && !role.main) { this.setPage = ''; return this.settings(view); }
    if (!page) {
      const cnt = (list) => String(alive(list).length);
      // bovenaan de eigen instellingen (zoals bij de werknemer), daaronder het beheer
      const own = this.ctx.hasOwn?.();
      view.innerHTML = `<h1 class="page-title">Instellingen</h1>
        ${this.msAlertHtml()}
        ${own ? '<div id="ownSettings"></div><h2 class="section-title">Beheer</h2>' : ''}
        ${iosGroup([
          iosRow({ icon: '👤', color: '#007aff', label: 'Klanten', value: cnt(m.customers), href: '#beheer/customers' }),
          iosRow({ icon: '🏗', color: '#ff9500', label: 'Projecten', value: cnt(m.projects), href: '#beheer/projects' }),
          iosRow({ icon: '📍', color: '#34c759', label: 'Locaties', value: cnt(m.sites), href: '#beheer/sites' }),
          iosRow({ icon: '🛠', color: '#5856d6', label: 'Soorten werk', href: '#beheer/workTypes' }),
          iosRow({ icon: '📦', color: '#af52de', label: 'Artikels', value: cnt(m.articles), href: '#beheer/articles' }),
          iosRow({ icon: '🏢', color: '#ff9500', label: "Firma's", sub: 'wie is opdrachtgever van een project', value: cnt(m.firms ?? []), href: '#beheer/firms' }),
        ], { header: 'Gegevens' })}
        ${iosGroup([
          iosRow({ icon: '👷', color: '#ff2d55', label: 'Werknemers', value: cnt(m.employees), href: '#beheer/employees' }),
          iosRow({ icon: '🚐', color: '#ff9500', label: 'Bestelwagens', value: cnt(m.vans ?? []), href: '#beheer/vans' }),
          iosRow({ icon: '🚚', color: '#8e8e93', label: 'Leveranciers', href: '#beheer/leveranciers' }),
          iosRow({ icon: '🏷', color: '#8e8e93', label: 'Andere badges', href: '#beheer/andere' }),
          iosRow({ icon: '🪪', color: '#8e8e93', label: 'Badges', href: '#beheer/badges' }),
          iosRow({ icon: '📱', color: '#8e8e93', label: 'Toestellen', href: '#beheer/toestellen' }),
        ], { header: 'Personeel' })}
        ${iosGroup([
          iosRow({ icon: '💶', color: '#34c759', label: 'Tarieven', href: '#beheer/tarieven' }),
          iosRow({ icon: '📁', color: '#0078d4', label: 'OneDrive-mappen', sub: 'facturen, offertes, prijzen, projecten, urenlijsten', href: '#beheer/mappen' }),
        ], { header: 'Facturatie' })}
        ${iosGroup([
          google ? iosRow({ icon: '☁', color: '#34c759', label: 'Google Drive', value: esc(gs?.A?.email ?? (gs ? 'niet gekoppeld' : '')), act: 'page:google' }) : '',
          this.ctx.storage !== 'test' ? iosRow({ icon: '☁', color: '#0078d4', label: 'OneDrive', value: `${ms?.alert ? '⚠ ' : ''}${esc(ms?.M?.email ?? (ms ? 'niet gekoppeld' : ''))}`, act: 'page:onedrive' }) : '',
          iosRow({ icon: '🛰', color: '#007aff', label: 'Verzamelserver', value: esc(host), act: 'page:server' }),
        ], { header: 'Verbindingen' })}
        ${iosGroup([
          iosRow({ icon: '⚖', color: '#ff9500', label: 'Regels', sub: s.employeesPlan ? 'werknemers mogen de agenda wijzigen' : '', value: `${rules.minStayMin ?? 5} min`, act: 'page:rules' }),
          iosRow({ icon: '🔒', color: '#8e8e93', label: 'Beheer-pincode', act: 'page:pin' }),
          iosRow({ icon: '🏷', color: '#5856d6', label: 'Loxone', act: 'page:loxone' }),
        ], { header: 'App' })}`;
      view.querySelectorAll('[data-act^="page:"]').forEach((b) => b.onclick = () => { this.setPage = b.dataset.act.slice(5); this.settings(view); });
      this.ctx.ownSettings?.(view.querySelector('#ownSettings'));
      return;
    }
    const titles = { google: 'Google Drive', onedrive: 'OneDrive', server: 'Verzamelserver', rules: 'Regels', pin: 'Beheer-pincode', loxone: 'Loxone' };
    const show = (k) => page === k;
    view.innerHTML = `<button type="button" class="ios-back" data-act="setback"><span aria-hidden="true">‹</span> Instellingen</button>
    <h1 class="page-title">${titles[page] ?? ''}</h1>
    ${google && show('google') ? `<section class="card">
      <h2>Google Drive (gegevens)${info('Hier staan de uren, planning, het materiaal en de stamgegevens, in de map Enautec Uren. De verzamelserver bewaart de koppeling; werknemers melden zich nooit aan bij Google.')}</h2>
      ${gsErr ? `<div class="error">${esc(gsErr)}</div>` : ''}
      ${gs && !gs.configured ? '<div class="notice">Google is nog niet ingesteld op de server (GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET).</div>' : ''}
      ${gs?.A ? `<p>✔ Gekoppeld met <b>${esc(gs.A.email ?? 'Google-account')}</b>${since(gs.A)}</p>` : gs ? '<p class="warn-text">Nog niet gekoppeld.</p>' : ''}
      <div class="row">${gs?.configured ? `<button class="primary" data-act="gconnect">${gs.A ? 'Opnieuw koppelen' : 'Koppelen met Google Drive'}</button>` : ''}
        ${gs?.A ? '<button class="link danger" data-act="gdisconnect">Ontkoppelen</button>' : ''}</div>
    </section>` : ''}
    ${show('onedrive') ? `<section class="card">
      <h2>OneDrive (Microsoft 365)${info('Zakelijk Microsoft-account. Hier staan de facturen, offertes, prijslijsten en tarieven, zodat werknemers ze nooit zien. De verzamelserver bewaart de koppeling en controleert ze elke ochtend; bij een probleem krijgen de beheerders een melding. Google Drive blijft de opslag van de uren, planning en het materiaal.')}</h2>
      ${msErr ? `<div class="error">${esc(msErr)}</div>` : ''}
      ${ms && !ms.configured ? '<div class="notice">Vul eerst hieronder de gegevens van de app-registratie in.</div>' : ''}
      ${ms?.alert ? `<div class="${ms.alert.level === 'err' ? 'error' : 'notice'}">⚠ ${esc(ms.alert.text)}</div>` : ''}
      ${ms?.M && ms.config && !ms.config.secretExpires ? '<div class="notice">Vul hieronder in wanneer het clientgeheim vervalt. Dan krijg je een melding 30, 7 en 1 dag(en) vooraf.</div>' : ''}
      ${ms?.M ? `<p>✔ Gekoppeld met <b>${esc(ms.M.email ?? 'Microsoft-account')}</b>${since(ms.M)}</p>` : ms?.configured ? '<p class="warn-text">Nog niet gekoppeld.</p>' : ''}
      <div class="row">${ms?.configured ? `<button class="primary" data-act="msconnect">${ms.M ? 'Opnieuw koppelen' : 'Koppelen met OneDrive'}</button>` : ''}
        ${ms?.M ? '<button type="button" class="secondary" data-act="mstest">Verbinding testen</button><button class="link danger" data-act="msdisconnect">Ontkoppelen</button>' : ''}</div>
      <div id="msOut"></div>
    </section>
    ${ms ? `<section class="card">
      <h2>App-registratie (Microsoft Entra)${info('Maak in entra.microsoft.com een app-registratie (zie HANDLEIDING.md) en neem de waarden hieronder over. Het clientgeheim wordt versleuteld op de server bewaard en nooit meer getoond.')}</h2>
      <p class="muted">Omleidings-URI (platform Web) in Entra:</p>
      <div class="row"><code id="msRedirect">${esc(ms.redirectUri ?? '')}</code><button type="button" class="link" data-act="mscopy">Kopiëren</button></div>
      <form class="form-grid" id="msForm" autocomplete="off">
        <label><span>Toepassings-id (client)</span><input name="clientId" placeholder="1a2b3c4d-…" value="${esc(ms.config?.clientId ?? '')}" spellcheck="false"></label>
        <label><span>Map-id (tenant)</span><input name="tenant" placeholder="1a2b3c4d-… of enautec.be" value="${esc(ms.config?.tenant === 'organizations' ? '' : ms.config?.tenant ?? '')}" spellcheck="false"></label>
        <label><span>Clientgeheim (Waarde)</span><input name="secret" type="password" autocomplete="new-password" placeholder="${ms.config?.secretSet ? '•••••••• ingesteld (leeg laten = behouden)' : 'Waarde van het clientgeheim'}"></label>
        <label><span>Geheim vervalt op${info('Staat in Entra bij Certificaten en geheimen, kolom Verloopt. De server stuurt de beheerders 30, 7 en 1 dag(en) vooraf een melding.')}</span><input name="secretExpires" type="date" value="${esc(ms.config?.secretExpires ?? '')}"></label>
        <div><button class="primary">Opslaan</button></div>
      </form>
      ${ms.M ? '<p class="muted">Let op: een andere toepassings-id, tenant of een nieuw geheim verbreekt de huidige koppeling; daarna opnieuw koppelen.</p>' : ''}
      <div id="msCfgOut"></div>
    </section>` : ''}` : ''}
    ${show('server') ? `<section class="card">
      <h2>Verzamelserver (Cloudflare)${info(`De server ontvangt de gsm-locaties (OwnTracks) en de badges (Loxone)${google ? ' en bewaart de koppeling met Google Drive' : ''}. Het adres en de beheersleutel worden enkel op dit toestel bewaard; werknemers krijgen het adres via hun koppellink.`)}</h2>
      <form class="form-grid" id="srvForm">
        <label><span>Adres van de server</span><input name="serverUrl" placeholder="https://enautec-uren.…workers.dev" value="${esc(this.ctx.serverUrl())}"></label>
        <label><span>Beheersleutel (ADMIN_KEY)</span><input name="adminKey" type="password" autocomplete="off" value="${esc(this.ctx.adminKey())}"></label>
        <div class="row"><button class="primary">Opslaan</button><button type="button" class="secondary" data-act="test">Verbinding testen</button></div>
      </form><div id="srvOut"></div>
    </section>` : ''}
    ${show('rules') ? `<section class="card">
      <h2>Regels</h2>
      <form class="form-grid" id="ruleForm">
        <label><span>Minimale tijd op een gekende plek: begin of einde van een rit (min)</span><input type="number" name="minStayMin" value="${rules.minStayMin ?? 5}" min="3" max="60"></label>
        <label><span>Stilstand op onbekende plek telt vanaf (min)</span><input type="number" name="unknownMinStayMin" value="${rules.unknownMinStayMin ?? 20}" min="5" max="120"></label>
        <label class="check-row"><span>Woon-werkverkeer telt als arbeidstijd</span><input type="checkbox" class="ios-switch" name="homeTravelIsWork" ${rules.homeTravelIsWork ? 'checked' : ''}></label>
        <label class="check-row"><span>Werknemers mogen de agenda wijzigen${info('Aan: werknemers krijgen bij Agenda → Week en Maand de knop ✎ Agenda wijzigen. Ze kunnen dan iedereen inplannen, verplaatsen en uitplannen, zoals in het beheer. Bij elk ingepland blokje staat wie het laatst wijzigde.')}</span><input type="checkbox" class="ios-switch" name="employeesPlan" ${s.employeesPlan ? 'checked' : ''}></label>
        <div><button class="primary">Opslaan</button></div>
      </form>
    </section>` : ''}
    ${show('pin') ? `<section class="card">
      <h2>Beheer-pincode${info('Beschermt het beheer in de app op een toestel waar de beheersleutel staat.')}</h2>
      <form class="row" id="pinForm"><input name="pin" type="password" inputmode="numeric" placeholder="Nieuwe pincode (min. 4 cijfers)" autocomplete="new-password"><button class="secondary">Wijzigen</button></form>
    </section>` : ''}
    ${show('loxone') ? `<section class="card">
      <h2>Loxone${info('Zie HANDLEIDING.md voor de volledige uitleg.')}</h2>
      <p>Virtuele uitgang in Loxone Config:</p>
      <ul><li>Adres: <code>${esc(this.ctx.serverUrl() || 'https://enautec-uren.…workers.dev')}</code></li>
      <li>Opdracht bij AAN: <code>/api/loxone/badge?key=&lt;LOXONE_KEY&gt;&amp;user=&lt;v&gt;</code></li></ul>
    </section>` : ''}`;
    view.querySelector('[data-act=setback]').onclick = () => { this.setPage = ''; this.settings(view); };
    const on = (sel, ev, fn) => { const el = view.querySelector(sel); if (el) el[ev] = fn; };
    const out = view.querySelector('#srvOut');
    on('#srvForm', 'onsubmit', (e) => {
      e.preventDefault();
      const f = e.target.elements;
      const url = f.serverUrl.value.trim().replace(/\/+$/, '');
      if (url && !/^https?:\/\//.test(url)) { out.innerHTML = '<div class="error">Het adres moet met https:// beginnen.</div>'; return; }
      this.ctx.setAdminKey(f.adminKey.value.trim());
      this.ctx.setServerUrl(url);
      toast('Bewaard op dit toestel', 'ok');
    });
    view.querySelector('[data-act=gconnect]')?.addEventListener('click', () => this.ctx.connectGoogle('A').catch((e) => toast(e.message, 'err')));
    view.querySelector('[data-act=gdisconnect]')?.addEventListener('click', async () => {
      if (!(await confirmDialog({ title: 'Google Drive ontkoppelen?', text: 'Niemand kan dan nog uren bewaren tot je opnieuw koppelt. De bestanden in Google Drive blijven bestaan.', ok: 'Ontkoppelen', danger: true }))) return;
      try { await this.ctx.disconnectGoogle('A'); toast('Ontkoppeld'); } catch (e) { toast(e.message, 'err'); }
      this.settings(view);
    });
    view.querySelector('[data-act=msconnect]')?.addEventListener('click', () => this.ctx.connectMs().catch((e) => toast(e.message, 'err')));
    view.querySelector('[data-act=msdisconnect]')?.addEventListener('click', async () => {
      if (!(await confirmDialog({ title: 'OneDrive ontkoppelen?', text: 'De bestanden in OneDrive en Google Drive blijven bestaan.', ok: 'Ontkoppelen', danger: true }))) return;
      try { await this.ctx.disconnectMs(); toast('OneDrive ontkoppeld'); } catch (e) { toast(e.message, 'err'); }
      this.settings(view);
    });
    view.querySelector('[data-act=mscopy]')?.addEventListener('click', async () => {
      try { await navigator.clipboard.writeText(view.querySelector('#msRedirect').textContent); toast('Gekopieerd', 'ok'); } catch { toast('Kopiëren lukt niet; selecteer het adres zelf.', 'err'); }
    });
    on('#msForm', 'onsubmit', async (e) => {
      e.preventDefault();
      const f = e.target.elements;
      const o = view.querySelector('#msCfgOut');
      try {
        await this.ctx.saveMsConfig({ clientId: f.clientId.value.trim(), tenant: f.tenant.value.trim(), secret: f.secret.value.trim(), secretExpires: f.secretExpires.value });
        toast('Microsoft-gegevens bewaard', 'ok');
        this.settings(view);
      } catch (err) { o.innerHTML = `<div class="error">${esc(err.message)}</div>`; }
    });
    view.querySelector('[data-act=mstest]')?.addEventListener('click', async () => {
      const o = view.querySelector('#msOut');
      o.innerHTML = '<p class="muted">Testen…</p>';
      try {
        const r = await this.ctx.testMs();
        const gb = (n) => (n == null ? '?' : `${(n / 1024 ** 3).toFixed(1)} GB`);
        o.innerHTML = `<p class="ok-text">✔ OneDrive bereikbaar${r.owner ? ` (${esc(r.owner)})` : ''}: ${gb(r.used)} van ${gb(r.total)} gebruikt.</p>`;
      } catch (e) { o.innerHTML = `<div class="error">${esc(e.message)}</div>`; }
    });
    on('[data-act=test]', 'onclick', async () => {
      out.innerHTML = '<p class="muted">Testen…</p>';
      try {
        const emps = await this.server('/api/admin/employees');
        out.innerHTML = `<p class="ok-text">✔ Verbonden. ${emps.length} werknemer(s) gekend op de server.</p>`;
        // werknemers die nog niet op de server staan, doorsturen
        const missing = alive(this.ctx.master().employees).filter((e) => !emps.some((x) => x.username === e.username));
        for (const e of missing) await this.server(`/api/admin/employees/${encodeURIComponent(e.username)}`, { method: 'PUT', body: JSON.stringify({ name: e.name, loxone_user: e.loxone_user }) });
        if (missing.length) out.innerHTML += `<p class="muted">${missing.length} werknemer(s) toegevoegd op de server.</p>`;
      } catch (e) { out.innerHTML = `<div class="error">${esc(e.message)}</div>`; }
    });
    on('#ruleForm', 'onsubmit', (e) => {
      e.preventDefault();
      const f = e.target.elements;
      this.ctx.store.change(PATHS.master, EMPTY_MASTER(), (mm) => {
        mm.settings = {
          ...mm.settings,
          rules: { ...(mm.settings?.rules ?? {}), minStayMin: Number(f.minStayMin.value), unknownMinStayMin: Number(f.unknownMinStayMin.value), homeTravelIsWork: f.homeTravelIsWork.checked },
          employeesPlan: f.employeesPlan.checked,
          updated: Date.now(),
        };
      });
      toast('Regels bewaard', 'ok');
    });
    on('#pinForm', 'onsubmit', async (e) => {
      e.preventDefault();
      const pin = e.target.elements.pin.value;
      if (!/^\d{4,8}$/.test(pin)) return toast('Gebruik 4 tot 8 cijfers.', 'err');
      const hash = await sha256(`enautec:${pin}`);
      this.ctx.store.change(PATHS.master, EMPTY_MASTER(), (mm) => { mm.settings = { ...mm.settings, adminPinHash: hash, updated: Date.now() }; });
      e.target.reset();
      toast('Pincode gewijzigd', 'ok');
    });
  }
}

export { emptyReg };