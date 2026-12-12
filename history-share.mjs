// A grant points to one reviewed text projection. Never copy, merge or link the account trees.
import {randomUUID} from 'node:crypto';
import {store} from './state-store.mjs';
import {hash} from './build-info.mjs';
import {changeBlock} from './public/account-flow.mjs';
const invalid=()=>{throw Error('账号、席位、会话或共享范围已变化，请重新预览');};
const account=/^[a-z0-9][a-z0-9_-]{0,31}$/;
const session=/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const project=/^[\p{L}\p{N}_.-]{1,200}$/u;
// Read only the selected regular file. No globbing or caller-supplied directory roots.
export const reader=String.raw`import os, sys, json, stat, base64, re
r=json.loads(base64.b64decode(sys.argv[1]))
base='/home/dev'
reg=os.path.join(base,'.local/state/claude-cage/accounts.json')
def check():
    with open(reg,encoding='utf8') as f: d=json.load(f)
    ids={a['id']:a['createdAt'] for a in d['accounts']}
    if d['sharedHistory'] is not False or d['activeId']!=r['active'] or ids.get(r['fromId'])!=r['fromTime'] or ids.get(r['toId'])!=r['toTime']: raise ValueError()
check()
a=r['fromId'];p=r['project'];sid=r['session']
if not re.fullmatch('[a-z0-9][a-z0-9_-]{0,31}',a) or not re.fullmatch(r'[\w.-]{1,200}',p) or p in ('.','..') or not re.fullmatch('[0-9A-Fa-f-]{36}',sid):raise ValueError()
parts=['.claude'] if a=='default' else ['.claude-accounts',a]
fd=os.open(base,os.O_DIRECTORY|os.O_NOFOLLOW)
for part in parts+['projects',p]:
    nd=os.open(part,os.O_DIRECTORY|os.O_NOFOLLOW,dir_fd=fd); os.close(fd); fd=nd
h=os.open(sid+'.jsonl',os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK,dir_fd=fd)
s=os.fstat(h)
if not stat.S_ISREG(s.st_mode) or s.st_nlink!=1 or s.st_size>8388608:raise ValueError()
out=[]; length=0
with os.fdopen(h,encoding='utf8') as f:
    for line in f:
        o=json.loads(line); role=o.get('type')
        if role not in ('user','assistant') or o.get('isMeta') or o.get('isSidechain'):continue
        if o.get('sessionId')!=sid:raise ValueError()
        c=o.get('message',{}).get('content',[])
        if isinstance(c,list): c='\n'.join(b['text'] for b in c if isinstance(b,dict) and b.get('type')=='text')
        if not isinstance(c,str) or not c: continue
        length+=len(c)
        if length>65536 or len(out)>=500:raise ValueError()
        out.append(role+': '+c)
check()
print(json.dumps('\n\n'.join(out)))`;
export function historyReader(sshRun){
  return async spec=>{
    const source=Buffer.from(reader).toString('base64'), input=Buffer.from(JSON.stringify(spec)).toString('base64');
    const r=await sshRun(`flock -n -o /run/claude-cage/transition.lock python3 -I -c 'import base64;exec(base64.b64decode("${source}"))' ${input}`,12000);
    if(!r.ok)invalid();
    return JSON.parse(r.stdout);
  };
}
export function createHistoryShare({dir,scope,status,read,clock=Date.now,current}){
  const db=store(dir,'history-share',scope,{schema:1,grants:[]});
  let preview=null,busy=false;
  async function state(){
    const d=await status();
    if(!current()||!scope.current()||!d?.accountRevision||changeBlock(d)||d.sharedHistory!==false)invalid();
    const ids=new Map(d.accounts.map(a=>[a.id,a.createdAt]));
    return {ids,active:d.activeId,revision:d.accountRevision};
  }
  function valid(r,s){return account.test(r.fromId)&&account.test(r.toId)&&r.fromId!==r.toId&&[r.fromTime,r.toTime].every(x=>Number.isSafeInteger(x)&&x>0)&&
    s.ids.get(r.fromId)===r.fromTime&&s.ids.get(r.toId)===r.toTime&&typeof r.project==='string'&&project.test(r.project)&&!['.','..'].includes(r.project)&&typeof r.session==='string'&&session.test(r.session);}
  async function handle(action,b){
    if(busy)invalid();busy=true;
    try{
      const s=await state(),rows=db.get().grants;
      if(action==='list')return {active:s.active,targets:[...s.ids.keys()].filter(id=>id!==s.active),grants:rows.filter(r=>valid(r,s)&&(r.fromId===s.active||r.toId===s.active)).map(({id,fromId,toId,project,session})=>({id,fromId,toId,project,session}))};
      const row=rows.find(r=>r.id===b.id);
      if(action==='revoke'){
        if(!row||row.fromId!==s.active||s.ids.get(row.fromId)!==row.fromTime||b.confirmed!==true)invalid();
        db.update(d=>{d.grants=d.grants.filter(r=>r.id!==b.id);});preview=null;return {};
      }
      let grant;
      if(action==='preview'){
        preview=null;
        if(b.fromId!==s.active)invalid();
        grant={id:randomUUID(),fromId:s.active,fromTime:s.ids.get(s.active),toId:b.toId,toTime:s.ids.get(b.toId),project:b.project,session:b.session};
      }else if(action==='confirm'){
        const p=preview;preview=null;
        if(!p||p.grant.id!==b.id||p.revision!==s.revision||b.confirmed!==true||clock()<p.at||clock()>=p.at+120000||s.active!==p.grant.fromId)invalid();
        grant=p.grant;
      }else if(action==='view'&&row?.toId===s.active)grant=row;
      else invalid();
      if(!valid(grant,s))invalid();
      const text=await read({...grant,active:s.active});
      const after=await state();
      if(typeof text!=='string'||!text||text.length>100000||!valid(grant,after)||after.active!==s.active||s.revision!==after.revision)invalid();
      if(action==='preview'){
        preview={grant:{...grant,digest:hash(text)},at:clock(),revision:s.revision};
        return {id:grant.id,text,toId:grant.toId};
      }
      if(grant.digest!==hash(text))invalid();
      if(action==='view'){
        if(!db.get().grants.some(r=>JSON.stringify(r)===JSON.stringify(grant)))invalid();
        return {text};
      }
      db.update(d=>{if(d.grants.length>=200)invalid();d.grants.push(grant);});return {};
    }finally{busy=false;}
  }
  return {handle,busy:()=>busy};
}
