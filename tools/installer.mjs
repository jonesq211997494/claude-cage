// Run only from a trusted, unpacked Windows bundle. Never install into the data directory.
import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {fork,spawn} from 'node:child_process';
import {hash,fingerprint,isSource} from '../build-info.mjs';
import {atomicSettings,readSettings} from '../connection-policy.mjs';

const source = path.dirname(import.meta.dirname);
const fail = message => { throw Error(message); };
const digest = s => typeof s === 'string' && /^[a-f0-9]{64}$/.test(s);
const regular = file => {
  const st = fs.lstatSync(file);
  if (!st.isFile() || st.nlink !== 1) fail('预期独立普通文件');
  return fs.readFileSync(file);
};
function directories(dir) {
  const parent = path.dirname(dir);
  if (parent !== dir) directories(parent);
  const st = fs.lstatSync(dir,{throwIfNoEntry:false});
  if (st && !st.isDirectory()) fail('拒绝链接或非目录');
}
function safe(name) {
  return name.split('/').every(s => /^[a-zA-Z0-9_@.-]+$/.test(s) && !s.endsWith('.') && !/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(s));
}
export function verifyTree(dir, expected) {
  directories(path.resolve(dir));
  const raw = regular(path.join(dir,'release-manifest.json'));
  const id = hash(raw);
  if (expected && expected !== id) fail('版本清单已变化');
  const m = JSON.parse(raw);
  if(m.platform!==process.platform || m.arch!==process.arch || !/^[0-9]+[.][0-9]+[.][0-9]+$/.test(m.node) || Number(m.node.split('.')[0])<24) fail('平台、架构或运行时不兼容');
  if (!/^\d+\.\d+\.\d+$/.test(m.version) || fingerprint(m.files) !== m.fingerprint ||
      !m.files['server.mjs'] || !m.files['tools/installer.mjs'] || !m.files['license.mjs'] ||
      !m.dependencies['node_modules/ws/package.json'] || !m.runtime['runtime/node.exe'] || !m.runtime['runtime/LICENSE']) fail('版本清单不完整');
  const files = new Map([['release-manifest.json',id]]), keys = new Set(['release-manifest.json']);
  for (const [group,accept] of [[m.files,isSource],[m.dependencies,n=>n.startsWith('node_modules/')],[m.runtime,n=>['runtime/node.exe','runtime/LICENSE'].includes(n)]]) {
    for (const [name,h] of Object.entries(group)) {
      if (!safe(name) || !accept(name) || !digest(h) || keys.has(name.toLowerCase())) fail('清单路径或摘要无效');
      keys.add(name.toLowerCase()); files.set(name,h);
    }
  }
  let count = 0;
  function visit(rel) {
    for (const e of fs.readdirSync(path.join(dir,rel),{withFileTypes:true})) {
      const n = rel + e.name;
      if (e.isDirectory() && !e.isSymbolicLink()) visit(n+'/');
      else {
        if (!e.isFile() || !files.has(n) || hash(regular(path.join(dir,n))) !== files.get(n)) fail('文件缺失、额外或校验失败：'+n);
        count++;
      }
    }
  }
  visit('');
  if (count !== files.size || JSON.parse(regular(path.join(dir,'package.json'))).version !== m.version) fail('文件数量或版本不符');
  return {id,version:m.version,files};
}
function alive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) fail('进程身份未知');
  try { process.kill(pid,0); return true; } catch(e) { if (e.code==='ESRCH') return false; throw e; }
}
function idle(data) {
  for (const n of ['mount-daemon.starting','collab-projects.lock','live-mounts.lock','account-changes.lock']) {
    if (fs.existsSync(path.join(data,n))) fail('请先结束任务并释放运行锁');
  }
  for (const n of ['mount-daemon.json','managed-process.json']) {
    const p = path.join(data,n);
    if (fs.existsSync(p) && alive(JSON.parse(regular(p)).pid)) fail('请先退出 Cage 和独立挂载后台');
  }
}
function newer(a,b) {
  const x=a.split('.').map(BigInt), y=b.split('.').map(BigInt);
  for(let i=0;i<3;i++) if(x[i]!==y[i]) return x[i]>y[i];
  return false;
}
function launch(dir,data,recordPid) {
  return new Promise((resolve,reject) => {
    const child = fork(path.join(dir,'server.mjs'),[],{cwd:dir,execPath:path.join(dir,'runtime/node.exe'),execArgv:[],
      env:{...process.env,CAGE_APP_DATA_DIR:data},silent:true,windowsHide:true,detached:true,stdio:['ignore','ignore','ignore','ipc']});
    // No receipt means unknown: never start a fallback while this PID might live.
    let settled=false, grace;
    const timer = setTimeout(()=>finish(Error('启动回执超时，请核对进程后使用 Recover')),30000);
    function finish(error,url) {
      if(settled) return;
      settled=true;clearTimeout(timer);clearTimeout(grace);
      if(child.connected) child.disconnect();
      child.unref();
      if(error) reject(error); else resolve(url);
    }
    child.once('error',()=>finish(Error('启动失败')));
    child.once('exit',()=>finish(Error('服务在就绪前退出')));
    if(child.pid) {
      try {recordPid(child.pid);} catch {finish(Object.assign(Error('启动记录未确认，请手动核对进程'),{uncertain:true}));return;}
    }
    child.once('message',msg=>{
      if(msg?.type==='cage-ready' && msg.pid===child.pid && Number.isInteger(msg.port) && msg.port>0 && msg.port<=65535)
        grace=setTimeout(()=>finish(null,`http://127.0.0.1:${msg.port}/`),1000);
      else finish(Error('无法确认启动身份'));
    });
  });
}
export async function lifecycle(action,{root,data,bundle=source,start=launch,checkpoint=()=>{}}) {
  if(!['install','rollback','recover','start','status'].includes(action)) fail('操作无效');
  root=path.resolve(root); data=path.resolve(data); bundle=path.resolve(bundle);
  if([root,data].some(d=>d===path.dirname(d)) || [path.relative(root,data),path.relative(data,root)].some(r=>!r || (!path.isAbsolute(r) && !r.startsWith('..'+path.sep)))) fail('程序与数据必须分离');
  directories(root); directories(data);
  if(action==='install') fs.mkdirSync(root,{recursive:true});
  const at=n=>path.join(root,n), stateFile=at('install-state.json'), lock=at('.install.lock');
  const marker=at('.cage-managed-v1');
  if(!fs.existsSync(marker)) {
    if(action!=='install' || fs.readdirSync(root).length) fail('非受管目录，拒绝覆盖');
    fs.writeFileSync(marker,'Cage v1',{flag:'wx',flush:true});
  }
  if(regular(marker).toString()!=='Cage v1') fail('目录标记无效');
  if(action==='recover' && fs.existsSync(lock)) {
    const old=regular(lock).toString(), owner=JSON.parse(old);
    if(alive(owner.pid)) fail('更新仍在进行');
    // Recovery itself can lose power. Serialize the next recovery on the last
    // *dead* claimant, never steal from a live claimant or remove a changed lock.
    let predecessor=old;
    for(let i=0;;i++) {
      if(i>=32) fail('多次中断，请人工核对锁记录');
      const claim=at('.interrupted-'+hash(predecessor));
      const receipt=JSON.stringify({pid:process.pid,nonce:randomUUID(),interrupted:hash(old)});
      try { fs.writeFileSync(claim,receipt,{flag:'wx',flush:true}); break; }
      catch(e) {
        if(e.code!=='EEXIST') throw e;
        predecessor=regular(claim).toString();
        const previous=JSON.parse(predecessor);
        if((predecessor!==old && previous.interrupted!==hash(old)) || alive(previous.pid)) fail('恢复仍在进行或记录异常');
        if(predecessor===old) predecessor='legacy:'+old;
      }
    }
    if(regular(lock).toString()!==old) fail('锁已变化');
    fs.unlinkSync(lock);
  }
  const owner=JSON.stringify({pid:process.pid,nonce:randomUUID()});
  fs.writeFileSync(lock,owner,{flag:'wx',flush:true});
  try {
    directories(at('versions')); directories(at('backups'));
    for(const name of ['versions','backups']) fs.mkdirSync(at(name),{recursive:true});
    const versionDir=id=>digest(id)?at('versions/'+id):fail('版本标识无效');
    const check=id=>verifyTree(versionDir(id),id);
    const raw=fs.existsSync(stateFile)?regular(stateFile).toString():null;
    const parse=bytes=>{
      const v=JSON.parse(bytes);
      if(v?.schema!==1 || !digest(v.current) || !(v.previous===null || digest(v.previous)) || v.current===v.previous || typeof v.pending!=='boolean') fail('状态损坏，请使用 Recover');
      return v;
    };
    const launchMarker=at('launch-pid.json');
    const idleHere=()=>{
      idle(data);
      if(fs.existsSync(launchMarker)&&alive(JSON.parse(regular(launchMarker)).pid)) fail('已启动的进程仍存在，请先核对并退出');
    };
    let state=null;
    try { if(raw!==null) state=parse(raw); }
    catch { if(action!=='recover') fail('状态损坏，请使用 Recover'); }
    const backups=fs.readdirSync(at('backups')).filter(n=>/^[0-9]+-[a-f0-9-]+[.]json$/.test(n))
      .sort((a,b)=>Number.parseInt(b,10)-Number.parseInt(a,10));
    let sequence=Number.parseInt(backups[0]||'0',10);
    function backup(bytes) {
      sequence=Math.max(Date.now(),sequence+1);
      if(!Number.isSafeInteger(sequence)) fail('备份序号异常');
      fs.writeFileSync(at(`backups/${sequence}-${randomUUID()}.json`),bytes,{flag:'wx',flush:true});
    }
    if(!state && action==='install' && backups.length) fail('状态丢失，请使用 Recover');
    const save=next=>{
      if(raw) backup(raw);
      checkpoint('before-switch');
      atomicSettings(stateFile,raw,next);
      try { backup(JSON.stringify(next)); }
      catch (cause) { throw Error('程序指针已切换，但新状态备份失败。请勿重复启动，核对进程和磁盘后使用 Recover',{cause}); }
      return next;
    };
    if(action==='recover' && !state) {
      idleHere();
      for(const name of backups) {
        let candidate;
        try {
          const b=parse(regular(at('backups/'+name)));
          const id=b.pending && b.previous ? b.previous : b.current;
          check(id);
          candidate={schema:1,current:id,previous:id===b.current?b.previous:null,pending:b.pending && !b.previous};
        } catch {continue;}
        return save(candidate);
      }
      fail('无可验证的状态备份，未修改版本');
    }
    if(action!=='install' && !state) fail('尚未安装，重新运行 Install');
    if(action==='status') { check(state.current); return state; }
    idleHere();
    const restore=()=>{
      if(!state?.previous) fail('没有可用的前代，未更改当前版本');
      check(state.previous);
      return save({schema:1,current:state.previous,previous:state.current,pending:false});
    };
    if(action==='rollback') return restore();
    if(action==='recover') {
      if(state.pending && state.previous) return restore();
      try {check(state.current); return state;} catch {return restore();}
    }
    if(action==='install') {
      const pkg=verifyTree(bundle);
      const dir=versionDir(pkg.id),repair=state?.current===pkg.id;
      if(state && !repair) {
        const old=check(state.current);
        if(state.pending || !newer(pkg.version,old.version)) fail('需先完成启动验证；拒绝降级或同版本替换');
      }
      // An exact, fully validated bundle can repair its own broken tree. Never
      // reconstruct state from an unrecognized package or overwrite an old tree.
      let intact=false;
      if(fs.existsSync(dir)) {
        directories(dir);
        try {check(pkg.id);intact=true;} catch { /* quarantine after staging */ }
      }
      if(repair && intact) return state;
      if(!intact) {
        const stage=at('versions/.stage-'+randomUUID());
        fs.mkdirSync(stage);
        for(const name of pkg.files.keys()) {
          const dest=path.join(stage,name);
          fs.mkdirSync(path.dirname(dest),{recursive:true});
          fs.copyFileSync(path.join(bundle,name),dest,fs.constants.COPYFILE_EXCL);
        }
        checkpoint('staged',stage);
        verifyTree(stage,pkg.id);
        idleHere();
        // Persist the need for a fresh startup receipt before replacing a
        // damaged current tree. A power loss after publication must not make
        // an unstarted repair look like a previously confirmed installation.
        const next={schema:1,current:pkg.id,previous:repair?state.previous:state?.current??null,pending:true};
        if(repair) save(next);
        if(fs.existsSync(dir)) {
          if(!repair && pkg.id!==state?.previous) fail('发现未知同名版本目录，停止切换');
          fs.renameSync(dir,at('versions/.damaged-'+randomUUID()));
          checkpoint('quarantined');
        }
        fs.renameSync(stage,dir);
        checkpoint('published');
        if(repair) { check(pkg.id); return next; }
      }
      check(pkg.id); idleHere();
      return save({schema:1,current:pkg.id,previous:state?.current??null,pending:true});
    }
    let url;
    try {
      check(state.current);
      url=await start(versionDir(state.current),data,pid=>atomicSettings(launchMarker,readSettings(launchMarker),{pid}));
      if(!/^http:\/\/127\.0\.0\.1:\d+\/$/.test(url)) fail('未确认服务');
    } catch(e) {
      if(e.uncertain) throw e;
      idleHere();
      if(state.pending && state.previous) { restore(); throw Error('新版本启动失败，指针已恢复；请检查进程后手动启动',{cause:e}); }
      throw e;
    }
    if(state.pending) state=save({...state,pending:false});
    return {...state,url};
  } finally { if(readSettings(lock)===owner) fs.unlinkSync(lock); }
}
if(import.meta.main) {
  try {
    const root=process.env.CAGE_INSTALL_ROOT || path.join(process.env.LOCALAPPDATA,'ClaudeCage-Managed');
    const data=process.env.CAGE_APP_DATA_DIR || path.join(process.env.LOCALAPPDATA,'ClaudeCage');
    const result=await lifecycle(process.argv[2],{root,data});
    console.log('Cage:',result.current,'pending:',result.pending);
    if(result.url) {
      console.log(result.url);
      if(process.env.CAGE_NO_BROWSER!=='1') {
        const browser=spawn(path.join(process.env.SystemRoot,'explorer.exe'),[result.url],{detached:true,stdio:'ignore'});
        browser.once('error',()=>console.error('请在浏览器打开上述环回地址'));browser.unref();
      }
    }
  } catch(e) {console.error(e.message); process.exitCode=1;}
}
