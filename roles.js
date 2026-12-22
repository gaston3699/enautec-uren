// Rollen in het beheer.
//  - Ontwikkelaar (Gaston): ziet alles en kan wisselen met "Bekijk als" (een firma), om elk beheer te testen.
//  - Hoofdbeheerder: beheerder van de standaardfirma (Wouter, Enautec): ook facturatie, offertes en de instellingen.
//  - Firmabeheerder: beheerder van een andere firma: enkel de eigen firma.
// Zolang een beheerder geen firma heeft (werkgever, of eigenaar van een firma), of er geen firma's zijn, ziet hij alles, zoals vroeger.
import { firmsOf, defaultFirm, firmOfProject } from './firms.js';

const yes = (v) => v === true || v === 1 || v === 'true';
const VIEW_AS = 'enautec.viewAs';

/** Werknemer met deze gebruikersnaam (niet verwijderd) */
export const employeeOf = (m, username) => (username ? (m.employees ?? []).find((e) => e.username === username && !e.deleted) ?? null : null);

/** Firma van een werknemer: zijn werkgever (veld Firma), anders de firma waarvan hij de zelfstandige (eigenaar) is */
const firmOfEmployee = (m, e) => (e ? firmsOf(m).find((f) => f.id === e.firm_id) ?? firmsOf(m).find((f) => f.owner && f.owner === e.username) ?? null : null);

/** Is deze werknemer ontwikkelaar? */
export const isDeveloper = (m, username) => yes(employeeOf(m, username)?.is_developer);

/** Gekozen "Bekijk als" (firma-id) op dit toestel; '' = alles */
export function viewAs() {
  try { return localStorage.getItem(VIEW_AS) || ''; } catch { return ''; }
}
export function setViewAs(firmId) {
  try { if (firmId) localStorage.setItem(VIEW_AS, firmId); else localStorage.removeItem(VIEW_AS); } catch { /* geblokkeerd */ }
}

/**
 * Rol in het beheer van wie aangemeld is.
 * username: aangemelde werknemer (null = beheer met de beheersleutel → alles)
 * view: "Bekijk als" van de ontwikkelaar (firma-id, '' = alles)
 * → { all, main, firm, developer, viewing }
 *   all: alles zien en aanpassen · main: hoofdbeheerder (facturatie, offertes, instellingen)
 *   firm: de firma waarvoor hij beheert (null bij all) · viewing: de ontwikkelaar bekijkt als een firma
 */
export function adminRole(m, username, { view = '' } = {}) {
  const firms = firmsOf(m);
  const main = defaultFirm(m);
  const everything = (developer = false) => ({ all: true, main: true, firm: null, developer, viewing: false });
  if (!username) return everything();
  const e = employeeOf(m, username);
  const developer = yes(e?.is_developer);
  if (developer) {
    const f = firms.find((x) => x.id === view);
    return f ? { all: false, main: f.id === main?.id, firm: f, developer, viewing: true } : everything(true);
  }
  const f = firmOfEmployee(m, e);
  if (!f) return everything(false); // nog geen firma ingesteld: zoals vroeger
  return { all: false, main: f.id === main?.id, firm: f, developer: false, viewing: false };
}

/** Mag deze rol het vinkje "Ontwikkelaar" zetten? Enkel de ontwikkelaar of de hoofdbeheerder (zolang er nog geen ontwikkelaar is) */
export function canSetDeveloper(m, role) {
  if (role.developer) return true;
  const hasDev = (m.employees ?? []).some((e) => !e.deleted && yes(e.is_developer));
  return !hasDev && role.main && !role.viewing;
}

// ---------- Wat ziet een rol? ----------

const firmIdOrMain = (m, id) => (id && firmsOf(m).some((f) => f.id === id) ? id : defaultFirm(m)?.id ?? null);

/** Firma van een werknemer (geen of onbekende firma → standaardfirma) */
export const employeeFirmId = (m, e) => firmOfEmployee(m, e)?.id ?? defaultFirm(m)?.id ?? null;

/** Eigen mensen: hun dag en uren volledig zien */
export const seesEmployee = (m, role, e) => role.all || employeeFirmId(m, e) === role.firm.id;

/** Project van de eigen firma: aanpassen, bevestigen, verwijderen */
export const ownsProject = (m, role, p) => role.all || firmOfProject(m, p)?.id === role.firm.id;

/** Klant van de eigen firma (zijn standaardfirma), of een klant waarvoor de firma een project heeft */
export function ownsCustomer(m, role, c) {
  if (role.all) return true;
  if (firmIdOrMain(m, c?.firm_id) === role.firm.id) return true;
  return (m.projects ?? []).some((p) => !p.deleted && p.customer_id === c?.id && firmOfProject(m, p)?.id === role.firm.id);
}

/** Tabbladen van het beheer voor een firmabeheerder; al de rest is enkel voor de hoofdbeheerder */
const FIRM_TABS = new Set(['overzicht', 'planning', 'todo', 'nieuw', 'customers', 'projects', 'instellingen']);
export const canOpenTab = (role, tab) => role.main || FIRM_TABS.has(tab);
