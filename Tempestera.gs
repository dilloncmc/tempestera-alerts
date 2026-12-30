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

// The guild cache is separate from both manually maintained lists.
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

function config_(refresh = false) {
  const store = PropertiesService.getScriptProperties();
  const token = (store.getProperty('TELEGRAM_BOT_TOKEN') || '').trim();
  const group = (store.getProperty('TELEGRAM_CHAT_ID') || '').trim();
  const lists = ['WATCHLIST','BOTTERS'].map(k => store.getProperty(k) || '');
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
  return {store, token, group, names, labels, guild, members, botters};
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

function playerTag_(key,botters) {
  return botters.has(key)?'[BOTTERS] ':'[HUNTED] ';
}

function loginText_(name,level,botters) {
  return playerTag_(keyOf(name),botters)+'"'+name+'" has just logged in! (Level '+level+')';
}

function advance_(old, names, data, botters = new Set()) {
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
      const tag = playerTag_(item.key,botters);
      item.text = tag+item.text;
      if (item.logout) item.logout.tag = tag;
    }
  }
  for (const k of names) {
    const prev = old.players && Object.prototype.hasOwnProperty.call(old.players,k) ? old.players[k] : null;
    const p = online.get(k);
    const record = {tag:playerTag_(k,botters),name:p?.name || prev?.name || k, level:p?.level || null,
      since:p ? prev?.since || t : null, times:prev?.times || [], xp:prev?.xp || {},
      voc:vocation_(p?.vocation)||prev?.voc,world:prev?.world||'Tempestera',candidate:prev?.candidate,
      lastLevel:p?.level || prev?.level || prev?.lastLevel,
      levels:prev?.levels || {}, gs:prev?.gs || {}, gsCheck:prev?.gsCheck};
    if (prev && p && !prev.level) {
      record.times = [...record.times,t].slice(-10);
      // Freeze the preceding session before the new login can supply any XP.
      const queued = queue.find(a=>a.key===k && a.logout && a.logout.end===prev.lastExit);
      const prior = lastSession_(prev,true,queued?.logout);
      queue.push({key:k,text:loginText_(p.name,p.level,botters)+offlineDuration_(prev,t)+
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
  s.deathCursor=feed.cursor;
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
  const groups = new Map([['[HUNTED]',[]],['[BOTTERS]',[]]]);
  for (const [key,p] of Object.entries(s.players))
    groups.get(playerTag_(key,cfg.botters).trim()).push(p);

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
    if (matches.length!==1 || !matches[0].startsWith(playerTag_(key,cfg.botters)))
      throw Error('Report grouping failed');
    const entry=matches[0].split('\n\n'+p.name+' — ')[1].split('\n\n')[0];
    if (!entry.startsWith('Level '+reportLevel_(p)+' • ')) throw Error('Missing player level');
    const hasStats=!!p.level || lastSession_(p)!=='not recorded yet';
    if (entry.includes('\nLast logout: ')===!!p.level ||
        entry.includes('\nLast session: ')===!!p.level ||
        entry.includes('\nNet session XP: ')!==hasStats || entry.includes('\nXP/hour: ')!==hasStats)
      throw Error('Report session XP failed');
  }
  for (const tag of ['[HUNTED]','[BOTTERS]']) {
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
    const s = advance_(old,cfg.names,fetch_(API+'world/Tempestera'),cfg.botters);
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
      const cmd = /^\/(hunted|online|addhunted|addbotter|remove|longsessions|status|player|guild|toponline|topxp|deaths)(?:@([a-z0-9_]+))?(?: +(.+))?$/i.exec((msg.text || '').trim());
      if (!cmd) continue;
      if (cmd[2] && !username) username = tg_(cfg,'getMe',{}).username.toLowerCase();
      if (cmd[2] && cmd[2].toLowerCase()!==username) continue;
      const action=cmd[1].toLowerCase(),arg=(cmd[3]||'').trim();
      if (['addhunted','addbotter','remove'].includes(action)) {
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
    world:{name:'Tempestera',status:'online',players_online:rows.length,online_players:rows}},cfg.botters);
  const rows = targets.map(name=>({name,level:100}));
  const first = fake({},[],1);
  for (const p of Object.values(first.players)) p.offlineSince=first.time;
  const login = fake(first,rows,2);
  const repeat = fake(login,rows,3);
  const expected = new Set(targets.map(n=>loginText_(n,100,cfg.botters)+'\nObserved offline for: ~0h 1m\nLast session: not recorded yet'));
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
  const keys=cfg.names, start=(old.deathCursor || 0)%Math.max(keys.length,1);
  const batch=keys.slice(start).concat(keys.slice(0,start)).slice(0,48);
  const profiles=new Map();
  for (const n of old.roster?.members || []) {
    const k=keyOf(n);
    if (!cfg.labels.has(k) && batch.length<52) batch.push(k);
  }
  if (batch.length) try {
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
  return {profiles,cursor:(start+Math.min(48,keys.length))%Math.max(keys.length,1)};
}

function validName_(n) {
  return typeof n==='string' && /^[A-Za-z][A-Za-z '-]{0,39}$/.test(n) && n===n.trim();
}

function manualLists_(store) {
  return ['WATCHLIST','BOTTERS'].map(k=>(store.getProperty(k)||'').split(/[,\n]/)
    .map(n=>n.trim()).filter(n=>n && n!=='[]'));
}

function writeLists_(store,lists) {
  const values={};
  lists.forEach((names,i)=>{
    const unique=new Map(names.map(n=>[keyOf(n),n]));
    values[i?'BOTTERS':'WATCHLIST']=[...unique.values()].join(',');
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
      old.queue.push({key:next,text:playerTag_(prior,cfg.botters)+'"'+c.name+'" was formerly known as '+before+'.'});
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
      old.queue.push({...item,text:playerTag_(prior||next,cfg.botters)+'"'+c.name+'" transferred from '+world+' to '+c.world+'.'});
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
  const re=/^(?:\[(?:HUNTED|BOTTERS)\] )?"([^"\n]+)"|^([^\n]+?) — Level /gm;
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
  const dest=command==='addbotter'?1:0;
  const next=lists.map(list=>list.filter(n=>keyOf(n)!==key));
  next[dest].push(c.name);
  writeLists_(cfg.store,next);
  return (dest?'[BOTTERS] ':'[HUNTED] ')+c.name+' saved. Monitoring updates next check.';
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
    list:p.tag==='[BOTTERS] '?'Botters':'Hunted',online:!!p.level,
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
  return HtmlService.createHtmlOutput(DASHBOARD_HTML).setTitle('Tempestera • Lambo Alerts')
    .addMetaTag('viewport','width=device-width, initial-scale=1');
}

const DASHBOARD_HTML = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><style>
*{box-sizing:border-box}body{margin:0;background:#0b111b;color:#ecf1fb;font:15px/1.55 system-ui,sans-serif}
main{max-width:1110px;margin:auto;padding:38px 24px}header,section,nav,.top,.left,.tools{display:flex;align-items:center;gap:12px;flex-wrap:wrap}
header,.top{justify-content:space-between}.brand{color:#8bbcff;font-size:12px;font-weight:700;letter-spacing:2px}
h1{font-size:clamp(28px,4vw,42px);line-height:1.1;margin:8px 0 12px;letter-spacing:-1.5px}#stamp,small,.muted{color:#9bafc7}
section{margin:26px 0 24px;display:grid;grid-template-columns:repeat(4,1fr)}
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
footer{margin-top:25px;font-size:13px;color:#91a5bf}
@media(max-width:710px){main{padding:24px 14px}section{grid-template-columns:1fr 1fr;gap:8px}article{padding:12px;font-size:13px}summary{grid-template-columns:1fr 1fr auto;gap:6px;padding:12px}summary b{grid-column:1/3}summary:after{display:none}.detail{grid-template-columns:1fr}input{flex-basis:100%}button,select{font-size:14px;padding:8px}}
#soundBox{position:sticky;top:0;z-index:5;display:flex;gap:20px;align-items:center;border:1px solid #30445c;border-radius:14px;background:#101c2d;padding:12px;margin-top:20px}
#ytFrame{width:356px;height:201px;flex-shrink:0}#ytFrame iframe{display:block;border:0}
#soundBox h2{font-size:18px;margin:0 0 4px}#soundStatus{font-size:14px;color:#9bafc7;margin:8px 0 14px}
#soundBox button{font-size:14px;margin:3px 4px 3px 0}#testSound{background:#235388}
button:disabled{opacity:.6;cursor:default}
@media(max-width:760px){#soundBox{display:block;padding:10px}#ytFrame{width:100%;max-width:356px;height:200px;margin:0 auto 8px}#soundBox h2{display:none}#soundStatus{margin:2px 0}#soundBox button{font-size:13px}}
@media(max-height:660px){#soundBox{position:static}}
</style></head><body><main>
<header><div><div class="brand">LAMBO ALERTS &nbsp; / &nbsp; PUBLIC</div><h1>Tempestera</h1>
<div id="stamp" role="status">Loading the latest check…</div></div><button id="refresh">↻ Refresh</button></header>
<aside id="soundBox" aria-label="Login sound"><div id="ytFrame"><div id="ytLogin"></div></div>
<div><h2>Login alerts</h2><a href="https://www.youtube.com/watch?v=xjjdbsIjWgg" target="_blank" rel="noopener noreferrer">Let’s Get It ↗</a>
<div id="soundStatus" role="status">Connecting to YouTube…</div>
<button id="testSound" disabled>Test sound · 100%</button><button id="muteSound">Mute alerts</button></div></aside>
<section><article>Online now<strong id="now" class="green">—</strong></article>
<article>Hunted online<strong id="hun" class="blue">—</strong></article>
<article>Botters online<strong id="bot" class="pink">—</strong></article>
<article>Online 6h+<strong id="long" class="amber">—</strong></article></section>
<nav aria-label="Roster filters"><button data-mode="All" aria-pressed="true">All</button><button data-mode="Online">Online</button><button data-mode="Hunted">Hunted</button><button data-mode="Botters">Botters</button><button data-mode="Long">6h+</button>
<input type="search" id="q" aria-label="Search players" placeholder="Name or vocation">
<select id="sort" aria-label="Sort players"><option>Online first</option><option>Level</option><option>Name</option></select></nav>
<div id="count" class="muted"></div><div id="rows"></div>
<footer>List labels are user-defined. They do not establish rule violations. Open a player for XP, session history and profile links. Times are approximate. The monitor checks every five minutes.</footer></main>
<script>
const el=id=>document.getElementById(id);
let snapshot,mode='All',busy=false;
// YouTube must be visible for scripted playback. Ignore the initial roster.
let player,ready=false,visible=false,enabled=true,playing=false,blocked=false,pending=0,watermark=null;
const soundStatus=text=>{el('soundStatus').textContent=text};
function noteLogins(s){
  if(!Number.isFinite(s.time) || (watermark!==null && s.time<=watermark))return;
  if(watermark!==null && enabled)
    pending+=(s.logins||[]).filter(t=>t>watermark && t<=s.time).length;
  watermark=s.time;
  playNext();
}
function playNext(){
  if(!enabled || blocked || playing || !pending)return;
  if(!ready)return;
  if(!visible || document.hidden){
    soundStatus('Waiting for player visibility · '+pending+' queued');return;
  }
  playing=true;
  pending--;
  soundStatus('Playing login alert · 100%');
  player.unMute();
  player.setVolume(100);
  player.loadVideoById('xjjdbsIjWgg',0);
}
function retrySound(){
  if(!ready || !enabled)return;
  blocked=false;
  if(!pending && !playing)pending=1;
  playNext();
}
function pausedSound(){
  if(playing && enabled)pending++;
  playing=false;blocked=true;
  el('testSound').textContent='Enable sound · 100%';
  soundStatus('Playback blocked. Click Enable sound.');
}
function finishSound(){
  if(!playing)return;
  playing=false;
  soundStatus('Listening for logins · 100%');
  el('testSound').textContent='Test sound · 100%';
  playNext();
}
function playerFailed(){
  playing=false;ready=false;
  el('testSound').disabled=true;
  soundStatus('YouTube unavailable. Reload to retry.');
}
function onYouTubeIframeAPIReady(){
  player=new YT.Player('ytLogin',{videoId:'xjjdbsIjWgg',width:'100%',height:'100%',
    playerVars:{playsinline:1,rel:0,autoplay:0},
    events:{onReady:e=>{
      player=e.target;ready=true;
      el('testSound').disabled=!enabled;
      if(enabled)soundStatus('Listening · Click Test sound to allow playback');
      playNext();
    },onStateChange:e=>{
      if(e.data===0)finishSound();
      if(e.data===1 && playing)el('testSound').textContent='Test sound · 100%';
    },onError:playerFailed,onAutoplayBlocked:pausedSound}});
}
function visibilityChanged(){
  if((document.hidden || !visible) && ready && playing){
    playing=false;pending++;player.pauseVideo();
  }
  if(!document.hidden && visible)playNext();
}
new IntersectionObserver(entries=>{
  visible=entries[0].intersectionRatio>0.5;visibilityChanged();
},{threshold:[0,0.51,1]}).observe(el('ytFrame'));
document.addEventListener('visibilitychange',()=>{
  visibilityChanged();if(!document.hidden)refresh();
});
el('testSound').onclick=retrySound;
el('muteSound').onclick=()=>{
  enabled=!enabled;
  el('muteSound').textContent=enabled?'Mute alerts':'Enable alerts';
  el('testSound').disabled=!enabled||!ready;
  if(!enabled){
    pending=0;playing=false;
    if(ready)player.pauseVideo();
    soundStatus('Login alerts muted');
  }else if(ready)retrySound();
  else soundStatus('Waiting for YouTube');
};
const ytApi=document.createElement('script');
ytApi.src='https://www.youtube.com/iframe_api';ytApi.onerror=playerFailed;
document.head.append(ytApi);
setTimeout(()=>{if(!ready)playerFailed()},20000);
function make(type,text,cls){
  const node=document.createElement(type);node.textContent=text||'';node.className=cls||'';return node;
}
function draw(){
  if(!snapshot)return;
  const rows=snapshot.rows,live=rows.filter(r=>r.online);
  el('now').textContent=live.length+' / '+rows.length;
  el('hun').textContent=live.filter(r=>r.list==='Hunted').length;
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
    line.append(make('b',r.name),make('span',r.list,'badge '+(r.list==='Hunted'?'blue':'pink')),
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
refresh();setInterval(()=>{if(!document.hidden)refresh()},60000);
</script></body></html>`;
