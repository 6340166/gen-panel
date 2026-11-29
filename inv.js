'use strict';
/* ===== Инвертор PowMr через облако SmartESS / DessMonitor (см. research/Протокол SmartESS.md) =====
   Подключается к главной странице: использует $, esc, fmt, show, toast, isOn, ICON оттуда. */

const ESS = {
  base: 'https://api.dessmonitor.com/public/',
  company: 'bnrl_frRFjEz8Mkn',
  R: 0.006,      // внутреннее сопротивление батареи, Ом: по скачкам напряжения при смене нагрузки 27–29.11.2026
  IDLE_W: 250,   // сколько инвертор берёт с батареи сверх нагрузки дома, Вт (подобрано по той же истории)
  CHG_EFF: 0.97, // доля тока зарядки, которая остаётся в батарее
  UTIL_A: [2, 10, 20, 30, 40, 50, 60, 70, 80], // допустимые значения «Max Utility Charge Current» (devcode 2341)
};
// Сколько А·ч уже забрано от полной батареи (49,3 В в покое) при данном напряжении в покое.
// Снято с разрядов 27–28.11.2026 током 60–90 А. Ниже 42,7 В разрядов не было — дальше прикидка до отсечки 40,8 В.
const SOC_TAB = [[49.3,0],[48.8,27],[48.3,55],[47.8,83],[47.4,111],[47.0,140],[46.6,170],[46.1,200],[45.5,233],
  [45.1,259],[44.6,285],[44.3,310],[44.0,340],[43.7,380],[43.4,430],[43.0,470],[42.7,490],[41.8,560],[40.8,610]];
const SOC_TAB_AH = 610;

const IV = {
  cfg: (() => { try { return JSON.parse(localStorage.getItem('ess') || 'null') || {}; } catch { return {}; } })(),
  last: null, lastAt: 0, hist: new Map(), histAt: 0, histDays: new Set(), err: '', loading: false,
  util: null,      // {a, at} — ток зарядки от сети, подтверждённый прямым чтением с инвертора
  pend: null,      // {a, at} — отправлена новая настройка, ждём подтверждения
  cursor: null,
};
const ivOn = () => !!(IV.cfg.usr && IV.cfg.pw && IV.cfg.dev);
const ivSave = () => localStorage.setItem('ess', JSON.stringify(IV.cfg));

/* ---------- запросы к облаку ---------- */
async function ivSha1(s){
  const b = await crypto.subtle.digest('SHA-1', new TextEncoder().encode(s));
  return [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, '0')).join('');
}
// как quote_plus в Python — сервер считает подпись по такой строке
const ivQ = v => encodeURIComponent(String(v)).replace(/[!'()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase()).replace(/%20/g, '+');

async function ivRaw(action, params, pwSha){
  let act = '&action=' + action;
  for (const [k, v] of Object.entries(params || {})) act += '&' + k + '=' + ivQ(v);
  const salt = String(Date.now()), c = IV.cfg;
  const sign = await ivSha1(salt + (pwSha ? pwSha : c.secret + c.token) + act);
  const url = ESS.base + '?sign=' + sign + '&salt=' + salt + (pwSha ? '' : '&token=' + c.token) + act;
  let r;
  try { r = await fetch(url, {cache: 'no-store'}); } catch { throw new Error('Нет связи с сервером SmartESS'); }
  if (!r.ok) throw new Error('Сервер SmartESS не отвечает (' + r.status + ')');
  return r.json();
}
function ivErrText(j){
  const d = String(j.desc || '');
  if (j.err === 261 || /USR|PWD|PASS/i.test(d)) return 'Неверный логин или пароль SmartESS';
  return 'Сервер SmartESS ответил ошибкой: ' + (d || j.err);
}
async function ivAuth(usr = IV.cfg.usr, pw = IV.cfg.pw){
  const j = await ivRaw('authSource', {usr, 'company-key': ESS.company, source: '1',
    _app_client_: 'web', _app_id_: 'gen-panel', _app_version_: '1.0'}, pw);
  if (j.err !== 0 || !j.dat || !j.dat.token) throw new Error(ivErrText(j));
  Object.assign(IV.cfg, {usr, pw, token: j.dat.token, secret: j.dat.secret, exp: Date.now() + j.dat.expire * 1000});
}
async function ivReq(action, params){
  if (!IV.cfg.token || !(IV.cfg.exp > Date.now() + 3600e3)) { await ivAuth(); ivSave(); }
  let j = await ivRaw(action, params);
  if (j.err === 10 || j.err === 4) { await ivAuth(); ivSave(); j = await ivRaw(action, params); } // ключ истёк
  if (j.err !== 0) throw new Error(ivErrText(j));
  return j.dat;
}
const ivDev = () => { const d = IV.cfg.dev; return {pn: d.pn, devcode: d.devcode, devaddr: d.devaddr, sn: d.sn}; };

async function ivFind(){
  const plants = (await ivReq('queryPlants', {pagesize: 50})).plant || [];
  for (const p of plants) {
    const cs = (await ivReq('webQueryCollectorsEs', {pid: p.pid, page: 0, pagesize: 50})).collector || [];
    for (const c of cs) {
      let devs = [];
      try { devs = (await ivReq('queryCollectorDevices', {pn: c.pn})).dev || []; } catch {}
      if (devs.length) { const d = devs[0];
        return {pn: c.pn, devcode: d.devcode, devaddr: d.devaddr, sn: d.sn, tz: Number.isFinite(c.timeZone) ? c.timeZone : null}; }
    }
  }
  throw new Error('В учётной записи SmartESS не найден инвертор');
}

/* ---------- разбор данных ---------- */
// Время в данных — местное время станции (сдвиг timeZone в секундах).
function ivTime(s){
  const m = /^(\d+)-(\d+)-(\d+) (\d+):(\d+):(\d+)/.exec(s || ''); if (!m) return NaN;
  const tz = IV.cfg.dev && IV.cfg.dev.tz;
  if (tz == null) return new Date(+m[1], m[2] - 1, +m[3], +m[4], +m[5], +m[6]).getTime();
  return Date.UTC(+m[1], m[2] - 1, +m[3], +m[4], +m[5], +m[6]) - tz * 1000;
}
const ivNum = v => { const x = parseFloat(v); return Number.isFinite(x) ? x : NaN; };
function ivRow(get){
  return {
    t: ivTime(get('Timestamp')), st: get('Working State') || '',
    vin: ivNum(get('AC Input Voltage')), fin: ivNum(get('AC Input Frequency')),
    vb: ivNum(get('Battery Voltage')), ic: ivNum(get('Battery Charging Current')) || 0, id: ivNum(get('Battery Discharge Current')) || 0,
    w: ivNum(get('Output Active Power')), load: ivNum(get('AC Output Load')), vout: ivNum(get('Output Voltage')),
    nomW: ivNum(get('Nonimal Output Active Power')), utilA: ivNum(get('Max Utility Charge Current')),
    cut: ivNum(get('Low Battery Cut-off Voltage')),
  };
}
async function ivLoadLast(){
  const arr = await ivReq('queryDeviceLastData', {...ivDev(), i18n: 'en'});
  const m = new Map(); for (const x of arr || []) if (!m.has(x.title)) m.set(x.title, x.val);
  const r = ivRow(k => m.get(k));
  if (Number.isFinite(r.t)) { IV.last = r; IV.hist.set(r.t, r); }
  IV.lastAt = Date.now();
}
function ivDayStr(ms){
  const tz = IV.cfg.dev && IV.cfg.dev.tz;
  if (tz == null) { const d = new Date(ms); return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); }
  return new Date(ms + tz * 1000).toISOString().slice(0, 10);
}
async function ivLoadDay(date, maxPages){
  for (let p = 0; p < maxPages; p++) {
    const dat = await ivReq('queryDeviceDataOneDayPaging', {i18n: 'en_US', source: '1', page: String(p), pagesize: '100', date, ...ivDev()});
    const idx = new Map(); (dat.title || []).forEach((x, i) => { if (!idx.has(x.title)) idx.set(x.title, i); });
    const rows = dat.row || [];
    for (const row of rows) { const f = row.field || []; const r = ivRow(k => f[idx.get(k)]); if (Number.isFinite(r.t)) IV.hist.set(r.t, r); }
    if (rows.length < 100) break;
  }
}
// История за сутки с лишним: при первом запуске целиком за сегодня и вчера, дальше — только свежая страница.
async function ivLoadHist(){
  const now = Date.now(), today = ivDayStr(now), yest = ivDayStr(now - 86400e3);
  if (!IV.histDays.has(today + yest)) {
    await ivLoadDay(today, 4); await ivLoadDay(yest, 4); IV.histDays = new Set([today + yest]);
  } else await ivLoadDay(today, 1);
  for (const t of IV.hist.keys()) if (t < now - 30 * 3600e3) IV.hist.delete(t);
  IV.histAt = Date.now();
}
const ivRows = () => [...IV.hist.values()].sort((a, b) => a.t - b.t);

/* ---------- состояние и оценки ---------- */
const ivFresh = r => r && Date.now() - r.t < 15 * 60e3;
const ivGrid = r => r.vin > 150;
const ivOnBat = r => /invert|battery/i.test(r.st) || (!ivGrid(r) && r.id > 0);

// Остаток батареи по напряжению в покое: напряжение поправлено на падение от тока (разряд занижает, зарядка завышает).
const ivRest = r => r.vb + ESS.R * (r.id - r.ic);
function ivUsed(v){
  const T = SOC_TAB;
  if (!(v < T[0][0])) return 0;
  if (v <= T[T.length - 1][0]) return SOC_TAB_AH;
  for (let i = 0; i < T.length - 1; i++) if (v >= T[i + 1][0]) {
    const [v0, a0] = T[i], [v1, a1] = T[i + 1];
    return a0 + (a1 - a0) * (v0 - v) / (v0 - v1);
  }
  return SOC_TAB_AH;
}
const ivFracV = r => 1 - ivUsed(ivRest(r)) / SOC_TAB_AH;
const ivCap = () => IV.cfg.cap > 0 ? IV.cfg.cap : SOC_TAB_AH;
function ivSoc(){
  const r = IV.last; if (!r || !Number.isFinite(r.vb)) return null;
  let f = ivFracV(r);
  // Во время зарядки напряжение к концу упирается в 49,4 В и заряд по нему завышается.
  // Поэтому дополнительно считаем, сколько ампер-часов вошло с начала зарядки, и берём меньшую из двух оценок.
  if (r.ic > 3) {
    const h = ivRows().filter(x => x.t <= r.t);
    let k = h.length - 1; while (k >= 0 && h[k].ic > 3) k--;
    if (k >= 0) {
      let ah = 0; for (let j = k + 1; j < h.length; j++) ah += h[j].ic * Math.min((h[j].t - h[j - 1].t) / 3600e3, 0.2) * ESS.CHG_EFF;
      f = Math.min(f, ivFracV(h[k]) + ah / ivCap());
    }
  }
  f = Math.max(0, Math.min(1, f));
  return {f, ah: f * ivCap()};
}
// Средняя нагрузка дома за последний час и ток, который батарея отдавала бы при ней.
function ivAvg(){
  const r = IV.last; if (!r) return null;
  let rows = ivRows().filter(x => x.t > r.t - 60 * 60e3 && x.t <= r.t);
  if (rows.length < 3) rows = [r];
  const w = rows.reduce((s, x) => s + (x.w || 0), 0) / rows.length;
  const bat = rows.filter(ivOnBat);
  const amps = bat.length >= 3 && ivOnBat(r) ? bat.reduce((s, x) => s + x.id, 0) / bat.length
    : (w + ESS.IDLE_W) / Math.max(42, Math.min(49, ivRest(r)));
  return {w, amps, mins: Math.round((rows[rows.length - 1].t - rows[0].t) / 60e3)};
}
function ivHours(){
  const s = ivSoc(), a = ivAvg(); if (!s || !a || !(a.amps > 0)) return null;
  return s.ah / a.amps;
}
function ivHoursText(h){
  if (h == null) return '';
  if (h > 24) return 'больше суток';
  if (h < 1) return '≈ ' + Math.max(5, Math.round(h * 12) * 5) + ' мин';
  return '≈ ' + fmt(Math.round(h * 2) / 2, h < 10 && Math.round(h * 2) % 2 ? 1 : 0) + ' ч';
}
const ivW = w => !Number.isFinite(w) ? '—' : w >= 1000 ? fmt(w / 1000, 1) + ' кВт' : fmt(w) + ' Вт';
const ivAge = t => { const m = Math.round((Date.now() - t) / 60e3); return m < 1 ? 'только что' : m < 60 ? m + ' мин назад' : Math.round(m / 60) + ' ч назад'; };
const ivHm = t => new Date(t).toLocaleTimeString('ru-RU', {hour: '2-digit', minute: '2-digit'});

function ivStatus(){
  const r = IV.last;
  if (!r) return {k: 'off', title: IV.err ? 'Нет связи' : 'Загружаю…', sub: IV.err || ''};
  if (!ivFresh(r)) return {k: 'off', title: 'Инвертор не на связи', sub: 'Последние данные ' + ivAge(r.t)};
  if (/fault/i.test(r.st)) return {k: 'alarm', title: 'Авария инвертора', sub: 'Посмотрите на экран инвертора'};
  const grid = ivGrid(r), bat = ivOnBat(r);
  if (bat) return {k: 'dark', title: grid ? 'Работает от батареи' : 'Нет света', sub: 'Дом питается от батареи'};
  if (grid) return {k: 'grid', title: 'Свет есть', sub: 'Дом питается от сети' + (r.ic > 1 ? ', батарея заряжается' : '')};
  return {k: 'alarm', title: 'Дом без питания', sub: 'Нет ни сети, ни питания от батареи'};
}

/* ---------- обновление ---------- */
async function ivRefresh(force){
  if (!ivOn() || IV.loading) return;
  if (!force && document.visibilityState !== 'visible') return;
  IV.loading = true;
  try {
    await ivLoadLast();
    if (force || Date.now() - IV.histAt > 5 * 60e3) await ivLoadHist();
    IV.err = '';
  } catch (e) { IV.err = e.message; }
  IV.loading = false;
  ivRender();
}

/* ---------- отрисовка ---------- */
const BAT_ICON = '<svg class="i" viewBox="0 0 24 24"><rect x="2.5" y="7" width="17" height="10" rx="2"/><path d="M21.5 10.5v3"/><path d="M6 10v4M9.5 10v4"/></svg>';
function ivRender(){
  ivRenderCard(); if (isOn('scr-inv')) ivRenderMain();
  // не перерисовываем, пока вводят ёмкость — иначе поле ввода пропадёт из-под пальцев
  if (isOn('scr-bat') && document.activeElement !== $('inv-cap')) ivRenderBat();
}

function ivRenderCard(){
  const slot = $('inv-slot'); if (!slot) return;
  if (!ivOn()) {
    slot.innerHTML = `<button class="card inv-add" data-inv="login"><span class="badge mb-off">${BAT_ICON}</span>
      <span class="card-b"><span class="card-name" style="display:block">Инвертор</span>
      <span class="card-title" style="display:block">Подключить</span>
      <span class="card-sub" style="display:block">Войти в SmartESS, чтобы видеть свет и батарею</span></span>
      <span class="chev">${ICON.use('i-chev')}</span></button>`;
    return;
  }
  const s = ivStatus(), r = IV.last, soc = ivSoc(), h = ivHours();
  let sub = s.sub;
  if (r && ivFresh(r) && s.k !== 'alarm') {
    sub = (soc ? 'Батарея ≈ ' + Math.round(soc.f * 100) + ' %' : '') +
      (ivOnBat(r) && h != null ? ', хватит ' + ivHoursText(h) : '') + '. Дом ' + ivW(r.w) + (ivOnBat(r) ? ' от батареи.' : ' от сети.');
  }
  const color = s.k === 'grid' ? 'mb-grid' : s.k === 'dark' ? 'mb-force' : s.k === 'alarm' ? 'mb-stop' : 'mb-off';
  slot.innerHTML = `<button class="card k-${s.k === 'grid' ? 'inv' : s.k}" data-inv="open"><span class="badge ${color}">${BAT_ICON}</span>
    <span class="card-b"><span class="card-name" style="display:block">Инвертор</span>
    <span class="card-title" style="display:block">${esc(s.title)}</span>
    <span class="card-sub" style="display:block">${esc(sub)}</span></span>
    <span class="chev">${ICON.use('i-chev')}</span></button>`;
}

function ivPath(r){
  const grid = ivGrid(r), bat = ivOnBat(r), chg = !bat && r.ic > 1, soc = ivSoc();
  return `<div class="path" aria-hidden="true">
    <div class="pn ${grid ? 'on-grid' : ''}"><span class="pn-c">${ICON.use('i-tower')}</span><span class="pn-l">Сеть</span>
      <span class="pn-v num">${grid ? fmt(r.vin) + ' В' : 'нет'}</span></div>
    <div class="pw ${grid && !bat ? 'feed grid' : ''}"></div>
    <div class="pn on-load"><span class="pn-c">${ICON.use('i-house')}</span><span class="pn-l">Дом</span>
      <span class="pn-v num">${ivW(r.w)}</span></div>
    <div class="pw ${bat ? 'feed bat' : chg ? 'feed chg' : ''}"></div>
    <div class="pn ${bat ? 'on-bat' : chg ? 'on-chg' : ''}"><span class="pn-c">${BAT_ICON}</span><span class="pn-l">Батарея</span>
      <span class="pn-v num">${soc ? '≈ ' + Math.round(soc.f * 100) + ' %' : '—'}</span></div>
  </div>`;
}
function ivBar(f){
  const c = f < 0.15 ? 'var(--red)' : f < 0.3 ? 'var(--amber-led)' : 'var(--green)';
  return `<div class="bar"><i style="width:${Math.round(f * 100)}%;background:${c}"></i></div>`;
}
function ivBatBlock(r, tappable){
  const soc = ivSoc(), h = ivHours(), a = ivAvg(), bat = ivOnBat(r);
  const hText = h == null ? '' : bat
    ? `Хватит ${ivHoursText(h)} при нагрузке ${ivW(a.w)} (в среднем за ${a.mins >= 50 ? 'час' : a.mins + ' мин'}).`
    : `Если пропадёт свет, хватит ${ivHoursText(h)} при нагрузке ${ivW(a.w)} (в среднем за ${a.mins >= 50 ? 'час' : a.mins + ' мин'}).`;
  const inner = `<div class="box-h"><div class="box-big num">${soc ? '≈ ' + Math.round(soc.f * 100) : '—'}<small>%</small></div>
      <div class="box-sub num">${soc ? '≈ ' + fmt(soc.ah) + ' из ' + fmt(ivCap()) + ' А·ч' : ''}</div></div>
    ${soc ? ivBar(soc.f) : ''}
    ${hText ? `<div class="bat-h">${hText}</div>` : ''}
    <div class="engine bat-cells">
      <div class="cell"><span>Напряжение</span><b class="num">${fmt(r.vb, 1)} В</b></div>
      <div class="cell ${r.ic > 0 ? 'c-chg' : ''}"><span>Зарядка</span><b class="num">${fmt(r.ic)} А</b></div>
      <div class="cell ${r.id > 0 ? 'c-dis' : ''}"><span>Разряд</span><b class="num">${fmt(r.id)} А</b></div>
    </div>`;
  return tappable
    ? `<button class="box bat-box" data-inv="bat">${inner}<span class="bat-more">Графики за сутки и настройка ${ICON.use('i-chev')}</span></button>`
    : `<div class="box">${inner}</div>`;
}

function ivRenderMain(){
  const p = $('pane-inv'), r = IV.last, s = ivStatus();
  if (!r) { p.innerHTML = `<p class="hint">${esc(IV.err || 'Загружаю данные инвертора…')}</p>`; return; }
  const fresh = ivFresh(r), bat = ivOnBat(r), grid = ivGrid(r);
  const chgW = r.ic * r.vb / 0.92;
  p.innerHTML = `
    <div class="hero k-${s.k}">
      <div class="hero-h"><span class="badge">${BAT_ICON}</span><div><div class="hero-title">${esc(s.title)}</div>
        <div class="hero-sub">${esc(s.sub)}</div></div></div>
      ${ivPath(r)}
      <div class="hero-age"><span class="${fresh ? '' : 'stale'}" id="inv-age">данные ${ivAge(r.t)}</span><span>обновляются раз в 5 мин</span></div>
      ${IV.err ? `<div class="hero-sub" style="margin-top:8px;color:var(--red)">${esc(IV.err)}</div>` : ''}
    </div>

    <h2 class="sect">Дом</h2>
    <div class="box"><div class="box-h"><div class="box-big num">${ivW(r.w).replace(/ (\S+)$/, '<small>$1</small>')}</div>
      <div class="box-sub">${bat ? 'от батареи' : grid ? 'от сети' : ''}</div></div>
      <div class="box-sub num">Загрузка инвертора ${fmt(r.load)} % из ${ivW(r.nomW)}</div>
      ${!bat && grid && r.ic > 1 ? `<div class="box-sub num">Всего из сети ≈ ${ivW(r.w + chgW)}: дом и зарядка батареи ≈ ${ivW(chgW)}</div>` : ''}
    </div>

    <h2 class="sect">Батарея</h2>
    ${ivBatBlock(r, true)}

    <h2 class="sect">Сеть</h2>
    <div class="box"><div class="box-h"><div class="box-big">${grid ? 'Свет есть' : 'Нет света'}</div>
      <div class="box-sub num">${grid ? fmt(r.vin) + ' В, ' + fmt(r.fin, 1) + ' Гц' : ''}</div></div></div>

    <button class="link inv-out" data-inv="logout">Отключить инвертор на этом телефоне</button>`;
}

/* ---------- экран батареи: оценка, графики за сутки, настройка ---------- */
function ivRenderBat(){
  const p = $('pane-bat'), r = IV.last;
  if (!r) { p.innerHTML = `<p class="hint">Загружаю…</p>`; return; }
  const utilNow = IV.util && IV.util.at > r.t ? IV.util.a : r.utilA;
  const keepOpen = $('inv-set') ? $('inv-set').open : false;
  p.innerHTML = `
    ${ivBatBlock(r, false)}
    <p class="hint">Оценка грубая: по напряжению с поправкой на ток, по таблице, снятой с ваших разрядов 27–28 ноября.
      Во время зарядки учитывается ещё и то, сколько вошло в батарею. Ниже 42,7 В разрядов не было — там оценка ещё грубее.</p>
    <label class="cap-row">Полезная ёмкость батареи <input id="inv-cap" type="number" inputmode="numeric" min="50" max="2000" value="${ivCap()}"> А·ч</label>

    <h2 class="sect">За последние сутки</h2>
    <div class="chart-read" id="chart-read">Проведите пальцем по графику, чтобы увидеть значения.</div>
    <div id="charts">${ivCharts()}</div>

    <details class="inv-set" id="inv-set" ${keepOpen ? 'open' : ''}>
      <summary>Настройки инвертора</summary>
      <div class="box">
        <div class="box-h"><h3>Ток зарядки от сети</h3><div class="box-big num">${fmt(utilNow)}<small>А</small></div></div>
        <div class="box-sub">Сколько ампер батарея может брать из сети. Меньше — сеть нагружается меньше, но батарея заряжается дольше.</div>
        ${IV.pend ? `<div class="pending"><span class="spinner"></span>Отправлено ${IV.pend.a} А. Ждём подтверждения инвертора…</div>` : ''}
        <div class="t-opts util-opts">${ESS.UTIL_A.map(a => `<button data-util="${a}" class="${a === utilNow ? 'on' : ''}" ${IV.pend ? 'disabled' : ''}>${a} А</button>`).join('')}</div>
      </div>
    </details>`;
  ivBindChart();
}

function ivCharts(){
  const now = Date.now(), from = now - 24 * 3600e3;
  const rows = ivRows().filter(x => x.t >= from);
  if (rows.length < 3) return `<p class="hint">${IV.histAt ? 'Нет данных за сутки.' : 'Загружаю историю…'}</p>`;
  IV.chartRows = rows; IV.chartFrom = from; IV.chartTo = now;
  const W = 360, L = 34, Rr = 6;
  const X = t => L + (t - from) / (now - from) * (W - L - Rr);
  // полосы «работали от батареи»
  const bands = H => { let s = '', st = null;
    rows.forEach((x, i) => { const b = ivOnBat(x);
      if (b && st == null) st = x.t;
      if ((!b || i === rows.length - 1) && st != null) { const e = b ? x.t : x.t; s += `<rect x="${X(st).toFixed(1)}" y="4" width="${Math.max(1, X(e) - X(st)).toFixed(1)}" height="${H - 22}" class="ch-band"/>`; st = null; } });
    return s; };
  const ticks = H => { let s = ''; const d = new Date(from); d.setMinutes(0, 0, 0);
    for (let t = d.getTime() + 3600e3; t < now; t += 3600e3) { const hh = new Date(t).getHours(); if (hh % 6) continue;
      s += `<line x1="${X(t).toFixed(1)}" x2="${X(t).toFixed(1)}" y1="4" y2="${H - 18}" class="ch-grid"/><text x="${X(t).toFixed(1)}" y="${H - 4}" class="ch-t" text-anchor="middle">${String(hh).padStart(2, '0')}:00</text>`; }
    return s; };
  const one = ({key, get, unit, H = 120, min, max, dec = 0, split}) => {
    const vals = rows.map(get).filter(Number.isFinite);
    let lo = Math.min(...vals), hi = Math.max(...vals);
    if (min != null) lo = Math.min(lo, min); if (max != null) hi = Math.max(hi, max);
    if (hi - lo < 1e-6) { hi += 1; lo -= 1; }
    const pad = (hi - lo) * 0.08; lo -= split ? pad : 0; hi += pad;
    const Y = v => 4 + (hi - v) / (hi - lo) * (H - 26);
    let line = '', seg = '', up = '', dn = '';
    rows.forEach((x, i) => { const v = get(x); if (!Number.isFinite(v)) return;
      const gap = i && x.t - rows[i - 1].t > 15 * 60e3;
      line += (seg === '' || gap ? 'M' : 'L') + X(x.t).toFixed(1) + ' ' + Y(v).toFixed(1); seg = 'x'; });
    if (split) { // зарядка вверх зелёным, разряд вниз оранжевым
      const area = f => { let d = '', open = false, lastX = 0;
        rows.forEach((x, i) => { const v = f(get(x)); const gap = i && x.t - rows[i - 1].t > 15 * 60e3;
          if (!Number.isFinite(v)) return;
          if (!open || gap) { if (open) d += `L${lastX} ${Y(0).toFixed(1)}Z`; d += `M${X(x.t).toFixed(1)} ${Y(0).toFixed(1)}`; open = true; }
          d += `L${X(x.t).toFixed(1)} ${Y(v).toFixed(1)}`; lastX = X(x.t).toFixed(1); });
        if (open) d += `L${lastX} ${Y(0).toFixed(1)}Z`; return d; };
      up = `<path d="${area(v => Math.max(0, v))}" class="ch-up"/>`; dn = `<path d="${area(v => Math.min(0, v))}" class="ch-dn"/>`;
    }
    const lab = v => `<text x="${L - 4}" y="${(Y(v) + 4).toFixed(1)}" class="ch-t" text-anchor="end">${fmt(v, dec)}</text>`;
    return `<div class="chart"><div class="chart-h">${key}</div>
      <svg viewBox="0 0 ${W} ${H}" data-h="${H}" class="ch" data-key="${key}">
      ${bands(H)}${ticks(H)}
      ${split ? `<line x1="${L}" x2="${W - Rr}" y1="${Y(0).toFixed(1)}" y2="${Y(0).toFixed(1)}" class="ch-zero"/>` : ''}
      ${lab(hi - pad)}${lab(split ? lo + pad : lo)}
      ${up}${dn}<path d="${line}" class="ch-line ${split ? 'thin' : ''}"/>
      <line class="ch-cur" x1="0" x2="0" y1="4" y2="${H - 18}" style="display:none"/></svg></div>`;
  };
  return `<p class="chart-legend"><i class="lg-band"></i>Полосой отмечено время, когда дом питался от батареи.</p>` +
    one({key: 'Нагрузка дома, Вт', get: x => x.w, min: 0}) +
    one({key: 'Ток батареи, А: вверх — зарядка, вниз — разряд', get: x => x.ic - x.id, split: true}) +
    one({key: 'Напряжение батареи, В', get: x => x.vb, dec: 1});
}
function ivBindChart(){
  const box = $('charts'); if (!box || !IV.chartRows) return;
  const pick = e => {
    const svg = e.target.closest('svg.ch'); if (!svg) return;
    const rc = svg.getBoundingClientRect(), W = 360, L = 34, Rr = 6;
    const vx = (e.clientX - rc.left) / rc.width * W;
    const t = IV.chartFrom + (vx - L) / (W - L - Rr) * (IV.chartTo - IV.chartFrom);
    let best = null; for (const x of IV.chartRows) if (!best || Math.abs(x.t - t) < Math.abs(best.t - t)) best = x;
    if (!best) return;
    const px = L + (best.t - IV.chartFrom) / (IV.chartTo - IV.chartFrom) * (W - L - Rr);
    for (const l of box.querySelectorAll('.ch-cur')) { l.setAttribute('x1', px); l.setAttribute('x2', px); l.style.display = ''; }
    $('chart-read').innerHTML = `<b>${ivHm(best.t)}</b> ${ivOnBat(best) ? 'от батареи' : 'от сети'}. Дом ${ivW(best.w)}, ` +
      (best.ic > 0 ? `зарядка ${fmt(best.ic)} А` : best.id > 0 ? `разряд ${fmt(best.id)} А` : 'ток 0 А') + `, ${fmt(best.vb, 1)} В`;
  };
  box.addEventListener('pointerdown', pick); box.addEventListener('pointermove', e => { if (e.buttons || e.pointerType !== 'mouse') pick(e); });
}

/* ---------- настройка тока зарядки от сети ---------- */
let ivAsk = null;
function ivAskUtil(a){
  const r = IV.last; const cur = IV.util && r && IV.util.at > r.t ? IV.util.a : r && r.utilA;
  if (a === cur) return;
  ivAsk = {kind: 'util', a};
  $('ish-title').textContent = 'Ток зарядки от сети: ' + a + ' А';
  $('ish-text').textContent = `Сейчас ${fmt(cur)} А. ` + (a < cur ? 'Батарея будет заряжаться медленнее, зато сеть нагружается меньше.' : 'Батарея будет заряжаться быстрее, но сильнее нагружает сеть.');
  $('ish-ok').textContent = 'Изменить на ' + a + ' А'; $('ish-ok').className = 'primary';
  $('isheet').showModal();
}
async function ivSetUtil(a){
  IV.pend = {a, at: Date.now()}; ivRender();
  try {
    await ivReq('ctrlDevice', {...ivDev(), id: 'bat_max_utility_charge_current', val: String(a), i18n: 'en_US', source: '1'});
  } catch (e) { IV.pend = null; ivRender(); return toast('Не отправлено: ' + e.message); }
  // Сервер принимает команду, но не говорит, применил ли её инвертор, — читаем значение с инвертора напрямую.
  let got = NaN;
  for (let i = 0; i < 4; i++) {
    await new Promise(res => setTimeout(res, 8000));
    try { got = parseFloat((await ivReq('queryDeviceCtrlValue', {...ivDev(), id: 'bat_max_utility_charge_current', i18n: 'en_US'})).val); } catch {}
    if (got === a) break;
  }
  IV.pend = null;
  if (Number.isFinite(got)) IV.util = {a: got, at: Date.now()};
  ivRender();
  toast(got === a ? `Готово: инвертор подтвердил ${a} А` : `Инвертор не подтвердил. Сейчас там ${Number.isFinite(got) ? got + ' А' : 'неизвестно'}`);
}

/* ---------- вход в SmartESS ---------- */
async function ivLogin(e){
  e.preventDefault();
  const usr = $('iv-user').value.trim(), pwd = $('iv-pass').value;
  if (!usr || !pwd) return;
  $('iv-go').disabled = true; $('iv-err').textContent = '';
  try {
    const pw = await ivSha1(pwd);
    IV.cfg = {cap: IV.cfg.cap};
    await ivAuth(usr, pw);
    IV.cfg.dev = await ivFind();
    ivSave(); $('iv-pass').value = ''; $('inv-login').close();
    IV.last = null; IV.hist.clear(); IV.histDays.clear(); IV.histAt = 0;
    ivOpen(); ivRefresh(true);
  } catch (err) { IV.cfg = {cap: IV.cfg.cap}; $('iv-err').textContent = err.message; }
  $('iv-go').disabled = false;
}
function ivOpen(){ show('inv'); ivRenderMain(); }

/* ---------- события ---------- */
document.addEventListener('click', e => {
  const b = e.target.closest('[data-inv]');
  if (b) {
    const k = b.dataset.inv;
    if (k === 'login') { $('iv-err').textContent = ''; if (IV.cfg.usr) $('iv-user').value = IV.cfg.usr; $('inv-login').showModal(); }
    else if (k === 'open') { ivOpen(); if (Date.now() - IV.lastAt > 60e3) ivRefresh(); }
    else if (k === 'bat') { show('bat'); ivRenderBat(); }
    else if (k === 'logout') {
      ivAsk = {kind: 'logout'};
      $('ish-title').textContent = 'Отключить инвертор?';
      $('ish-text').textContent = 'На этом телефоне забудется вход в SmartESS. На других телефонах и в самом SmartESS ничего не изменится.';
      $('ish-ok').textContent = 'Отключить'; $('ish-ok').className = 'primary danger'; $('isheet').showModal();
    }
    return;
  }
  const u = e.target.closest('[data-util]'); if (u && !u.disabled) return ivAskUtil(+u.dataset.util);
});
$('ish-ok').addEventListener('click', () => {
  const a = ivAsk; ivAsk = null; $('isheet').close(); if (!a) return;
  if (a.kind === 'util') ivSetUtil(a.a);
  if (a.kind === 'logout') { const cap = IV.cfg.cap; IV.cfg = cap ? {cap} : {}; ivSave(); IV.last = null; IV.hist.clear(); IV.histDays.clear(); show('list'); render(); ivRender(); }
});
$('ish-cancel').addEventListener('click', () => { ivAsk = null; $('isheet').close(); });
$('isheet').addEventListener('click', e => { if (e.target === $('isheet')) { ivAsk = null; $('isheet').close(); } });
$('iv-form').addEventListener('submit', ivLogin);
$('iv-cancel').addEventListener('click', () => $('inv-login').close());
$('inv-back').addEventListener('click', () => { show('list'); render(); ivRender(); });
$('bat-back').addEventListener('click', ivOpen);
document.addEventListener('change', e => {
  if (e.target.id !== 'inv-cap') return;
  const v = Math.round(+e.target.value);
  if (v >= 50 && v <= 2000) { IV.cfg.cap = v; ivSave(); ivRender(); toast('Ёмкость ' + v + ' А·ч сохранена'); }
});
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && Date.now() - IV.lastAt > 60e3) ivRefresh(); });
setInterval(() => ivRefresh(), 60e3);
setInterval(() => { const a = $('inv-age'); if (a && IV.last) a.textContent = 'данные ' + ivAge(IV.last.t); }, 30e3);

ivRender();
if (ivOn()) ivRefresh(true);
