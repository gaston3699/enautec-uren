// Al je uren in één Excel-bestand: tabbladen Jaren, Maanden, Weken en Dagen.
// Enkel bevestigde dagen tellen mee in "Gewerkt"; niet bevestigde en ontbrekende dagen staan apart.
import { dayTotals, startDate, ensureMonths, labelOf } from './report.js';
import { PATHS } from './store.js';
import { emptyReg, rulesFrom } from './day.js';
import { localTime, datesBetween, fmtDate, shiftDate, today as todayFn } from './time.js';
import { weekStart, weekNumber, expectedMinutes, holidayName, shiftMonth, monthDays } from './periods.js';
import { loadExcelJS, styleHeader } from './export.js';

const KEYS = ['werf', 'atelier', 'verpl', 'work', 'exp', 'open', 'km'];
const empty = () => ({ werf: 0, atelier: 0, verpl: 0, work: 0, exp: 0, open: 0, km: 0 });

/**
 * Overzicht van één werknemer van `from` tot en met `to`.
 * days: { 'YYYY-MM-DD': { status, segments } } (de bewaarde dagen uit de registratiebestanden)
 * label(seg): naam van klant of project voor een regel
 * → { days: [...], weeks: [...], months: [...], years: [...], total }
 */
export function hoursOverview(days, { from, to, today, rules, dayGoal = 480, label = () => '' }) {
  const rows = [];
  for (const date of datesBetween(from, to)) {
    const d = days[date];
    const segs = d?.segments ?? [];
    // vandaag (of later) telt pas als verwacht zodra de dag bevestigd is, anders lijkt je altijd achter
    const exp = date < today || d?.status === 'bevestigd' ? expectedMinutes(date, dayGoal) : 0;
    const status = d?.status === 'bevestigd' ? 'bevestigd' : d?.status === 'nietgewerkt' ? 'niet gewerkt'
      : segs.length ? 'niet bevestigd' : exp > 0 ? 'ontbreekt' : '';
    const t = segs.length ? dayTotals(segs, rules) : null;
    const ok = status === 'bevestigd';
    const row = {
      date, status, exp,
      werf: ok ? t?.werf ?? 0 : 0, atelier: ok ? t?.atelier ?? 0 : 0, verpl: ok ? t?.verpl ?? 0 : 0,
      work: ok ? t?.work ?? 0 : 0, km: ok ? t?.km ?? 0 : 0,
      pending: !ok && status === 'niet bevestigd' ? t?.work ?? 0 : 0,
      open: status === 'niet bevestigd' || status === 'ontbreekt' ? 1 : 0,
      start: t?.start ?? null, end: t?.end ?? null,
      projects: [...new Set(segs.map(label).filter(Boolean))].join(', '),
      holiday: holidayName(date) || '',
    };
    if (!row.status && !row.exp && !segs.length) continue; // weekend of feestdag zonder iets
    rows.push(row);
  }
  const group = (keyOf, make) => {
    const map = new Map();
    for (const r of rows) {
      const k = keyOf(r.date);
      const g = map.get(k) ?? { ...make(r.date), ...empty(), pending: 0 };
      for (const x of KEYS) g[x] += r[x];
      g.pending += r.pending;
      map.set(k, g);
    }
    return [...map.values()];
  };
  const weeks = group(weekStart, (date) => {
    const mon = weekStart(date);
    const thu = shiftDate(mon, 3); // het jaar van de donderdag = het jaar van het weeknummer
    return { week: weekNumber(mon), year: Number(thu.slice(0, 4)), from: mon, to: shiftDate(mon, 6) };
  });
  const months = group((date) => date.slice(0, 7), (date) => ({ month: date.slice(0, 7) }));
  const years = group((date) => date.slice(0, 4), (date) => ({ year: Number(date.slice(0, 4)) }));
  const total = years.reduce((a, y) => { for (const x of KEYS) a[x] += y[x]; a.pending += y.pending; return a; }, { ...empty(), pending: 0 });
  return { days: rows, weeks, months, years, total };
}

const h = (min) => Math.round((min / 60) * 100) / 100;
const NUM = '0.00';
const DATE_NL = (d) => fmtDate(d, { day: 'numeric', month: 'numeric', year: 'numeric' });
const MONTH_NL = (mo) => new Date(`${mo}-15T12:00:00Z`).toLocaleDateString('nl-BE', { month: 'long', year: 'numeric' });

/** Kolommen die elk overzicht heeft (uren als decimale getallen, bv. 7,5) */
const SUMS = [
  { header: 'Gewerkt (u)', key: 'work', width: 12, style: { numFmt: NUM } },
  { header: 'Verwacht (u)', key: 'exp', width: 12, style: { numFmt: NUM } },
  { header: 'Verschil (u)', key: 'diff', width: 12, style: { numFmt: NUM } },
  { header: 'Werk bij klant (u)', key: 'werf', width: 16, style: { numFmt: NUM } },
  { header: 'Atelier (u)', key: 'atelier', width: 11, style: { numFmt: NUM } },
  { header: 'Verplaatsing (u)', key: 'verpl', width: 15, style: { numFmt: NUM } },
  { header: 'km', key: 'km', width: 8, style: { numFmt: '0' } },
  { header: 'Niet bevestigd (u)', key: 'pending', width: 17, style: { numFmt: NUM } },
];
const sums = (g) => ({
  work: h(g.work), exp: h(g.exp), diff: h(g.work - g.exp), werf: h(g.werf), atelier: h(g.atelier), verpl: h(g.verpl),
  km: Math.round(g.km), pending: h(g.pending),
});

/** Kolombreedte: minstens de koptekst plus ruimte voor het filterknopje */
const wide = (cols) => cols.map((c) => ({ ...c, width: Math.max(c.width ?? 10, String(c.header).length + 4) }));

const DAY_NL = (d) => fmtDate(d, { weekday: 'short', day: 'numeric', month: 'numeric' });
const short = (d) => `${Number(d.slice(8))}/${Number(d.slice(5, 7))}`;

/**
 * Eén lijst om open en dicht te klappen: jaar → maand → week → dag (nieuwste bovenaan).
 * Een week die over twee maanden loopt, staat bij elke maand met enkel de dagen van die maand.
 * → [{ level: 0..3, label, ...totalen, start, end, projects, status }]
 */
export function outlineRows(ov) {
  const out = [];
  const add = (level, label, g, extra = {}) => out.push({ level, label, ...g, ...extra });
  const days = [...ov.days].sort((a, b) => b.date.localeCompare(a.date));
  for (const y of [...ov.years].reverse()) {
    add(0, String(y.year), y);
    for (const m of [...ov.months].reverse().filter((x) => x.month.startsWith(`${y.year}-`))) {
      add(1, MONTH_NL(m.month), m);
      const inMonth = days.filter((d) => d.date.startsWith(m.month));
      const weeks = [];
      for (const d of inMonth) {
        const mon = weekStart(d.date);
        let w = weeks.find((x) => x.mon === mon);
        if (!w) { w = { mon, days: [], ...empty(), pending: 0 }; weeks.push(w); }
        w.days.push(d);
        for (const k of KEYS) w[k] += d[k];
        w.pending += d.pending;
      }
      for (const w of weeks) {
        // week binnen deze maand: van maandag (of de 1ste) tot zondag (of de laatste van de maand)
        const from = [w.mon, `${m.month}-01`].sort().at(-1);
        const to = [shiftDate(w.mon, 6), monthDays(m.month).at(-1)].sort()[0];
        add(2, `Week ${weekNumber(w.mon)} (${short(from)}–${short(to)})`, w);
        for (const d of w.days) {
          add(3, DAY_NL(d.date), d, { start: d.start, end: d.end, projects: d.projects, status: d.status || d.holiday });
        }
      }
    }
  }
  return out;
}

/** Excel-werkboek (ExcelJS) uit hoursOverview; nieuwste periode bovenaan */
export function fillWorkbook(wb, ov, name) {
  // 1. Overzicht: open- en dichtklappen met + en − (jaar → maand → week → dag)
  // knopjes (+/−) boven de groep: de totaalregel staat boven zijn maanden, weken en dagen
  const ov1 = wb.addWorksheet('Overzicht', {
    properties: { outlineLevelRow: 3, outlineProperties: { summaryBelow: false, summaryRight: false } },
    views: [{ state: 'frozen', ySplit: 1 }],
  });
  ov1.columns = wide([{ header: 'Periode', key: 'label', width: 26 }, ...SUMS,
    { header: 'Begin', key: 'start', width: 7 }, { header: 'Einde', key: 'end', width: 7 },
    { header: 'Status', key: 'status', width: 15 }, { header: 'Klant / project', key: 'projects', width: 40 }]);
  const rows = outlineRows(ov);
  rows.forEach((r, i) => {
    const row = ov1.addRow({
      label: r.label, ...sums(r), start: r.start ? localTime(r.start) : '', end: r.end ? localTime(r.end) : '',
      status: r.status ?? '', projects: r.projects ?? '',
    });
    row.outlineLevel = r.level;
    if (r.level > 0) row.hidden = true; // bij het openen enkel de jaren
    // regel met een groep eronder: dichtgeklapt (+), zodat een + telkens maar één niveau openklapt.
    // ExcelJS kent dat enkel als afgeleide waarde, daarom per rij overschreven.
    if (rows[i + 1]?.level > r.level) Object.defineProperty(row, 'collapsed', { value: true, configurable: true });
    row.getCell('label').alignment = { indent: r.level * 2 };
    if (r.level <= 1) row.font = { bold: true };
  });
  styleHeader(ov1);
  ov1.autoFilter = undefined; // filteren gaat niet samen met open- en dichtklappen

  const sheet = (title, first, rows, extra = []) => {
    const ws = wb.addWorksheet(title);
    ws.columns = wide([...first, ...SUMS, ...extra]);
    for (const r of rows) ws.addRow(r);
    styleHeader(ws);
    return ws;
  };
  const jaren = sheet('Jaren', [{ header: 'Jaar', key: 'year', width: 8 }],
    [...ov.years].reverse().map((y) => ({ year: y.year, ...sums(y), open: y.open })), [{ header: 'Open dagen', key: 'open', width: 11 }]);
  const tot = jaren.addRow({ year: 'Totaal', ...sums(ov.total), open: ov.total.open });
  tot.font = { bold: true };
  sheet('Maanden', [{ header: 'Maand', key: 'month', width: 18 }],
    [...ov.months].reverse().map((m) => ({ month: MONTH_NL(m.month), ...sums(m), open: m.open })), [{ header: 'Open dagen', key: 'open', width: 11 }]);
  sheet('Weken', [{ header: 'Jaar', key: 'year', width: 8 }, { header: 'Week', key: 'week', width: 7 }, { header: 'Van', key: 'from', width: 11 }, { header: 'Tot', key: 'to', width: 11 }],
    [...ov.weeks].reverse().map((w) => ({ year: w.year, week: w.week, from: DATE_NL(w.from), to: DATE_NL(w.to), ...sums(w), open: w.open })), [{ header: 'Open dagen', key: 'open', width: 11 }]);
  sheet('Dagen', [
    { header: 'Datum', key: 'date', width: 11 }, { header: 'Dag', key: 'day', width: 6 }, { header: 'Status', key: 'status', width: 15 },
    { header: 'Begin', key: 'start', width: 7 }, { header: 'Einde', key: 'end', width: 7 },
  ], [...ov.days].reverse().map((d) => ({
    date: DATE_NL(d.date), day: fmtDate(d.date, { weekday: 'short' }), status: d.status || (d.holiday ? d.holiday : ''),
    start: d.start ? localTime(d.start) : '', end: d.end ? localTime(d.end) : '', ...sums(d), projects: d.projects,
  })), [{ header: 'Klant / project', key: 'projects', width: 40 }]);
  wb.creator = 'Enautec Uren';
  wb.title = name;
  return wb;
}

/** Bestand maken en downloaden */
export async function downloadHours(ov, name, fileName) {
  const ExcelJS = await loadExcelJS();
  const wb = fillWorkbook(new ExcelJS.Workbook(), ov, name);
  const buf = await wb.xlsx.writeBuffer();
  const blob = new Blob([buf], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = fileName;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 30000);
}


/** Alle uren van een werknemer (van de startdatum tot vandaag) ophalen en als Excel downloaden */
export async function exportHours(ctx, username) {
  const t = todayFn();
  const from = startDate(ctx, username);
  const months = [];
  for (let mo = from.slice(0, 7); mo <= t.slice(0, 7); mo = shiftMonth(mo, 1)) months.push(mo);
  await ensureMonths(ctx, username, months);
  const days = {};
  for (const mo of months) Object.assign(days, ctx.store.get(PATHS.reg(mo, username), emptyReg(username, mo)).days ?? {});
  const rules = rulesFrom(ctx.master());
  const ov = hoursOverview(days, { from, to: t, today: t, rules, dayGoal: rules.dayHours ? rules.dayHours * 60 : 480, label: (s) => labelOf(ctx, s) });
  const name = (ctx.master().employees ?? []).find((e) => e.username === username && !e.deleted)?.name ?? username;
  const safe = name.replace(/[^\p{L}\p{N}]+/gu, '_').replace(/^_|_$/g, '');
  await downloadHours(ov, `Uren ${name}`, `Uren_${safe}_${t}.xlsx`);
  return ov;
}
