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
  last: null, lastAt: 0, hist: new Map(), histAt: 0, histTo: 0, err: '', loading: false,
  errWhy: '', histWhy: '', // короткая причина: код сервера (ERR_SYSTEM_EXCEPTION) или «нет связи»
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
  try { r = await fetch(url, {cache: 'no-store'}); } catch { throw Object.assign(new Error('Нет связи с сервером SmartESS'), {why: 'нет связи'}); }
  if (!r.ok) throw Object.assign(new Error('Сервер SmartESS не отвечает (' + r.status + ')'), {why: 'код ' + r.status});
  return r.json();
}
function ivErrText(j){
  const d = String(j.desc || '');
  if (j.err === 261 || /USR|PWD|PASS/i.test(d)) return 'Неверный логин или пароль SmartESS';
  return 'Сервер SmartESS ответил ошибкой: ' + (d || j.err);
}
const ivFail = j => Object.assign(new Error(ivErrText(j)), {why: String(j.desc || j.err)});
async function ivAuth(usr = IV.cfg.usr, pw = IV.cfg.pw){
  const j = await ivRaw('authSource', {usr, 'company-key': ESS.company, source: '1',
    _app_client_: 'web', _app_id_: 'gen-panel', _app_version_: '1.0'}, pw);
  if (j.err !== 0 || !j.dat || !j.dat.token) throw ivFail(j);
  Object.assign(IV.cfg, {usr, pw, token: j.dat.token, secret: j.dat.secret, exp: Date.now() + j.dat.expire * 1000});
}
async function ivReq(action, params){
  if (!IV.cfg.token || !(IV.cfg.exp > Date.now() + 3600e3)) { await ivAuth(); ivSave(); }
  let j = await ivRaw(action, params);
  if (j.err === 10 || j.err === 4) { await ivAuth(); ivSave(); j = await ivRaw(action, params); } // ключ истёк
  // Общий сбой на стороне сервера (ERR_SYSTEM_EXCEPTION) пробуем ещё раз через 3 с. Команды инвертору не повторяем.
  if (j.err !== 0 && /SYSTEM_EXCEPTION/i.test(j.desc || '') && action !== 'ctrlDevice') {
    await new Promise(res => setTimeout(res, 3000)); j = await ivRaw(action, params);
  }
  if (j.err !== 0) throw ivFail(j);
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
    w: ivNum(get('Output Active Power')), va: ivNum(get('Output Apparent Power')), load: ivNum(get('AC Output Load')), vout: ivNum(get('Output Voltage')),
    nomW: ivNum(get('Nonimal Output Active Power')), utilA: ivNum(get('Max Utility Charge Current')),
    cut: ivNum(get('Low Battery Cut-off Voltage')),
  };
}
/* С 04.12.2026 старые queryDeviceLastData и queryDeviceDataOneDayPaging на любой день отвечают ERR_SYSTEM_EXCEPTION.
   Сайт DessMonitor берёт записи инвертора новым запросом deviceDats (web.dessmonitor.com): GET, подпись —
   HMAC-SHA256(путь, secret), как у быстрого канала. Записи идут от новых к старым, примерно раз в 50 с (~1700 за сутки). */
async function ivHmac(path){
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(IV.cfg.secret), {name: 'HMAC', hash: 'SHA-256'}, false, ['sign']);
  return [...new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(path)))].map(x => x.toString(16).padStart(2, '0')).join('');
}
async function ivWeb(path, params){
  if (!IV.cfg.token || !(IV.cfg.exp > Date.now() + 3600e3)) { await ivAuth(); ivSave(); }
  const host = path.startsWith('/drt/') ? 'https://web.dessmonitor.com' : 'https://api.valueclouds.com';
  const go = async () => {
    let r;
    try { r = await fetch(host + path + '?' + new URLSearchParams(params), {cache: 'no-store',
      headers: {token: IV.cfg.token, sign: await ivHmac(path), project: 'DESS', i18n: 'en_US'}}); }
    catch { throw Object.assign(new Error('Нет связи с сервером SmartESS'), {why: 'нет связи'}); }
    if (!r.ok) throw Object.assign(new Error('Сервер SmartESS не отвечает (' + r.status + ')'), {why: 'код ' + r.status});
    return r.json();
  };
  let j = await go();
  // Чем этот сервер отвечает на устаревший ключ, не знаем: при отказе входим заново, но не чаще раза в 10 минут.
  if (j.code !== 0 && !(Date.now() - (IV.reauthAt || 0) < 10 * 60e3)) { IV.reauthAt = Date.now(); await ivAuth(); ivSave(); j = await go(); }
  if (j.code !== 0) { const m = String(j.message || j.errorMessage || j.code);
    throw Object.assign(new Error('Сервер SmartESS ответил ошибкой: ' + m), {why: m}); }
  return j.data || {};
}
function ivDayStr(ms){
  const tz = IV.cfg.dev && IV.cfg.dev.tz;
  if (tz == null) { const d = new Date(ms); return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); }
  return new Date(ms + tz * 1000).toISOString().slice(0, 10);
}
// Одна страница записей за день (страницы с 1). Названия столбцов те же, что раньше, только «timestamp» строчными.
async function ivDay(date, page, size){
  const d = await ivWeb('/drt/api/auth/web/deviceDats', {page: String(page), pageSize: String(size), ...ivDev(), date, i18n: 'en_US'});
  const idx = new Map();
  (d.title || []).forEach((x, i) => { const k = String(x && typeof x === 'object' ? x.title : x).toLowerCase(); if (!idx.has(k)) idx.set(k, i); });
  const raw = d.row || [];
  const rows = raw.map(row => { const f = row.field || []; return ivRow(k => f[idx.get(k.toLowerCase())]); }).filter(r => Number.isFinite(r.t));
  return {rows, n: raw.length};
}
// Основной способ — deviceDats. Старые запросы держим про запас (просьба владельца 05.12.2026):
// если новый не отвечает полчаса, а для среза ещё и быстрый канал молчит, пробуем старый.
const IV_OLD_AFTER = 30 * 60e3;
async function ivViaNew(fnNew, fnOld, needLiveDown){
  try { const r = await fnNew(); IV.newFailAt = 0; return r; }
  catch (e) {
    if (!IV.newFailAt) IV.newFailAt = Date.now();
    if (Date.now() - IV.newFailAt < IV_OLD_AFTER || (needLiveDown && ivLiveOk())) throw e;
    try { return await fnOld(); } catch { throw e; } // старый тоже не ответил — показываем ошибку основного
  }
}
async function ivLastNew(){
  const now = Date.now();
  let {rows} = await ivDay(ivDayStr(now), 1, 1);
  if (!rows.length) rows = (await ivDay(ivDayStr(now - 86400e3), 1, 1)).rows; // сразу после полуночи сегодняшних записей ещё нет
  IV.lastVia = 'new';
  return rows[0] || null;
}
async function ivLastOld(){
  const arr = await ivReq('queryDeviceLastData', {...ivDev(), i18n: 'en'});
  const m = new Map(); for (const x of arr || []) if (!m.has(x.title)) m.set(x.title, x.val);
  const r = ivRow(k => m.get(k));
  IV.lastVia = 'old';
  return Number.isFinite(r.t) ? r : null;
}
async function ivLoadLast(){
  const r = await ivViaNew(ivLastNew, ivLastOld, true);
  if (r) { IV.last = r; IV.hist.set(r.t, r); try { localStorage.setItem('ess_last', JSON.stringify(r)); } catch {} }
  IV.lastAt = Date.now();
}
async function ivLoadHist(){
  await ivViaNew(ivHistNew, ivHistOld, false);
  const now = Date.now();
  for (const t of IV.hist.keys()) if (t < now - 30 * 3600e3) IV.hist.delete(t);
  IV.histAt = now;
}
// Старый способ: страницы с 0 по 100 записей, свежая — нулевая; до 4 страниц за сегодня и вчера.
async function ivHistOld(){
  const now = Date.now();
  for (const date of [ivDayStr(now), ivDayStr(now - 86400e3)]) {
    for (let p = 0; p < 4; p++) {
      let dat;
      try { dat = await ivReq('queryDeviceDataOneDayPaging', {i18n: 'en_US', source: '1', page: String(p), pagesize: '100', date, ...ivDev()}); }
      catch (e) { if (p) break; throw e; }
      const idx = new Map(); (dat.title || []).forEach((x, i) => { if (!idx.has(x.title)) idx.set(x.title, i); });
      const rows = dat.row || [];
      for (const row of rows) { const f = row.field || []; const r = ivRow(k => f[idx.get(k)]); if (Number.isFinite(r.t)) IV.hist.set(r.t, r); }
      if (rows.length < 100) break;
    }
  }
}
// История за сутки: листаем от новых записей к старым, пока не дойдём до уже загруженного
// (при первом запуске — до «сейчас минус сутки»). Обычно это одна короткая страница.
async function ivHistNew(){
  const now = Date.now(), from = Math.max(IV.histTo || 0, now - 24 * 3600e3 - 10 * 60e3);
  const size = now - from > 30 * 60e3 ? 100 : 20;
  let newest = 0;
  for (const day of [ivDayStr(now), ivDayStr(now - 86400e3)]) {
    let reached = false;
    for (let p = 1; p <= 30; p++) {
      const {rows, n} = await ivDay(day, p, size);
      for (const r of rows) { IV.hist.set(r.t, r); if (r.t > newest) newest = r.t; }
      if (rows.length && rows[rows.length - 1].t <= from) { reached = true; break; }
      if (n < size || !rows.length) break; // день кончился
    }
    if (reached) break;
  }
  if (newest) IV.histTo = newest;
}
const ivRows = () => [...IV.hist.values()].sort((a, b) => a.t - b.t);

/* ---------- состояние и оценки ---------- */
// Сохранённый с прошлого раза срез в первые секунды после запуска считаем свежим, чтобы карточка не мигала.
const ivFresh = r => r && (Date.now() - r.t < 15 * 60e3 || (r.cached && inGrace()) || ivRefreshing());
// Как у плиток генераторов: после запуска или возврата в приложение до 30 с показываем старые данные
// в обычной разметке, приглушённо и с бликом, пока не придёт свежий срез (быстрый или обычный).
IV.refreshFrom = BOOT_AT;
const ivRefreshing = () => ivOn() && Date.now() - IV.refreshFrom < REFRESH_MS && !(IV.lastAt >= IV.refreshFrom) && !(LIVE.at >= IV.refreshFrom);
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
  const r = ivCur(); if (!r || !Number.isFinite(r.vb)) return null;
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
  const r = ivCur(); if (!r) return null;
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
const ivAgeText = r => { if (!r.live) return 'данные ' + ivAge(r.t); const s = Math.max(0, Math.round((Date.now() - r.t) / 1000)); return s < 60 ? 'обновлено ' + s + ' с назад' : 'данные ' + ivAge(r.t); };
const ivHm = t => new Date(t).toLocaleTimeString('ru-RU', {hour: '2-digit', minute: '2-digit'});

function ivStatus(){
  const r = ivCur();
  if (!r) return {k: 'off', title: IV.err ? 'Нет связи' : 'Загружаю…', sub: IV.err || ''};
  if (!ivFresh(r)) return {k: 'off', title: 'Инвертор не на связи', sub: 'Последние данные ' + ivAge(r.t)};
  if (/fault/i.test(r.st)) return {k: 'alarm', title: 'Авария инвертора', sub: 'Посмотрите на экран инвертора'};
  const grid = ivGrid(r), bat = ivOnBat(r);
  if (bat) return {k: 'dark', title: grid ? 'Работает от батареи' : 'Нет света', sub: 'Дом питается от батареи'};
  if (grid) return {k: 'grid', title: 'Свет есть', sub: 'Дом питается от сети' + (r.ic > 1 ? ', батарея заряжается' : '')};
  return {k: 'alarm', title: 'Дом без питания', sub: 'Нет ни сети, ни питания от батареи'};
}

/* ---------- автоматы на входе и выходе инвертора ----------
   Автомат срабатывает по току. Ток выхода = полная мощность нагрузки / напряжение выхода.
   Ток входа (когда дом на сети) = нагрузка дома транзитом + зарядка батареи от сети (мощность зарядки / КПД ≈ 0,92). */
const ivLim = () => ({inA: IV.cfg.limIn > 0 ? IV.cfg.limIn : 32, outA: IV.cfg.limOut > 0 ? IV.cfg.limOut : 25});
function ivAmps(r, chgA){
  const s = Number.isFinite(r.va) && r.va > 0 ? r.va : (r.w || 0);
  const vo = r.vout > 150 ? r.vout : 230, vi = r.vin > 150 ? r.vin : 230;
  const onGrid = ivGrid(r) && !ivOnBat(r);
  const chgW = onGrid ? (chgA == null ? r.ic : chgA) * r.vb / 0.92 : 0;
  return {s, chgW, out: s / vo, in: onGrid ? (s + chgW) / vi : 0, vi, onGrid};
}
const ivLv = x => x >= 0.95 ? 2 : x >= 0.8 ? 1 : 0;
function ivWarn(r){
  if (!r || !ivFresh(r)) return null;
  const a = ivAmps(r), L = ivLim();
  const util = IV.util && IV.util.at > r.t ? IV.util.a : r.utilA;
  const full = Number.isFinite(util) && a.onGrid && r.ic < util - 5 ? ivAmps(r, util) : null; // если зарядка пойдёт на полный ток
  // Какой ток зарядки от сети уложит вход в 80 % автомата при нынешней нагрузке дома.
  let rec = null;
  if (a.onGrid) {
    const maxA = (0.8 * L.inA * a.vi - a.s) * 0.92 / r.vb;
    rec = ESS.UTIL_A.filter(x => x <= maxA).pop() ?? null;
    if (rec != null && Number.isFinite(util) && rec >= util) rec = null;
  }
  return {a, L, util, full, rec, inLv: ivLv(a.in / L.inA), outLv: ivLv(a.out / L.outA), fullLv: full ? ivLv(full.in / L.inA) : 0};
}
function ivWarnHtml(r){
  const w = ivWarn(r); if (!w || (!w.inLv && !w.outLv)) return '';
  const near = lv => lv === 2 ? 'на пределе' : 'близко к пределу';
  const chg = w.a.chgW > 50;
  let s = '';
  if (w.inLv) s += `<div class="limit-warn lv${w.inLv}"><b>Из сети ≈ ${fmt(w.a.in)} А — ${near(w.inLv)} автомата ${w.L.inA} А на входе.</b>
    Дом ≈ ${fmt(w.a.s / w.a.vi)} А${chg ? ', зарядка батареи ≈ ' + fmt(w.a.chgW / w.a.vi) + ' А' : ''}. Снизьте нагрузку${chg ? ' или ток зарядки от сети' + (w.rec != null ? ' (до ' + w.rec + ' А)' : '') : ''}.
    ${chg ? '<button class="tm-cancel" data-inv="util">Изменить ток зарядки</button>' : ''}</div>`;
  if (w.outLv) s += `<div class="limit-warn lv${w.outLv}"><b>Дом берёт ≈ ${fmt(w.a.out)} А — ${near(w.outLv)} автомата ${w.L.outA} А на выходе инвертора.</b> Снизьте нагрузку.</div>`;
  return s;
}
function ivBreakers(r){
  const w = ivWarn(r); if (!w) return '';
  const row = (name, v, lim, lv, note) => `<div class="brk"><div class="brk-h"><span>${name}</span><b class="num">≈ ${fmt(v)} <small>из ${lim} А</small></b></div>
    <div class="bar"><i style="width:${Math.min(100, Math.round(v / lim * 100))}%;background:${lv === 2 ? 'var(--red)' : lv ? 'var(--amber-led)' : 'var(--blue)'}"></i></div>${note || ''}</div>`;
  const chg = w.a.chgW > 50;
  const inNote = w.a.onGrid ? `<div class="box-sub num">Дом ≈ ${fmt(w.a.s / w.a.vi)} А${chg ? ', зарядка батареи ≈ ' + fmt(w.a.chgW / w.a.vi) + ' А' : ''}</div>` : '<div class="box-sub">Сеть сейчас не используется</div>';
  const fullNote = w.full && w.fullLv ? `<div class="box-sub brk-note">Если зарядка пойдёт на полный ток ${w.util} А (например, после отключения света), из сети будет ≈ ${fmt(w.full.in)} А — ${w.fullLv === 2 ? 'может выбить автомат' : 'близко к пределу'}.${w.rec != null ? ' Безопаснее поставить ' + w.rec + ' А.' : ''}</div>` : '';
  return `<h2 class="sect">Автоматы</h2><div class="box">
    ${row('На входе, из сети', w.a.in, w.L.inA, w.inLv, inNote)}${fullNote}
    ${row('На выходе, дом', w.a.out, w.L.outA, w.outLv)}
    <div class="box-sub brk-note">${r.live ? 'Данные обновляются каждые ~5 секунд, но короткий бросок при пуске мотора может проскочить между ними.' : 'Данные приходят раз в 5 минут — короткие всплески между ними не видны.'}</div></div>`;
}

/* ---------- обновление ---------- */
async function ivRefresh(force){
  if (!ivOn() || IV.loading) return;
  if (!force && document.visibilityState !== 'visible') return;
  IV.loading = true;
  try { await ivLoadLast(); IV.err = ''; IV.errWhy = ''; }
  catch (e) { IV.err = e.message; IV.errWhy = e.why || e.message; }
  ivRender(); // карточку обновляем сразу, история догрузится следом
  // История — отдельно: её сбой не прячет свежий срез, и наоборот. Не пришла — повторим через минуту.
  if (force || Date.now() - IV.histAt > 5 * 60e3) {
    try { await ivLoadHist(); IV.histWhy = ''; }
    catch (e) { IV.histWhy = e.why || e.message; }
  }
  IV.loading = false;
  ivRender();
}
// Что не пришло с сервера. Пока работает быстрый канал, цифры на экране верные — пишем спокойно, без красного.
function ivErrNote(){
  const live = ivLiveOk(), s = [];
  if (IV.err && !live) s.push(`<div class="hero-sub hero-err">${esc(IV.err)}</div>`);
  if (!IV.err && IV.lastVia === 'old' && !live) s.push('<div class="hero-note">Основной запрос SmartESS не отвечает больше получаса, данные взяты старым способом.</div>');
  const what = [IV.err && live ? 'пятиминутный срез' : '', IV.histWhy ? 'историю за сутки' : ''].filter(Boolean);
  if (what.length) {
    const why = [...new Set([IV.err && live ? IV.errWhy : '', IV.histWhy].filter(Boolean))].join(', ');
    s.push(`<div class="hero-note">Сервер SmartESS не отдал ${what.join(' и ')} (${esc(why)}).` +
      `${live ? ' Цифры выше идут по быстрому каналу, им можно верить.' : ''} Приложение повторит запрос через минуту.</div>`);
  }
  return s.join('');
}

/* ---------- отрисовка ---------- */
const BAT_ICON = '<svg class="i" viewBox="0 0 24 24"><rect x="2.5" y="7" width="17" height="10" rx="2"/><path d="M21.5 10.5v3"/><path d="M6 10v4M9.5 10v4"/></svg>';
function ivRender(){
  ivRenderCard(); if (isOn('scr-inv')) ivRenderMain();
  // не перерисовываем, пока вводят ёмкость — иначе поле ввода пропадёт из-под пальцев
  if (isOn('scr-bat') && !['inv-cap', 'inv-lim-in', 'inv-lim-out'].includes(document.activeElement && document.activeElement.id)) ivRenderBat();
}

function ivRenderCard(){
  const slot = $('inv-slot'); if (!slot) return;
  const head = '<h2 class="grp">Инвертор и батарея</h2>';
  if (!ivOn()) {
    slot.innerHTML = head + `<div class="cards"><button class="card inv-add" data-inv="login"><span class="badge mb-off">${BAT_ICON}</span>
      <span class="card-b"><span class="card-name" style="display:block">Инвертор</span>
      <span class="card-title" style="display:block">Подключить</span>
      <span class="card-sub" style="display:block">Войти в SmartESS, чтобы видеть свет и батарею</span></span>
      <span class="chev">${ICON.use('i-chev')}</span></button></div>`;
    return;
  }
  const s = ivStatus(), r = ivCur(), soc = ivSoc(), h = ivHours();
  let sub = s.sub;
  if (r && ivFresh(r) && s.k !== 'alarm') {
    sub = (soc ? 'Батарея ≈ ' + Math.round(soc.f * 100) + ' %' : '') +
      (ivOnBat(r) && h != null ? ', хватит ' + ivHoursText(h) : '') + '. Дом ' + ivW(r.w) + (ivOnBat(r) ? ' от батареи.' : ' от сети.');
  }
  const wr = r && ivWarn(r), wl = wr ? Math.max(wr.inLv, wr.outLv) : 0;
  if (wl) sub = (wr.inLv ? 'Из сети ≈ ' + fmt(wr.a.in) + ' А из ' + wr.L.inA + ' — снизьте нагрузку. ' : '') +
    (wr.outLv ? 'Дом ≈ ' + fmt(wr.a.out) + ' А из ' + wr.L.outA + ' на выходе — снизьте нагрузку. ' : '') + sub;
  const color = wl === 2 ? 'mb-stop' : wl ? 'mb-force' : s.k === 'grid' ? 'mb-grid' : s.k === 'dark' ? 'mb-force' : s.k === 'alarm' ? 'mb-stop' : 'mb-off';
  const title = wl ? (wl === 2 ? 'Автомат на пределе' : 'Близко к пределу автомата') : s.title;
  const ref = r && ivRefreshing() && Date.now() - r.t > 60e3;
  slot.innerHTML = head + `<div class="cards"><button class="card k-${wl === 2 ? 'alarm' : wl ? 'dark' : s.k === 'grid' ? 'inv' : s.k}${ref ? ' is-refresh' : ''}" data-inv="open"${ref ? ` style="--ph:${-(Date.now() % 1600)}ms" aria-busy="true"` : ''}><span class="badge ${color}">${BAT_ICON}</span>
    <span class="card-b"><span class="card-name" style="display:block">Инвертор</span>
    <span class="card-title" style="display:block">${esc(title)}</span>
    <span class="card-sub" style="display:block">${esc(sub)}</span></span>
    <span class="chev">${ICON.use('i-chev')}</span></button></div>`;
}

function ivPath(r){
  const grid = ivGrid(r), bat = ivOnBat(r), chg = !bat && r.ic > 1, soc = ivSoc();
  return `<div class="path" aria-hidden="true">
    <div class="pn ${grid ? 'on-grid' : ''}"><span class="pn-c">${ICON.use('i-tower')}</span><span class="pn-l">Сеть</span>
      <span class="pn-v num">${grid && !bat ? '≈ ' + ivW(r.w + (chg ? r.ic * r.vb / 0.92 : 0)) : grid ? fmt(r.vin) + ' В' : 'нет'}</span></div>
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
  const p = $('pane-inv'), r = ivCur(), s = ivStatus();
  if (!r) { p.innerHTML = `<p class="hint">${esc(IV.err || 'Загружаю данные инвертора…')}</p>`; return; }
  const fresh = ivFresh(r), bat = ivOnBat(r), grid = ivGrid(r);
  const chgW = r.ic * r.vb / 0.92;
  p.innerHTML = `
    <div class="hero k-${s.k}">
      <div class="hero-h"><span class="badge">${BAT_ICON}</span><div><div class="hero-title">${esc(s.title)}</div>
        <div class="hero-sub">${esc(s.sub)}</div></div></div>
      ${ivPath(r)}
      ${ivWarnHtml(r)}
      <div class="hero-age"><span class="${fresh ? '' : 'stale'}" id="inv-age">${ivAgeText(r)}</span><span>${r.live ? 'обновляются каждые ~5 с' : 'обновляются раз в 5 мин'}</span></div>
      ${ivErrNote()}
    </div>

    <h2 class="sect">Дом</h2>
    <div class="box"><div class="box-h"><div class="box-big num">${ivW(r.w).replace(/ (\S+)$/, '<small>$1</small>')}</div>
      <div class="box-sub">${bat ? 'от батареи' : grid ? 'от сети' : ''}</div></div>
      <div class="box-sub num">Загрузка инвертора ${fmt(r.load)} % из ${ivW(r.nomW)}</div>
      ${!bat && grid && r.ic > 1 ? `<div class="box-sub num">Всего из сети ≈ ${ivW(r.w + chgW)}: дом и зарядка батареи ≈ ${ivW(chgW)}</div>` : ''}
    </div>

    ${ivBreakers(r)}

    <h2 class="sect">Батарея</h2>
    ${ivBatBlock(r, true)}

    ${typeof wdBlock === 'function' ? wdBlock() : ''}

    <h2 class="sect">Сеть</h2>
    <div class="box"><div class="box-h"><div class="box-big">${grid ? 'Свет есть' : 'Нет света'}</div>
      <div class="box-sub num">${grid ? fmt(r.vin) + ' В, ' + fmt(r.fin, 1) + ' Гц' : ''}</div></div></div>

    <button class="link inv-out" data-inv="logout">Отключить инвертор на этом телефоне</button>`;
}

/* ---------- экран батареи: оценка, графики за сутки, настройка ---------- */
function ivRenderBat(){
  const p = $('pane-bat'), r = ivCur();
  if (!r) { p.innerHTML = `<p class="hint">Загружаю…</p>`; return; }
  const utilNow = IV.util && IV.util.at > r.t ? IV.util.a : r.utilA;
  const keepOpen = $('inv-set') ? $('inv-set').open : false;
  p.innerHTML = `
    <div id="bat-top">${ivBatBlock(r, false)}</div>
    <p class="hint">Оценка грубая: по напряжению с поправкой на ток, по таблице, снятой с ваших разрядов 27–28 ноября.
      Во время зарядки учитывается ещё и то, сколько вошло в батарею. Ниже 42,7 В разрядов не было — там оценка ещё грубее.</p>
    <label class="cap-row">Полезная ёмкость батареи <input id="inv-cap" type="number" inputmode="numeric" min="50" max="2000" value="${ivCap()}"> А·ч</label>

    <h2 class="sect">За последние сутки</h2>
    ${IV.histWhy ? `<p class="hint">История не обновилась: сервер SmartESS ответил ${esc(IV.histWhy)}. Приложение повторит запрос через минуту.</p>` : ''}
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
      <div class="box">
        <div class="box-h"><h3>Автоматы для предупреждений</h3></div>
        <div class="box-sub">Приложение предупреждает, когда ток подходит к 80 % номинала. Хранится только на этом телефоне.</div>
        <label class="cap-row lim-row">На входе инвертора <input id="inv-lim-in" type="number" inputmode="numeric" min="6" max="125" value="${ivLim().inA}"> А</label>
        <label class="cap-row lim-row">На выходе инвертора <input id="inv-lim-out" type="number" inputmode="numeric" min="6" max="125" value="${ivLim().outA}"> А</label>
      </div>
    </details>`;
  ivBindChart();
}

// Записи идут раз в ~50 с — это около 5 точек на пиксель графика. Для рисования усредняем по step.
function ivThin(rows, step){
  const out = []; let g = [];
  const flush = () => { if (!g.length) return;
    const m = k => { let s = 0, n = 0; for (const x of g) if (Number.isFinite(x[k])) { s += x[k]; n++; } return n ? s / n : NaN; };
    out.push({...g[g.length - 1], t: m('t'), w: m('w'), va: m('va'), vb: m('vb'), ic: m('ic'), id: m('id'), vin: m('vin'), vout: m('vout')}); g = []; };
  for (const x of rows) { if (g.length && Math.floor(x.t / step) !== Math.floor(g[0].t / step)) flush(); g.push(x); }
  flush();
  return out;
}
function ivCharts(){
  const now = Date.now(), from = now - 24 * 3600e3;
  const raw = ivRows().filter(x => x.t >= from);
  if (raw.length < 3) return IV.histWhy && !IV.histAt ? '' : `<p class="hint">${IV.histAt ? 'Нет данных за сутки.' : 'Загружаю историю…'}</p>`;
  IV.chartRows = raw; IV.chartFrom = from; IV.chartTo = now; // палец показывает настоящие записи
  const rows = ivThin(raw, 3 * 60e3);
  const W = 360, L = 34, Rr = 6;
  const X = t => L + (t - from) / (now - from) * (W - L - Rr);
  // полосы «работали от батареи»
  const bands = H => { let s = '', st = null;
    raw.forEach((x, i) => { const b = ivOnBat(x);
      if (b && st == null) st = x.t;
      if ((!b || i === raw.length - 1) && st != null) { const e = b ? x.t : x.t; s += `<rect x="${X(st).toFixed(1)}" y="4" width="${Math.max(1, X(e) - X(st)).toFixed(1)}" height="${H - 22}" class="ch-band"/>`; st = null; } });
    return s; };
  const ticks = H => { let s = ''; const d = new Date(from); d.setMinutes(0, 0, 0);
    for (let t = d.getTime() + 3600e3; t < now; t += 3600e3) { const hh = new Date(t).getHours(); if (hh % 6) continue;
      s += `<line x1="${X(t).toFixed(1)}" x2="${X(t).toFixed(1)}" y1="4" y2="${H - 18}" class="ch-grid"/><text x="${X(t).toFixed(1)}" y="${H - 4}" class="ch-t" text-anchor="middle">${String(hh).padStart(2, '0')}:00</text>`; }
    return s; };
  const one = ({key, get, get2, refs = [], H = 120, min, max, dec = 0, split}) => {
    const vals = rows.map(get).concat(get2 ? rows.map(get2) : [], refs.map(x => x.v)).filter(Number.isFinite);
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
    let line2 = '', seg2 = '';
    if (get2) rows.forEach((x, i) => { const v = get2(x); if (!Number.isFinite(v)) return;
      const gap = i && x.t - rows[i - 1].t > 15 * 60e3;
      line2 += (seg2 === '' || gap ? 'M' : 'L') + X(x.t).toFixed(1) + ' ' + Y(v).toFixed(1); seg2 = 'x'; });
    const refSvg = refs.map(f => `<line x1="${L}" x2="${W - Rr}" y1="${Y(f.v).toFixed(1)}" y2="${Y(f.v).toFixed(1)}" class="ch-ref ${f.cls}"/>
      <text x="${W - Rr - 2}" y="${(Y(f.v) - 3).toFixed(1)}" class="ch-t ch-reft ${f.cls}" text-anchor="end">${f.label}</text>`).join('');
    const lab = v => `<text x="${L - 4}" y="${(Y(v) + 4).toFixed(1)}" class="ch-t" text-anchor="end">${fmt(v, dec)}</text>`;
    return `<div class="chart"><div class="chart-h">${key}</div>
      <svg viewBox="0 0 ${W} ${H}" data-h="${H}" class="ch">
      ${bands(H)}${ticks(H)}
      ${split ? `<line x1="${L}" x2="${W - Rr}" y1="${Y(0).toFixed(1)}" y2="${Y(0).toFixed(1)}" class="ch-zero"/>` : ''}
      ${lab(hi - pad)}${lab(split ? lo + pad : lo)}
      ${refSvg}${up}${dn}<path d="${line}" class="ch-line ${split ? 'thin' : ''} ${get2 ? 'in' : ''}"/>${get2 ? `<path d="${line2}" class="ch-line out"/>` : ''}
      <line class="ch-cur" x1="0" x2="0" y1="4" y2="${H - 18}" style="display:none"/></svg></div>`;
  };
  return `<p class="chart-legend"><i class="lg-band"></i>Полосой отмечено время, когда дом питался от батареи.</p>` +
    one({key: 'Нагрузка дома, Вт', get: x => x.w, min: 0}) +
    one({key: '<span class="lg-in">Из сети</span> и <span class="lg-out">на дом</span>, А. Пунктир — автоматы',
      get: x => ivAmps(x).in, get2: x => ivAmps(x).out, min: 0,
      refs: [{v: ivLim().inA, cls: 'in', label: 'вход ' + ivLim().inA + ' А'}, {v: ivLim().outA, cls: 'out', label: 'выход ' + ivLim().outA + ' А'}]}) +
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
      `из сети ≈ ${fmt(ivAmps(best).in)} А, на дом ≈ ${fmt(ivAmps(best).out)} А, ` + (best.ic > 0 ? `зарядка ${fmt(best.ic)} А` : best.id > 0 ? `разряд ${fmt(best.id)} А` : 'ток 0 А') + `, ${fmt(best.vb, 1)} В`;
  };
  box.addEventListener('pointerdown', pick); box.addEventListener('pointermove', e => { if (e.buttons || e.pointerType !== 'mouse') pick(e); });
}

/* ---------- настройка тока зарядки от сети ---------- */
let ivAsk = null;
function ivAskUtil(a){
  const r = ivCur(); const cur = IV.util && r && IV.util.at > r.t ? IV.util.a : r && r.utilA;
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
    IV.last = null; IV.hist.clear(); IV.histTo = 0; IV.histAt = 0;
    ivOpen(); ivRefresh(true); ivLiveWanted();
  } catch (err) { IV.cfg = {cap: IV.cfg.cap}; $('iv-err').textContent = err.message; }
  $('iv-go').disabled = false;
}
function ivOpen(){ show('inv'); ivRenderMain(); if (typeof wdRefresh === 'function' && Date.now() - WD.at > 30e3) wdRefresh(); }

/* ---------- быстрые данные раз в ~5 с (оплаченное в SmartESS ускорение) ----------
   Так же делает сайт DessMonitor: просим у сервиса канал MQTT для инвертора, подписываемся
   по WebSocket и просим сервис класть туда данные («cache»). Пока подписка открыта, каждые ~6 с
   приходит срез: мощность, токи и напряжения, режим. Подпись запросов — HMAC-SHA256(путь, secret). */
const LIVE = {ws: null, want: false, retryT: 0, pingT: 0, cacheT: 0, row: null, at: 0, err: ''};
const ST_CN = {'市电模式': 'Line Mode', '逆变模式': 'Invert Mode', '电池模式': 'Battery Mode', '故障模式': 'Fault Mode', '待机模式': 'Standby Mode', '节能模式': 'Power Saving Mode', '上电模式': 'Power On'};
async function ivMicro(path, body){
  if (!IV.cfg.token || !(IV.cfg.exp > Date.now() + 3600e3)) { await ivAuth(); ivSave(); }
  const sign = await ivHmac(path);
  const r = await fetch('https://api.valueclouds.com' + path, {method: 'POST', body: JSON.stringify(body),
    headers: {'Content-Type': 'application/json', token: IV.cfg.token, sign, project: 'DESS', i18n: 'en'}});
  const j = await r.json();
  if (j.code !== 0) throw new Error(j.message || 'быстрые данные недоступны');
  return j.data;
}
const ivLiveBody = () => ({pn: IV.cfg.dev.pn, sn: IV.cfg.dev.sn, devcode: IV.cfg.dev.devcode, devaddr: IV.cfg.dev.devaddr, serviceCode: 8});
// Минимальный клиент MQTT 3.1.1 поверх WebSocket: вход, подписка, приём сообщений, пинг.
const mqStr = s => { const b = new TextEncoder().encode(s); return [b.length >> 8, b.length & 255, ...b]; };
const mqLen = n => { const o = []; do { let d = n % 128; n = Math.floor(n / 128); if (n) d |= 128; o.push(d); } while (n); return o; };
const mqPkt = (h, body) => new Uint8Array([h, ...mqLen(body.length), ...body]);
async function ivLiveStart(){
  if (!ivOn() || LIVE.ws || !LIVE.want) return;
  clearTimeout(LIVE.retryT);
  let tp;
  try { tp = await ivMicro('/relay-ess/api/mqtt/getTopic', ivLiveBody()); }
  catch (e) { LIVE.err = e.message; LIVE.retryT = setTimeout(ivLiveStart, 60e3); return; }
  if (!LIVE.want || LIVE.ws) return;
  const ws = new WebSocket('wss://mqtts.valueclouds.com/mqtt', 'mqtt'); ws.binaryType = 'arraybuffer'; LIVE.ws = ws;
  let buf = new Uint8Array(0);
  const cache = () => ivMicro('/relay-ess/api/mqtt/cache', ivLiveBody()).catch(() => {});
  ws.onopen = () => ws.send(mqPkt(0x10, [...mqStr('MQTT'), 4, 0xC2, 0, 60, ...mqStr('gp-' + Math.random().toString(36).slice(2)), ...mqStr('admin'), ...mqStr(tp.token)]));
  ws.onclose = () => {
    clearInterval(LIVE.pingT); clearInterval(LIVE.cacheT);
    if (LIVE.ws === ws) LIVE.ws = null;
    if (LIVE.want) LIVE.retryT = setTimeout(ivLiveStart, 15e3);
  };
  ws.onmessage = e => {
    const a = new Uint8Array(e.data), nb = new Uint8Array(buf.length + a.length); nb.set(buf); nb.set(a, buf.length); buf = nb;
    while (buf.length >= 2) {
      let mul = 1, rl = 0, i = 1, d;
      do { d = buf[i++]; rl += (d & 127) * mul; mul *= 128; } while (d & 128 && i < buf.length);
      if (buf.length < i + rl) break;
      const type = buf[0] >> 4, qos = (buf[0] >> 1) & 3, body = buf.slice(i, i + rl); buf = buf.slice(i + rl);
      if (type === 2) { if (body[1] !== 0) { LIVE.err = 'канал быстрых данных не пустил'; ws.close(); return; } ws.send(mqPkt(0x82, [0, 1, ...mqStr(tp.topic), 0])); }
      else if (type === 9) { cache(); LIVE.cacheT = setInterval(cache, 4 * 60e3); }
      else if (type === 3) {
        const tl = (body[0] << 8) | body[1]; let p = 2 + tl;
        if (qos) { ws.send(new Uint8Array([0x40, 2, body[p], body[p + 1]])); p += 2; }
        try { ivLiveMsg(JSON.parse(new TextDecoder().decode(body.slice(p)))); } catch {}
      }
    }
  };
  LIVE.pingT = setInterval(() => ws.readyState === 1 && ws.send(new Uint8Array([0xC0, 0])), 50e3);
}
function ivLiveStop(){
  LIVE.want = false; clearTimeout(LIVE.retryT);
  if (LIVE.ws) { const ws = LIVE.ws; LIVE.ws = null; try { ws.close(); } catch {} ivMicro('/relay-ess/api/mqtt/removeCache', ivLiveBody()).catch(() => {}); }
}
function ivLiveMsg(j){
  if (j.code !== 0) return;
  const d = typeof j.data === 'string' ? JSON.parse(j.data) : j.data; if (!d || !d.spFlowDat) return;
  const v = {}; for (const g of Object.values(d.spFlowDat.pars || {})) for (const x of g) v[x.id] = x.val;
  for (const x of d.queryDeviceParsVos || []) v[x.par] = x.val;
  const n = k => ivNum(v[k]);
  const base = IV.last || {};
  const row = {...base,
    t: (d.flowDat && d.flowDat.date) || Date.now(),
    st: ST_CN[v.sy_status] || (n('gd_ac_input_voltage') > 150 ? 'Line Mode' : n('bt_battery_discharge_current') > 0 ? 'Invert Mode' : base.st || ''),
    vin: n('gd_ac_input_voltage'), fin: n('gd_ac_input_frequency'),
    vb: n('bt_battery_voltage'), ic: n('bt_battery_charging_current') || 0, id: n('bt_battery_discharge_current') || 0,
    w: n('output_power'), va: n('bc_output_apparent_power'), vout: n('bc_output_voltage'),
    utilA: Number.isFinite(n('bt_utility_charge')) ? n('bt_utility_charge') : base.utilA, live: true};
  if (!Number.isFinite(row.vb) || !Number.isFinite(row.w)) return;
  if (Number.isFinite(row.va) && row.w > 0) row.load = Math.round(row.va / (base.nomW || 10200) * 100);
  LIVE.row = row; LIVE.at = Date.now(); LIVE.err = '';
  ivRenderLive();
}
// Текущее состояние: быстрые данные, если они свежие, иначе 5-минутный срез.
const ivLiveOk = () => LIVE.row && Date.now() - LIVE.at < 40e3;
const ivCur = () => ivLiveOk() && (!IV.last || LIVE.row.t >= IV.last.t) ? LIVE.row : IV.last;
// На экране батареи перерисовываем только верхний блок, чтобы не сбивать графики и ввод.
function ivRenderLive(){
  ivRenderCard();
  if (isOn('scr-inv')) ivRenderMain();
  const top = $('bat-top'); if (isOn('scr-bat') && top && ivCur()) top.innerHTML = ivBatBlock(ivCur(), false);
}
// Быстрые данные нужны, пока приложение на экране.
function ivLiveWanted(){
  const want = ivOn() && document.visibilityState === 'visible';
  if (want && !LIVE.want) { LIVE.want = true; ivLiveStart(); }
  else if (!want && LIVE.want) ivLiveStop();
}

/* ---------- события ---------- */
document.addEventListener('click', e => {
  const b = e.target.closest('[data-inv]');
  if (b) {
    const k = b.dataset.inv;
    if (k === 'login') { $('iv-err').textContent = ''; if (IV.cfg.usr) $('iv-user').value = IV.cfg.usr; $('inv-login').showModal(); }
    else if (k === 'open') { ivOpen(); if (Date.now() - IV.lastAt > 60e3) ivRefresh(); }
    else if (k === 'bat') { show('bat'); ivRenderBat(); }
    else if (k === 'util') { show('bat'); ivRenderBat(); const d = $('inv-set'); d.open = true; d.scrollIntoView({block: 'start'}); }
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
  if (a.kind === 'logout') { const cap = IV.cfg.cap; ivLiveStop(); LIVE.row = null; IV.cfg = cap ? {cap} : {}; ivSave(); localStorage.removeItem('ess_last'); IV.last = null; IV.hist.clear(); IV.histTo = 0; show('list'); render(); ivRender(); }
});
$('ish-cancel').addEventListener('click', () => { ivAsk = null; $('isheet').close(); });
$('isheet').addEventListener('click', e => { if (e.target === $('isheet')) { ivAsk = null; $('isheet').close(); } });
$('iv-form').addEventListener('submit', ivLogin);
$('iv-cancel').addEventListener('click', () => $('inv-login').close());
$('inv-back').addEventListener('click', () => { show('list'); render(); ivRender(); });
$('bat-back').addEventListener('click', ivOpen);
document.addEventListener('change', e => {
  if (e.target.id === 'inv-lim-in' || e.target.id === 'inv-lim-out') {
    const v = Math.round(+e.target.value);
    if (v >= 6 && v <= 125) { IV.cfg[e.target.id === 'inv-lim-in' ? 'limIn' : 'limOut'] = v; ivSave(); ivRender(); toast('Автомат ' + v + ' А сохранён'); }
    return;
  }
  if (e.target.id !== 'inv-cap') return;
  const v = Math.round(+e.target.value);
  if (v >= 50 && v <= 2000) { IV.cfg.cap = v; ivSave(); ivRender(); toast('Ёмкость ' + v + ' А·ч сохранена'); }
});
document.addEventListener('visibilitychange', () => {
  ivLiveWanted();
  if (document.visibilityState !== 'visible') return;
  IV.refreshFrom = Date.now(); ivRender(); setTimeout(ivRender, REFRESH_MS + 500);
  if (Date.now() - IV.lastAt > 60e3) ivRefresh();
});
setInterval(() => ivRefresh(), 60e3);
// Раз в секунду: быстрые срезы приходят раз в ~5–6 с, и с шагом 5 с счётчик скакал (0, 3, 0, 5…).
setInterval(() => { const a = $('inv-age'); if (a && document.visibilityState === 'visible' && isOn('scr-inv') && ivCur()) a.textContent = ivAgeText(ivCur()); }, 1e3);
setInterval(ivLiveWanted, 10e3);

if (ivOn() && !IV.last) { try { const c = JSON.parse(localStorage.getItem('ess_last') || 'null'); if (c && Number.isFinite(c.t)) IV.last = {...c, cached: true}; } catch {} }
ivRender();
setTimeout(ivRender, SNAP_GRACE + 500);
setTimeout(ivRender, REFRESH_MS + 500);
if (ivOn()) { ivRefresh(true); ivLiveWanted(); }
