// Instellingen van de app. Zie HANDLEIDING.md.

// Opslag: Google Drive, gekoppeld via de verzamelserver. De OneDrive van het bedrijf (facturen, offertes,
// prijzen) koppelt de beheerder op de server: Beheer → Instellingen → OneDrive.

// ← Adres van de verzamelserver (Cloudflare Worker), bv. 'https://enautec-uren.naam.workers.dev'
//   Mag ook leeg blijven: de koppellink van elke werknemer bevat het adres ook.
export const SERVER_URL = 'https://enautec-uren.enautec.workers.dev';

// Hoofdmap in de opslag (uren, planning, materiaal, stamgegevens)
export const DATA_FOLDER = 'Enautec Uren';

export const APP_VERSION = '1.2.0';
