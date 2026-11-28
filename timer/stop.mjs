// Таймер выключения генератора: ждёт до STOP_AT и отправляет команду «Стоп» через сервер Datakom.
// Запускается из GitHub Actions (.github/workflows/stop-timer.yml).
// Переменные окружения: DK_USER, DK_PASS (секреты), DID — номер устройства, STOP_AT — Unix-секунды,
// DRY_RUN=true — только войти и проверить связь с генератором, без команды.
// В журнал (он публичный) пишем только номер устройства и результат — без логина, имён и данных.

const WSS = process.env.DK_WSS || 'wss://rm.datakom.com.tr:464'; // DK_WSS — только для проверки на поддельном сервере
const T_DEVM = 1145394765, T_DEV2 = 1145394738;
const MODE_TXT = {1: 'Стоп', 2: 'Ручной', 4: 'Авто', 8: 'Тест'};
const MAX_WAIT_MS = 6 * 3600e3 - 15 * 60e3; // GitHub держит задание не дольше 6 часов

const env = process.env;
const did = Number(env.DID), stopAt = Number(env.STOP_AT), dry = env.DRY_RUN === 'true';
const log = m => console.log(new Date().toISOString().slice(11, 19) + 'Z ' + m);
const sleep = ms => new Promise(r => setTimeout(r, ms));
const fail = m => { log('ОШИБКА: ' + m); process.exit(1); };

if (!env.DK_USER || !env.DK_PASS) fail('не заданы секреты DK_USER и DK_PASS');
if (!Number.isInteger(did) || did <= 0) fail('неверный номер устройства');
if (!Number.isFinite(stopAt)) fail('неверное время выключения');

/* Одна сессия на сервере Datakom: вход, список устройств, подписка на данные. */
function session(){
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(WSS); ws.binaryType = 'arraybuffer';
    const s = {ws, devs: new Set(), frames: [], listeners: [], closed: false, ready: false};
    const lm = {Request: 'usr_login', ComIdt: -1, UsrNam: env.DK_USER, UsrPlt: 'Timer on GitHub', UsrPwd: env.DK_PASS, AppMod: 'V'};
    const send = o => ws.readyState === 1 && ws.send(JSON.stringify(o));
    let nodes = [], idx = 0, skip = 0;
    const to = setTimeout(() => { try { ws.close(); } catch {} reject(new Error('сервер не ответил за 40 с')); }, 40000);
    ws.onclose = () => { s.closed = true; if (!s.ready) { clearTimeout(to); reject(new Error('сервер закрыл соединение при входе')); } };
    ws.onerror = () => {};
    ws.onmessage = e => {
      if (typeof e.data !== 'string') return onFrame(s, e.data);
      let m; try { m = JSON.parse(e.data); } catch { return; }
      if (m.ErrCode && m.ErrCode !== 0 && m.Continue !== 1) {
        if (!s.ready) { clearTimeout(to); try { ws.close(); } catch {} return reject(new Error('сервер вернул ошибку ' + m.ErrCode)); }
        log('сервер вернул ошибку ' + m.ErrCode + ' на ' + m.Request); return;
      }
      if (m.Request === 'usr_fedai') {
        const js = String(m.fedai || '');
        const ok = new Set(['DKWS','RT','Fedai','Rakam','Bitti','Math','floor','round','ceil','abs','trunc','pow','sqrt','min','max','var','let']);
        if ((js.match(/[A-Za-z_$][\w$]*/g) || []).some(x => !ok.has(x))) { clearTimeout(to); return reject(new Error('незнакомая проверка входа')); }
        const DKWS = {RT: {Fedai: {}}}; new Function('DKWS', js)(DKWS);
        send(Object.assign({}, lm, {Random: Date.now(), RndNum: DKWS.RT.Fedai.Rakam}));
      } else if (m.Request === 'usr_login') {
        if (!(m.Access >= 1)) { clearTimeout(to); try { ws.close(); } catch {} reject(new Error('неверный логин или пароль')); }
      } else if (m.Request === 'node_list') {
        nodes = m.NodeList || []; idx = 0; skip = 0;
        if (nodes.length) send({Request: 'devx_list', Node: nodes[0].id, Skip: 0});
      } else if (m.Request === 'devx_list') {
        const got = (m.DevxList || []); got.forEach(x => s.devs.add(x.did));
        if (m.Last > 0 || !got.length) {
          idx++; skip = 0;
          if (idx < nodes.length) send({Request: 'devx_list', Node: nodes[idx].id, Skip: 0});
          else { send({Request: 'devx_pump', job: 1, tag: 'ekran'}); s.ready = true; clearTimeout(to); resolve(s); }
        } else { skip += got.length; send({Request: 'devx_list', Node: nodes[idx].id, Skip: skip}); }
      }
    };
    s.send = send;
  });
}
function onFrame(s, buf){
  if (buf.byteLength < 8) return;
  const type = new DataView(buf).getUint32(0, true);
  if (type !== T_DEVM && type !== T_DEV2) return;
  const body = buf.slice(4), b = new DataView(body);
  if (body.byteLength < 128) return;
  const fdid = b.getInt32(0, true); if (fdid !== did) return;
  const f = type === T_DEV2 ? 192 : 86;
  if (body.byteLength < f + 110) return;
  const msg = new DataView(body.slice(f));
  const rts = type === T_DEV2 ? b.getUint32(120, true) * 10 : Math.floor(Date.now() / 1000);
  const fr = {mode: msg.getUint16(103, true), rts, rx: Date.now()};
  s.frames.push(fr); s.listeners.forEach(fn => fn(fr));
}
function waitFrame(s, pred, ms){
  return new Promise(resolve => {
    const hit = s.frames.find(pred); if (hit) return resolve(hit);
    const t = setTimeout(() => { s.listeners = s.listeners.filter(x => x !== fn); resolve(null); }, ms);
    const fn = fr => { if (pred(fr)) { clearTimeout(t); s.listeners = s.listeners.filter(x => x !== fn); resolve(fr); } };
    s.listeners.push(fn);
    const iv = setInterval(() => { if (s.closed) { clearInterval(iv); clearTimeout(t); resolve(null); } }, 500);
  });
}

/* ===== основной сценарий ===== */
const waitMs = stopAt * 1000 - Date.now();
if (!dry) {
  if (waitMs > MAX_WAIT_MS) fail('таймер дольше 5 ч 45 мин не поддерживается');
  if (waitMs < -15 * 60e3) fail('время выключения давно прошло — команда не отправлена');
  log(`устройство ${did}: выключение в ${new Date(stopAt * 1000).toISOString().slice(11, 16)}Z, ждём ${Math.max(0, Math.round(waitMs / 60000))} мин`);
  if (waitMs > 0) await sleep(waitMs);
}

let sent = false;
for (let attempt = 1; attempt <= 3 && !sent; attempt++) {
  let s;
  try { s = await session(); }
  catch (e) { log(`попытка ${attempt}: ${e.message}`); if (/логин|проверка/.test(e.message)) fail(e.message); await sleep(20000); continue; }
  if (!s.devs.has(did)) { s.ws.close(); fail(`устройство ${did} не найдено в учётной записи`); }

  if (dry) {
    const fr = await waitFrame(s, () => true, 15000);
    s.ws.close();
    log(fr ? `проверка: вход есть, связь с генератором есть, режим «${MODE_TXT[fr.mode] || fr.mode}»` : 'проверка: вход есть, но генератор не прислал данные за 15 с');
    process.exit(0);
  }

  // Команду шлём сразу: под этим же логином может зайти телефон и выбить нас.
  const sentAt = Date.now();
  s.send({Request: 'dev_click', did, cls: 'CTRL', job: 'BS'});
  sent = true;
  log('команда «Стоп» отправлена');

  const ok = await waitFrame(s, fr => fr.mode === 1 && fr.rts * 1000 >= sentAt - 5000, 120000);
  s.ws.close();
  if (ok) { log('генератор подтвердил: режим «Стоп»'); process.exit(0); }
  if (s.closed) { log('подтверждения не дождались: под этим логином вошли с другого устройства. Проверьте генератор в приложении.'); process.exit(0); }
  fail('генератор не подтвердил «Стоп» за 2 минуты. Проверьте его в приложении.');
}
if (!sent) fail('не удалось войти на сервер Datakom за 3 попытки — команда не отправлена');
