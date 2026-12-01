// Aanvullen bestelwagen: per bestelwagen een gedeelde lijst (gewone tekst) bovenaan Dag.
// - De beheerder maakt de bestelwagens aan (Instellingen → Bestelwagens) en kiest bij wie ze horen.
// - Iedereen ziet alle bestelwagens; die van jezelf staat de eerste keer open, de andere dicht.
//   Daarna blijft open/dicht zoals je het laatst liet (onthouden op het toestel).
// - Afvinken = aangevuld: het puntje verdwijnt meteen (met "Ongedaan maken"). Opzij vegen = wissen.
// De puntjes staan in todo.json (lijst "van"), die iedereen al synchroniseert.
import { PATHS } from './store.js';
import { esc, uid, alive, toast, initials, fold } from './ui.js';
import { fmtDate, localDate } from './time.js';

const EMPTY = () => ({ items: [] });
const when = (ts) => (ts ? fmtDate(localDate(ts), { day: 'numeric', month: 'short' }) : '');

/** Actieve bestelwagens, de eigen eerst, daarna op naam */
export function vansOf(master, username) {
  return alive(master.vans ?? []).filter((v) => v.active !== false)
    .sort((a, b) => Number(b.employee_id === username) - Number(a.employee_id === username) || String(a.name).localeCompare(String(b.name), 'nl'));
}

/** Open puntjes van een bestelwagen (oudste bovenaan) */
export function vanItems(ctx, vanId) {
  return alive(ctx.store.get(PATHS.todos, EMPTY()).van ?? []).filter((x) => x.vanId === vanId).sort((a, b) => (a.at ?? 0) - (b.at ?? 0));
}

function change(ctx, fn) {
  ctx.store.change(PATHS.todos, EMPTY(), (doc) => { doc.items ??= []; doc.van ??= []; fn(doc.van); });
}

/** Blok "Aanvullen bestelwagen" (leeg als er geen bestelwagens zijn) */
export function vanSectionHtml(ctx, username) {
  const m = ctx.master();
  const vans = vansOf(m, username);
  if (!vans.length) return '';
  const name = (u) => alive(m.employees).find((e) => e.username === u)?.name ?? u ?? '';
  return `<section class="card van-card" id="vanBox"><h2 class="van-h">🚐 Aanvullen bestelwagen</h2>
    ${vans.map((v) => {
      const list = vanItems(ctx, v.id);
      const mine = v.employee_id === username;
      const body = `${list.length ? `<div class="van-list">${list.map((x) => `<div class="mat-swipe can-swipe van-row" data-van-item="${esc(x.id)}"><span class="mat-del-bg" aria-hidden="true"><span>Wissen</span><span>Wissen</span></span>
          <div class="swipe-row van-line"><input type="checkbox" class="round-check" data-van="done" aria-label="Aangevuld">
            <span class="van-text">${esc(x.text)}</span><small class="todo-meta" title="${esc(name(x.by))}">${esc(initials(name(x.by)))}${x.at ? ` · ${esc(when(x.at))}` : ''}</small></div></div>`).join('')}</div>` : ''}
        <form class="todo-add van-add" data-van-id="${esc(v.id)}"><span class="round-check ghost" aria-hidden="true"></span><input name="t" maxlength="200" placeholder="Aan te vullen, bv. 2 rollen tape" autocomplete="off" enterkeyhint="done" aria-label="Aan te vullen toevoegen"></form>`;
      const who = v.employee_id ? ` <small class="muted" title="${esc(name(v.employee_id))}">${esc(initials(name(v.employee_id)))}</small>` : '';
      return fold(`van-${v.id}`, `${esc(v.name)}${who}`, body, { open: mine, persist: true, extra: list.length ? String(list.length) : '', cls: 'pp-sec van-fold' });
    }).join('')}</section>`;
}

/** Puntje wissen (afgevinkt of opzij geveegd), met ongedaan maken */
export function removeVanItem(ctx, id, me, redraw, { done = false } = {}) {
  change(ctx, (list) => { const x = list.find((i) => i.id === id); if (x) Object.assign(x, { deleted: true, done_by: me, done_at: Date.now(), updated: Date.now() }); });
  redraw();
  toast(done ? 'Aangevuld' : 'Gewist', 'ok', {
    label: 'Ongedaan maken',
    fn: () => { change(ctx, (list) => { const x = list.find((i) => i.id === id); if (x) Object.assign(x, { deleted: false, done_by: null, done_at: null, updated: Date.now() }); }); redraw(); },
  });
}

/** Toevoegen en afvinken (opzij vegen loopt via wireSwipe van de pagina: zie removeVanItem) */
export function wireVans(el, ctx, me, redraw) {
  const box = el.querySelector('#vanBox');
  if (!box) return;
  box.querySelectorAll('form.van-add').forEach((f) => f.onsubmit = (e) => {
    e.preventDefault();
    const text = f.elements.t.value.trim();
    if (!text) return;
    const vanId = f.dataset.vanId;
    change(ctx, (list) => list.push({ id: uid(), vanId, text, by: me, at: Date.now(), updated: Date.now() }));
    redraw();
    el.querySelector(`form.van-add[data-van-id="${CSS.escape(vanId)}"] input`)?.focus();
  });
  box.addEventListener('change', (e) => {
    if (e.target.dataset.van !== 'done' || !e.target.checked) return;
    e.stopPropagation();
    const row = e.target.closest('[data-van-item]');
    row.classList.add('done');
    setTimeout(() => removeVanItem(ctx, row.dataset.vanItem, me, redraw, { done: true }), 250);
  });
}
