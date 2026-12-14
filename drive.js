// Gemeenschappelijk voor de opslag: conflictfout, plus een testversie die alles in de browser bewaart (demo).

export class ConflictError extends Error {
  constructor() { super('Bestand werd intussen elders gewijzigd'); this.conflict = true; }
}

/** Testversie: opslag in de browser (enkel voor localhost / demo) */
export class TestDrive {
  constructor(slot) { this.slot = slot; this.key = `enautec.testdrive.${slot}`; }
  get account() { return { name: this.slot === 'A' ? 'Testaccount uren' : 'Testaccount facturatie', username: this.slot === 'A' ? 'uren@test' : 'facturatie@test' }; }
  _all() { try { return JSON.parse(localStorage.getItem(this.key) || '{}'); } catch { return {}; } }
  _save(all) { localStorage.setItem(this.key, JSON.stringify(all)); }
  async readJson(path) {
    await new Promise((r) => setTimeout(r, 60));
    const f = this._all()[path];
    return f ? { data: JSON.parse(f.body), eTag: f.eTag } : null;
  }
  async writeJson(path, data, eTag) {
    const all = this._all();
    const cur = all[path];
    if (cur && cur.eTag !== eTag) throw new ConflictError();
    if (!cur && eTag) throw new ConflictError();
    const next = `"${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}"`;
    all[path] = { body: JSON.stringify(data), eTag: next };
    this._save(all);
    return { eTag: next };
  }
  async list(folder) {
    const pre = folder.replace(/\/$/, '') + '/';
    return Object.keys(this._all()).filter((p) => p.startsWith(pre) && !p.slice(pre.length).includes('/')).map((p) => p.slice(pre.length));
  }
  async upload(path, blob) {
    const all = this._all();
    // afbeeldingen als data-URL (testmodus), andere bestanden enkel een beschrijving
    const body = blob.type?.startsWith('image/')
      ? await new Promise((ok) => { const r = new FileReader(); r.onload = () => ok(r.result); r.readAsDataURL(blob); })
      : JSON.stringify({ bestand: path, grootte: blob.size });
    all[path] = { body, eTag: 'x' };
    this._save(all);
    return { webUrl: null };
  }
  async download(path) {
    const f = this._all()[path];
    if (!f) return null;
    return f.body.startsWith('data:') ? (await fetch(f.body)).blob() : new Blob([f.body]);
  }
}
