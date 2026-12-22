// Firma's: elke zelfstandige (Wouter, Pieter-Jan, Philip, Cyl) heeft een eigen firma met eigen projecten.
// De firma van een project: wat bij het project staat, anders de standaardfirma van de klant, anders de standaardfirma.
// Zo hoeven bestaande projecten niet omgezet te worden.
import { esc } from './ui.js';

const alive = (list) => (list ?? []).filter((x) => !x.deleted);
const yes = (v) => v === true || v === 1 || v === 'true';

/** Kleuren om uit te kiezen (iOS-tinten) */
export const FIRM_COLORS = [
  { id: '#ff9500', name: 'Oranje' }, { id: '#007aff', name: 'Blauw' }, { id: '#34c759', name: 'Groen' },
  { id: '#af52de', name: 'Paars' }, { id: '#ff2d55', name: 'Roze' }, { id: '#5ac8fa', name: 'Lichtblauw' },
  { id: '#a2845e', name: 'Bruin' }, { id: '#8e8e93', name: 'Grijs' },
];

/** Actieve firma's, op naam */
export const firmsOf = (m) => alive(m.firms).filter((f) => f.active !== false)
  .sort((a, b) => String(a.name ?? '').localeCompare(String(b.name ?? ''), 'nl'));

/** Standaardfirma: de aangevinkte, anders de eerste */
export function defaultFirm(m) {
  const list = firmsOf(m);
  return list.find((f) => yes(f.is_default)) ?? list[0] ?? null;
}

const byId = (m, id) => (id ? alive(m.firms).find((f) => f.id === id) ?? null : null);

/** Firma van een project (object of id); null als er geen firma's zijn */
export function firmOfProject(m, project) {
  const p = typeof project === 'string' ? (m.projects ?? []).find((x) => x.id === project) : project;
  if (p?.firm_id && byId(m, p.firm_id)) return byId(m, p.firm_id);
  const c = p?.customer_id ? (m.customers ?? []).find((x) => x.id === p.customer_id) : null;
  if (c?.firm_id && byId(m, c.firm_id)) return byId(m, c.firm_id);
  return defaultFirm(m);
}

/** Eigen firma van een werknemer: waarvan hij de zelfstandige is, anders zijn werkgever */
export function ownFirm(m, username) {
  if (!username) return null;
  const e = alive(m.employees).find((x) => x.username === username);
  return firmsOf(m).find((f) => f.owner === username) ?? (e?.firm_id ? firmsOf(m).find((f) => f.id === e.firm_id) : null) ?? null;
}

/** Firma voor een nieuw project: die van de klant, anders de eigen firma van wie het aanmaakt, anders de standaardfirma */
export function firmForNew(m, { customerId = null, username = null } = {}) {
  const c = customerId ? (m.customers ?? []).find((x) => x.id === customerId) : null;
  return byId(m, c?.firm_id) ?? ownFirm(m, username) ?? defaultFirm(m);
}

/** Korte naam: de afkorting, anders de beginletters (bv. "Pieter-Jan" → "PJ") */
export const firmShort = (f) => (f?.short || String(f?.name ?? '').split(/[\s-]+/).filter(Boolean).map((w) => w[0]).join('').slice(0, 3)).toUpperCase();

/** Gekleurd labeltje met de afkorting */
export const firmTag = (f) => (f ? `<span class="firm-tag" style="--fc:${esc(f.color || '#8e8e93')}" title="${esc(f.name ?? '')}">${esc(firmShort(f))}</span>` : '');

/** Keuzelijst "Voor (firma)" voor een formulier; leeg als er geen firma's zijn */
export function firmSelect(m, selected, name = 'firm') {
  const list = firmsOf(m);
  if (!list.length) return '';
  return `<label><span>Voor (firma)</span><select name="${name}">${list.map((f) => `<option value="${esc(f.id)}" ${f.id === selected ? 'selected' : ''}>${esc(f.name)}</option>`).join('')}</select></label>`;
}
