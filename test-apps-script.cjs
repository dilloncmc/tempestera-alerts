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
