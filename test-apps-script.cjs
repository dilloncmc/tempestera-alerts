const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
function fixture(){
  const values = {TELEGRAM_BOT_TOKEN:'1:dummy',TELEGRAM_CHAT_ID:'-42',WATCHLIST:'Test Knight'};
  const store = {getProperty:k=>values[k],setProperty:(k,v)=>values[k]=v,
    getProperties:()=>({...values}),setProperties:o=>Object.assign(values,o)};
  const sent = [], updates = [];
  let world, retries=0;
  const api = {PropertiesService:{getScriptProperties:()=>store},
    LockService:{getScriptLock:()=>({tryLock:()=>true,releaseLock(){}})},
    Utilities:{sleep(){},Charset:{UTF_8:'utf8'},base64Encode:s=>Buffer.from(s).toString('base64'),
      base64Decode:s=>Buffer.from(s,'base64'),newBlob:b=>({getDataAsString:()=>b.toString()})},
    UrlFetchApp:{fetch(url,opts){
      let data;
      if(url.includes('/world/')){retries++; data=world;}
      if(url.includes('/highscores/')) data={highscores:{world:'Tempestera',category:'experience',
        vocation:'all',highscore_page:{current_page:1,total_pages:1},highscore_list:[
          {name:'Test Knight',value:123,world:'Tempestera'}]}};
      if(url.endsWith('/getUpdates')) data={ok:true,result:updates.filter(u=>u.update_id>=JSON.parse(opts.payload).offset)};
      if(url.endsWith('/sendMessage')){sent.push(JSON.parse(opts.payload));data={ok:true,result:{}};}
      return {getResponseCode:()=>data?200:502,getContentText:()=>JSON.stringify(data)};
    }}};
  vm.runInNewContext(fs.readFileSync(__dirname+'/Tempestera.gs','utf8'),api);
  return {api,sent,updates,store,retries:()=>retries,run(level){
    world=level===-1?null:{information:{timestamp:new Date().toISOString()},
      world:{name:'Tempestera',status:'online',players_online:level?1:0,
        online_players:level?[{name:'Test Knight',level}]:[]}};
    api.checkTempestera();
  }};
}
test('silent baseline, transient failures, session and login',()=>{
  const f=fixture();
  f.run(50); assert.throws(()=>f.run(-1));assert.equal(f.retries(),4);
  f.run(50);f.run(51);f.run(0);f.run(52);f.run(52);
  assert.match(f.sent[1].text,/has just logged out!/);
  assert.deepEqual(f.sent.filter((_,i)=>i!==1).map(x=>x.text),['[HUNTED] "Test Knight" has just reached level 51!','[HUNTED] "Test Knight" has just logged in! (Level 52)\nOffline for: under 1m\nLast session: '+f.sent[1].text.split('Online: ')[1]]);
});
test('group commands stay scoped and are acknowledged once',()=>{
  const f=fixture();
  for(const id of [-99,-42]) {
    f.updates.push({update_id:f.updates.length+1,message:{text:'/hunted',chat:{id},date:Date.now()/1000}});
    f.run(50);
  }
  f.run(50);assert.equal(f.sent.length,1);assert.equal(f.sent[0].chat_id,'-42');
  assert.match(f.sent[0].text,/7d XP: collecting/);
});
test('net XP and incomplete history',()=>{
  const f=fixture();
  assert.equal(f.api.gains_({xp:{0:100,23:350,30:300}},{day:30}),'7d XP: -50 • 30d XP: +200');
  assert.match(f.api.gains_({xp:{27:100,30:300}},{day:30}),/3d only/);
});
test('large private snapshots survive a failed write',()=>{
  const {store,api}=fixture();
  const sample={names:'á'.repeat(35000)};
  api.save_(store,sample);
  store.setProperties=()=>{throw Error('quota')};
  assert.throws(()=>api.save_(store,{}));
  assert.equal(api.load_(store).names,sample.names);
});

test('empty configuration reports no names, with no fake players',()=>{
  const f=fixture();
  f.store.setProperty('WATCHLIST','[]');
  f.run(50);
  assert.equal(f.sent.length,0);
  f.api.sendHunted();
  assert.match(f.sent[0].text,/No characters on the watchlist yet/);
  assert.equal(Object.keys(f.api.load_(f.store).players).length,0);
});

test('Botters and general entries receive a single login per unique name',()=>{
  const f=fixture();
  f.store.setProperty('BOTTERS','Test Mage, TEST KNIGHT');
  f.api.testTrackedLogins();
  f.run(0);
  const state=f.api.load_(f.store);
  assert.deepEqual(Object.keys(state.players).sort(),['test knight','test mage']);
  assert.equal(state.players['test mage'].name,'Test Mage');
  assert.equal(f.sent.length,0);
});

function guildFeed(f) {
  const simple = f.api.fetch_;
  f.store.setProperty('GUILD_NAME','Example');
  let time = 0;
  return (names,changes={},stamp=++time)=>{
    f.api.fetch_=(url,body)=>{
      if (!url.includes('/guild/')) return simple(url,body);
      if (!names) throw Error('offline');
      return {information:{timestamp:new Date(stamp*1000).toISOString()},
        guild:{world:'Tempestera',name:'Example',members_total:names.length,
          members:names.map(name=>({name})), ...changes}};
    };
  };
}

test('guild membership follows the feed without changing manual lists',()=>{
  const f=fixture(), feed=guildFeed(f);
  f.store.setProperty('BOTTERS','Test Archer');
  feed(['Old Mage','test knight','TEST ARCHER']);
  f.run(0);
  feed(['New Mage']);
  f.run(50);
  assert.deepEqual(Object.keys(f.api.load_(f.store).players).sort(),['new mage','test archer','test knight']);
  assert.equal(f.store.getProperty('WATCHLIST'),'Test Knight');
  assert.equal(f.store.getProperty('BOTTERS'),'Test Archer');
  assert.deepEqual(f.sent.map(m=>m.text),['"New Mage" has joined Example!',
    '"Old Mage" has left Example!', '"test knight" has left Example!',
    '"TEST ARCHER" has left Example!', '[HUNTED] "Test Knight" has just logged in! (Level 50)\nObserved offline for: under 1m\nLast session: not recorded yet']);
});

test('guild-only joiners start silently and departed members lose pending alerts',()=>{
  const f=fixture(), feed=guildFeed(f);
  f.store.setProperty('WATCHLIST','[]');
  feed(['Visitor']); f.run(0);
  feed(['Test Knight']); f.run(50);
  assert.deepEqual(f.sent.map(m=>m.text),['"Test Knight" has joined Example!', '"Visitor" has left Example!']);
  f.run(0);f.run(51);
  assert.equal(f.sent.length,4);
  const s=f.api.load_(f.store);
  s.queue.push({key:'test knight',text:'obsolete'});f.api.save_(f.store,s);
  feed(['Visitor']);f.run(52);
  assert.deepEqual(f.sent.slice(4).map(m=>m.text),['"Visitor" has joined Example!', '"Test Knight" has left Example!']);
  assert.equal(f.api.load_(f.store).players['test knight'],undefined);
});

test('outages, incomplete, duplicate, stale and wrong-world rosters keep prior history',()=>{
  const f=fixture(), feed=guildFeed(f);
  f.store.setProperty('WATCHLIST','[]');
  feed(['Test Knight']);f.run(40);
  const initial=f.store.getProperty('GUILD_CACHE');
  for(const args of [[null],[[]],[['X'],{members_total:2}],[['X','x']],[['X'],{world:'Other'}],
    [['X'],{name:'Other'}],[['X'],{},0]]) {
    feed(...args);f.run(40);
    assert.equal(f.store.getProperty('GUILD_CACHE'),initial);
  }
  f.run(41);
  assert.deepEqual(f.sent.map(m=>m.text),['[HUNTED] "Test Knight" has just reached level 41!']);
});

test('no initial, reordered, case-only or repeated announcements',()=>{
  const f=fixture(), feed=guildFeed(f);
  feed(['One','Two']);f.run(0);
  feed(['two','ONE']);f.run(0);
  assert.equal(f.sent.length,0);
  feed(['Two','Three']);f.run(0);f.run(0);
  assert.deepEqual(f.sent.map(m=>m.text),['"Three" has joined Example!', '"ONE" has left Example!']);
  f.api.testGuildAlerts();
});

test('departure survives failed delivery and recovery without a tracked player',()=>{
  const f=fixture(), feed=guildFeed(f);
  feed(['One','Two']);f.run(0);
  feed(['One']);
  const send=f.api.tg_;
  f.api.tg_=()=>{throw Error('offline')};
  assert.throws(()=>f.run(0));
  f.api.tg_=send;
  f.run(0);f.run(0);
  assert.deepEqual(f.sent.map(m=>m.text),['"Two" has left Example!']);
});

test('roster changes during world outage are queued in order',()=>{
  const f=fixture(), feed=guildFeed(f);
  feed(['One']);f.run(0);
  feed(['One','Two']);assert.throws(()=>f.run(-1));
  feed(['One']);f.run(0);f.run(0);
  assert.deepEqual(f.sent.map(m=>m.text),['"Two" has joined Example!', '"Two" has left Example!']);
});

const epoch = Date.now()-60000;
function deathFixture(){
  const f=fixture();
  let rows=[];
  f.api.UrlFetchApp.fetchAll = requests=>requests.map(req=>{
    const name = decodeURIComponent(req.url.split('/').pop());
    return {getResponseCode:()=>rows===null?502:200,
      getContentText:()=>JSON.stringify({character:{character:{name,world:'Tempestera'},deaths:rows}})};
  });
  f.feed=value=>{rows=value;};
  f.baseline=()=>{
    const state=f.api.load_(f.store);
    state.players['test knight'].deathStart=epoch+1000;
    f.api.save_(f.store,state);
  };
  return f;
}

test('silent enrollment, event level, multiple killers, no assists or repeats',()=>{
  const f=deathFixture();
  const death={level:81,time:new Date(epoch+2000).toISOString(),
    killers:[{name:'a dragon'},{name:'Mage',summon:'demon'},{name:'a dragon'}],
    assists:[{name:'Healer'}]};
  f.feed([death]);f.run(79);assert.equal(f.sent.length,0);
  f.baseline();f.feed(null);f.run(79);
  f.feed([death]);f.run(79);f.run(79);
  assert.deepEqual(f.sent.map(m=>m.text),['[HUNTED] "Test Knight" died at level 81. Killed by a dragon, Mage (summon: demon).']);
  assert.equal(f.sent[0].chat_id,'-42');
});

test('late, unordered and malformed events, with offline and reason fallback',()=>{
  const f=deathFixture();
  f.run(0);f.baseline();
  const event=t=>({level:65,time:new Date(epoch+t).toISOString(),reason:'Death '+t});
  f.feed([event(5000),null,event(3000),{level:3,time:'bad'}]);f.run(0);
  f.feed([event(3000),event(5000),event(4000)]);f.run(0);
  assert.deepEqual(f.sent.map(m=>m.text.split('Death ')[1]),['3000','5000','4000']);
});

test('mismatched characters ignored and failed death delivery retries once',()=>{
  const f=deathFixture();
  f.run(0);f.baseline();
  const s=f.api.load_(f.store), k='test knight';
  assert.equal(f.api.readDeaths_(s,k,{character:{name:'Wrong',world:'Tempestera'}},3000),false);
  assert.equal(f.api.readDeaths_(s,k,{character:{name:'Test Knight',world:'Wrong'}},3000),false);
  f.feed([{time:new Date(epoch+2000).toISOString(),level:21,killers:[{name:'rat'}]}]);
  const tg=f.api.tg_;f.api.tg_=()=>{throw Error('network')};
  assert.throws(()=>f.run(0));f.api.tg_=tg;f.run(0);f.run(0);
  assert.deepEqual(f.sent.map(m=>m.text),['[HUNTED] "Test Knight" died at level 21. Killed by rat.']);
});

function sessionFixture() {
  const f=fixture(), edits=[];
  const origin=Date.UTC(2026,11,30);
  let clock=origin, xp, age;
  const fetch=f.api.UrlFetchApp.fetch;
  f.api.UrlFetchApp.fetch=(url,opts)=>{
    const r=fetch(url,opts);
    if (url.includes('/world/')) {
      const d=JSON.parse(r.getContentText());
      d.information.timestamp=new Date(clock).toISOString();
      return {getResponseCode:()=>200,getContentText:()=>JSON.stringify(d)};
    }
    return r;
  };
  f.api.UrlFetchApp.fetchAll=reqs=>reqs.map(req=>{
    const page=Number(req.url.split('/').pop());
    const data={information:{timestamp:new Date(clock).toISOString()},
      highscores:{world:'Tempestera',category:'experience',vocation:'all',highscore_age:age,
        highscore_page:{current_page:page,total_pages:2},highscore_list:page===2 && xp!=null?
          [{name:'Test Knight',value:xp,world:'Tempestera'}]:[]}};
    return {getResponseCode:()=>200,getContentText:()=>JSON.stringify(data)};
  });
  const tg=f.api.tg_;
  f.api.tg_=(cfg,method,body)=>{
    if (method==='editMessageText') {edits.push(body);return {};}
    const res=tg(cfg,method,body);
    return method==='sendMessage'?{message_id:f.sent.length}:res;
  };
  f.step=(minute,level,value,minutesOld=0)=>{
    clock=origin+minute*60000;xp=value;age=minutesOld;f.run(level);
  };
  f.edits=edits;
  return f;
}

test('logout uses matching ranked snapshots, duration and only one message',()=>{
  const f=sessionFixture();
  f.step(0,0);f.step(5,60,1000);f.step(20,60,2000);f.step(95,0,3400);f.step(100,0,3400);
  assert.equal(f.sent.length,2);
  assert.equal(f.sent[1].text,'[HUNTED] "Test Knight" has just logged out! (Level 60)\nOnline: ~1h 30m\nNet session XP: +2,400 (estimate)\nXP/hour: +1,600 (estimate)');
  assert.equal(f.edits.length,0);
});

test('stale ranking is pending then updated in place with a net loss',()=>{
  const f=sessionFixture();
  f.step(0,0);f.step(5,50,1000,5);f.step(15,0,1000,15);
  assert.match(f.sent[1].text,/awaiting ranking update/);
  f.step(25,0,800,5);f.step(35,0,800);
  assert.equal(f.sent.length,2);assert.equal(f.edits.length,1);
  assert.equal(f.edits[0].message_id,2);assert.equal(f.edits[0].chat_id,'-42');
  assert.match(f.edits[0].text,/-200 \(estimate\)\nXP\/hour: -1,200 \(estimate\)/);
});

test('unranked or already online players get duration without invented XP',()=>{
  const f=sessionFixture();
  f.step(0,60,null);f.step(15,0,null);
  assert.match(f.sent[0].text,/0h 15m \(observed only\)/);
  assert.match(f.sent[0].text,/XP: ±.*level bounds/);
});

test('no XP from a later session is credited to an earlier logout',()=>{
  const f=sessionFixture();
  f.step(0,0);f.step(5,50,1000);f.step(10,0,1000,5);f.step(15,50,5000);
  f.step(30,50,6000);
  assert.match(f.sent.at(-1).text,/Last session: ~0h 5m\nNet session XP: ±.*\nXP\/hour: ±/);
  assert.doesNotMatch(f.sent.at(-1).text,/awaiting|4,000 \(estimate\)/);
  assert.equal(f.edits.length,1);assert.match(f.edits[0].text,/level bounds/);
});

test('ranking timeout never produces a zero XP claim',()=>{
  const f=sessionFixture();
  f.step(0,0);f.step(5,60,1000);
  f.api.UrlFetchApp.fetchAll=()=>{throw Error('timeout')};
  f.step(25,0);f.step(150,0);
  assert.match(f.sent[1].text,/awaiting/);assert.match(f.edits[0].text,/level bounds/);
});

test('manual and guild logins are hunted, explicit botter membership wins once',()=>{
  const f=fixture();
  f.store.setProperty('BOTTERS',' test KNIGHT,Archer');
  f.api.guildNames_=()=>['Archer','Guild Member'];
  f.store.setProperty('WATCHLIST','Test Knight,Manual');
  const cfg=f.api.config_();
  const step=(old,rows)=>f.api.advance_(old,cfg.names,{information:{timestamp:new Date().toISOString()},
    world:{name:'Tempestera',status:'online',players_online:rows.length,online_players:rows}},cfg.botters);
  const s=step(step({},[]),[...cfg.labels.values()].map(name=>({name,level:100})));
  assert.deepEqual(Array.from(s.queue,x=>x.text.split(' ')[0]),['[BOTTERS]','[HUNTED]','[BOTTERS]','[HUNTED]']);
});
test('published XP must match date, player, world and level',()=>{
  const api=fixture().api, now=Date.UTC(2026,11,30,18);
  const html='<title>Sample - Druid (Tempestera) | GuildStats.eu</title>Compare character Level 466 35.3% 3,804,628 / 10,788,100 exp to level 467 (1,668,799,128 exp) Character Update: 2026-12-29 22:38 CET';
  assert.equal(api.parseGuildXp_(html,'sample',now).value,1668799128);
  for (const bad of ['Just a moment',html.replace('Sample','Other'),html.replace('Tempestera','Other'),
    html.replace('1,668','1,100'),html.replace('12-29','12-22')])
    assert.equal(api.parseGuildXp_(bad,'sample',now),null);
});
test('access challenge pauses requests and preserves prior data',()=>{
  const api=fixture().api;
  let calls=0;
  api.UrlFetchApp.fetch=()=>{calls++;return {getResponseCode:()=>403,getContentText:()=>''}};
  const s={time:100,players:{a:{name:'A',gs:{0:42}},b:{name:'B'}}};
  api.guildXp_(s,['a','b'],0);
  assert.equal(calls,1);assert.equal(s.gsPause,86400100);assert.equal(s.players.a.gs[0],42);
});
test('prefer observed XP pairs over ranges and label delayed GuildStats totals',()=>{
  const api=fixture().api, p={xp:{23:100,30:350},gs:{0:200,23:300,30:400},levels:{0:100,23:101,30:102}};
  assert.match(api.gains_(p,{day:30}),/7d XP: \+250 • 30d XP: \+200 \(GuildStats/);
  p.xp={};p.gs={};
  assert.match(api.gains_(p,{day:30}),/30d XP: \+495,101 to \+1,485,399 \(level bounds\)/);
  assert.match(api.levelRange_(102,100),/-1,485,399 to -495,101/);
});
test('session level change gives bounds when rankings are missing',()=>{
  const f=sessionFixture();
  f.step(0,0);f.step(5,100);f.step(10,102);f.step(15,0);
  assert.match(f.sent.at(-1).text,/\+495,101 to \+1,485,399/);
});

test('botter tag wins for levels, death and logout including delayed XP edits',()=>{
  const d=deathFixture();
  d.store.setProperty('BOTTERS','TEST KNIGHT');
  d.run(50);d.baseline();
  d.feed([{level:51,time:new Date(epoch+2000).toISOString(),killers:[{name:'dragon'}]}]);
  d.run(51);
  assert.deepEqual(d.sent.map(m=>m.text),[
    '[BOTTERS] "Test Knight" has just reached level 51!',
    '[BOTTERS] "Test Knight" died at level 51. Killed by dragon.'
  ]);
  const f=sessionFixture();
  f.store.setProperty('BOTTERS','test knight');
  f.step(0,0);f.step(5,50,1000,5);f.step(15,0,1000,15);
  f.store.setProperty('BOTTERS','');
  f.step(25,0,1200,5);
  for (const msg of [f.sent[1],f.edits[0]])
    assert.ok(msg.text.startsWith('[BOTTERS] "Test Knight" has just logged out! (Level 50)'));
  assert.ok(f.edits[0].text.includes('+200'));
});

test('/hunted separates lists and puts online players first in both',()=>{
  const f=fixture();
  f.store.setProperty('WATCHLIST','Away,Test Knight');
  f.store.setProperty('BOTTERS','Other,Active');
  f.api.guildNames_=()=>['Active','Guild Member'];
  const cfg=f.api.config_();
  const rows=[{name:'Active',level:55},{name:'Guild Member',level:10}];
  const s=f.api.advance_({},cfg.names,{information:{timestamp:new Date().toISOString()},
    world:{name:'Tempestera',status:'online',players_online:2,online_players:rows}},cfg.botters);
  f.api.report_(cfg,s);
  assert.equal(f.sent.length,2);
  assert.match(f.sent[0].text,/^\[HUNTED\] • 1\/3 online/);
  assert.match(f.sent[1].text,/^\[BOTTERS\] • 1\/2 online/);
  assert.deepEqual(f.sent.map(m=>m.text.split('\n\n').slice(1).map(b=>b.split(' — ')[0])),
    [['Guild Member','away','test knight'],['Active','other']]);
});
test('continued report pages keep the correct tag, counts and complete records',()=>{
  const f=fixture(), players={}, botters=new Set();
  for(let i=0;i<40;i++){
    const name='player '+i;
    players[name]={name,level:i%2?100:null,since:0,times:Array(10).fill(0),xp:{}};
    if(i>=20) botters.add(name);
  }
  const pages=f.api.reportPages_({botters},{players,time:60000,day:0});
  assert.ok(pages.length>=4);
  for(const page of pages) {
    assert.ok(page.length<=3500);
    assert.match(page,/^\[(HUNTED|BOTTERS)\] • 10\/20 online/);
    for(const block of page.split('\n\n').slice(1)){
      assert.equal(page.startsWith('[BOTTERS]'),botters.has(block.split(' — ')[0]));
      assert.match(block,/Observed logins:/);
      assert.equal(block.includes('Net session XP:'),block.includes(' • online'));
      assert.equal(block.includes('XP/hour:'),block.includes(' • online'));
    }
  }
  assert.equal(pages.join('').match(/ — /g).length,40);
});

test('/online shows only active players, grouped once, with levels and durations',()=>{
  const f=fixture(), cfg={botters:new Set(['b'])};
  const s={time:5400000,players:{
    b:{name:'B',level:120,since:5400000},a:{name:'A',level:88,since:0},c:{name:'C',level:null}
  }};
  assert.deepEqual([...f.api.onlinePages_(cfg,s)],[
    '[HUNTED] • 1 online\nA — Level 88 • ~1h 30m\nNet session XP: unavailable\nXP/hour: unavailable\n\n[BOTTERS] • 1 online\nB — Level 120 • under 1m\nNet session XP: unavailable\nXP/hour: unavailable'
  ]);
  s.players.a.level=null;
  assert.match(f.api.onlinePages_(cfg,s)[0],/^\[BOTTERS\]/);
  s.players.b.level=null;
  assert.deepEqual([...f.api.onlinePages_(cfg,s)],['No tracked players are online on Tempestera.']);
});

test('/online respects group, bot address, freshness, deduplication and simultaneous /hunted',()=>{
  const f=fixture(), tg=f.api.tg_;
  f.api.tg_=(cfg,method,body)=>method==='getMe'?{username:'SampleBot'}:tg(cfg,method,body);
  const add=(text,id=-42,age=0,bot=false)=>f.updates.push({update_id:f.updates.length+1,
    message:{text,chat:{id},date:Date.now()/1000-age,from:{is_bot:bot}}});
  add('/online@OtherBot');add('/online',-99);add('/online',-42,4000);add('/online',-42,0,true);
  f.run(55);assert.equal(f.sent.length,0);
  add('/online@SampleBot');f.run(55);
  assert.match(f.sent[0].text,/Test Knight — Level 55 • under 1m/);
  add('/online');add('/online');add('/hunted');f.run(55);f.run(55);
  assert.equal(f.sent.length,3);
  assert.match(f.sent[1].text,/Net session XP: ±/);
  assert.doesNotMatch(f.sent[1].text,/7d XP|login/);
  assert.match(f.sent[2].text,/7d XP/);
});

test('long online lists repeat headings and keep all rows',()=>{
  const f=fixture(), players={};
  for(let i=0;i<100;i++) players[i]={name:'Long player name '+i,level:200,since:0};
  const pages=f.api.onlinePages_({botters:new Set()},{time:600000,players});
  assert.ok(pages.length>1);
  assert.ok(pages.every(t=>t.startsWith('[HUNTED] • 100 online') && t.length<=3500));
  assert.equal(pages.join('\n').match(/ — Level /g).length,100);
});

test('/online compares the active login baseline with fresh rankings, never daily totals',()=>{
  const f=sessionFixture();
  f.store.setProperty('BOTTERS','Test Knight');
  f.step(0,0);f.step(5,50,1000,5);
  const report=(minute,xp,age)=>{
    f.updates.push({update_id:f.updates.length+1,message:{text:'/online',chat:{id:-42},date:Date.now()/1000}});
    f.step(minute,50,xp,age);
    return f.sent.at(-1).text;
  };
  assert.match(report(10,1000,10),/Net session XP: awaiting ranking update\nXP\/hour: awaiting ranking update/);
  assert.match(report(20,4500,2),/^\[BOTTERS\].*Net session XP: \+3,500 \(estimate\)\nXP\/hour: \+14,000 \(estimate\)/s);
  assert.match(report(30,900,0),/Net session XP: -100 \(estimate\)/);
  f.step(35,0,900);f.step(40,50,1200);
  assert.match(report(50,1500,0),/Net session XP: \+300 \(estimate\)/);
});
test('/online labels observed-only ranges and skips ranking calls without active baselines',()=>{
  const f=fixture();
  let calls=0;
  f.api.UrlFetchApp.fetchAll=()=>{calls++;return []};
  const s={time:600000,players:{
    a:{name:'A',level:102,since:0,session:{startLevel:100,partial:true}},
    b:{name:'B',level:null,session:{base:{value:100}}}
  }};
  const pages=f.api.onlinePages_({botters:new Set()},s);
  assert.match(pages[0],/observed only\)\nNet session XP: \+495,101 to \+1,485,399 \(level bounds\)/);
  assert.equal(calls,0);
});

test('hourly rates use observed time and never divide by zero',()=>{
  const api=fixture().api;
  const sample={start:0,end:0,startLevel:100,endLevel:102,partial:true,name:'Sample'};
  assert.match(api.logoutText_(sample,null,true),/observed only.*XP\/hour: unavailable$/s);
  sample.end=7200000;
  assert.match(api.logoutText_(sample,null,true),/XP\/hour: \+247,550 to \+742,700 \(level bounds\)/);
  sample.startLevel=102;sample.endLevel=100;
  assert.match(api.logoutText_(sample,null,true),/XP\/hour: -742,700 to -247,550 \(level bounds\)/);
  sample.base={value:200,when:0};
  assert.match(api.logoutText_(sample,{value:200,when:7200000},true),/XP\/hour: 0 \(estimate\)/);
});

test('/hunted shares active XP samples with /online and keeps offline history separate',()=>{
  const f=fixture(), cfg={botters:new Set(['b']),group:'-42'};
  const entry={times:[],xp:{0:100,7:500},since:0,level:100};
  const s={time:1800000,day:7,players:{
    a:{...entry,name:'A',session:{start:0,base:{value:500,when:0}}},
    b:{...entry,name:'B',session:{startLevel:100,partial:true}},
    c:{...entry,name:'C',level:null,since:null}
  }};
  let calls=0;
  f.api.sessionTotals_=(_,keys)=>{
    calls++;assert.deepEqual([...keys],['a']);
    return new Map([['a',{value:2000,when:1800000}]]);
  };
  f.api.report_(cfg,s,new Set(['hunted','online']));
  assert.equal(calls,1);
  const [hunted,botters,online]=f.sent.map(m=>m.text);
  for(const text of [hunted,online])
    assert.match(text,/Net session XP: \+1,500 \(estimate\)\nXP\/hour: \+3,000 \(estimate\)/);
  for(const text of [botters,online])
    assert.match(text,/observed only\)\nNet session XP: ±.*\nXP\/hour: ±/);
  assert.match(hunted,/C — Level unknown • offline\nLast logout: not recorded yet\nObserved offline for: unknown\nLast session: not recorded yet\n7d XP: \+400 • 30d XP: \+400/);
  assert.doesNotMatch(hunted.split('C — Level unknown • offline')[1],/session XP|XP\/hour/);
});

test('last session survives polling and delayed edits, hides on login and resets at logout',()=>{
  const f=sessionFixture();
  f.store.setProperty('BOTTERS','Test Knight');
  const page=()=>f.api.reportPages_(f.api.config_(),f.api.load_(f.store),new Map())[0];
  f.step(0,0);f.step(5,50,1000,5);
  assert.equal(f.sent[0].text,'[BOTTERS] "Test Knight" has just logged in! (Level 50)\nObserved offline for: ~0h 5m\nLast session: not recorded yet');
  f.step(15,0,1000,15);
  assert.match(page(),/Last session: ~0h 10m\nNet session XP: awaiting/);
  f.step(25,0,800,5);f.step(35,0,800);
  assert.match(page(),/Last session: ~0h 10m\nNet session XP: -200 \(estimate\)\nXP\/hour: -1,200/);
  f.step(40,51,1200);
  assert.match(f.sent.at(-1).text,/Last session: ~0h 10m\nNet session XP: -200 \(estimate\)\nXP\/hour: -1,200 \(estimate\)$/);
  assert.doesNotMatch(page(),/Last session/);
  f.step(70,0,2200);f.step(75,0,2200);
  assert.match(page(),/Last session: ~0h 30m\nNet session XP: \+1,000 \(estimate\)\nXP\/hour: \+2,000/);
});
test('legacy duration uses observed login and exit only, partial levels retain bounds',()=>{
  const f=sessionFixture();
  assert.equal(f.api.lastSession_({times:[60000],lastExit:3660000}),
    '~1h 0m\nNet session XP: unavailable\nXP/hour: unavailable');
  f.step(0,50);f.step(15,51);f.step(30,0);
  assert.match(f.api.reportPages_(f.api.config_(),f.api.load_(f.store))[0],
    /Last session: ~0h 30m \(observed only\)\nNet session XP: .*level bounds.*\nXP\/hour: .*level bounds/);
});

test('offline profile levels never create sessions and failed refreshes label cached levels',()=>{
  const f=fixture();
  let profile={name:'Test Knight',world:'Tempestera',level:84};
  f.api.UrlFetchApp.fetchAll=reqs=>reqs.map(()=>({getResponseCode:()=>200,
    getContentText:()=>JSON.stringify({character:{character:profile}})}));
  const page=()=>f.api.reportPages_(f.api.config_(),f.api.load_(f.store),new Map())[0];
  f.run(0);
  assert.match(page(),/Test Knight — Level 84 • offline/);
  profile.world='Other';profile.level=1;f.run(0);
  assert.match(page(),/Level 84 \(last known\) • offline/);
  assert.equal(f.sent.length,0);
  profile.world='Tempestera';f.run(85);
  assert.match(page(),/Level 85 • online/);
  assert.equal(f.sent.length,1);
  f.run(86);f.run(0);
  assert.match(f.sent.at(-1).text,/logged out! \(Level 86\)/);
  assert.match(page(),/Level 1 • offline/);
});

test('offline time uses UTC transitions, rolls over days and resets after relogin',()=>{
  const f=sessionFixture();
  const page=()=>f.api.reportPages_(f.api.config_(),f.api.load_(f.store),new Map())[0];
  f.step(0,0);f.step(10,0);
  assert.match(page(),/Last logout: not recorded yet\nObserved offline for: ~0h 10m/);
  f.step(15,60);f.step(30,0);
  assert.match(page(),/Last logout: 2026-12-30 00:30 UTC \(observed\)\nOffline for: under 1m/);
  f.step(1535,0);
  assert.match(page(),/Offline for: ~1d 1h 5m/);
  f.step(1540,61);assert.doesNotMatch(page(),/Last logout|Offline for/);
  f.step(1545,0);f.step(1550,0);
  assert.match(page(),/Last logout: 2026-12-31 01:45 UTC \(observed\)\nOffline for: ~0h 5m/);
});
test('a newer profile login invalidates an older logout and session',()=>{
  const api=fixture().api;
  const p={lastLogin:5000,lastExit:1000,lastSession:'old',offlineSince:60000};
  assert.match(api.offlineText_(p,180000),/not recorded yet\nObserved offline for: ~0h 2m/);
  assert.equal(api.lastSession_(p),'not recorded yet');
});

test('login uses the previous offline interval and preserves it through delivery retries',()=>{
  const f=sessionFixture();
  f.step(0,70);f.step(10,0);f.step(60,0);
  const tg=f.api.tg_;
  f.api.tg_=(cfg,method,body)=>{
    if(method==='sendMessage') throw Error('temporary failure');
    return tg(cfg,method,body);
  };
  assert.throws(()=>f.step(1515,71),/temporary failure/);
  f.api.tg_=tg;
  f.step(1520,71);f.step(1525,71);
  assert.equal(f.sent.length,2);
  assert.equal(f.sent[1].text,'[HUNTED] "Test Knight" has just logged in! (Level 71)\nOffline for: ~1d 1h 5m\nLast session: '+f.sent[0].text.split('Online: ')[1]);
  f.step(1530,0);f.step(1540,71);
  assert.match(f.sent.at(-1).text,/Offline for: ~0h 10m\nLast session: ~0h 15m/);
});

test('login shows the previous session even when the new login ranking differs',()=>{
  const f=sessionFixture();
  f.step(0,0);f.step(5,80,1000);f.step(95,0,3400);f.step(155,81,9000);
  assert.equal(f.sent.at(-1).text,'[HUNTED] "Test Knight" has just logged in! (Level 81)\nOffline for: ~1h 0m\nLast session: ~1h 30m\nNet session XP: +2,400 (estimate)\nXP/hour: +1,600 (estimate)');
});
test('an unsent delayed logout and the next login use the same final stats',()=>{
  const f=sessionFixture();
  f.step(0,0);f.step(5,50,1000);
  const tg=f.api.tg_;
  f.api.tg_=(cfg,method,body)=>{
    if(method==='sendMessage') throw Error('temporary failure');
    return tg(cfg,method,body);
  };
  assert.throws(()=>f.step(15,0,1000,10),/temporary failure/);
  f.api.tg_=tg;
  f.step(25,51,5000);
  assert.doesNotMatch(f.sent[2].text,/awaiting/);
  assert.equal(f.sent[2].text.split('Last session: ')[1],f.sent[1].text.split('Online: ')[1]);
});

function identityFeed(f,profile){
  f.api.UrlFetchApp.fetchAll=reqs=>reqs.map(req=>({
    getResponseCode:()=>req.url.includes('/character/')?200:503,
    getContentText:()=>JSON.stringify({character:{character:profile,deaths:[]}})
  }));
}
test('confirmed rename updates private lists and preserves prior player history once',()=>{
  const f=fixture();f.run(0);
  const s=f.api.load_(f.store);
  s.players['test knight'].times=[12345];f.api.save_(f.store,s);
  const c={name:'New Hero',world:'Tempestera',vocation:'Elite Knight',level:77};
  identityFeed(f,c);f.run(0);
  assert.equal(f.sent.length,0);
  c.former_names=['TEST KNIGHT'];f.run(0);f.run(0);
  assert.equal(f.store.getProperty('WATCHLIST'),'New Hero');
  assert.equal(f.sent.length,1);
  assert.match(f.sent[0].text,/formerly known/);
  assert.deepEqual(Array.from(f.api.load_(f.store).players['new hero'].times),[12345]);
});
test('guild rename preserves tracking without artificial membership events',()=>{
  const f=fixture(),feed=guildFeed(f);f.store.setProperty('WATCHLIST','');
  feed(['Prior']);f.run(0);feed(['Successor']);
  identityFeed(f,{name:'Successor',former_names:['Prior'],world:'Tempestera'});
  f.run(0);f.run(0);assert.equal(f.sent.length,1);
  assert.match(f.sent[0].text,/formerly known as Prior/);
  assert.equal(f.store.getProperty('WATCHLIST'),'');
});
test('world change needs corroboration and transfer back alerts only once',()=>{
  const f=fixture(),c={name:'Test Knight',world:'Tempestera'};
  identityFeed(f,c);f.run(0);
  c.world='Other';f.run(0);assert.equal(f.sent.length,0);f.run(0);f.run(0);
  assert.equal(f.sent.length,1);assert.match(f.sent[0].text,/transferred from Tempestera to Other/);
  c.world='Tempestera';c.former_worlds=['Other'];f.run(0);f.run(0);
  assert.equal(f.sent.length,2);assert.match(f.sent[1].text,/from Other to Tempestera/);
});
test('session thresholds fire once and reset after logout',()=>{
  const f=sessionFixture();
  f.step(0,50);for(const t of [355,360,365,480,720,960,965])f.step(t,50);
  assert.deepEqual(f.sent.map(m=>m.text.match(/at least (\d+)h/)[1]),['6','8','12','16']);
  f.step(970,0);f.step(980,50);f.step(1340,50);
  assert.match(f.sent.at(-1).text,/at least 6h/);
});
test('Telegram links use UTF-16 offsets and escaped names, with promotions',()=>{
  const f=fixture(),p={"o'neil":{voc:'EM'},mage:{voc:'ED'}};
  const b=f.api.linkedText_({text:'🌐\nO\'Neil — Level 80\nMage — Level 90'},p);
  assert.deepEqual(Array.from(b.entities,e=>b.text.slice(e.offset,e.offset+e.length)),["O'Neil",'GS','Mage','GS']);
  assert.ok(b.entities[0].url.startsWith('https://www.tibia.com/'));
  assert.ok(b.entities[1].url.startsWith('https://guildstats.eu/'));
  assert.equal(f.api.vocation_('Exalted Monk'),'EM');
  for(const name of ['Elite Knight','Royal Paladin','Master Sorcerer','Elder Druid'])
    assert.equal(f.api.vocation_(name),name.split(' ').map(w=>w[0]).join(''));
  assert.equal(b.link_preview_options.is_disabled,true);
});
test('ordinary, forwarded, anonymous, wrong-chat and stale management messages cannot mutate lists',()=>{
  const f=fixture(),tg=f.api.tg_,fetch=f.api.fetch_;
  const add=(text,id=12,opts={})=>f.updates.push({update_id:f.updates.length+1,
    message:{text,chat:{id:-42},from:{id},date:Date.now()/1000,...opts}});
  f.api.tg_=(cfg,m,b)=>m==='getChatAdministrators'?[{user:{id:12},status:'administrator'}]:
    m==='getMe'?{username:'AlertsBot'}:tg(cfg,m,b);
  f.api.fetch_=(url,b)=>url.includes('/character/')?{character:{character:{name:'Second Hero',world:'Tempestera'}}}:fetch(url,b);
  add('/remove Test Knight',99);add('/remove Test Knight',12,{sender_chat:{id:-42}});
  add('/remove Test Knight',12,{forward_origin:{}});add('/remove Test Knight',12,{date:1});
  add('/remove Test Knight',12,{chat:{id:7}});add('/remove@OtherBot Test Knight');
  f.run(0);assert.equal(f.store.getProperty('WATCHLIST'),'Test Knight');
  add('/addbotter@AlertsBot Second Hero');f.run(0);
  assert.equal(f.store.getProperty('BOTTERS'),'Second Hero');
  add('/addhunted Second Hero');f.run(0);
  assert.equal(f.store.getProperty('BOTTERS'),'');
  assert.equal(f.store.getProperty('WATCHLIST'),'Test Knight,Second Hero');
  add('/remove Second Hero');f.run(0);assert.equal(f.store.getProperty('WATCHLIST'),'Test Knight');
  f.api.tg_=(cfg,m,b)=>{if(m==='getChatAdministrators')throw Error('down');return tg(cfg,m,b)};
  add('/remove Test Knight');f.run(0);assert.equal(f.store.getProperty('WATCHLIST'),'Test Knight');
});
test('dashboard returns only display fields and browser script parses',()=>{
  const f=fixture();f.run(70);
  const data=f.api.dashboardData();assert.equal(data.rows.length,1);
  assert.doesNotMatch(JSON.stringify(data),/dummy|TELEGRAM|-42"|deathSeen|message_id/);
  f.api.HtmlService={createHtmlOutput:html=>({setTitle:()=>({addMetaTag:()=>html})})};
  const html=f.api.doGet();new vm.Script(html.split('<script>')[1].split('</script>')[0]);
  assert.doesNotMatch(html,/innerHTML/);
});

test('shortcut reports use cached data and exclude partial XP windows',()=>{
  const f=fixture(),s={day:8,time:100000,players:{
    a:{tag:'[HUNTED] ',name:'One',level:50,since:0,xp:{1:100,8:600}},
    b:{tag:'[BOTTERS] ',name:'Two',level:null,xp:{7:100,8:50000}}
  }};
  assert.match(f.api.summaryPage_(s,'topxp'),/One.*\+500/);
  assert.doesNotMatch(f.api.summaryPage_(s,'topxp'),/Two/);
  assert.match(f.api.summaryPage_(s,'toponline'),/One/);
  assert.match(f.api.summaryPage_(s,'deaths'),/No recent/);
  f.updates.push({update_id:1,message:{text:'/status',chat:{id:-42},date:Date.now()/1000}});
  f.run(50);assert.match(f.sent[0].text,/UTC\nTracked: 1/);
});

function soundFixture(){
  const f=fixture();
  f.api.HtmlService={createHtmlOutput:html=>({setTitle:()=>({addMetaTag:()=>html})})};
  const client=f.api.doGet().split('<script>')[1].split('function make(')[0];
  const elements={},plays=[],saved={};
  let cancelled=0;
  const context={document:{getElementById:id=>elements[id]??={setAttribute(){}},addEventListener(){}},
    atob,window:{AudioContext:class {
      state='running';destination={};
      resume(){this.state='running';return Promise.resolve()}
      suspend(){this.state='suspended';return Promise.resolve()}
      decodeAudioData(bytes){return Promise.resolve(bytes)}
      createBufferSource(){return {connect(out){this.out=out},start(){plays.push(this)},stop(){cancelled++}}}
    }},localStorage:{getItem:k=>saved[k],setItem:(k,v)=>saved[k]=v}};
  vm.runInNewContext(client,context);
  return {plays,toggle:elements.muteSound,saved,cancelled:()=>cancelled,
    feed:async(time,logins)=>{context.noteLogins({time,logins});await new Promise(setImmediate)},done:async()=>{plays.at(-1).onended();await new Promise(setImmediate)}};
}
test('MP3 alerts skip old logins and queue simultaneous events at full volume',async()=>{
  const f=soundFixture();await f.feed(5,[5]);await f.feed(10,[5]);assert.equal(f.plays.length,0);
  await f.feed(20,[5,20,20]);await f.feed(20,[5,20,20]);await f.feed(15,[15]);
  assert.equal(f.plays.length,1);assert.ok(f.plays[0].out);
  assert.equal(require('node:crypto').createHash('sha256').update(Buffer.from(f.plays[0].buffer)).digest('hex'),
    'ab09a525cbccb8903df3fa65d3ca0de3c17f99e396df5101255f40d00ee3f0ad');
  await f.done();await f.done();assert.equal(f.plays.length,2);
});
test('one mute button cancels current and pending alerts and skips muted events',async()=>{
  const f=soundFixture();await f.feed(5,[]);await f.feed(10,[10,10]);
  assert.equal(f.toggle.textContent,'Mute alerts');
  f.toggle.onclick();await f.done();await f.feed(20,[20]);
  assert.equal(f.plays.length,1);assert.equal(f.cancelled(),1);
  assert.equal(f.saved['tempestera-muted'],'1');assert.equal(f.toggle.textContent,'Unmute alerts');
  f.toggle.onclick();await f.feed(30,[20]);assert.equal(f.plays.length,1);
  await f.feed(40,[40]);assert.equal(f.plays.length,2);assert.equal(f.toggle.textContent,'Mute alerts');
});
test('dashboard sound feed contains transition times without per-character histories',()=>{
  const f=fixture();f.run(0);f.run(60);f.run(60);
  const data=f.api.dashboardData();
  assert.equal(data.logins.length,1);assert.ok(data.logins[0]<=data.time);
  assert.equal(data.rows[0].times,undefined);
});

test('web release includes sound and excludes bot entry points',()=>{
  const code=require('./build-dashboard.cjs');
  const ctx={};vm.runInNewContext(code,ctx);
  assert.deepEqual(Object.keys(ctx).filter(k=>!k.endsWith('_')).sort(),['dashboardData','doGet']);
  assert.ok(code.includes('id="muteSound"'));
  assert.doesNotMatch(code,/youtube|ytLogin|testSound|soundBox|<iframe/i);
});

test('manual trashtalkers keep their tag and session after leaving the guild',()=>{
  const f=fixture(), feed=guildFeed(f);
  f.store.setProperties({WATCHLIST:'Manual',BOTTERS:'Archer',TRASHTALKER:'Test Knight,Other'});
  feed(['Test Knight','Other','Guildmate']);f.run(0);f.run(50);
  assert.equal(f.sent.filter(m=>m.text.startsWith('[TRASHTALKER] "Test Knight" has just logged in')).length,1);
  const start=f.api.load_(f.store).players['test knight'].since;
  feed(['Guildmate']);f.run(51);
  const s=f.api.load_(f.store), cfg=f.api.config_();
  assert.equal(s.players['test knight'].since,start);
  assert.equal(s.players.other.tag,'[TRASHTALKER] ');
  assert.ok(f.sent.some(m=>m.text.startsWith('[TRASHTALKER] "Test Knight" has just reached level 51')));
  assert.match(f.api.onlinePages_(cfg,s,new Map()).join('\n'),/\[TRASHTALKER\] • 1 online/);
  assert.match(f.api.reportPages_(cfg,s,new Map()).join('\n'),/\[TRASHTALKER\] • 1\/2 online/);
  assert.equal(f.api.dashboardData().rows.filter(r=>r.list==='Trashtalker').length,2);
  f.run(0);
  assert.ok(f.sent.some(m=>m.text.startsWith('[TRASHTALKER] "Test Knight" has just logged out')));
});
test('adding a trashtalker moves a manual entry and preserves other lists',()=>{
  const f=fixture();
  f.store.setProperties({BOTTERS:'Archer',TRASHTALKER:'Other'});
  f.api.fetch_=()=>({character:{character:{name:'Test Knight',world:'Tempestera'}}});
  assert.match(f.api.changeWatch_(f.api.config_(),'addtrashtalker','Test Knight'),/^\[TRASHTALKER\]/);
  assert.equal(f.store.getProperty('TRASHTALKER'),'Other,Test Knight');
  assert.equal(f.store.getProperty('WATCHLIST'),'');
  assert.equal(f.store.getProperty('BOTTERS'),'Archer');
});

test('/dashboard shares only the configured public URL in the monitored group',()=>{
  const f=fixture(),tg=f.api.tg_;
  const url='https://script.google.com/macros/s/test-123_abc/exec';
  f.store.setProperty('DASHBOARD_URL',url);
  f.api.tg_=(cfg,method,body)=>method==='getMe'?{username:'SampleBot'}:tg(cfg,method,body);
  const add=(text,id=-42)=>f.updates.push({update_id:f.updates.length+1,
    message:{text,chat:{id},date:Date.now()/1000}});
  add('/dashboard@OtherBot');add('/dashboard',-99);add('/dashboard bad');f.run(0);
  assert.equal(f.sent.length,0);
  add('/dashboard@SampleBot');add('/dashboard');f.run(0);
  assert.equal(f.sent.length,1);
  assert.equal(f.sent[0].text,'Tempestera dashboard\n'+url);
  f.store.setProperty('DASHBOARD_URL',url.replace('/exec','/dev'));
  add('/dashboard');f.run(0);
  assert.match(f.sent[1].text,/not configured/);
});

test('every poll checks all 49 profiles and alerts on the last player without rotating',()=>{
  const f=fixture(),names=Array.from({length:49},(_,i)=>'Knight '+String.fromCharCode(65+Math.floor(i/26),65+i%26));
  f.store.setProperty('WATCHLIST',names.join(','));
  let calls=[],deaths=[];
  f.api.UrlFetchApp.fetchAll=reqs=>reqs.map(req=>{
    const name=decodeURIComponent(req.url.split('/').pop());
    calls.push(name);
    return {getResponseCode:()=>200,getContentText:()=>JSON.stringify({
      character:{character:{name,world:'Tempestera'},deaths:name===names[48]?deaths:[]}})};
  });
  f.run(0);
  const state=f.api.load_(f.store);
  state.deathCursor=48;
  state.players[names[48].toLowerCase()].deathStart=Date.now()-60000;
  f.api.save_(f.store,state);
  deaths=[{time:new Date(Date.now()-1000).toISOString(),level:77,killers:[{name:'dragon'}]}];
  f.run(0);
  assert.equal(f.api.load_(f.store).checked,49);
  assert.equal(f.sent.length,1);
  assert.ok(f.sent[0].text.includes(names[48]+'" died at level 77'));
  f.run(0);
  assert.equal(f.sent.length,1);
  assert.deepEqual(calls,[...names,...names,...names]);
});
test('larger rosters and departed guild members are fetched in the same run',()=>{
  const f=fixture(),names=Array.from({length:51},(_,i)=>'player '+i),sizes=[];
  f.api.UrlFetchApp.fetchAll=reqs=>{sizes.push(reqs.length);return []};
  f.api.rosterProfiles_({names,labels:new Map(names.map(k=>[k,k]))},{roster:{members:['Former Member']}});
  assert.deepEqual(sizes,[50,2]);
});
