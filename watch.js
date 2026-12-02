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
  if ($('wd-sheet').open && !WD.form) wdFill();
  if ($('wd-sheet').open) wdLog();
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
  $('wd-err').textContent = ''; $('wd-err2').textContent = '';
  WD.form = null;
  $('wd-key').hidden = !!WD.code; $('wd-form').hidden = !WD.code;
  if (WD.code) { wdFill(); wdLog(); wdRefresh(); }
  else $('wd-code').value = '';
  $('wd-sheet').showModal();
}
function wdFill(){
  const c = WD.form || (WD.data && WD.data.cfg);
  if (!c) { $('wd-opts').hidden = true; return; }
  $('wd-opts').hidden = false;
  const pick = (id, v) => { for (const b of $(id).children) b.classList.toggle('on', b.dataset.v === String(v)); };
  pick('wd-en', c.enabled ? 1 : 0); pick('wd-auto', c.autoAt); pick('wd-rule', c.stopRule); pick('wd-full', c.stopAt); pick('wd-live', c.live ? 1 : 0);
  $('wd-full-wrap').hidden = c.stopRule === 'mains';
  $('wd-live-note').hidden = !c.live;
  const changed = WD.data && JSON.stringify(wdPick(c)) !== JSON.stringify(wdPick(WD.data.cfg));
  $('wd-ok').disabled = !changed; $('wd-ok').textContent = changed ? 'Сохранить' : 'Изменений нет';
}
const wdPick = c => ({enabled: c.enabled, live: c.live, autoAt: c.autoAt, stopRule: c.stopRule, stopAt: c.stopAt});
function wdLog(){
  const l = (WD.data && WD.data.log) || [];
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
  $('wd-ok').disabled = true; $('wd-err2').textContent = '';
  try {
    WD.data = await wdApi('/api/config', Object.assign(wdPick(WD.form), {cap: ivCap()}));
    WD.at = Date.now(); WD.form = null; wdFill(); wdLog(); toast('Настройки сторожа сохранены');
    if (isOn('scr-inv')) ivRenderMain();
  } catch (e) { $('wd-err2').textContent = e.message; $('wd-ok').disabled = false; }
}

document.addEventListener('click', e => {
  if (e.target.closest('[data-wd="open"]')) return wdOpen();
  const b = e.target.closest('#wd-opts .t-opts button'); if (!b) return;
  const base = WD.form || (WD.data && WD.data.cfg); if (!base) return;
  const f = WD.form = Object.assign({}, base), v = b.dataset.v, grp = b.parentElement.id;
  if (grp === 'wd-en') f.enabled = v === '1';
  if (grp === 'wd-auto') f.autoAt = +v;
  if (grp === 'wd-rule') f.stopRule = v;
  if (grp === 'wd-full') f.stopAt = +v;
  if (grp === 'wd-live') f.live = v === '1';
  // «Стоп» по заряду должен быть заметно выше порога «Авто»
  if (f.stopAt < f.autoAt + 10) f.stopAt = [70, 80, 90, 95, 100].find(x => x >= f.autoAt + 10) || 100;
  wdFill();
});
$('wd-save-code').addEventListener('click', wdSaveCode);
$('wd-code').addEventListener('keydown', e => { if (e.key === 'Enter') wdSaveCode(); });
$('wd-ok').addEventListener('click', wdSave);
$('wd-cancel').addEventListener('click', () => { WD.form = null; $('wd-sheet').close(); });
$('wd-forget').addEventListener('click', () => {
  WD.code = ''; WD.data = null; WD.form = null; localStorage.removeItem('wd_code');
  $('wd-sheet').close(); if (isOn('scr-inv')) ivRenderMain(); toast('Код сторожа забыт на этом телефоне');
});
setInterval(() => { if (document.visibilityState === 'visible' && (isOn('scr-inv') || $('wd-sheet').open)) wdRefresh(); }, 60e3);
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && isOn('scr-inv') && Date.now() - WD.at > 30e3) wdRefresh(); });
wdRefresh();
