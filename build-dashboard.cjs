// Run locally with node build-dashboard.cjs. Never deploy the full monitor publicly.
const fs=require('node:fs'),vm=require('node:vm');
const source=fs.readFileSync(__dirname+'/Tempestera.gs','utf8').replace(/\r\n/g,'\n');
const split=source.indexOf('const DASHBOARD_HTML =');
if(split<0) throw Error('Dashboard template missing');
const server=source.slice(0,split);
const functions=new Map([...server.matchAll(/^function (\w+)\([^\n]*?\) \{[\s\S]*?^\}/gm)].map(m=>[m[1],m[0]]));
const keep=['load_','sessionXp_','completedSession_','lastSession_','minXp_','signed_','levelRange_',
  'gains_','knownExit_','offlineDuration_','offlineText_','reportLevel_','profileUrl_','dashboardData','doGet'];
const code=['// Read-only dashboard release',...server.match(/^const (?:DAY|utc|keyOf) = .*$/gm),
  ...keep.map(k=>{if(!functions.has(k)) throw Error('Missing '+k);return functions.get(k)}),source.slice(split)].join('\n');
if(/TELEGRAM_BOT_TOKEN|UrlFetchApp|setPropert|ScriptApp|cfg\.|config_\(/.test(code)) throw Error('Unsafe dashboard dependency');
new vm.Script(code);
if(require.main===module)process.stdout.write(code);
module.exports=code;
