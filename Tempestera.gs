/** Private Google Apps Script project. Configure Script Properties first. */
const API = 'https://api.tibiadata.com/v5/';
const DAY = 86400000;
const utc = t => new Date(t).toISOString().slice(0,16).replace('T',' ');
const keyOf = name => name.trim().toLowerCase();

function install() {
  config_(true);
  if (!ScriptApp.getProjectTriggers().some(t => t.getHandlerFunction() === 'checkTempestera'))
    ScriptApp.newTrigger('checkTempestera').timeBased().everyMinutes(5).create();
}

// The guild cache is separate from the manually maintained lists.
function guildNames_(store, refresh) {
  const guild = (store.getProperty('GUILD_NAME') || '').trim();
  if (!guild) return [];
  const cached = JSON.parse(store.getProperty('GUILD_CACHE') || 'null');
  const previous = cached && cached.guild === keyOf(guild) ? cached : null;
  if (refresh) {
    try {
      const response = fetch_(API+'guild/'+encodeURIComponent(guild));
      const data = response.guild;
      const stamp = Date.parse(response.information.timestamp);
      if (data.world !== 'Tempestera' || keyOf(data.name) !== keyOf(guild) ||
          !Number.isFinite(stamp) || (previous && stamp < previous.stamp) ||
          !Array.isArray(data.members) || !data.members.length ||
          data.members.length !== data.members_total) throw Error('Invalid guild response');
      const names = data.members.map(m => m.name.trim());
      if (names.some(n => !n || n.length > 40 || /[,\r\n]/.test(n)) ||
          new Set(names.map(keyOf)).size !== names.length) throw Error('Invalid member list');
      const next = {guild:keyOf(guild), stamp, names};
      if (!previous || stamp !== previous.stamp)
        store.setProperty('GUILD_CACHE',JSON.stringify(next));
      else return previous.names;
      return names;
    } catch (_) {
      console.warn('Guild sync unavailable. Retaining the last verified roster.');
    }
  }
  if (!previous) throw Error('Guild needs a valid initial sync');
  return previous.names;
}

const LIST_KEYS = ['WATCHLIST','BOTTERS','TRASHTALKER'];
const LIST_TAGS = ['[HUNTED]','[BOTTERS]','[TRASHTALKER]'];

function config_(refresh = false) {
  const store = PropertiesService.getScriptProperties();
  const token = (store.getProperty('TELEGRAM_BOT_TOKEN') || '').trim();
  const group = (store.getProperty('TELEGRAM_CHAT_ID') || '').trim();
  const lists = LIST_KEYS.map(k => store.getProperty(k) || '');
  const labels = new Map();
  for (const name of lists.join(',').split(/[,\n]/).map(n=>n.trim())) {
    if (name && name !== '[]') labels.set(keyOf(name), name);
  }
  const guild = (store.getProperty('GUILD_NAME') || '').trim();
  const members = guildNames_(store,refresh);
  for (const name of members) {
    if (!labels.has(keyOf(name))) labels.set(keyOf(name),name);
  }
  const names = [...labels.keys()];
  if (!/^\d+:[a-zA-Z0-9_-]+$/.test(token) || !/^-\d+$/.test(group) ||
      names.length > 100 || names.some(n => n.length > 40))
    throw Error('Check token, numeric group ID and watchlist (0 to 100 characters).');
  const botters = new Set(lists[1].split(/[,\n]/).map(keyOf).filter(Boolean));
  const trashtalkers = new Set(lists[2].split(/[,\n]/).map(keyOf).filter(Boolean));
  return {store, token, group, names, labels, guild, members, botters, trashtalkers};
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
  if (method==='sendMessage' || method==='editMessageText') body=linkedText_(body,cfg.players);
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

// Compare guild membership independently of manual tracking and online status.
// Keep the baseline with the delivery queue, separate from the API cache.
function guildChanges_(previous, cfg) {
  const guild = keyOf(cfg.guild);
  if (!guild || !previous || previous.guild !== guild) return [];
  const before = new Set(previous.members.map(keyOf));
  const after = new Set(cfg.members.map(keyOf));
  const changes = [];
  for (const name of cfg.members) {
    if (!before.has(keyOf(name)))
      changes.push({guild, text:'"'+name+'" has joined '+cfg.guild+'!'});
  }
  for (const name of previous.members) {
    if (!after.has(keyOf(name)))
      changes.push({guild, text:'"'+name+'" has left '+cfg.guild+'!'});
  }
  return changes;
}

function playerTag_(key,botters,trashtalkers) {
  if (trashtalkers?.has(key)) return '[TRASHTALKER] ';
  return botters.has(key)?'[BOTTERS] ':'[HUNTED] ';
}

function huntedSpy_(name,tag) {
  return keyOf(name)==='zukhov' && tag==='[HUNTED] ' ? '[HUNTED SPY]' : '';
}
function loginText_(name,level,botters,trashtalkers) {
  const tag=playerTag_(keyOf(name),botters,trashtalkers);
  const badge=huntedSpy_(name,tag);
  return (badge ? badge+' ' : tag)+'"'+name+'" has just logged in! (Level '+level+')';
}

function advance_(old, names, data, botters = new Set(), trashtalkers = new Set()) {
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
  const queue = (old.queue || []).filter(a => a.control || a.guild || names.includes(a.key));
  // Upgrade pending alerts from before player tags were added.
  for (const item of queue) {
    if (!item.guild && item.text.startsWith('"')) {
      const tag = playerTag_(item.key,botters,trashtalkers);
      item.text = tag+item.text;
      if (item.logout) item.logout.tag = tag;
    }
  }
  for (const k of names) {
    const prev = old.players && Object.prototype.hasOwnProperty.call(old.players,k) ? old.players[k] : null;
    const p = online.get(k);
    const record = {tag:playerTag_(k,botters,trashtalkers),name:p?.name || prev?.name || k, level:p?.level || null,
      since:p ? prev?.since || t : null, times:prev?.times || [], xp:prev?.xp || {},
      voc:vocation_(p?.vocation)||prev?.voc,world:prev?.world||'Tempestera',candidate:prev?.candidate,
      lastLevel:p?.level || prev?.level || prev?.lastLevel,
      levels:prev?.levels || {}, gs:prev?.gs || {}, gsCheck:prev?.gsCheck};
    if (prev && p && !prev.level) {
      record.times = [...record.times,t].slice(-10);
      // Freeze the preceding session before the new login can supply any XP.
      const queued = queue.find(a=>a.key===k && a.logout && a.logout.end===prev.lastExit);
      const prior = lastSession_(prev,true,queued?.logout);
      queue.push({key:k,text:loginText_(p.name,p.level,botters,trashtalkers)+offlineDuration_(prev,t)+
        '\nLast session: '+prior});
    } else if (p && prev && p.level > prev.level) {
      queue.push({key:k,text:record.tag+'"'+p.name+'" has just reached level '+p.level+'!'});
    }
    players[k] = record;
  }
  const day = Math.floor(t/DAY);
  const reset = day !== old.day || names.some(k=>!old.players || !Object.prototype.hasOwnProperty.call(old.players,k));
  return {time:t,day,players,queue,offset:old.offset || 0, page:reset ? 1 : old.page};
}

// Rankings are cached. Compare two snapshots, never the two daily XP totals.
function sessionTotals_(state, keys) {
  const values = new Map();
  if (!keys.length) return values;
  const base = API+'highscores/Tempestera/experience/all/';
  function read(r,page) {
    if (r.getResponseCode()!==200) return 0;
    const data = JSON.parse(r.getContentText()), h = data.highscores;
    const when = Date.parse(data.information.timestamp)-60000*h.highscore_age;
    if (h.world!=='Tempestera' || h.category!=='experience' || h.vocation!=='all' ||
        h.highscore_page.current_page!==page || !Number.isInteger(h.highscore_age) ||
        h.highscore_age<0 || !Number.isFinite(when) || !Array.isArray(h.highscore_list)) return 0;
    for (const row of h.highscore_list) {
      const key = keyOf(row.name);
      if (keys.includes(key) && row.world==='Tempestera' && Number.isSafeInteger(row.value) &&
          row.value>=0 && (!values.has(key) || values.get(key).when<when))
        values.set(key,{value:row.value,when,page});
    }
    return Math.min(20,h.highscore_page.total_pages);
  }
  const pages = new Set([1]);
  for (const k of keys) if (state.players[k].rankPage) pages.add(state.players[k].rankPage);
  let count = 0;
  function scan(list) {
    if (!list.length) return;
    const replies = UrlFetchApp.fetchAll(list.map(n=>({url:base+n,muteHttpExceptions:true,followRedirects:false})));
    replies.forEach((r,i)=>{
      try { count = Math.max(count,read(r,list[i])); } catch (_) {}
    });
  }
  try {
    scan([...pages]);
    if (values.size<keys.length)
      scan(Array.from({length:count},(_,i)=>i+1).filter(n=>!pages.has(n)));
  } catch (_) { console.warn('Session rankings unavailable'); }
  return values;
}

function sessionXp_(session,total,final) {
  const elapsed = session.end-session.start;
  const hours = elapsed/3600000;
  const estimate = value => (value>0?'+':'')+value.toLocaleString('en-US')+' (estimate)';
  let xp, rate;
  if (session.base && total && total.when>session.base.when && total.when>=session.start &&
      (total.value!==session.base.value || final)) {
    const diff = total.value-session.base.value;
    xp = estimate(diff);
    if (hours>0) rate = estimate(Math.round(diff/hours) || 0);
  } else if (session.base && !final) {
    xp = rate = 'awaiting ranking update';
  } else {
    xp = levelRange_(session.startLevel,session.endLevel);
    if (hours>0) rate = levelRange_(session.startLevel,session.endLevel,hours);
  }
  return xp+'\nXP/hour: '+(hours>0 ? rate : 'unavailable');
}

function completedSession_(session,total,final) {
  const minutes = Math.max(0, Math.round((session.end-session.start)/60000));
  const duration = minutes ? '~'+Math.floor(minutes/60)+'h '+minutes%60+'m' : 'under 1m';
  return duration+(session.partial?' (observed only)':'')+
    '\nNet session XP: '+sessionXp_(session,total,final);
}

function logoutText_(session,total,final) {
  const level = session.endLevel ? ' (Level '+session.endLevel+')' : '';
  return (session.tag || '[HUNTED] ')+'"'+session.name+'" has just logged out!'+level+'\nOnline: '+
    completedSession_(session,total,final);
}

function lastSession_(p,atLogin=false,queuedLogout=null) {
  if (p.lastLogin>p.lastExit) return 'not recorded yet';
  const edit=queuedLogout || p.pendingEdit;
  if (atLogin && edit && edit.end===p.lastExit)
    return completedSession_(edit,edit.total,true);
  if (p.lastSession) return p.lastSession;
  if (edit && edit.end===p.lastExit) return completedSession_(edit,edit.total,edit.final);
  // Older snapshots kept observed transition times but no completed XP samples.
  const start=p.times[p.times.length-1];
  if (Number.isFinite(start) && start<p.lastExit)
    return completedSession_({start,end:p.lastExit},null,true);
  return 'not recorded yet';
}

function sessions_(s, old) {
  const keys = [], now = s.time;
  for (const [k,p] of Object.entries(s.players)) {
    const prev = old.players?.[k];
    p.rankPage = prev?.rankPage;
    p.lastExit = prev?.lastExit;
    p.lastSession = prev?.lastSession;
    p.pendingEdit = prev?.pendingEdit;
    if (p.pendingEdit && !p.pendingEdit.tag) p.pendingEdit.tag = p.tag;
    if (p.level) {
      for (const item of s.queue) if (item.logout && item.key===k) {
        item.text = logoutText_(item.logout,item.logout.total,true);
        delete item.logout;
      }
      p.session = prev?.session || {start:p.since,startLevel:p.level,partial:!prev || !!prev.level};
      if (!p.session.checked || (!p.session.base && now-p.session.start<15*60000)) keys.push(k);
    } else if (prev?.level) {
      p.lastExit = now;
      keys.push(k);
    }
    if (p.pendingEdit && !p.pendingEdit.final && !p.level && now>=p.pendingEdit.retry) keys.push(k);
  }
  const totals = sessionTotals_(s,[...new Set(keys)]);
  for (const [k,p] of Object.entries(s.players)) {
    const prev = old.players?.[k], total = totals.get(k);
    if (total) p.rankPage = total.page;
    if (p.level && !p.session.base) {
      p.session.checked = true;
      if (total && total.when >= (p.lastExit || 0) && total.when<=p.session.start+5*60000 &&
          p.session.start-total.when<=2*3600000) p.session.base = total;
    }
    if (!p.level && prev?.level) {
      const session = {...(prev.session || {start:prev.since,partial:true}),tag:p.tag,end:now,endLevel:prev.level,name:prev.name};
      const final = !session.base || (total && total.when>=now);
      p.lastSession = completedSession_(session,total,final);
      const text = logoutText_(session,total,final);
      const item = {key:k,text};
      if (!final) item.logout = {...session,total,retry:now+10*60000};
      s.queue.push(item);
    }
    const edit = p.pendingEdit;
    if (!edit || ((!p.level || edit.final) && now<edit.retry)) continue;
    // Stop at the next login so later hunting never counts toward this session.
    if (!edit.final && !p.level && total && (!edit.total || total.when>edit.total.when)) edit.total=total;
    edit.final = !!(edit.final || p.level || now-edit.end>=2*3600000 || edit.total?.when>=edit.end);
    edit.retry = now+10*60000;
    if (edit.end===p.lastExit) p.lastSession = completedSession_(edit,edit.total,edit.final);
    edit.due = true;
  }
}

function updateLogout_(cfg,s) {
  for (const p of Object.values(s.players)) {
    const e = p.pendingEdit;
    if (!e?.due) continue;
    e.due = false;
    const text = logoutText_(e,e.total,e.final);
    if (text!==e.text) {
      try {
        tg_(cfg,'editMessageText',{chat_id:cfg.group,message_id:e.id,text});
        e.text = text;
      } catch (_) {
        if (s.time-e.end<3*3600000) continue;
      }
    }
    if (e.final) delete p.pendingEdit;
  }
}

function xpStep_(state) {
  if (!state.page || !Object.keys(state.players).length) return;
  const h = fetch_(API+'highscores/Tempestera/experience/all/'+state.page).highscores;
  const info = h.highscore_page;
  if (h.world !== 'Tempestera' || h.category !== 'experience' || h.vocation !== 'all' ||
      info.current_page !== state.page || !Number.isInteger(info.total_pages) ||
      info.total_pages < state.page || !h.highscore_list.length) throw Error('Invalid rankings');
  for (const row of h.highscore_list) {
    const k = keyOf(row.name);
    if (Object.prototype.hasOwnProperty.call(state.players,k) && row.world === 'Tempestera' &&
        Number.isSafeInteger(row.value) && row.value >= 0) {
      state.players[k].xp[state.day] = row.value;
      state.players[k].rankPage = state.page;
    }
  }
  state.page = state.page < info.total_pages && Object.values(state.players).some(p=>p.xp[state.day] == null)
    ? state.page+1 : 0;
}

function minXp_(l) {
  return 100*((l-1)*(l-2)*(l-3)/6+l-1);
}

function signed_(x) {
  return (x>=0?'+':'')+x.toLocaleString('en-US');
}

function levelRange_(a,b,hours=1) {
  if (!a || !b) return 'unavailable';
  // Round outward to preserve the possible range at hourly rates.
  const low = Math.floor((minXp_(b)-minXp_(a+1)+1)/hours);
  const high = Math.ceil((minXp_(b+1)-1-minXp_(a))/hours);
  if (a===b) return '±'+high.toLocaleString('en-US')+' (level bounds)';
  return signed_(low)+' to '+signed_(high)+' (level bounds)';
}

function parseGuildXp_(html,name,now) {
  const title = html.match(/<title>([^<]+?) - [^<]+ \(Tempestera\) \| GuildStats\.eu<\/title>/i);
  if (!title || keyOf(title[1])!==keyOf(name)) return null;
  const text = html.replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi,' ')
    .replace(/<[^>]+>/g,' ').replace(/&nbsp;|\s+/g,' ').replace(/\s+/g,' ');
  const m = text.match(/Compare character Level (\d+) [^()]{1,120}exp to level (\d+) \(([\d,]+) exp\)/);
  const date = text.match(/Character Update: (\d{4}-\d\d-\d\d) (\d\d:\d\d) (CEST|CET)\b/);
  if (!m || !date) return null;
  const when = Date.parse(date[1]+'T'+date[2]+(date[3]==='CET'?'+01:00':'+02:00'));
  const l = Number(m[1]), value = Number(m[3].replace(/,/g,''));
  if (!Number.isFinite(when) || when>now || now-when>2*DAY || l<1 || Number(m[2])!==l+1 ||
      !Number.isSafeInteger(value) || value<minXp_(l) || value>=minXp_(l+1)) return null;
  return {day:Math.floor(when/DAY),value};
}

function guildXp_(s,keys,cycle) {
  let found=0;
  for (const k of keys) {
    const p=s.players[k];
    p.gsCheck=cycle;
    try {
      const r=UrlFetchApp.fetch('https://guildstats.eu/character/'+encodeURIComponent(p.name).replace(/%20/g,'+'),
        {muteHttpExceptions:true,followRedirects:false});
      const code=r.getResponseCode(), html=r.getContentText();
      if ([403,429,503].includes(code) || /<title>Just a moment|cf-chl-mitigated/i.test(html)) {
        s.gsPause=s.time+DAY;
        console.warn('GuildStats access limited. Paused for 24 hours.');
        break;
      }
      if (code!==200) continue;
      const sample=parseGuildXp_(html,p.name,s.time);
      if (sample) {
        if (!p.gs) p.gs={};
        p.gs[sample.day]=sample.value;
        found++;
      }
    } catch (_) { console.warn('GuildStats profile unavailable'); }
  }
  return found;
}

function auditXpSources() {
  const lock=LockService.getScriptLock();
  lock.waitLock(15000);
  try {
    const cfg=config_(), s=load_(cfg.store);
    if (s.group!==cfg.group || !s.players) throw Error('Run checkTempestera first');
    const keys=Object.keys(s.players), ranked=sessionTotals_(s,keys);
    const cycle=Math.floor((s.time-23*3600000)/DAY);
    if (!(s.gsPause>s.time)) guildXp_(s,keys.filter(k=>s.players[k].gsCheck!==cycle),cycle);
    save_(cfg.store,s);
    const covered=keys.filter(k=>Object.keys(s.players[k].gs || {}).some(d=>Number(d)>=s.day-1));
    const extra=covered.filter(k=>!ranked.has(k)).length;
    console.log('Players '+keys.length+', TibiaData '+ranked.size+', recent GuildStats '+covered.length+
      ', additional '+extra+', level fallback '+(keys.length-ranked.size-extra)+'. No messages sent.');
  } finally { lock.releaseLock(); }
}

function gains_(p,s) {
  return [7,30].map(n=>{
    let best=null;
    for (const [history,source] of [[p.xp,''],[p.gs,'GuildStats'],[p.levels,'levels']]) {
      const days=Object.keys(history || {}).map(Number).filter(d=>d<=s.day);
      const end=Math.max(...days);
      if (end<s.day-(source==='GuildStats'?2:0)) continue;
      const start=Math.min(...days.filter(d=>d>=end-n)), span=end-start;
      if (!span) continue;
      const range=source==='levels';
      if (best && (range || best.span>=span)) continue;
      const notes=[];
      if (source && !range) notes.push(source+' through '+utc(end*DAY).slice(0,10));
      if (span<n) notes.push(span+'d only');
      const value=range?levelRange_(history[start],history[end]):signed_(history[end]-history[start]);
      best={span,text:value+(notes.length?' ('+notes.join(', ')+')':'')};
    }
    return n+'d XP: '+(best?best.text:'collecting');
  }).join(' • ');
}

// The death record holds the level before any death penalty. Assists are separate.
function deathText_(name,d,tag = '[HUNTED] ') {
  const names = [];
  for (const k of Array.isArray(d.killers) ? d.killers : []) {
    if (!k || typeof k.name !== 'string' || !k.name.trim()) continue;
    const summon = typeof k.summon === 'string' ? k.summon.trim() : '';
    names.push(k.name.trim() + (summon ? ' (summon: '+summon+')' : ''));
  }
  const reason = typeof d.reason === 'string' && d.reason.trim() ? d.reason.trim() : 'Killer unknown.';
  const detail = names.length ? 'Killed by '+[...new Set(names)].join(', ')+'.' : reason;
  return (tag+'"'+name+'" died at level '+d.level+'. '+detail).slice(0,4000);
}

function readDeaths_(s,k,data,now) {
  const p = s.players[k], c = data.character;
  if (c.world!=='Tempestera' || keyOf(c.name)!==k) return false;
  p.voc=vocation_(c.vocation)||p.voc;
  // Keep p.level reserved for online status and session transitions.
  if (p.level==null && Number.isSafeInteger(c.level) && c.level>0) {
    p.profileLevel = p.lastLevel = c.level;
    if (p.levels) p.levels[s.day] = c.level;
  }
  const last = Date.parse(c.last_login);
  if (Number.isFinite(last)) p.lastLogin = last;
  if (data.deaths != null && !Array.isArray(data.deaths)) return false;
  const seen = new Set(p.deathSeen);
  const rows = (data.deaths || []).filter(d=>d && Number.isSafeInteger(d.level) && d.level>0)
    .map(d=>({d,t:Date.parse(d.time)})).filter(r=>r.t>p.deathStart && r.t<=now)
    .sort((a,b)=>a.t-b.t);
  for (const {d,t} of rows) {
    if (seen.has(t)) continue;
    seen.add(t);
    const text=deathText_(p.name||c.name,d,p.tag);
    s.queue.push({key:k,text});
    s.recentDeaths=[...(s.recentDeaths||[]),{t,text:text.slice(0,270)}]
      .sort((a,b)=>b.t-a.t).slice(0,10);
  }
  p.deathSeen = [...seen];
  return true;
}

function checkDeaths_(s,old,feed) {
  const now = Date.now(), keys = Object.keys(s.players);
  if (!keys.length) return;
  for (const k of keys) {
    const p = s.players[k], prev = old.players && old.players[k];
    // Start at enrollment even if the first API request fails.
    p.deathStart = Math.max(prev?.deathStart || now, now-31*DAY);
    p.deathSeen = (prev?.deathSeen || []).filter(t=>t>p.deathStart);
    p.lastLogin = prev?.lastLogin || null;
  }
  let ok=0;
  for (const k of keys) {
    const data=feed.profiles.get(k);
    if (!data) continue;
    try {
      if (keyOf(data.character.name)===k) {
        if (!old.players?.[k]) s.players[k].world=data.character.world;
        s.players[k].voc=vocation_(data.character.vocation)||s.players[k].voc;
      }
      if (readDeaths_(s,k,data,Date.now())) ok++;
    } catch (_) {}
  }
  s.checked=ok;
  console.log('Tempestera profiles: '+ok+'/'+keys.length+'.');
}

function playerGroups_(cfg,s) {
  const groups = new Map(LIST_TAGS.map(tag=>[tag,[]]));
  for (const [key,p] of Object.entries(s.players))
    groups.get(playerTag_(key,cfg.botters,cfg.trashtalkers).trim()).push(p);

  return groups;
}

function activeTotals_(s) {
  // Only an active session with a ranking baseline can use a fresh total.
  const keys = Object.keys(s.players).filter(k=>s.players[k].level && s.players[k].session?.base);
  return sessionTotals_(s,keys);
}

function activeSessionText_(p,s,totals) {
  const session = {start:p.since,...p.session,end:s.time,endLevel:p.level};
  const xp = sessionXp_(session,totals.get(keyOf(p.name)),false);
  return (session.partial?' (observed only)':'')+'\nNet session XP: '+xp;
}

function onlinePages_(cfg,s,totals=activeTotals_(s)) {
  const pages = [];
  let text = '';
  for (const [tag,players] of playerGroups_(cfg,s)) {
    const online = players.filter(p=>p.level);
    if (!online.length) continue;
    const title = tag+' • '+online.length+' online';
    let heading = (text?'\n\n':'')+title;
    for (const p of online) {
      const mins = Math.max(0,Math.floor((s.time-p.since)/60000));
      const duration = mins ? '~'+Math.floor(mins/60)+'h '+mins%60+'m' : 'under 1m';
      const line = '\n'+p.name+' — Level '+p.level+' • '+duration+activeSessionText_(p,s,totals);
      if (text.length+heading.length+line.length>3000) {
        pages.push(text);
        text = '';
        heading = title+(heading?'':' (continued)');
      }
      text += heading+line;
      heading = '';
    }
  }
  pages.push(text || 'No tracked players are online on Tempestera.');
  return pages;
}

function testOnlineReport() {
  const cfg=config_(), s=load_(cfg.store);
  if (s.group!==cfg.group || !s.players) throw Error('Run checkTempestera first');
  const pages=onlinePages_(cfg,s);
  const rows=pages.join('\n').split('\n');
  const lines=rows.filter(line=>line.includes(' — Level '));
  if (rows.filter(line=>line.startsWith('Net session XP: ')).length!==lines.length)
    throw Error('Missing session XP');
  const sample=onlinePages_({botters:new Set()},{time:600000,players:{
    sample:{name:'Sample',level:102,since:0,session:{startLevel:100}}
  }});
  if (!sample[0].includes('Net session XP: +495,101 to +1,485,399 (level bounds)') ||
      !sample[0].includes('XP/hour: +2,970,606 to +8,912,394 (level bounds)'))
    throw Error('Session XP fallback failed');
  const online=Object.values(s.players).filter(p=>p.level);
  if (pages.some(page=>page.length>3500) || lines.length!==online.length ||
      online.some(p=>!lines.some(line=>line.startsWith(p.name+' — Level '+p.level+' • '))))
    throw Error('Online report failed');
  console.log('Online report passed for '+online.length+' online out of '+Object.keys(s.players).length+'. No messages sent.');
}

function knownExit_(p,now) {
  return Number.isFinite(p.lastExit) && p.lastExit<=now && !(p.lastLogin>p.lastExit);
}

function offlineDuration_(p,now) {
  const known=knownExit_(p,now);
  const start=known ? p.lastExit : p.offlineSince;
  const minutes=Math.floor((now-start)/60000);
  let duration='unknown';
  if (Number.isFinite(start) && minutes>=0) {
    const days=Math.floor(minutes/1440);
    duration=minutes ? '~'+(days?days+'d ':'')+Math.floor(minutes/60)%24+'h '+minutes%60+'m' : 'under 1m';
  }
  return (known?'\nOffline for: ':'\nObserved offline for: ')+duration;
}

function offlineText_(p,now) {
  const last=knownExit_(p,now) ? utc(p.lastExit)+' UTC (observed)' : 'not recorded yet';
  return '\nLast logout: '+last+offlineDuration_(p,now);
}

function reportLevel_(p) {
  if (p.level || p.profileLevel) return String(p.level || p.profileLevel);
  const history = p.levels || {};
  const cached = p.lastLevel || history[Math.max(...Object.keys(history).map(Number))];
  return cached ? cached+' (last known)' : 'unknown';
}

function reportPages_(cfg,s,totals=activeTotals_(s)) {
  const header = 'Tempestera • '+utc(s.time)+' UTC';
  const pages = [];
  const groups = playerGroups_(cfg,s);
  for (const [tag,players] of groups) {
    if (!players.length) continue;
    // Stable sort preserves roster order among players with the same status.
    players.sort((a,b)=>Number(!!b.level)-Number(!!a.level));
    const online = players.filter(p=>p.level).length;
    const title = tag+' • '+online+'/'+players.length+' online\n'+header;
    let text = title;
    for (const p of players) {
      const last = p.lastLogin;
      const mins = Math.floor((s.time-p.since)/60000);
      let block = '\n\n'+p.name+' — Level '+reportLevel_(p)+' • '+(p.level?'online ~'+Math.floor(mins/60)+'h '+mins%60+'m':'offline');
      if (!p.level && p.world && p.world!=='Tempestera') block+=' • '+p.world;
      if (p.level) block += activeSessionText_(p,s,totals);
      else block += offlineText_(p,s.time)+'\nLast session: '+lastSession_(p);
      block += '\n'+gains_(p,s);
      block += '\nLast login: '+(last ? utc(last) : p.times.length ? utc(p.times[p.times.length-1])+' (observed)' : 'unknown');
      block += '\nObserved logins: '+(p.times.slice().reverse().map(utc).join(', ') || 'none yet');
      if (text.length+block.length>3150) {
        pages.push(text);
        text = title+' (continued)';
      }
      text += block;
    }
    pages.push(text);
  }
  return pages.length ? pages : [header+'\nNo characters on the watchlist yet.'];
}

function summaryPage_(s,command) {
  if (command==='deaths') {
    const rows=(s.recentDeaths||[]).map(d=>utc(d.t)+' UTC\n'+d.text);
    return rows.length?'Recent deaths\n\n'+rows.join('\n\n'):'No recent deaths recorded yet.';
  }
  if (command==='toponline') {
    const rows=Object.values(s.players).filter(p=>p.level).sort((a,b)=>a.since-b.since)
      .slice(0,10).map(p=>p.tag+'"'+p.name+'" • ~'+Math.floor((s.time-p.since)/60000)+' min');
    return rows.length?'Longest current sessions\n'+rows.join('\n'):'No active sessions.';
  }
  if (command==='topxp') {
    const rows=[];
    for (const p of Object.values(s.players)) {
      for (const [history,day] of [[p.xp,s.day],[p.gs,s.day],[p.gs,s.day-1]]) {
        if (history?.[day]==null || history[day-7]==null) continue;
        rows.push({p,day,diff:history[day]-history[day-7]});
        break;
      }
    }
    const top=rows.sort((a,b)=>b.diff-a.diff).slice(0,10)
      .map(({p,day,diff})=>p.tag+'"'+p.name+'" • '+signed_(diff)+' through '+utc(day*DAY).slice(0,10));
    return top.length?'7-day net XP • published totals\n'+top.join('\n'):'Collecting full 7-day XP history.';
  }
  return '';
}

function report_(cfg,s,commands = new Set(['hunted'])) {
  const pages = [];
  let totals;
  for (const command of [...commands].slice(0,6)) {
    if (command==='dashboard') {
      const url=(cfg.store.getProperty('DASHBOARD_URL')||'').trim();
      pages.push(/^https:\/\/script\.google\.com\/macros\/s\/[\w-]+\/exec$/.test(url)
        ? 'Tempestera dashboard\n'+url : 'The dashboard link is not configured yet.');
      continue;
    }
    const summary=summaryPage_(s,command);
    if (summary) {pages.push(summary);continue;}
    if (command==='status') {
      pages.push('Tempestera • '+utc(s.time)+' UTC\nTracked: '+Object.keys(s.players).length+
        ' • Online: '+Object.values(s.players).filter(p=>p.level).length+' • Profiles checked: '+s.checked);
      continue;
    }
    let view=s;
    if (command.startsWith('guild ')) {
      if (!cfg.guild || keyOf(command.slice(6))!==keyOf(cfg.guild)) {
        pages.push('Use /guild followed by the synced guild name.');continue;
      }
      const keys=new Set(cfg.members.map(keyOf));
      const entries=Object.entries(s.players).filter(([k,p])=>keys.has(k) && p.level);
      if (!entries.length) {pages.push('No tracked guild members online.');continue;}
      view={...s,players:Object.fromEntries(entries)};
    }
    if (command.startsWith('player ')) {
      const k=keyOf(command.slice(7));
      if (!Object.prototype.hasOwnProperty.call(s.players,k)) {pages.push('Use /player followed by a tracked name.');continue;}
      view={...s,players:{[k]:s.players[k]}};
    }
    if (command==='longsessions') {
      const entries=Object.entries(s.players).filter(([,p])=>p.level && s.time-p.since>=LONG_HOURS[0]*3600000);
      if (!entries.length) {pages.push('No active sessions of 6 hours or more.');continue;}
      view={...s,players:Object.fromEntries(entries)};
    }
    if (!totals) totals=activeTotals_(s);
    pages.push(...(command.startsWith('guild ')||['online','longsessions'].includes(command)?onlinePages_(cfg,view,totals):reportPages_(cfg,view,totals)));
  }
  pages.forEach((text,i)=>{
    if (i) Utilities.sleep(3200);
    tg_(cfg,'sendMessage',{chat_id:cfg.group,text});
  });
}

function testHuntedReport() {
  const cfg=config_(), s=load_(cfg.store);
  if (s.group!==cfg.group || !s.players) throw Error('Run checkTempestera first');
  const sample={name:'Sample',level:100,since:0,times:[],xp:{},
    session:{start:0,base:{value:1000,when:0}}};
  const preview=reportPages_({botters:new Set()},{time:1800000,day:0,players:{sample}},
    new Map([['sample',{value:2500,when:1800000}]]));
  if (!preview[0].includes('Net session XP: +1,500 (estimate)\nXP/hour: +3,000 (estimate)'))
    throw Error('Ranked session XP failed');
  const offline={...sample,level:null,lastExit:1800000,lastSession:completedSession_({...sample.session,end:1800000},
    {value:2500,when:1800000},true)};
  const history=reportPages_({botters:new Set()},{time:3600000,day:0,players:{offline}});
  if (!history[0].includes('Last logout: 1970-01-01 00:30 UTC (observed)\nOffline for: ~0h 30m'))
    throw Error('Offline timing failed');
  if (!history[0].includes('Last session: ~0h 30m\nNet session XP: +1,500 (estimate)\nXP/hour: +3,000 (estimate)'))
    throw Error('Last session failed');
  const inactive=Object.values(s.players).filter(p=>!p.level);
  console.log('Observed logout times: '+inactive.filter(p=>knownExit_(p,s.time)).length+'/'+inactive.length+' offline.');
  const pages=reportPages_(cfg,s);
  if (pages.some(page=>page.length>3500)) throw Error('Report page too long');
  for (const [key,p] of Object.entries(s.players)) {
    const matches=pages.filter(page=>page.includes('\n\n'+p.name+' — '));
    if (matches.length!==1 || !matches[0].startsWith(playerTag_(key,cfg.botters,cfg.trashtalkers)))
      throw Error('Report grouping failed');
    const entry=matches[0].split('\n\n'+p.name+' — ')[1].split('\n\n')[0];
    if (!entry.startsWith('Level '+reportLevel_(p)+' • ')) throw Error('Missing player level');
    const hasStats=!!p.level || lastSession_(p)!=='not recorded yet';
    if (entry.includes('\nLast logout: ')===!!p.level ||
        entry.includes('\nLast session: ')===!!p.level ||
        entry.includes('\nNet session XP: ')!==hasStats || entry.includes('\nXP/hour: ')!==hasStats)
      throw Error('Report session XP failed');
  }
  for (const tag of LIST_TAGS) {
    const section=pages.filter(page=>page.startsWith(tag));
    if (/ • offline[\s\S]* • online ~/.test(section.join('\n'))) throw Error('Report order failed');
    if (section.length) console.log(section[0].split('\n')[0]+' across '+section.length+' message(s).');
  }
  const roster=Object.values(s.players);
  console.log('Current levels: '+roster.filter(p=>p.level || p.profileLevel).length+'/'+roster.length+
    '. Report grouping and order passed. No messages sent.');
}

function checkTempestera() { run_(false); }
function sendHunted() { run_(true); }

function run_(manual) {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(1000)) return;
  try {
    let cfg = config_(true);
    const saved = load_(cfg.store);
    const old = saved.group === cfg.group ? saved : {};
    const guild = keyOf(cfg.guild);
    old.queue=old.queue||[];
    const feed=rosterProfiles_(cfg,old);
    cfg=identities_(cfg,old,feed.profiles);
    const changes = guildChanges_(old.roster,cfg);
    old.queue = (old.queue || []).filter(a => !a.guild || a.guild === guild).concat(changes);
    old.roster = {guild, members:cfg.members};
    // Preserve transitions even if the separate world feed is down.
    if (changes.length || old.queue.length) save_(cfg.store,old);
    const s = advance_(old,cfg.names,fetch_(API+'world/Tempestera'),cfg.botters,cfg.trashtalkers);
    s.roster = old.roster;
    s.group = cfg.group;
    for (const k of cfg.names) if (!s.players[k].level) s.players[k].name = cfg.labels.get(k);
    for (const p of Object.values(s.players))
      for (const history of [p.xp,p.levels,p.gs])
        for (const d of Object.keys(history)) if (Number(d)<s.day-32) delete history[d];
    sessions_(s,old);
    s.recentDeaths=old.recentDeaths||[];
    checkDeaths_(s,old,feed);
    cfg.players=s.players;
    milestones_(s);
    for (const [k,p] of Object.entries(s.players)) {
      if (p.level) continue;
      const prior=old.players?.[k]?.offlineSince;
      // A newer login may reveal an entire session missed between polls.
      p.offlineSince=Number.isFinite(prior) && !(p.lastLogin>prior) ? prior : s.time;
    }
    try { xpStep_(s); } catch (_) { console.warn('Will retry XP scan next run'); }
    for (const p of Object.values(s.players)) if (p.level) p.levels[s.day] = p.level;
    // Stagger daily reads after the evening GuildStats refresh.
    const cycle = Math.floor((s.time-23*3600000)/DAY);
    s.gsPause = old.gsPause || 0;
    if (s.gsPause<=s.time) {
      const due = Object.keys(s.players).filter(k=>s.players[k].gsCheck!==cycle);
      if (due.length) guildXp_(s,due.slice(0,1),cycle);
    }
    updateLogout_(cfg,s);
    save_(cfg.store,s);
    for (let i=0; i<10 && s.queue.length; i++) {
      if (i) Utilities.sleep(3200);
      const item = s.queue[0];
      const sent = tg_(cfg,'sendMessage',{chat_id:cfg.group,text:item.text});
      if (item.logout && sent?.message_id)
        s.players[item.key].pendingEdit = {...item.logout,id:sent.message_id,text:item.text};
      s.queue.shift();
      save_(cfg.store,s);
    }
    const updates = tg_(cfg,'getUpdates',{offset:s.offset,timeout:1,allowed_updates:['message']});
    const requested = new Set(manual ? ['hunted'] : []);
    let username;
    const actions=[];
    for (const u of updates) {
      if (!Number.isSafeInteger(u.update_id) || u.update_id<s.offset) continue;
      s.offset = Math.max(s.offset,u.update_id+1);
      const msg = u.message;
      if (!msg || String(msg.chat.id)!==cfg.group || msg.from?.is_bot ||
          Date.now()-msg.date*1000>3600000) continue;
      const cmd = /^\/(hunted|online|dashboard|addhunted|addbotter|addtrashtalker|remove|longsessions|status|player|guild|toponline|topxp|deaths)(?:@([a-z0-9_]+))?(?: +(.+))?$/i.exec((msg.text || '').trim());
      if (!cmd) continue;
      if (cmd[2] && !username) username = tg_(cfg,'getMe',{}).username.toLowerCase();
      if (cmd[2] && cmd[2].toLowerCase()!==username) continue;
      const action=cmd[1].toLowerCase(),arg=(cmd[3]||'').trim();
      if (['addhunted','addbotter','addtrashtalker','remove'].includes(action)) {
        if (Number.isFinite(msg.date) && msg.from?.id && u.update_id>=(old.offset||0))
          actions.push({msg,cmd:action,arg});
      } else if (action==='player'||action==='guild') requested.add(action+' '+arg);
      else if (!arg) requested.add(action);
    }
    adminCommands_(cfg,s,actions);
    if (updates.length) save_(cfg.store,s);
    if (actions.length) {
      while (s.queue[0]?.control) {
        tg_(cfg,'sendMessage',{chat_id:cfg.group,text:s.queue[0].text});
        s.queue.shift();
        save_(cfg.store,s);
        if (s.queue[0]?.control) Utilities.sleep(3200);
      }
    }
    if (requested.size) report_(cfg,s,requested);
  } finally { lock.releaseLock(); }
}

// Non-sending diagnostic. Does not read or change the live player history.
function verifyTempestera() {
  const world = fetch_(API+'world/Tempestera');
  const sample = advance_({}, ['sample'], world);
  xpStep_(sample);
  const store = PropertiesService.getScriptProperties();
  const key = 'probe_'+Utilities.getUuid();
  try {
    store.setProperty(key, 'ok');
    if (store.getProperty(key) !== 'ok') throw Error('Storage check failed');
  } finally { store.deleteProperty(key); }
  console.log('World, XP rankings and private storage passed.');
  if (!['TELEGRAM_BOT_TOKEN','TELEGRAM_CHAT_ID','WATCHLIST'].every(k => store.getProperty(k))) {
    console.log('Telegram configuration incomplete. No messages sent.');
    return;
  }
  const cfg = config_();
  const me = tg_(cfg,'getMe',{});
  const chat = tg_(cfg,'getChat',{chat_id:cfg.group});
  if (!me.is_bot || !['group','supergroup'].includes(chat.type)) throw Error('Check group and bot.');
  if (tg_(cfg,'getWebhookInfo',{}).url) throw Error('Webhook active. Use a dedicated bot.');
  console.log('Bot identity, group access and polling configuration passed. No messages sent.');
}

function testMonitor() {
  const prefix = 'test_' + Utilities.getUuid() + '_';
  const props = PropertiesService.getScriptProperties();
  const store = {
    getProperty: k => props.getProperty(prefix + k),
    setProperty: (k,v) => props.setProperty(prefix + k,v),
    setProperties: o => Object.keys(o).forEach(k => props.setProperty(prefix + k,o[k])),
    getProperties: () => {
      const out = {};
      props.getKeys().filter(k=>k.startsWith(prefix)).forEach(k=>out[k.slice(prefix.length)]=props.getProperty(k));
      return out;
    }
  };
  try {
    const step = (prev,lv,n) => advance_(prev,['test knight'],{
      information:{timestamp:new Date((40+n)*86400000).toISOString()},
      world:{name:'Tempestera',status:'online',players_online:lv?1:0,
        online_players:lv?[{name:'Test Knight',level:lv}]:[]}});
    const base = step({},0,0);
    base.players['test knight'].lastExit=base.time;
    base.players['test knight'].lastSession=completedSession_(
      {start:0,end:1800000,base:{value:1000,when:0}},{value:2500,when:1800000},true);
    const login = step(base,101,1);
    const state = step(step(login,101,2),102,3);
    if (state.queue.length!==2 || state.queue[0].text!=='[HUNTED] "Test Knight" has just logged in! (Level 101)\nOffline for: ~1d 0h 0m\nLast session: ~0h 30m\nNet session XP: +1,500 (estimate)\nXP/hour: +3,000 (estimate)' ||
        state.queue[1].text!=='[HUNTED] "Test Knight" has just reached level 102!' || state.players['test knight'].times.length!==1)
      throw Error('Alert detection failed');
    state.players['test knight'].xp={13:100,36:200,43:500};
    state.sample='x'.repeat(10000);
    save_(store,base); save_(store,state);
    const restored=load_(store);
    if (restored.sample.length!==10000 || restored.queue.length!==2 ||
        gains_(restored.players['test knight'],restored)!=='7d XP: +300 • 30d XP: +400') throw Error('History failed');
    console.log('Login, duplicate suppression, level, XP and multi-part storage passed.');
  } finally {
    props.getKeys().filter(k=>k.startsWith(prefix)).forEach(k=>props.deleteProperty(k));
  }
  verifyTempestera();
}

function testTrackedLogins() {
  const cfg = config_();
  const targets = [...cfg.labels.values()];
  if (!targets.length) throw Error('No tracked players');
  const fake = (prev,rows,n) => advance_(prev,cfg.names,{
    information:{timestamp:new Date(n*60000).toISOString()},
    world:{name:'Tempestera',status:'online',players_online:rows.length,online_players:rows}},cfg.botters,cfg.trashtalkers);
  const rows = targets.map(name=>({name,level:100}));
  const first = fake({},[],1);
  for (const p of Object.values(first.players)) p.offlineSince=first.time;
  const login = fake(first,rows,2);
  const repeat = fake(login,rows,3);
  if (!loginText_('Zukhov',705,new Set(),new Set()).startsWith('[HUNTED SPY] "Zukhov" has just logged in!') ||
      !loginText_('Other',100,new Set(),new Set()).startsWith('[HUNTED] ')) throw Error('Login tag mismatch');
  const expected = new Set(targets.map(n=>loginText_(n,100,cfg.botters,cfg.trashtalkers)+'\nObserved offline for: ~0h 1m\nLast session: not recorded yet'));
  if (repeat.queue.length!==expected.size || !repeat.queue.every(a=>expected.delete(a.text)) || expected.size)
    throw Error('Login alert test failed');
  console.log('Verified exact login text and duplicate suppression for '+targets.length+' tracked entries. No messages sent.');
}


function verifyGuildSync() {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(5000)) throw Error('Monitor busy');
  try {
    const cfg = config_(true);
    const names = guildNames_(cfg.store,false);
    const state = load_(cfg.store);
    const tracked = Object.keys(state.players || {});
    const matches = tracked.length===cfg.names.length && tracked.every(k=>cfg.labels.has(k));
    console.log('Guild members: '+names.length+'. Unique players: '+cfg.names.length+
      '. Saved monitor matches: '+matches+'.');
  } finally { lock.releaseLock(); }
}

function testGuildAlerts() {
  const cfg = config_();
  const saved = load_(cfg.store);
  const baseline = {guild:'example', members:['Existing','Leaving']};
  const sample = {guild:'Example', members:['existing','Joining']};
  const messages = guildChanges_(baseline,sample).map(a=>a.text);
  if (messages.length!==2 || messages[0]!=='"Joining" has joined Example!' ||
      messages[1]!=='"Leaving" has left Example!' ||
      guildChanges_(null,sample).length ||
      guildChanges_({guild:'example',members:sample.members},sample).length)
    throw Error('Guild notification test failed');
  if (!saved.roster || saved.roster.guild!==keyOf(cfg.guild) || guildChanges_(saved.roster,cfg).length)
    throw Error('Guild baseline not synchronized');
  console.log('Join, leave and duplicate tests passed. Saved roster: '+saved.roster.members.length+
    '. Pending guild notices: '+saved.queue.filter(a=>a.guild).length+'. No messages sent.');
}


function testDeathAlerts() {
  const s = {players:{sample:{deathStart:1000,deathSeen:[]}},queue:[]};
  const data = {character:{name:'Sample',world:'Tempestera'},deaths:[
    {time:new Date(500).toISOString(),level:70,killers:[{name:'Old'}]},
    {time:new Date(2000).toISOString(),level:72,killers:[{name:'Knight'},{name:'dragon'}]}]};
  readDeaths_(s,'sample',data,3000);
  readDeaths_(s,'sample',data,3000);
  if (s.queue.length!==1 || s.queue[0].text!=='[HUNTED] "Sample" died at level 72. Killed by Knight, dragon.')
    throw Error('Death message or deduplication failed');
  const state = load_(config_().store);
  const count = Object.values(state.players).filter(p=>p.deathStart).length;
  console.log('Level, killers, history and duplicate tests passed. Death monitoring initialized for '+count+' players. No messages sent.');
}


function testLogoutAlerts() {
  const example = {tag:'[BOTTERS] ',name:'Sample',endLevel:82,start:60000,end:5460000,base:{value:1000,when:0}};
  const text = logoutText_(example,{value:1250,when:5460000},true);
  if (!text.startsWith('[BOTTERS] "Sample" has just logged out! (Level 82)') || !text.includes('~1h 30m') || !text.includes('+250 (estimate)') ||
      !text.includes('XP/hour: +167 (estimate)') ||
      !logoutText_(example,example.base,false).includes('awaiting') ||
      !logoutText_(example,example.base,true).includes('unavailable'))
    throw Error('Logout format failed');
  const state = load_(config_().store);
  const keys = Object.keys(state.players);
  const totals = sessionTotals_(state,keys);
  console.log('Logout format and stale data checks passed. Ranked characters: '+totals.size+
    '/'+keys.length+'. No messages sent.');
}

// Shared character feed for identity, vocation, last login, level and deaths.
function rosterProfiles_(cfg,old) {
  const keys=cfg.names.slice();
  const profiles=new Map();
  // Keep up to four extra lookups for guild departures and renames.
  for (const n of old.roster?.members || []) {
    const k=keyOf(n);
    if (!cfg.labels.has(k) && keys.length<cfg.names.length+4) keys.push(k);
  }
  // Finish every batch in this run, even if an earlier batch fails.
  for (let i=0;i<keys.length;i+=50) try {
    const batch=keys.slice(i,i+50);
    const results=UrlFetchApp.fetchAll(batch.map(k=>({
      url:API+'character/'+encodeURIComponent(cfg.labels.get(k)||old.players?.[k]?.name||k),
      muteHttpExceptions:true,followRedirects:false
    })));
    results.forEach((r,i)=>{
      try {
        if (r.getResponseCode()!==200) return;
        const data=JSON.parse(r.getContentText()).character,c=data.character;
        if (validName_(c.name) && typeof c.world==='string' && /^[a-z]+$/i.test(c.world))
          profiles.set(batch[i],data);
      } catch (_) {}
    });
  } catch (_) { console.warn('Character batch unavailable'); }
  return {profiles};
}

function validName_(n) {
  return typeof n==='string' && /^[A-Za-z][A-Za-z '-]{0,39}$/.test(n) && n===n.trim();
}

function manualLists_(store) {
  return LIST_KEYS.map(k=>(store.getProperty(k)||'').split(/[,\n]/)
    .map(n=>n.trim()).filter(n=>n && n!=='[]'));
}

function writeLists_(store,lists) {
  const values={};
  lists.forEach((names,i)=>{
    const unique=new Map(names.map(n=>[keyOf(n),n]));
    values[LIST_KEYS[i]]=[...unique.values()].join(',');
  });
  store.setProperties(values);
}

function identities_(cfg,old,profiles) {
  if (!old.players) return cfg;
  const lists=manualLists_(cfg.store), guild=keyOf(cfg.guild);
  const current=new Set(cfg.members.map(keyOf));
  const players=new Map(Object.entries(old.players));
  let changed=false;
  for (const [query,data] of [...profiles]) {
    const c=data.character, next=keyOf(c.name);
    const aliases=Array.isArray(c.former_names)?c.former_names.filter(validName_).map(keyOf):[];
    if (query!==next && !aliases.includes(query)) continue;
    const prior=query!==next?query:aliases.find(k=>players.has(k) && !current.has(k) &&
      !profiles.has(k) && old.roster?.members.some(n=>keyOf(n)===k));
    if (prior && prior!==next && players.has(prior) && !players.has(next)) {
      const p=players.get(prior), before=p.name;
      const manual=lists.some(list=>list.some(n=>keyOf(n)===prior));
      if (!manual && !current.has(next)) {
        if (guild) old.queue.push({guild,text:'"'+before+'" changed name to '+c.name+' and left '+cfg.guild+'.'});
        continue;
      }
      for (const list of lists) for (let i=0;i<list.length;i++)
        if (keyOf(list[i])===prior) list[i]=c.name;
      if (current.has(next) && old.roster)
        old.roster.members=old.roster.members.map(n=>keyOf(n)===prior?c.name:n);
      for (const a of old.queue) if (a.key===prior) a.key=next;
      old.queue.push({key:next,text:playerTag_(prior,cfg.botters,cfg.trashtalkers)+'"'+c.name+'" was formerly known as '+before+'.'});
      players.delete(prior); players.set(next,p); p.name=c.name;
      profiles.set(next,data);
      changed=true;
    }
    const p=players.get(next);
    if (!p) continue;
    const world=p.world || 'Tempestera';
    if (world===c.world) { delete p.candidate; continue; }
    const confirmed=Array.isArray(c.former_worlds) && c.former_worlds.includes(world);
    if (p.candidate!==c.world && !confirmed && cfg.labels.has(next)) {
      p.candidate=c.world;
      continue;
    }
    {
      delete p.candidate;
      const item=cfg.labels.has(next) || prior && lists.flat().some(n=>keyOf(n)===next)
        ? {key:next} : {guild};
      old.queue.push({...item,text:playerTag_(prior||next,cfg.botters,cfg.trashtalkers)+'"'+c.name+'" transferred from '+world+' to '+c.world+'.'});
      p.world=c.world;
    }
  }
  if (changed) {
    old.players=Object.fromEntries(players);
    writeLists_(cfg.store,lists);
    cfg=config_();
  }
  return cfg;
}

function vocation_(name) {
  const codes={'Elite Knight':'EK','Royal Paladin':'RP','Master Sorcerer':'MS','Elder Druid':'ED',
    'Exalted Monk':'EM',Knight:'K',Paladin:'P',Sorcerer:'S',Druid:'D',Monk:'M',None:'NV'};
  return Object.prototype.hasOwnProperty.call(codes,name)?codes[name]:'';
}

function profileUrl_(name,gs=false) {
  return (gs?'https://guildstats.eu/character/':'https://www.tibia.com/community/?subtopic=characters&name=')+
    encodeURIComponent(name).replace(/%20/g,'+');
}

// Telegram offsets and JS string lengths both count UTF-16 code units.
function linkedText_(body,players) {
  if (!players || !body.text) return body;
  let text='',from=0;
  const entities=[];
  const re=/^(?:\[(?:HUNTED(?: SPY)?|BOTTERS|TRASHTALKER)\] )?"([^"\n]+)"|^([^\n]+?) — Level /gm;
  let match;
  while ((match=re.exec(body.text))) {
    const name=match[1]||match[2],k=keyOf(name);
    if (!validName_(name) || !Object.prototype.hasOwnProperty.call(players,k)) continue;
    const p=players[k], start=match.index+match[0].indexOf(name,match[1]?match[0].indexOf('"')+1:0);
    text+=body.text.slice(from,start);
    entities.push({type:'text_link',offset:text.length,length:name.length,url:profileUrl_(name)});
    from=start+name.length+(match[1]?1:0);
    text+=body.text.slice(start,from);
    if (p.voc) {
      text+=' · '+p.voc+' · ';
      entities.push({type:'text_link',offset:text.length,length:2,url:profileUrl_(name,true)});
      text+='GS';
    }
  }
  if (!entities.length) return body;
  return {...body,text:text+body.text.slice(from),entities,link_preview_options:{is_disabled:true}};
}

const LONG_HOURS=[6,8,12,16];
function milestones_(s) {
  for (const [key,p] of Object.entries(s.players)) {
    if (!p.level || !p.session) continue;
    const reached=LONG_HOURS.filter(h=>s.time-p.since>=h*3600000).pop();
    if (!reached || reached<=(p.session.milestone||0)) continue;
    p.session.milestone=reached;
    s.queue.push({key,text:p.tag+'"'+p.name+'" has been online for at least '+reached+'h (Level '+p.level+').'});
  }
}

function isAdmin_(admins,msg) {
  return Number.isSafeInteger(msg.from?.id) && !msg.from.is_bot && !msg.sender_chat &&
    !msg.forward_origin && !msg.via_bot && Array.isArray(admins) &&
    admins.some(a=>a.user?.id===msg.from.id && !a.user.is_bot && ['creator','administrator'].includes(a.status));
}

function changeWatch_(cfg,command,arg) {
  if (!validName_(arg)) return 'Usage: /'+command+' Character Name';
  const lists=manualLists_(cfg.store), key=keyOf(arg);
  const members=new Set(cfg.members.map(keyOf));
  if (command==='remove') {
    if (!lists.some(list=>list.some(n=>keyOf(n)===key)))
      return members.has(key)?'Guild members stay tracked until they leave.':'No matching manual entry.';
    writeLists_(cfg.store,lists.map(list=>list.filter(n=>keyOf(n)!==key)));
    return 'Removed '+arg+' from manual lists.'+(members.has(key)?' Guild tracking continues.':'');
  }
  let c;
  try { c=fetch_(API+'character/'+encodeURIComponent(arg)).character.character; } catch (_) {}
  if (!c || !validName_(c.name) || keyOf(c.name)!==key || c.world!=='Tempestera')
    return 'Could not verify that exact character on Tempestera. No change.';
  const roster=new Set([...members,...lists.flat().map(keyOf),key]);
  if (roster.size>100) return 'Tracking limit reached. No change.';
  const dest=command==='addtrashtalker'?2:command==='addbotter'?1:0;
  const next=lists.map(list=>list.filter(n=>keyOf(n)!==key));
  next[dest].push(c.name);
  writeLists_(cfg.store,next);
  return LIST_TAGS[dest]+' '+c.name+' saved. Monitoring updates next check.';
}

function adminCommands_(cfg,s,updates) {
  if (!updates.length) return;
  let admins;
  try { admins=tg_(cfg,'getChatAdministrators',{chat_id:cfg.group}); }
  catch (_) { console.warn('Administrator lookup failed. Roster unchanged.'); return; }
  for (const {msg,cmd,arg} of updates.filter(x=>isAdmin_(admins,x.msg)).slice(0,8)) {
    const text=changeWatch_(cfg,cmd,arg);
    s.queue.push({control:true,text});
  }
}


// Public web releases must contain only the read-only dashboard functions.
// Never send the backing state, identifiers, or bot credentials to the page.
function dashboardData() {
  const store=PropertiesService.getScriptProperties();
  const cache=typeof CacheService==='undefined'?null:CacheService.getScriptCache();
  const prior=cache?.get('publicRosterSoundV1');
  if (prior) return JSON.parse(prior);
  const s=load_(store);
  if (!s.players || s.group!==store.getProperty('TELEGRAM_CHAT_ID').trim()) throw Error('No current snapshot');
  const rows=Object.entries(s.players).map(([k,p])=>({
    name:p.name,level:reportLevel_(p),voc:p.voc||'—',world:p.world||'Tempestera',
    list:p.tag==='[TRASHTALKER] '?'Trashtalker':p.tag==='[BOTTERS] '?'Botters':'Hunted',online:!!p.level,
    minutes:p.level?Math.max(0,Math.floor((s.time-p.since)/60000)):null,
    offline:p.level?'':offlineText_(p,s.time).trim(),
    last:p.level?'':lastSession_(p),xp:gains_(p,s),login:p.lastLogin?utc(p.lastLogin)+' UTC':'Unknown',
    tibia:profileUrl_(p.name),gs:profileUrl_(p.name,true)
  }));
  // Only observed transitions. Do not publish individual login histories.
  const logins=Object.values(s.players).flatMap(p=>p.times||[]).filter(t=>t>=s.time-DAY).sort((a,b)=>a-b);
  const result={time:s.time,rows,logins};
  try {cache?.put('publicRosterSoundV1',JSON.stringify(result),30);} catch (_) {}
  return result;
}

function testOperations() {
  const cfg=config_(), data=dashboardData();
  const admins=tg_(cfg,'getChatAdministrators',{chat_id:cfg.group});
  if (!Array.isArray(admins)||!admins.some(a=>a.status==='creator'||a.status==='administrator'))
    throw Error('No administrators verified');
  const first=data.rows.find(r=>r.voc!=='—');
  if (!first) throw Error('Vocations unavailable');
  const linked=linkedText_({text:'"'+first.name+'" test'},{[keyOf(first.name)]:first});
  if (linked.entities?.length!==2) throw Error('Link verification failed');
  console.log('Dashboard rows '+data.rows.length+', vocations '+data.rows.filter(r=>r.voc!=='—').length+
    '. Admin lookup and both profile links passed. No messages sent.');
}

function doGet() {
  return HtmlService.createHtmlOutput(DASHBOARD_HTML).setTitle('Tempestera')
    .addMetaTag('viewport','width=device-width, initial-scale=1');
}

const DASHBOARD_HTML = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><style>
*{box-sizing:border-box}body{margin:0;background:#0b111b;color:#ecf1fb;font:15px/1.55 system-ui,sans-serif}
main{max-width:1110px;margin:auto;padding:38px 24px}header,section,nav,.top,.left,.tools{display:flex;align-items:center;gap:12px;flex-wrap:wrap}
header,.top{justify-content:space-between}
h1{font-size:clamp(28px,4vw,42px);line-height:1.1;margin:8px 0 12px;letter-spacing:-1.5px}#stamp,small,.muted{color:#9bafc7}
section{margin:26px 0 24px;display:grid;grid-template-columns:repeat(5,1fr)}
article,details,.panel{border:1px solid #263448;background:#121c2b;border-radius:14px}
article{padding:16px 20px;color:#a9bdd6}strong{display:block;font-size:32px;line-height:1.3;color:#edf4ff;font-variant-numeric:tabular-nums}
.green,.on{color:#55e1b0}.amber{color:#ffc269}.blue{color:#89bbff}.pink{color:#ffa2bb}
button,select,input{font:inherit;color:inherit;background:#162335;border:1px solid #334661;padding:9px 13px;border-radius:9px;max-width:100%}
button,summary,select{cursor:pointer}button:hover,button[aria-pressed=true]{background:#224879;border-color:#71a9ea}
input{flex:1;min-width:155px}nav{margin-bottom:18px;gap:7px}#count{font-size:13px;margin:12px 0}
details{margin:7px 0;overflow:hidden}details[open]{border-color:#536a86}summary{padding:15px 18px;display:grid;grid-template-columns:minmax(170px,2fr) 1fr 1fr 1fr 1fr 16px;gap:12px;align-items:center}
summary::-webkit-details-marker{display:none}summary:after{content:'+';color:#9ab3cf;font-size:19px}details[open] summary:after{content:'−'}
summary:hover{background:#192639}.badge{font-size:11px;letter-spacing:1px;text-transform:uppercase;font-weight:700}
b{overflow-wrap:anywhere}.detail{background:#0e1826;border-top:1px solid #263448;padding:16px 18px;display:grid;grid-template-columns:1fr 1fr;gap:16px;color:#bcd0e5;font-size:14px}
.detail div{white-space:pre-line}a{color:#99c4ff;text-underline-offset:4px}.tools{grid-column:1/-1}.panel{padding:26px;text-align:center}
@media(max-width:960px){section{grid-template-columns:repeat(3,1fr)}}
@media(max-width:710px){main{padding:24px 14px}section{grid-template-columns:1fr 1fr;gap:8px}article:first-child{grid-column:1/-1}article{padding:12px;font-size:13px}summary{grid-template-columns:1fr 1fr auto;gap:6px;padding:12px}summary b{grid-column:1/3}summary:after{display:none}.detail{grid-template-columns:1fr}input{flex-basis:100%}button,select{font-size:14px;padding:8px}}
#muteSound{min-width:132px}#muteSound[aria-pressed="true"]{color:#bed2ea;background:#162335;border-color:#334661}
</style></head><body><main>
<header><div><h1>Tempestera</h1>
<div id="stamp" role="status">Loading the latest check…</div></div><div class="tools"><button id="muteSound" aria-pressed="false">Mute alerts</button><button id="refresh">↻ Refresh</button></div></header>
<section><article>Online now<strong id="now" class="green">—</strong></article>
<article>Hunted online<strong id="hun" class="blue">—</strong></article>
<article>Trashtalker online<strong id="talk" class="amber">—</strong></article>
<article>Botters online<strong id="bot" class="pink">—</strong></article>
<article>Online 6h+<strong id="long" class="amber">—</strong></article></section>
<nav aria-label="Roster filters"><button data-mode="All" aria-pressed="true">All</button><button data-mode="Online">Online</button><button data-mode="Hunted">Hunted</button><button data-mode="Botters">Botters</button><button data-mode="Trashtalker">Trashtalker</button><button data-mode="Long">6h+</button>
<input type="search" id="q" aria-label="Search players" placeholder="Name or vocation">
<select id="sort" aria-label="Sort players"><option>Online first</option><option>Level</option><option>Name</option></select></nav>
<div id="count" class="muted"></div><div id="rows"></div>
</main>
<script>
const el=id=>document.getElementById(id);
let snapshot,mode='All',busy=false;
// Audio stays local to the visitor. Do not announce the initial roster.
const toggle=el('muteSound');
const loginMp3=[
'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'
].join('');
let source=null,decoded=null;
let muted=false,playing=false,pending=0,watermark=null,generation=0,context=null;
try{muted=localStorage.getItem('tempestera-muted')==='1'}catch(_){}
function showMute(){
  toggle.textContent=muted?'Unmute alerts':'Mute alerts';
  toggle.setAttribute('aria-pressed',String(muted));
}
function noteLogins(s){
  if(!Number.isFinite(s.time) || (watermark!==null && s.time<=watermark))return;
  if(watermark!==null && !muted)
    pending+=(s.logins||[]).filter(t=>t>watermark && t<=s.time).length;
  watermark=s.time;
  playNext();
}
function unlock(){
  if(muted || !window.AudioContext)return;
  if(!context)context=new window.AudioContext();
  if(context.state==='suspended')context.resume().catch(()=>{});
}
async function playNext(){
  if(muted || playing || !pending)return;
  playing=true;
  pending--;
  const id=generation;
  try{
    unlock();
    if(!context || context.state!=='running')throw Error('Audio blocked');
    if(!decoded)decoded=context.decodeAudioData(Uint8Array.from(atob(loginMp3),c=>c.charCodeAt(0)).buffer);
    const buffer=await decoded;
    if(id!==generation)return;
    source=context.createBufferSource();
    source.buffer=buffer;
    // Direct output at unity gain.
    source.connect(context.destination);
    source.onended=()=>{
      if(id!==generation)return;
      source=null;playing=false;playNext();
    };
    source.start();
  }catch(_){
    if(id!==generation)return;
    decoded=null;playing=false;muted=true;pending=0;showMute();
  }
}
toggle.onclick=()=>{
  muted=!muted;
  try{localStorage.setItem('tempestera-muted',muted?'1':'0')}catch(_){}
  if(muted){
    generation++;pending=0;
    if(source){source.stop();source=null}
    playing=false;
    if(context)context.suspend().catch(()=>{});
  }else unlock();
  showMute();
};
showMute();
document.addEventListener('pointerdown',unlock);
document.addEventListener('keydown',unlock);
document.addEventListener('visibilitychange',()=>{if(!document.hidden)refresh()});
function make(type,text,cls){
  const node=document.createElement(type);node.textContent=text||'';node.className=cls||'';return node;
}
function draw(){
  if(!snapshot)return;
  const rows=snapshot.rows,live=rows.filter(r=>r.online);
  el('now').textContent=live.length+' / '+rows.length;
  el('hun').textContent=live.filter(r=>r.list==='Hunted').length;
  el('talk').textContent=live.filter(r=>r.list==='Trashtalker').length;
  el('bot').textContent=live.filter(r=>r.list==='Botters').length;
  el('long').textContent=live.filter(r=>r.minutes>=360).length;
  const query=el('q').value.toLowerCase().trim(),sort=el('sort').value;
  const visible=rows.filter(r=>(mode==='All'||r.list===mode||mode==='Online'&&r.online||mode==='Long'&&r.minutes>=360)
    &&(r.name+' '+r.voc).toLowerCase().includes(query));
  visible.sort((a,b)=>(sort==='Level'?(parseInt(b.level)||0)-(parseInt(a.level)||0):sort==='Name'?0:
    Number(b.online)-Number(a.online)||b.minutes-a.minutes)||a.name.localeCompare(b.name));
  el('count').textContent=visible.length+' of '+rows.length+' players';
  const opened=new Set(Array.from(document.querySelectorAll('details[open]'),n=>n.dataset.name));
  const box=el('rows');box.replaceChildren();
  if(!visible.length)box.append(make('div','No players match these filters.','panel'));
  for(const r of visible){
    const d=make('details'),line=make('summary'),detail=make('div','','detail');
    d.dataset.name=r.name;d.open=opened.has(r.name);
    const badge=r.list==='Hunted' && r.name.trim().toLowerCase()==='zukhov'?'[HUNTED SPY]':r.list;
    line.append(make('b',r.name),make('span',badge,'badge '+(r.list==='Hunted'?'blue':r.list==='Trashtalker'?'amber':'pink')),
      make('span','Lv. '+r.level+' · '+r.voc,'muted'),make('span',r.online?'● Online':r.world!=='Tempestera'?r.world:'Offline',r.online?'on':'muted'),
      make('span',r.online?Math.floor(r.minutes/60)+'h '+r.minutes%60+'m':(r.offline.split('\\n')[1]||'').split(': ').pop(),r.minutes>=360?'amber':'muted'));
    detail.append(make('div','Last login: '+r.login+'\\n'+(r.online?'Online since approximately '+new Date(snapshot.time-r.minutes*60000).toISOString().slice(0,16).replace('T',' ')+' UTC':r.offline)),
      make('div',(r.online?'':'Last session: '+r.last+'\\n')+r.xp.replace(' • ','\\n')));
    const tools=make('div','','tools');
    for(const [label,url] of [['Tibia profile ↗',r.tibia],['GuildStats ↗',r.gs]]){
      const link=make('a',label);link.href=url;link.target='_blank';link.rel='noopener noreferrer';tools.append(link);
    }
    detail.append(tools);d.append(line,detail);box.append(d);
  }
}
function refresh(){
  if(busy)return;busy=true;el('refresh').disabled=true;
  function done(){busy=false;el('refresh').disabled=false}
  google.script.run.withFailureHandler(()=>{done();el('stamp').textContent='Refresh failed. Try again.'})
    .withSuccessHandler(s=>{done();snapshot=s;const stale=Date.now()-s.time>900000;
      el('stamp').style.color=stale?'#ffc269':'#9bafc7';
      el('stamp').textContent=(stale?'Delayed · ':'Last check · ')+new Date(s.time).toISOString().slice(0,16).replace('T',' ')+' UTC';draw();noteLogins(s)}).dashboardData();
}
document.querySelectorAll('[data-mode]').forEach(b=>b.onclick=()=>{mode=b.dataset.mode;
  document.querySelectorAll('[data-mode]').forEach(x=>x.setAttribute('aria-pressed',String(x===b)));draw()});
el('q').oninput=draw;el('sort').onchange=draw;el('refresh').onclick=refresh;
refresh();setInterval(()=>{if(!document.hidden || !muted)refresh()},60000);
</script></body></html>`;
