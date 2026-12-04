/* ===== История сети: напряжение по фазам и работа генератора =====
   Данные — с сервера Datakom, тем же отчётом, что строит сайт Rainbow Scada (запрос dev_rapor), под входом приложения.
   Проверено 04.12.2026: сервер хранит точку примерно раз в 3 мин, не меньше месяца; на длинном периоде сам прореживает точки
   (3 дня — раз в 6 мин, 30 дней — раз в 44 мин).
   Положения контактора в истории нет, поэтому «сеть вне пределов» считаем по пределам, которые владелец задаёт здесь. */
const T_DEVR = 0x44455652;
// Только 4-байтовые значения: такой формат строки проверен (int16 в истории ещё не проверяли).
const HS_KEYS = ['mL1', 'mL2', 'mL3', 'mI1', 'mI2', 'mI3', 'gL1', 'gL2', 'gL3', 'gP'];
const HS_PER = {1: {h: 24, name: 'Сутки'}, 3: {h: 72, name: '3 дня'}, 7: {h: 168, name: 'Неделя'}, 30: {h: 720, name: 'Месяц'}};
const HS = {per: HS_PER[localStorage.getItem('hs_per')] ? localStorage.getItem('hs_per') : '1', cache: new Map(), wait: null, sig: '', view: null};
const HS_W = 360, HS_L = 34, HS_R = 6, HS_PT = 6, HS_PB = 146, HS_H = 196;

/* ---------- пределы сети (как в контроллере), свои для каждого генератора ---------- */
function hsLims(){ try { return JSON.parse(localStorage.getItem('hs_lim') || '{}') || {}; } catch { return {}; } }
function hsLim(did){ const x = hsLims()[did] || {}; return {lo: x.lo || 184, hi: x.hi || 264}; }
function hsSetLim(did, lo, hi){
  const all = hsLims(), cur = hsLim(did);
  lo = Number.isFinite(lo) && lo >= 100 && lo <= 240 ? Math.round(lo) : cur.lo;
  hi = Number.isFinite(hi) && hi >= 220 && hi <= 320 ? Math.round(hi) : cur.hi;
  if (hi <= lo) return false;
  all[did] = {lo, hi}; localStorage.setItem('hs_lim', JSON.stringify(all)); return true;
}

/* ---------- запрос и ответ ---------- */
function hsLoad(did, per){
  if (HS.wait || !S.logged || !S.ws) return;
  const now = Date.now(), from = now - HS_PER[per].h * 3600e3, key = did + ':' + per;
  HS.wait = {key, did, from, to: now, ws: S.ws};
  HS.wait.timer = setTimeout(() => hsDone(null, 'Сервер Datakom не прислал историю за 40 секунд.'), 40000);
  send({Request: 'dev_rapor', job: 1, did, slv: -1, opt: 0, max: 1000, frm: from, til: now, adr: HS_KEYS.map(k => R[k][0]), tag: 0});
}
function hsDone(data, err){
  const w = HS.wait; if (!w) return;
  clearTimeout(w.timer); HS.wait = null;
  const old = HS.cache.get(w.key);
  HS.cache.set(w.key, data ? data : {rows: old && old.rows, from: old && old.from, to: old && old.to, at: Date.now(), err});
  scheduleRender();
}
// Ошибка на запрос истории приходит текстом с Request:'dev_rapor'
function hsOnJson(m){ if (m.ErrCode && HS.wait) hsDone(null, 'Сервер не дал историю: ' + (m.UsrText || m.ErrText || 'код ' + m.ErrCode)); }
function hsOnRapor(buf){
  const w = HS.wait; if (!w || buf.byteLength < 4 + 128) return;
  const a = new DataView(buf, 4);
  if (a.getInt32(0, true) !== w.did) return;
  const rowSize = a.getInt32(20, true), n = a.getInt32(24, true), adr = [];
  for (let i = 0; i < 15; i++) { const x = a.getInt32(28 + i * 4, true); if (x >= 0) adr.push(x); }
  const keys = adr.map(x => HS_KEYS.find(k => R[k][0] === x));
  const wid = keys.map(k => k && (R[k][1] === 3 ? 4 : R[k][1] === 1 ? 2 : 1));
  if (keys.some(k => !k) || rowSize !== 4 + wid.reduce((s, x) => s + x, 0)) return hsDone(null, 'Сервер прислал историю в незнакомом виде.');
  const e = new DataView(buf, 4 + 128), rows = [];
  for (let i = 0; i < n && (i + 1) * rowSize <= e.byteLength; i++) {
    let p = i * rowSize; const r = {t: e.getInt32(p, true) * 10000}; p += 4;
    keys.forEach((k, j) => {
      const [, , m, s] = R[k], b = wid[j];
      const x = b === 4 ? (s ? e.getInt32(p, true) : e.getUint32(p, true)) : b === 2 ? (s ? e.getInt16(p, true) : e.getUint16(p, true)) : (s ? e.getInt8(p) : e.getUint8(p));
      r[k] = x === 2147483647 || x === 4294967295 || x === 32767 || x === 65535 || x === -1 ? NaN : x * MUL[m];
      p += b;
    });
    rows.push(r);
  }
  rows.sort((x, y) => x.t - y.t);
  hsDone({rows, from: w.from, to: w.to, at: Date.now()});
}

/* ---------- разбор точек ---------- */
const hsPh = r => [r.mL1, r.mL2, r.mL3];
function hsCat(r, lim){
  const ph = hsPh(r);
  if (!ph.some(v => v > 100)) return 'none';
  return ph.some(v => Number.isFinite(v) && (v < lim.lo || v > lim.hi)) ? 'bad' : 'ok';
}
const hsGen = r => Math.max(r.gL1 || 0, r.gL2 || 0, r.gL3 || 0) > 150;
// Каждая точка «отвечает» за время до следующей; разрыв больше трёх обычных шагов — контроллер не присылал данные.
function hsSpans(rows, to){
  const st = rows.slice(1).map((r, i) => r.t - rows[i].t).sort((a, b) => a - b);
  const step = st.length ? st[st.length >> 1] : 180e3, gap = step * 3;
  return {step, spans: rows.map((r, i) => {
    const next = i + 1 < rows.length ? rows[i + 1].t : to;
    return {r, t0: r.t, t1: next - r.t > gap ? r.t + step : next};
  })};
}
function hsStats(spans, lim, from, to){
  const s = {ok: 0, bad: 0, none: 0, gen: 0, nBad: 0, nNone: 0, nGen: 0, nodata: 0};
  let prev = null, prevGen = false, prevEnd = from;
  for (const x of spans) {
    const c = hsCat(x.r, lim), g = hsGen(x.r), dt = x.t1 - x.t0, cont = x.t0 - prevEnd < 1000;
    if (!cont) s.nodata += Math.max(0, x.t0 - prevEnd);
    s[c] += dt; if (g) s.gen += dt;
    if (c === 'bad' && !(cont && prev === 'bad')) s.nBad++;
    if (c === 'none' && !(cont && prev === 'none')) s.nNone++;
    if (g && !(cont && prevGen)) s.nGen++;
    prev = c; prevGen = g; prevEnd = x.t1;
  }
  s.nodata += Math.max(0, to - prevEnd);
  return s;
}

/* ---------- подписи ---------- */
const HS_WD = ['вс', 'пн', 'вт', 'ср', 'чт', 'пт', 'сб'], HS_MON = ['янв', 'фев', 'мар', 'апр', 'мая', 'июн', 'июл', 'авг', 'сен', 'окт', 'ноя', 'дек'];
const hs2 = n => String(n).padStart(2, '0');
const hsHM = t => { const d = new Date(t); return hs2(d.getHours()) + ':' + hs2(d.getMinutes()); };
const hsDay = t => { const d = new Date(t); return HS_WD[d.getDay()] + ' ' + d.getDate(); };
const hsWhen = t => { const d = new Date(t); return `${HS_WD[d.getDay()]} ${d.getDate()} ${HS_MON[d.getMonth()]}, ${hsHM(t)}`; };
function hsDur(ms){
  const m = Math.round(ms / 60e3);
  if (m < 1) return '—';
  if (m < 60) return m + ' мин';
  const h = Math.floor(m / 60), mm = m % 60;
  if (h < 24) return h + ' ч' + (mm ? ' ' + mm + ' мин' : '');
  return Math.floor(h / 24) + ' дн' + (h % 24 ? ' ' + h % 24 + ' ч' : '');
}
const hsTimes = n => n + ' ' + (n % 10 === 1 && n % 100 !== 11 ? 'раз' : [2, 3, 4].includes(n % 10) && ![12, 13, 14].includes(n % 100) ? 'раза' : 'раз');
const hsV = v => Number.isFinite(v) ? Math.round(v) : '—';
const hsVolts = r => `<span class="hs-c1">${hsV(r.mL1)}</span> / <span class="hs-c2">${hsV(r.mL2)}</span> / <span class="hs-c3">${hsV(r.mL3)}</span> В`;

/* ---------- график ---------- */
function hsChart(rows, spans, lim, from, to, step){
  const W = HS_W, L = HS_L, Rr = HS_R, T = HS_PT, B = HS_PB, H = HS_H;
  const X = t => L + (t - from) / (to - from) * (W - L - Rr);
  const vals = rows.flatMap(hsPh).filter(v => v > 100);
  const lo = Math.floor((Math.min(lim.lo, ...vals) - 8) / 20) * 20, hi = Math.ceil((Math.max(lim.hi, ...vals) + 8) / 20) * 20;
  const Y = v => T + (hi - Math.max(lo, Math.min(hi, v))) / (hi - lo) * (B - T);
  let s = '';
  // зоны за пределами, заданными в контроллере
  s += `<rect x="${L}" y="${T}" width="${W - L - Rr}" height="${(Y(lim.hi) - T).toFixed(1)}" class="hs-zone"/>`;
  s += `<rect x="${L}" y="${Y(lim.lo).toFixed(1)}" width="${W - L - Rr}" height="${(B - Y(lim.lo)).toFixed(1)}" class="hs-zone"/>`;
  // сетка по напряжению
  const vs = hi - lo > 160 ? 40 : 20;
  for (let v = lo; v <= hi; v += vs) {
    s += `<line x1="${L}" x2="${W - Rr}" y1="${Y(v).toFixed(1)}" y2="${Y(v).toFixed(1)}" class="ch-grid"/>`;
    s += `<text x="${L - 4}" y="${(Y(v) + 3.5).toFixed(1)}" class="ch-t" text-anchor="end">${v}</text>`;
  }
  // сетка по времени
  const span = to - from, day = 86400e3;
  const tick = span <= day + 1 ? 6 * 3600e3 : span <= 8 * day ? day : 7 * day;
  // месяц — по неделям, отсчитывая от сегодняшней полуночи; остальное — от полуночи первого дня
  const d0 = new Date(tick === 7 * day ? to : from); d0.setHours(0, 0, 0, 0);
  let t0 = d0.getTime(); while (t0 > from) t0 -= tick;
  for (let t = t0; t < to; t += tick) {
    if (t <= from) continue;
    const x = X(t).toFixed(1), hh = new Date(t).getHours();
    s += `<line x1="${x}" x2="${x}" y1="${T}" y2="${H - 16}" class="ch-grid"/>`;
    s += `<text x="${x}" y="${H - 4}" class="ch-t" text-anchor="middle">${tick < day && hh ? hs2(hh) + ':00' : hsDay(t)}</text>`;
  }
  // пределы
  for (const v of [lim.lo, lim.hi]) {
    s += `<line x1="${L}" x2="${W - Rr}" y1="${Y(v).toFixed(1)}" y2="${Y(v).toFixed(1)}" class="hs-lim"/>`;
    s += `<text x="${W - Rr - 2}" y="${(v === lim.hi ? Y(v) - 3 : Y(v) + 10).toFixed(1)}" class="ch-t hs-limt" text-anchor="end">${v} В</text>`;
  }
  // три фазы; линия рвётся там, где фазы нет или данных не было
  ['mL1', 'mL2', 'mL3'].forEach((k, j) => {
    let d = '', pen = false;
    spans.forEach((x, i) => {
      const v = x.r[k];
      if (!(v > 100)) { pen = false; return; }
      d += (pen ? 'L' : 'M') + X(x.t0).toFixed(1) + ' ' + Y(v).toFixed(1);
      pen = i + 1 < spans.length && spans[i + 1].t0 === x.t1;
    });
    s += `<path d="${d}" class="ch-line hs-l${j + 1}"/>`;
  });
  // полосы: сеть и генератор
  const lane = (y, cls) => {
    let out = '', run = null;
    const flush = () => { if (run) out += `<rect x="${X(run.t0).toFixed(1)}" y="${y}" width="${Math.max(1, X(run.t1) - X(run.t0)).toFixed(1)}" height="9" class="${run.c}"/>`; run = null; };
    for (const x of spans) {
      const c = cls(x.r); if (!c) { flush(); continue; }
      if (run && run.c === c && Math.abs(run.t1 - x.t0) < 1000) run.t1 = x.t1; else { flush(); run = {c, t0: x.t0, t1: x.t1}; }
    }
    flush(); return out;
  };
  const yN = B + 6, yG = B + 19;
  s += `<text x="${L - 4}" y="${yN + 8}" class="ch-t" text-anchor="end">сеть</text><text x="${L - 4}" y="${yG + 8}" class="ch-t" text-anchor="end">ген.</text>`;
  s += `<rect x="${L}" y="${yN}" width="${W - L - Rr}" height="9" class="hs-bg"/><rect x="${L}" y="${yG}" width="${W - L - Rr}" height="9" class="hs-bg"/>`;
  s += lane(yN, r => 'hs-' + hsCat(r, lim));
  s += lane(yG, r => hsGen(r) ? 'hs-gen' : '');
  s += `<line class="ch-cur" x1="0" x2="0" y1="${T}" y2="${yG + 9}" style="display:none"/>`;
  return `<svg viewBox="0 0 ${W} ${H}" class="ch" id="hs-svg">${s}</svg>`;
}

/* ---------- экран ---------- */
function hsRender(d){
  const pane = $('pane-hist'), per = HS.per, key = d.did + ':' + per, lim = hsLim(d.did);
  if (HS.wait && HS.wait.ws !== S.ws) { clearTimeout(HS.wait.timer); HS.wait = null; }
  const c = HS.cache.get(key);
  if (!(c && Date.now() - c.at < 5 * 60e3) && !HS.wait && S.logged) hsLoad(d.did, per);
  const loading = !!(HS.wait && HS.wait.key === key), rows = c && c.rows;
  const sig = [key, c ? c.at : 0, c && c.err, rows ? '' : loading, rows ? '' : S.logged, lim.lo, lim.hi].join('|');
  if (sig === HS.sig && pane.innerHTML) return;
  HS.sig = sig; HS.view = null;
  const pers = `<div class="t-opts hs-per">${Object.entries(HS_PER).map(([k, p]) => `<button data-per="${k}" class="${k === per ? 'on' : ''}">${p.name}</button>`).join('')}</div>`;
  const limBox = `<div class="box hs-limbox"><div class="box-h"><h3>Пределы сети</h3></div>
      <label class="cap-row lim-row">Ниже — сеть плохая <span><input id="hs-lo" type="number" inputmode="numeric" min="100" max="240" value="${lim.lo}"> В</span></label>
      <label class="cap-row lim-row">Выше — сеть плохая <span><input id="hs-hi" type="number" inputmode="numeric" min="220" max="320" value="${lim.hi}"> В</span></label>
      <div class="box-sub">Поставьте те же, что в контроллере (Mains Voltage Low Limit и High Limit). Сервер не хранит, отключал ли контроллер сеть, поэтому «вне пределов» здесь считается по этим числам. Хранятся только на этом телефоне.</div></div>`;
  let body;
  if (!rows || !rows.length) {
    body = c && c.err ? `<p class="hint">${esc(c.err)}</p><button class="tm-cancel" id="hs-retry">Попробовать ещё раз</button>`
      : loading ? `<div class="pending hs-wait"><span class="spinner"></span>Загружаю историю с сервера Datakom…</div>`
      : rows ? `<p class="hint">За этот период сервер ничего не прислал.</p>`
      : `<p class="hint">Нет связи с сервером Datakom. История загрузится, когда приложение подключится.</p>`;
  } else {
    const {step, spans} = hsSpans(rows, c.to), st = hsStats(spans, lim, c.from, c.to);
    HS.view = {spans, from: c.from, to: c.to, lim};
    const row = (cls, label, ms, n, none) => `<div class="hs-row"><i class="${cls}"></i><span>${label}</span><b>${ms >= 60e3 ? hsDur(ms) : none}${n > 0 && ms >= 60e3 ? `<small>${hsTimes(n)}</small>` : ''}</b></div>`;
    const coarse = step > 10 * 60e3;
    body = `<div class="box hs-sum">
        ${row('hs-ok', 'Сеть в норме', st.ok, 0, 'не было')}
        ${row('hs-bad', 'Сеть вне пределов', st.bad, st.nBad, 'не было')}
        ${row('hs-none', 'Сети не было', st.none, st.nNone, 'всё время была')}
        ${row('hs-gen', 'Генератор работал', st.gen, st.nGen, 'не работал')}
        ${st.nodata >= 30 * 60e3 ? row('hs-bg', 'Нет данных с генератора', st.nodata, 0, '') : ''}
      </div>
      <div class="chart"><div class="chart-h">Напряжение сети, В: <span class="hs-c1">L1</span> <span class="hs-c2">L2</span> <span class="hs-c3">L3</span></div>
        ${hsChart(rows, spans, lim, c.from, c.to, step)}</div>
      <div class="chart-read" id="hs-read">Проведите пальцем по графику, чтобы увидеть напряжение в нужный момент.</div>
      <p class="hint hs-note">Сервер хранит точку примерно раз в ${hsDur(step)}${coarse ? ', поэтому короткие отключения на этом периоде могут не попасть в график' : ''}.
        ${c.err ? ' Обновить не удалось: ' + esc(c.err) : ''}</p>`;
  }
  pane.innerHTML = pers + body + limBox;
}
function hsRead(e){
  const v = HS.view, svg = e.target.closest && e.target.closest('#hs-svg'); if (!v || !svg) return;
  const rc = svg.getBoundingClientRect(), vx = (e.clientX - rc.left) / rc.width * HS_W;
  const t = v.from + (vx - HS_L) / (HS_W - HS_L - HS_R) * (v.to - v.from);
  const x = v.spans.find(s => t >= s.t0 && t < s.t1) || v.spans.reduce((b, s) => Math.abs(s.t0 - t) < Math.abs(b.t0 - t) ? s : b);
  const r = x.r, c = hsCat(r, v.lim), px = HS_L + (r.t - v.from) / (v.to - v.from) * (HS_W - HS_L - HS_R);
  const cur = svg.querySelector('.ch-cur'); cur.setAttribute('x1', px); cur.setAttribute('x2', px); cur.style.display = '';
  const ph = hsPh(r), why = [];
  if (c === 'bad') {
    const up = ph.filter(q => q > v.lim.hi), dn = ph.filter(q => Number.isFinite(q) && q < v.lim.lo);
    if (up.length) why.push('выше ' + v.lim.hi + ' В'); if (dn.length) why.push(dn.some(q => q < 100) ? 'фаза пропала' : 'ниже ' + v.lim.lo + ' В');
  }
  const mI = Math.max(r.mI1 || 0, r.mI2 || 0, r.mI3 || 0);
  const mains = c === 'none' ? 'Сети не было.' : c === 'ok' ? 'Сеть в норме: ' + hsVolts(r) + '.' : 'Сеть вне пределов (' + why.join(', ') + '): ' + hsVolts(r) + '.';
  $('hs-read').innerHTML = `<b>${hsWhen(r.t)}</b><br>${mains}${mI > 0.5 && c !== 'none' ? ` Из сети шёл ток ${fmt(mI, 1)} А.` : ''} ` +
    (hsGen(r) ? `Генератор работал${r.gP > 0.2 ? ', ' + fmt(r.gP, 1) + ' кВт' : ''}.` : 'Генератор не работал.');
}
(function hsBind(){
  const pane = $('pane-hist');
  pane.addEventListener('click', e => {
    const b = e.target.closest('[data-per]');
    if (b) { HS.per = b.dataset.per; localStorage.setItem('hs_per', HS.per); HS.sig = ''; return render(); }
    if (e.target.closest('#hs-retry')) { HS.cache.delete(S.cur + ':' + HS.per); HS.sig = ''; return render(); }
  });
  pane.addEventListener('change', e => {
    if (e.target.id !== 'hs-lo' && e.target.id !== 'hs-hi') return;
    if (!hsSetLim(S.cur, parseFloat($('hs-lo').value), parseFloat($('hs-hi').value))) toast('Нижний предел должен быть меньше верхнего.');
    HS.sig = ''; render();
  });
  pane.addEventListener('pointerdown', hsRead);
  pane.addEventListener('pointermove', e => { if (e.buttons || e.pointerType !== 'mouse') hsRead(e); });
})();
