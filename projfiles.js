// Projectmappen op de OneDrive van het bedrijf: de app stuurt foto's, de ToDo per project en bevestigde
// dagen door naar de verzamelserver, die ze in OneDrive zet (zie worker/src/files.js).
// Google Drive blijft de opslag van de app; lukt het doorsturen niet (offline), dan later opnieuw.
import { PATHS } from './store.js';
import { alive } from './ui.js';
import { allWorkTypes } from './projects.js';

const PHOTO_Q = 'enautec.photoQueue';
const DAY_Q = 'enautec.dayQueue';
const TODO_H = 'enautec.todoHashes';
const get = (k, d) => { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } };
const set = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* vol of geblokkeerd */ } };
const hash = (s) => { let h = 0; for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0; return String(h >>> 0); };

/**
 * @param {object} o
 * @param {() => string} o.serverUrl
 * @param {() => object|null} o.headers   aanmelding (sessie van de werknemer of beheer)
 * @param {object} o.store
 * @param {() => object} o.master
 * @param {() => object[]} o.todos        alle ToDo-puntjes
 * @param {boolean} o.test                demo: niets doorsturen
 */
export function projectFiles(o) {
  const ready = () => !o.test && !!o.serverUrl() && !!o.headers();
  const send = async (path, init, ms = 30000) => {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), ms);
    try {
      const r = await fetch(o.serverUrl() + path, { ...init, headers: { ...o.headers(), ...(init.headers ?? {}) }, signal: ctl.signal });
      // 202 = OneDrive (nog) niet ingesteld: niet blijven proberen; 400 = ongeldig: ook niet
      return r.ok || r.status === 202 || r.status === 400;
    } catch { return false; } finally { clearTimeout(t); }
  };
  const isProject = (pid) => !!pid && alive(o.master().projects ?? []).some((p) => p.id === pid);

  // ---- foto's ----
  const sendPhoto = (it, blob) => send(`/api/files/photo?${new URLSearchParams({ project: it.projectId, kind: it.kind, name: it.name })}`,
    { method: 'PUT', headers: { 'Content-Type': 'image/jpeg' }, body: blob });
  const queue = (k, it, key) => { const q = get(k, []); if (!q.some((x) => key(x) === key(it))) { q.push(it); set(k, q.slice(-500)); } };

  /** Net geüploade foto (naam in de opslag) ook naar de projectmap */
  async function photo(name, blob, projectId, kind = 'foto') {
    if (o.test || !isProject(projectId)) return;
    const it = { name, projectId, kind: kind === 'mat' ? 'mat' : 'foto' };
    if (!ready() || !(await sendPhoto(it, blob))) queue(PHOTO_Q, it, (x) => x.name);
  }

  // ---- bevestigde dag ----
  function dayPayload({ username, date, segments, material, note, asOther }) {
    const wt = new Map(allWorkTypes(o.master()).map((w) => [w.id, w.name]));
    return {
      date, ...(asOther ? { username } : {}), note: note ?? '',
      rows: (segments ?? []).map((s) => ({ kind: s.kind, start: s.start, end: s.end, projectId: s.projectId ?? null, workType: wt.get(s.workType) ?? '', note: s.note ?? '' })),
      material: (material ?? []).filter((m) => m.description).map((m) => ({ description: m.description, qty: m.qty, unit: m.unit, projectId: m.projectId ?? null })),
    };
  }
  async function day(d) {
    if (o.test) return;
    const body = dayPayload(d);
    const ok = ready() && await send('/api/files/day', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    if (!ok) queue(DAY_Q, body, (x) => `${x.username ?? ''}|${x.date}`);
  }

  // ---- ToDo per project (enkel wat veranderde) ----
  let todoBusy = false;
  async function todos() {
    if (!ready() || todoBusy) return;
    todoBusy = true;
    try {
      const key = o.serverUrl();
      const sent = get(TODO_H, {});
      const mine = sent[key] ?? {};
      const by = {};
      for (const t of o.todos()) if (isProject(t.projectId)) (by[t.projectId] ??= []).push(t);
      for (const pid of new Set([...Object.keys(by), ...Object.keys(mine)])) {
        const items = (by[pid] ?? []).map((t) => ({ title: t.title || t.text || '', details: t.details ?? '', done: !!t.done, confirmed: !!t.confirmed, by: t.by ?? '', at: t.at ?? null, photos: (t.photos ?? []).map((x) => x?.name ?? x) }));
        const h = hash(JSON.stringify(items));
        if (mine[pid] === h) continue;
        if (!(await send('/api/files/todos', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ projectId: pid, items }) }))) break;
        mine[pid] = h;
        set(TODO_H, { ...get(TODO_H, {}), [key]: mine });
      }
    } finally { todoBusy = false; }
  }

  // ---- wachtrij opnieuw proberen ----
  let busy = false;
  async function retry(max = 5) {
    if (!ready() || busy || !navigator.onLine) return;
    busy = true;
    try {
      let dq = get(DAY_Q, []);
      while (dq.length) {
        if (!(await send('/api/files/day', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(dq[0]) }))) break;
        dq = dq.slice(1); set(DAY_Q, dq);
      }
      let pq = get(PHOTO_Q, []);
      for (let n = 0; n < max && pq.length && o.store.drive?.download; n++) {
        const it = pq[0];
        let blob = null;
        try { blob = await o.store.drive.download(PATHS.todoPhoto(it.name)); } catch { break; } // opslag even niet bereikbaar
        if (blob && !(await sendPhoto(it, blob))) break;
        pq = pq.slice(1); set(PHOTO_Q, pq);
      }
    } finally { busy = false; }
  }

  /**
   * Eenmalig (beheer): alles wat er al is naar OneDrive. regs = registratiebestanden (bevestigde dagen en materiaalfoto's).
   * progress(tekst) toont de voortgang.
   */
  async function backfill({ regs = [], progress = () => {} } = {}) {
    if (!ready()) throw new Error('Geen verbinding met de server.');
    set(TODO_H, {}); // ToDo's opnieuw sturen
    progress('ToDo\'s doorsturen…');
    await todos();
    const photos = [];
    for (const t of o.todos()) for (const x of t.photos ?? []) photos.push({ name: x?.name ?? x, projectId: t.projectId, kind: 'foto' });
    for (const p of alive(o.master().projects ?? [])) for (const x of p.photos ?? []) photos.push({ name: x?.name ?? x, projectId: p.id, kind: 'foto' });
    const days = [];
    for (const reg of regs) {
      for (const [date, d] of Object.entries(reg.days ?? {})) {
        for (const m of d.material ?? []) for (const x of m.photos ?? []) photos.push({ name: x?.name ?? x, projectId: m.projectId, kind: 'mat' });
        if (d.status === 'bevestigd') days.push({ username: reg.username, date, segments: d.segments, material: d.material, note: d.note, asOther: true });
      }
    }
    const todo = photos.filter((p) => isProject(p.projectId) && p.name);
    let n = 0; let fail = 0;
    for (const it of todo) {
      progress(`Foto's: ${++n} van ${todo.length}…`);
      let blob = null;
      try { blob = await o.store.drive.download(PATHS.todoPhoto(it.name)); } catch { fail++; continue; }
      if (blob && !(await sendPhoto(it, blob))) fail++;
    }
    n = 0;
    for (const d of days) {
      progress(`Urenlijsten: ${++n} van ${days.length}…`);
      if (!(await send('/api/files/day', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(dayPayload(d)) }))) fail++;
    }
    progress('Mappen en overzicht bijwerken…');
    // de server werkt per keer een deel af: enkele keren na elkaar
    for (let i = 0; i < 6; i++) {
      const r = await fetch(o.serverUrl() + '/api/files/sync', { method: 'POST', headers: o.headers() }).then((x) => x.json()).catch(() => null);
      if (!r?.done?.length) break;
    }
    return { photos: todo.length, days: days.length, fail };
  }

  return { photo, day, todos, retry, backfill };
}
