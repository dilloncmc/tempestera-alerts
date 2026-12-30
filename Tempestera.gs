/** Private Google Apps Script project. Configure Script Properties first. */
const API = 'https://api.tibiadata.com/v4/';
const DAY = 86400000;
const utc = t => new Date(t).toISOString().slice(0,16).replace('T',' ');
const keyOf = name => name.trim().toLowerCase();

function install() {
  config_();
  if (!ScriptApp.getProjectTriggers().some(t => t.getHandlerFunction() === 'checkTempestera'))
    ScriptApp.newTrigger('checkTempestera').timeBased().everyMinutes(5).create();
}

function config_() {
  const store = PropertiesService.getScriptProperties();
  const token = (store.getProperty('TELEGRAM_BOT_TOKEN') || '').trim();
  const group = (store.getProperty('TELEGRAM_CHAT_ID') || '').trim();
  const names = [...new Set((store.getProperty('WATCHLIST') || '').split(/[,\n]/).map(keyOf).filter(Boolean))];
  if (!/^\d+:[a-zA-Z0-9_-]+$/.test(token) || !/^-\d+$/.test(group) ||
      !names.length || names.length > 100 || names.some(n => n.length > 40))
    throw Error('Check token, numeric group ID and watchlist (1 to 100 characters).');
  return {store, token, group, names};
}

function fetch_(url, body) {
  const post = body !== undefined;
  for (let attempt=0; attempt < (post ? 1 : 3); attempt++) {
    if (attempt) Utilities.sleep(500 * attempt);
    let status;
    try {
      const r = UrlFetchApp.fetch(url, {muteHttpExceptions:true, followRedirects:false,
        ...(post ? {method:'post', contentType:'application/json', payload:JSON.stringify(body)} : {})});
      status = r.getResponseCode();
      if (status === 200) return JSON.parse(r.getContentText());
    } catch (_) { continue; }
    if (status < 500 && status !== 429) break;
  }
  throw Error(post ? 'Telegram request failed' : 'TibiaData request failed');
}

function tg_(cfg, method, body) {
  const data = fetch_('https://api.telegram.org/bot'+cfg.token+'/'+method, body);
  if (!data.ok) throw Error('Telegram rejected request');
  return data.result;
}

// Write a complete new generation before changing the active pointer.
function save_(store, state) {
  const data = Utilities.base64Encode(JSON.stringify(state), Utilities.Charset.UTF_8);
  if (data.length > 200000) throw Error('Reduce watchlist size before continuing.');
  const slot = store.getProperty('active') === 'A' ? 'B' : 'A';
  const parts = data.match(/.{1,8000}/g);
  const values = {};
  parts.forEach((v,i) => values[slot+i] = v);
  values[slot+'count'] = String(parts.length);
  store.setProperties(values);
  store.setProperty('active',slot);
}

function load_(store) {
  const slot = store.getProperty('active');
  if (!slot) return {};
  const all = store.getProperties();
  const encoded = Array.from({length:Number(all[slot+'count'])}, (_,i)=>all[slot+i]).join('');
  return JSON.parse(Utilities.newBlob(Utilities.base64Decode(encoded)).getDataAsString());
}

function advance_(old, names, data) {
  const w = data.world, t = Date.parse(data.information.timestamp);
  if (w.name !== 'Tempestera' || w.status !== 'online' || !Number.isFinite(t) ||
      !Array.isArray(w.online_players) || w.players_online !== w.online_players.length)
    throw Error('Incomplete world snapshot');
  if (t < old.time) throw Error('Stale snapshot');
  const online = new Map();
  for (const p of w.online_players) {
    const k = keyOf(p.name);
    if (!k || online.has(k) || !Number.isInteger(p.level) || p.level < 1) throw Error('Invalid player');
    online.set(k,p);
  }
  const players = Object.create(null);
  const queue = (old.queue || []).filter(a => names.includes(a.key));
  for (const k of names) {
    const prev = old.players && Object.prototype.hasOwnProperty.call(old.players,k) ? old.players[k] : null;
    const p = online.get(k);
    const record = {name:p?.name || prev?.name || k, level:p?.level || null,
      since:p ? prev?.since || t : null, times:prev?.times || [], xp:prev?.xp || {}};
    if (prev && p && !prev.level) {
      record.times = [...record.times,t].slice(-10);
      queue.push({key:k,text:'"'+p.name+'" has just logged in!'});
    } else if (p && prev && p.level > prev.level) {
      queue.push({key:k,text:'"'+p.name+'" has just reached level '+p.level+'!'});
    }
    players[k] = record;
  }
  const day = Math.floor(t/DAY);
  const reset = day !== old.day || names.some(k=>!old.players || !Object.prototype.hasOwnProperty.call(old.players,k));
  return {time:t,day,players,queue,offset:old.offset || 0, page:reset ? 1 : old.page};
}

function xpStep_(state) {
  if (!state.page) return;
  const h = fetch_(API+'highscores/Tempestera/experience/all/'+state.page).highscores;
  const info = h.highscore_page;
  if (h.world !== 'Tempestera' || h.category !== 'experience' || h.vocation !== 'all' ||
      info.current_page !== state.page || !Number.isInteger(info.total_pages) ||
      info.total_pages < state.page || !h.highscore_list.length) throw Error('Invalid rankings');
  for (const row of h.highscore_list) {
    const k = keyOf(row.name);
    if (Object.prototype.hasOwnProperty.call(state.players,k) && row.world === 'Tempestera' &&
        Number.isSafeInteger(row.value) && row.value >= 0) state.players[k].xp[state.day] = row.value;
  }
  state.page = state.page < info.total_pages && Object.values(state.players).some(p=>p.xp[state.day] == null)
    ? state.page+1 : 0;
}

function gains_(p,s) {
  if (p.xp[s.day] == null) return 'XP 7d / 30d: '+(s.page ? 'pending' : 'unavailable');
  return [7,30].map(n=>{
    const start = Math.min(...Object.keys(p.xp).map(Number).filter(d=>d>=s.day-n));
    const span = s.day-start, diff = p.xp[s.day]-p.xp[start];
    return n+'d XP: '+(!span ? 'collecting' : (diff>=0?'+':'')+diff.toLocaleString('en-US')+
      (span<n?' ('+span+'d only)':''));
  }).join(' • ');
}

function report_(cfg,s) {
  const header = 'Tempestera • Hunted • '+utc(s.time)+' UTC';
  let text = header, failures = 0;
  const deadline = Date.now()+45000;
  function send() { tg_(cfg,'sendMessage',{chat_id:cfg.group,text}); }
  for (const p of Object.values(s.players)) {
    let last = null;
    if (failures < 3 && Date.now()<deadline) {
      try {
        const c = fetch_(API+'character/'+encodeURIComponent(p.name)).character.character;
        if (c.world==='Tempestera' && keyOf(c.name)===keyOf(p.name)) last = Date.parse(c.last_login);
      } catch (_) { failures++; }
    }
    const mins = Math.floor((s.time-p.since)/60000);
    let block = '\n\n'+p.name+' — '+(p.level?'online ~'+Math.floor(mins/60)+'h '+mins%60+'m':'offline');
    block += '\n'+gains_(p,s);
    block += '\nLast login: '+(last ? utc(last) : p.times.length ? utc(p.times[p.times.length-1])+' (observed)' : 'unknown');
    block += '\nObserved logins: '+(p.times.slice().reverse().map(utc).join(', ') || 'none yet');
    if (text.length+block.length>3500) { send(); Utilities.sleep(3200); text = header; }
    text += block;
  }
  send();
}

function checkTempestera() { run_(false); }
function sendHunted() { run_(true); }

function run_(manual) {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(1000)) return;
  try {
    const cfg = config_();
    const old = load_(cfg.store);
    const s = advance_(old.group === cfg.group ? old : {},cfg.names,fetch_(API+'world/Tempestera'));
    s.group = cfg.group;
    for (const p of Object.values(s.players))
      for (const d of Object.keys(p.xp)) if (Number(d)<s.day-30) delete p.xp[d];
    try { xpStep_(s); } catch (_) { console.warn('Will retry XP scan next run'); }
    save_(cfg.store,s);
    for (let i=0; i<10 && s.queue.length; i++) {
      if (i) Utilities.sleep(3200);
      tg_(cfg,'sendMessage',{chat_id:cfg.group,text:s.queue[0].text});
      s.queue.shift();
      save_(cfg.store,s);
    }
    const updates = tg_(cfg,'getUpdates',{offset:s.offset,timeout:1,allowed_updates:['message']});
    let requested = manual, username;
    for (const u of updates) {
      s.offset = Math.max(s.offset,u.update_id+1);
      const msg = u.message;
      if (!msg || String(msg.chat.id)!==cfg.group || msg.from?.is_bot ||
          Date.now()-msg.date*1000>3600000) continue;
      const cmd = /^\/hunted(?:@([a-z0-9_]+))?$/i.exec((msg.text || '').trim());
      if (!cmd) continue;
      if (cmd[1] && !username) username = tg_(cfg,'getMe',{}).username.toLowerCase();
      if (!cmd[1] || cmd[1].toLowerCase()===username) requested = true;
    }
    if (requested) report_(cfg,s);
    if (updates.length) save_(cfg.store,s);
  } finally { lock.releaseLock(); }
}
