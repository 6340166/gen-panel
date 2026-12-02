'use strict';
/* ===== Сторож генератора (Cloudflare Worker gen-watchdog, исходник — watchdog/ рядом с app/) =====
   Раз в минуту смотрит батарею инвертора и, когда заряд ниже порога, а дом на батарее, переводит генератор в «Авто».
   Здесь — блок на экране инвертора и окно настроек. Доступ — по коду сторожа, код хранится только на этом телефоне.
   Использует $, esc, toast, isOn, ivCap, ivRenderMain из index.html и inv.js. */

const WD = {
  url: 'https://gen-watchdog.6340166.workers.dev',
  code: localStorage.getItem('wd_code') || '',
  data: null, at: 0, err: '', loading: false,
  form: null,  // черновик настроек в открытом окне
  custom: {},  // открыто поле «Другое…»: auto, full, nd
};
const WD_GEN = 'Зелёная Белый';
const WD_RULE = {mains: 'когда вернётся сеть', soc: 'когда батарея зарядится', first: 'когда вернётся сеть или зарядится батарея'};

async function wdApi(path, body, code = WD.code){
  let r;
  try {
    r = await fetch(WD.url + path, {method: body ? 'POST' : 'GET', cache: 'no-store',
      headers: Object.assign({'X-Code': code}, body ? {'Content-Type': 'application/json'} : {}), body: body ? JSON.stringify(body) : undefined});
  } catch { throw new Error('Нет связи со сторожем. Проверьте интернет.'); }
  let j = null; try { j = await r.json(); } catch {}
  if (r.status === 401) { const e = new Error('Неверный код сторожа'); e.code401 = true; throw e; }
  if (!r.ok || !j) throw new Error((j && j.error) || 'Сторож ответил ошибкой ' + r.status);
  return j;
}
async function wdRefresh(){
  if (!WD.code || WD.loading) return;
  WD.loading = true;
  try { WD.data = await wdApi('/api/status'); WD.at = Date.now(); WD.err = ''; }
  catch (e) { WD.err = e.message; if (e.code401) { WD.code = ''; localStorage.removeItem('wd_code'); } }
  WD.loading = false;
  if (isOn('scr-inv')) ivRenderMain();
  if (isOn('scr-wd') && !WD.form) wdFill();
  if (isOn('scr-wd')) wdLog();
}

const wdTime = t => {
  const d = new Date(t), now = new Date();
  const hm = d.toLocaleTimeString('ru-RU', {hour: '2-digit', minute: '2-digit'});
  return d.toDateString() === now.toDateString() ? hm : d.toLocaleDateString('ru-RU', {day: 'numeric', month: 'short'}) + ' ' + hm;
};
const wdAgo = t => { const m = Math.round((Date.now() - t) / 60e3); return m < 1 ? 'только что' : m < 60 ? m + ' мин назад' : Math.round(m / 60) + ' ч назад'; };
const wdRuleText = c => c.stopRule === 'mains' ? WD_RULE.mains : c.stopRule === 'soc' ? `при заряде ${c.stopAt} %` : `когда вернётся сеть или при заряде ${c.stopAt} %`;

/* ---------- блок на экране инвертора ---------- */
function wdBlock(){
  let title, sub = [], k = '';
  const d = WD.data;
  if (!WD.code) { title = 'Не подключён'; sub.push(`Переводит «${WD_GEN}» в «Авто», когда батарея садится. Введите код сторожа, чтобы видеть и настраивать его.`); }
  else if (!d) { title = WD.err ? 'Нет связи со сторожем' : 'Загружаю…'; if (WD.err) sub.push(`<span class="wd-bad">${esc(WD.err)}</span>`); }
  else {
    const c = d.cfg, s = d.st;
    if (!c.enabled) { title = 'Выключен'; sub.push('Генератор сам по батарее не переключается.'); }
    else if (s.owned && !s.dry) { title = 'Генератор в «Авто» по команде сторожа'; k = 'wd-act'; sub.push('«Стоп» вернёт ' + wdRuleText(c) + '.'); }
    else if (s.owned) { title = 'Сработал бы: «Авто»'; sub.push('Вхолостую. «Стоп» нажал бы ' + wdRuleText(c) + '.'); }
    else {
      title = `Следит: «Авто» при ${c.autoAt} %`;
      sub.push('«Стоп» — ' + wdRuleText(c) + '.');
      if (!s.armed) sub.push(`Сейчас ждёт, пока батарея зарядится выше ${c.autoAt + 5} %.`);
    }
    if (c.enabled && !c.live) sub.push('<b>Работает вхолостую:</b> кнопки генератора не нажимает, только пишет в журнал, что сделал бы.');
    const late = s.lastTick ? Date.now() - s.lastTick : Infinity;
    if (late > 5 * 60e3) sub.push(`<span class="wd-bad">Сторож не проверял батарею ${s.lastTick ? wdAgo(s.lastTick) : 'ни разу'}.</span>`);
    else if (s.err) sub.push(`<span class="wd-bad">${esc(s.err)}</span>`);
    else if (s.inv && s.inv.soc != null) sub.push(`Проверял ${wdAgo(s.lastTick)}, заряд по его оценке ${s.inv.soc} %.`);
    const last = (d.log || [])[0];
    if (last) sub.push(`<span class="wd-last">${wdTime(last.t)} — ${esc(last.m)}</span>`);
  }
  return `<h2 class="sect">Сторож генератора</h2>
    <button class="box bat-box ${k}" data-wd="open">
      <div class="box-big wd-title">${esc(title)}</div>
      ${sub.map(x => `<div class="box-sub wd-line">${x}</div>`).join('')}
      <span class="bat-more">${WD.code ? 'Настройки и журнал' : 'Ввести код'} ${ICON.use('i-chev')}</span>
    </button>`;
}

/* ---------- окно настроек ---------- */
function wdOpen(){
  $('wd-err').textContent = ''; $('wd-err2').textContent = ''; $('wd-foot').hidden = true;
  WD.form = null; WD.custom = {};
  $('wd-key').hidden = !!WD.code; $('wd-form').hidden = !WD.code;
  if (WD.code) { wdFill(); wdLog(); wdRefresh(); }
  else $('wd-code').value = '';
  show('wd');
}
function wdFill(){
  const c = WD.form || (WD.data && WD.data.cfg);
  if (!c) { $('wd-opts').hidden = true; $('wd-foot').hidden = true; return; }
  $('wd-opts').hidden = false;
  const pick = (id, v) => { for (const b of $(id).children) b.classList.toggle('on', b.dataset.v === String(v)); };
  pick('wd-en', c.enabled ? 1 : 0); pick('wd-rule', c.stopRule); pick('wd-live', c.live ? 1 : 0);
  // Порог и «заряжать до»: кнопки или своё значение («Другое…»)
  for (const [k, {key}] of Object.entries(WD_NUM)) {
    const box = $('wd-' + k), v = c[key], custom = WD.custom[k] || ![...box.children].some(b => b.dataset.v === String(v));
    for (const b of box.children) b.classList.toggle('on', custom ? b.dataset.v === 'custom' : b.dataset.v === String(v));
    $('wd-' + k + '-c').hidden = !custom;
    const inp = $('wd-' + k + '-in'); if (document.activeElement !== inp) inp.value = String(v).replace('.', ',');
  }
  $('wd-full-wrap').hidden = c.stopRule === 'mains';
  $('wd-live-note').hidden = !c.live;
  const bad = c.stopRule !== 'mains' && c.stopAt < c.autoAt + 10;
  $('wd-full-note').textContent = c.stopRule === 'mains' ? '' : bad ? `Заряжать нужно хотя бы на 10 % выше порога запуска, то есть до ${Math.min(100, c.autoAt + 10)} % и выше.`
    : `Генератор запустится при ${c.autoAt} % и остановится, когда батарея зарядится до ${c.stopAt} %${c.stopRule === 'first' ? ', или раньше, если вернётся сеть' : ''}.`;
  $('wd-full-note').classList.toggle('wd-bad', bad);
  const changed = WD.data && JSON.stringify(wdPick(c)) !== JSON.stringify(wdPick(WD.data.cfg));
  $('wd-why').textContent = changed && bad ? $('wd-full-note').textContent : '';
  $('wd-foot').hidden = !changed && !$('wd-err2').textContent; $('wd-ok').hidden = !changed; $('wd-ok').disabled = bad;
}
// «Заряжать до» должно быть хотя бы на 10 % выше порога запуска — при подъёме порога подтягиваем его сами
const wdBump = f => { if (f.stopAt < f.autoAt + 10) f.stopAt = Math.min(100, f.autoAt + 10); };
const wdPick = c => ({enabled: c.enabled, live: c.live, autoAt: c.autoAt, stopRule: c.stopRule, stopAt: c.stopAt, noDataH: c.noDataH});
// Числовые настройки с кнопками и полем «Другое…»
const WD_NUM = {
  auto: {key: 'autoAt', lo: 5, hi: 90, step: 1, name: 'Порог запуска', unit: '%'},
  full: {key: 'stopAt', lo: 20, hi: 100, step: 1, name: '«Заряжать до»', unit: '%'},
  nd: {key: 'noDataH', lo: 0.5, hi: 12, step: 0.5, name: 'Страховка', unit: 'ч'},
};
function wdLog(){
  const l = (WD.data && WD.data.log) || [], s = WD.data && WD.data.st, i = (s && s.inv) || {};
  $('wd-now').textContent = s && s.lastTick
    ? `Проверяет батарею каждую минуту, последний раз в ${wdTime(s.lastTick)}${i.soc != null ? `: заряд ${i.soc} %, ${i.bat ? 'дом на батарее' : i.grid ? 'дом от сети' : ''}` : ''}. В журнал пишет только события: что сделал, ошибки, смену настроек.`
    : '';
  $('wd-log').innerHTML = l.length ? l.slice(0, 30).map(x => `<li><time>${wdTime(x.t)}</time>${esc(x.m)}</li>`).join('') : '<li>Пока пусто.</li>';
}
async function wdSaveCode(){
  const code = $('wd-code').value.trim(); if (!code) return;
  $('wd-save-code').disabled = true; $('wd-err').textContent = '';
  try {
    WD.data = await wdApi('/api/status', null, code); WD.at = Date.now(); WD.err = '';
    WD.code = code; localStorage.setItem('wd_code', code);
    $('wd-key').hidden = true; $('wd-form').hidden = false; wdFill(); wdLog();
    if (isOn('scr-inv')) ivRenderMain();
  } catch (e) { $('wd-err').textContent = e.message; }
  $('wd-save-code').disabled = false;
}
async function wdSave(){
  if (!WD.form) return;
  $('wd-ok').disabled = true; $('wd-ok').textContent = 'Сохраняю…'; $('wd-err2').textContent = '';
  try {
    WD.data = await wdApi('/api/config', Object.assign(wdPick(WD.form), {cap: ivCap()}));
    WD.at = Date.now(); WD.form = null; WD.custom = {}; wdFill(); wdLog(); toast('Настройки сторожа сохранены');
    if (isOn('scr-inv')) ivRenderMain();
  } catch (e) { $('wd-err2').textContent = e.message; $('wd-foot').hidden = false; $('wd-ok').disabled = false; }
  $('wd-ok').textContent = 'Сохранить';
}

document.addEventListener('click', e => {
  if (e.target.closest('[data-wd="open"]')) return wdOpen();
  const b = e.target.closest('#wd-opts .t-opts button'); if (!b) return;
  const base = WD.form || (WD.data && WD.data.cfg); if (!base) return;
  const f = WD.form = Object.assign({}, base), v = b.dataset.v, grp = b.parentElement.id;
  if (grp === 'wd-en') f.enabled = v === '1';
  if (grp === 'wd-rule') f.stopRule = v;
  if (grp === 'wd-live') f.live = v === '1';
  const k = grp.slice(3);
  if (WD_NUM[k]) {
    if (v === 'custom') { WD.custom[k] = true; wdFill(); const i = $(grp + '-in'); i.focus(); i.select(); return; }
    WD.custom[k] = false;
    f[WD_NUM[k].key] = +v; if (k === 'auto') wdBump(f);
  }
  wdFill();
});
// своё значение: порог запуска 5–90 %, «заряжать до» 20–100 %, страховка 0,5–12 ч
document.addEventListener('input', e => {
  const m = /^wd-(\w+)-in$/.exec(e.target.id), k = m && m[1], d = k && WD_NUM[k]; if (!d) return;
  const base = WD.form || (WD.data && WD.data.cfg); if (!base) return;
  const raw = parseFloat(String(e.target.value).replace(',', '.')), x = Math.round(raw / d.step) * d.step;
  if (!(x >= d.lo && x <= d.hi)) {
    const f = n => String(n).replace('.', ',');
    $('wd-why').textContent = `${d.name} — от ${f(d.lo)} до ${f(d.hi)} ${d.unit}. Сейчас введено: ${e.target.value || 'ничего'}.`;
    $('wd-foot').hidden = false; $('wd-ok').hidden = false; $('wd-ok').disabled = true; return;
  }
  WD.form = Object.assign({}, base, {[d.key]: x});
  if (k === 'auto') wdBump(WD.form);
  wdFill();
});
$('wd-save-code').addEventListener('click', wdSaveCode);
$('wd-code').addEventListener('keydown', e => { if (e.key === 'Enter') wdSaveCode(); });
$('wd-ok').addEventListener('click', wdSave);
$('wd-back').addEventListener('click', () => { WD.form = null; $('wd-err2').textContent = ''; ivOpen(); });
// «Забыть код» — только со второго нажатия, чтобы не задеть случайно
$('wd-forget').addEventListener('click', () => {
  const b = $('wd-forget');
  if (!b.classList.contains('armed')) {
    b.classList.add('armed'); b.textContent = 'Нажмите ещё раз, чтобы забыть код';
    clearTimeout(b.t); b.t = setTimeout(() => { b.classList.remove('armed'); b.textContent = 'Забыть код на этом телефоне'; }, 4000);
    return;
  }
  clearTimeout(b.t); b.classList.remove('armed'); b.textContent = 'Забыть код на этом телефоне';
  WD.code = ''; WD.data = null; WD.form = null; localStorage.removeItem('wd_code');
  ivOpen(); toast('Код сторожа забыт на этом телефоне');
});
setInterval(() => { if (document.visibilityState === 'visible' && (isOn('scr-inv') || isOn('scr-wd'))) wdRefresh(); }, 60e3);
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && isOn('scr-inv') && Date.now() - WD.at > 30e3) wdRefresh(); });
wdRefresh();
