// OneDrive van het bedrijf via de verzamelserver (koppeling M): facturen, offertes, prijzen en tarieven.
// Enkel voor het beheer: de server laat dit alleen toe met beheerrecht.
import { ConflictError, TestDrive } from './drive.js';

/** Map van een factuur: <map facturen>/<jaar>/Q<kwartaal>, volgens de factuurdatum (JJJJ-MM-DD) */
export function invoiceFolder(base, date) {
  const [y, mo] = String(date).split('-').map(Number);
  return `${String(base ?? '').replace(/\/+$/, '')}/${y}/Q${Math.ceil(mo / 3)}`.replace(/^\/+/, '');
}

export class ServerDrive {
  constructor(serverUrl, headers) { this.serverUrl = serverUrl; this.headers = headers; }

  async call(path, opts = {}) {
    const res = await fetch(this.serverUrl() + path, { ...opts, headers: { ...this.headers(), ...(opts.headers ?? {}) } });
    const data = await res.json().catch(() => ({}));
    if (res.status === 409 && data.conflict) throw new ConflictError();
    if (!res.ok) throw Object.assign(new Error(data.error ?? `Server: fout ${res.status}`), { reconnect: !!data.reconnect });
    return data;
  }

  async readJson(path) {
    const d = await this.call(`/api/admin/ms/json?path=${encodeURIComponent(path)}`);
    return d.missing ? null : { data: d.data, eTag: d.eTag };
  }

  writeJson(path, data, eTag) {
    return this.call(`/api/admin/ms/json?path=${encodeURIComponent(path)}`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ data, eTag: eTag ?? null }) });
  }

  upload(path, blob, contentType) {
    return this.call(`/api/admin/ms/upload?path=${encodeURIComponent(path)}`, { method: 'PUT', headers: { 'Content-Type': contentType || blob.type || 'application/octet-stream' }, body: blob });
  }

  /** Submappen en bestanden van een map ('' = hoofdmap) */
  browse(path) { return this.call(`/api/admin/ms/list?path=${encodeURIComponent(path ?? '')}`); }

  mkdir(parent, name) {
    return this.call('/api/admin/ms/mkdir', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ parent, name }) });
  }
}

/** Testversie (demo): "OneDrive" in de browser, met mappen */
export class TestOfficeDrive extends TestDrive {
  constructor() { super('M'); }
  get account() { return { name: 'Testaccount OneDrive', username: 'onedrive@test' }; }
  async browse(path = '') {
    const pre = path ? `${path.replace(/\/$/, '')}/` : '';
    const folders = new Set();
    const files = [];
    for (const p of Object.keys(this._all())) {
      if (!p.startsWith(pre)) continue;
      const rest = p.slice(pre.length);
      if (rest.includes('/')) folders.add(rest.split('/')[0]);
      else if (rest !== '.map') files.push(rest);
    }
    return { path, items: [...[...folders].sort().map((name) => ({ name, folder: true })), ...files.sort().map((name) => ({ name, folder: false }))] };
  }
  async mkdir(parent, name) {
    const all = this._all();
    const p = parent ? `${parent}/${name}` : name;
    if (Object.keys(all).some((k) => k.startsWith(`${p}/`))) throw new Error('Die map bestaat al.');
    all[`${p}/.map`] = { body: '', eTag: 'x' };
    this._save(all);
    return { ok: true, path: p };
  }
}
