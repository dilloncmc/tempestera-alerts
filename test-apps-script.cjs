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
  assert.deepEqual(f.sent.map(x=>x.text),['"Test Knight" has just reached level 51!','"Test Knight" has just logged in!']);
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
    '"TEST ARCHER" has left Example!', '"Test Knight" has just logged in!']);
});

test('guild-only joiners start silently and departed members lose pending alerts',()=>{
  const f=fixture(), feed=guildFeed(f);
  f.store.setProperty('WATCHLIST','[]');
  feed(['Visitor']); f.run(0);
  feed(['Test Knight']); f.run(50);
  assert.deepEqual(f.sent.map(m=>m.text),['"Test Knight" has joined Example!', '"Visitor" has left Example!']);
  f.run(0);f.run(51);
  assert.equal(f.sent.length,3);
  const s=f.api.load_(f.store);
  s.queue.push({key:'test knight',text:'obsolete'});f.api.save_(f.store,s);
  feed(['Visitor']);f.run(52);
  assert.deepEqual(f.sent.slice(3).map(m=>m.text),['"Visitor" has joined Example!', '"Test Knight" has left Example!']);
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
  assert.deepEqual(f.sent.map(m=>m.text),['"Test Knight" has just reached level 41!']);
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
  assert.deepEqual(f.sent.map(m=>m.text),['"Test Knight" died at level 81. Killed by a dragon, Mage (summon: demon).']);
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
  assert.deepEqual(f.sent.map(m=>m.text),['"Test Knight" died at level 21. Killed by rat.']);
});
