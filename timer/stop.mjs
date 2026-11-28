// Таймер выключения генератора: ждёт до STOP_AT и отправляет команду «Стоп» через сервер Datakom.
// Запускается из GitHub Actions (.github/workflows/stop-timer.yml).
// Переменные окружения: DK_USER, DK_PASS (секреты), DID — номер устройства, STOP_AT — Unix-секунды,
// DRY_RUN=true — только войти и проверить связь с генератором, без команды.
// В журнал (он публичный) пишем только номер устройства и результат — без логина, имён и данных.

const WSS = process.env.DK_WSS || 'wss://rm.datakom.com.tr:464'; // DK_WSS — только для проверки на поддельном сервере
const T_DEVM = 1145394765, T_DEV2 = 1145394738;
const MODE_TXT = {1: 'Стоп', 2: 'Ручной', 4: 'Авто', 8: 'Тест'};
const K = process.env.TEST_FAST ? 0.03 : 1;      // ускорение пауз — только для проверки на поддельном сервере
const RETRY_MS = 25 * 60e3 * K;                 // сколько добиваться подтверждения после срабатывания
// GitHub держит задание не дольше 6 часов: длинный таймер ждёт кусками и передаёт эстафету новому заданию.
const CHUNK_MS = Number(process.env.CHUNK_SEC) > 0 ? Number(process.env.CHUNK_SEC) * 1000 : 5 * 3600e3 + 20 * 60e3;
const MAX_TOTAL_MS = 24 * 3600e3 + 10 * 60e3;   // таймер не дольше суток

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
    let iv, t;
    const done = v => { clearInterval(iv); clearTimeout(t); s.listeners = s.listeners.filter(x => x !== fn); resolve(v); };
    const fn = fr => { if (pred(fr)) done(fr); };
    s.listeners.push(fn);
    t = setTimeout(() => done(null), ms);
    iv = setInterval(() => { if (s.closed) done(null); }, 500);
  });
}

/* ===== основной сценарий ===== */
// Передать таймер новому заданию с теми же параметрами (GITHUB_TOKEN может запускать workflow_dispatch).
async function relay(){
  const r = await fetch(`https://api.github.com/repos/${env.GITHUB_REPOSITORY}/actions/workflows/stop-timer.yml/dispatches`, {
    method: 'POST',
    headers: {Authorization: 'Bearer ' + env.GITHUB_TOKEN, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28'},
    body: JSON.stringify({ref: env.GITHUB_REF_NAME || 'main', inputs: Object.assign(
      {did: String(did), stop_at: String(stopAt), dry_run: dry}, env.CHUNK_SEC ? {chunk_sec: String(env.CHUNK_SEC)} : {})}),
  });
  if (!r.ok) fail('не удалось передать таймер новому заданию: GitHub ответил ' + r.status + '. Команда не отправлена.');
  log('таймер передан новому заданию');
}

const waitMs = stopAt * 1000 - Date.now();
if (waitMs > MAX_TOTAL_MS) fail('таймер дольше суток не поддерживается');
if (waitMs < -15 * 60e3 && !dry) fail('время выключения давно прошло — команда не отправлена');
log(`устройство ${did}: выключение в ${new Date(stopAt * 1000).toISOString().slice(11, 16)}Z, осталось ${Math.max(0, Math.round(waitMs / 60000))} мин${dry ? ' (проверка без команды)' : ''}`);
if (waitMs > CHUNK_MS) {
  await sleep(CHUNK_MS);
  await relay();
  process.exit(0);
}
if (waitMs > 0) await sleep(waitMs);

// Добиваемся результата: повторяем вход и проверку, пока не увидим свежие данные генератора в режиме «Стоп».
// Повторную команду шлём, только если генератор на связи и всё ещё не в «Стопе»
// (на D-500 второе нажатие «Стоп» во время охлаждения глушит двигатель сразу).
const deadline = Date.now() + RETRY_MS;
const isFresh = fr => Date.now() / 1000 - fr.rts < 90;
const ago = fr => Math.round((Date.now() / 1000 - fr.rts) / 60) + ' мин';
let everSent = false, lastSend = 0, reason = 'не удалось войти на сервер Datakom', attempt = 0;
while (Date.now() < deadline) {
  attempt++;
  let s;
  try { s = await session(); }
  catch (e) {
    reason = e.message; log(`вход, попытка ${attempt}: ${e.message}`);
    if (/логин|проверка/.test(e.message)) fail(e.message + (everSent ? '' : ' — команда не отправлена'));
    await sleep(30000 * K); continue;
  }
  if (!s.devs.has(did)) { s.ws.close(); fail(`устройство ${did} не найдено в учётной записи`); }

  if (dry) {
    const fr = await waitFrame(s, () => true, 20000 * K);
    s.ws.close();
    log(!fr ? 'проверка: вход есть, но генератор не прислал данные'
      : isFresh(fr) ? `проверка: вход есть, генератор на связи, режим «${MODE_TXT[fr.mode] || fr.mode}»`
      : `проверка: вход есть, но генератор не на связи: последние данные ${ago(fr)} назад`);
    process.exit(0);
  }

  const fr0 = await waitFrame(s, () => true, 20000 * K);
  const fresh0 = !!fr0 && isFresh(fr0);
  if (fresh0 && fr0.mode === 1) { s.ws.close(); log('ГОТОВО: генератор в режиме «Стоп», подтверждено'); process.exit(0); }
  if (!fresh0) log(fr0 ? `генератор не на связи: последние данные ${ago(fr0)} назад` : 'генератор не прислал данные');

  if (!s.closed && (!everSent || (fresh0 && Date.now() - lastSend > 90000 * K))) {
    s.send({Request: 'dev_click', did, cls: 'CTRL', job: 'BS'});
    log(everSent ? `генератор всё ещё в режиме «${MODE_TXT[fr0.mode] || fr0.mode}» — команда «Стоп» отправлена повторно` : 'команда «Стоп» отправлена');
    everSent = true; lastSend = Date.now();
  }

  const ok = await waitFrame(s, fr => fr.mode === 1 && isFresh(fr), 150000 * K);
  const kicked = s.closed; s.ws.close();
  if (ok) { log('ГОТОВО: генератор подтвердил режим «Стоп»'); process.exit(0); }
  if (kicked) {
    reason = 'соединение перебивал вход под этим логином с другого устройства';
    log('соединение перебили (вход под этим логином с другого устройства), повторю через 45 с');
    await sleep(45000 * K);
  } else {
    reason = fresh0 ? 'генератор не перешёл в «Стоп»' : 'генератор не на связи';
    log(reason + ', повторю через 1 мин');
    await sleep(60000 * K);
  }
}
fail(`за ${Math.round(RETRY_MS / 60000)} мин не удалось подтвердить «Стоп»: ${reason}. ${everSent ? 'Команда отправлялась.' : 'Команда не отправлена.'} Проверьте генератор.`);
