// Drive the real static UI on an ephemeral, unconfigured Cage listener. Replace all
// API traffic in a fresh browser context with local fixtures, never the user's data.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {fork} from 'node:child_process';
import {once} from 'node:events';
import {pathToFileURL} from 'node:url';
import assert from 'node:assert/strict';
import {generateKeyPairSync,sign} from 'node:crypto';
import {createOperations} from '../operations.mjs';
import {fixture} from '../test/synthetic.mjs';
import {hash,fingerprint} from '../build-info.mjs';

const root=path.dirname(import.meta.dirname);
const {chromium}=await import(pathToFileURL(path.resolve(process.argv[2])).href);
const executablePath=path.resolve(process.argv[3]);
const out=fs.mkdtempSync(path.join(os.tmpdir(),'cage-ui-shots-'));
console.log('Screens:',out);
const cleanup=[], f=fixture({after:cb=>cleanup.push(cb)}), data=f.file('empty');
const env={SystemRoot:process.env.SystemRoot,PATH:f.dir,LOCALAPPDATA:f.dir,APPDATA:f.dir,HOME:f.dir,USERPROFILE:f.dir,TEMP:f.dir,TMP:f.dir,CAGE_UI_PORT:'0',CAGE_APP_DATA_DIR:data,CAGE_EXEC_DISABLE_TUNNEL:'1'};
const server=fork(path.join(root,'server.mjs'),[],{cwd:f.dir,execArgv:[],env,windowsHide:true,stdio:['ignore','ignore','inherit','ipc']});
let browser;
try {
  const [ready]=await Promise.race([once(server,'message',{signal:AbortSignal.timeout(12000)}),once(server,'exit').then(()=>{throw Error('Cage exited before ready');})]);
  assert.equal(ready.pid,server.pid);assert.equal(ready.type,'cage-ready');assert.ok(ready.port>0);
  const origin='http://127.0.0.1:'+ready.port;
  assert.equal((await fetch(origin+'/api/operations/devices/list',{method:'POST',headers:{origin:'https://example.invalid'}})).status,403);
  const seat=Object.fromEntries(['anyBusy','collabBusy','ptyClaudeBusy','desktopRunning','desktopStarting','strayClaudeRunning','localVmActive'].map(k=>[k,false]));
  const account={ok:true,seat,accountRevision:'synthetic',sharedHistory:false,activeId:'default',accounts:[{id:'default',name:'样例 A',createdAt:1},{id:'second',name:'样例 B',createdAt:2}]};
  const {privateKey,publicKey}=generateKeyPairSync('ed25519');
  const files=Object.fromEntries(['server.mjs','tools/installer.mjs','license.mjs','package-lock.json'].map(n=>[n,hash(n)]));
  const manifest={version:'1.3.0',node:'26.0.0',platform:'win32',arch:'x64',builtAt:1,files,fingerprint:fingerprint(files),dependencies:{'node_modules/ws/package.json':hash('ws')},runtime:{'runtime/node.exe':hash('node'),'runtime/LICENSE':hash('license')}};
  const payload=JSON.stringify({manifest,product:'claude-cage-vm-ui',archiveSha256:hash('example'),expires:Date.now()+120000});
  const packet={payload,signature:sign(null,Buffer.from(payload),privateKey).toString('base64')};
  const ops=createOperations({...f,enabled:()=>true,events:()=>[],status:async()=>account,options:{config:{bot:'synthetic-bot-key'},key:publicKey.export({type:'spki',format:'pem'})},manifest:()=>manifest,
    sshRun:async()=>({ok:true,stdout:JSON.stringify('user: <b>合成文本</b>')})}); // No timer or sender is started.
  ops.observed({sshReady:false,sshFailure:'auth'});
  const errors=[];let form,proofCount=0,sessionReads=0;
  browser=await chromium.launch({executablePath,headless:true,args:['--disable-background-networking','--disable-component-update','--disable-sync','--no-first-run','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']});
  const ctx=await browser.newContext({viewport:{width:1320,height:940},serviceWorkers:'block'});
  ctx.setDefaultTimeout(6500);
  await ctx.route('**/*',async route=>{
    const req=route.request(),u=new URL(req.url()),p=u.pathname;
    if(u.origin!==origin){errors.push('outside origin');return route.abort();}
    if(!p.startsWith('/api/'))return route.continue();
    const send=json=>route.fulfill({json});
    if(p==='/api/app/lifecycle')return route.continue();
    if(p==='/api/app/window-closed')return route.continue();
    try {
      if(p==='/api/license/status')return send({valid:true,user:'演示',remainDays:1});
      if(p==='/api/app-config'){
        if(req.method()==='POST'){form=req.postDataJSON();return send({ok:true});}
        return send({configured:false,connectionMode:'vmware',sshPort:22});
      }
      if(p.startsWith('/api/operations/')){
        // Playwright intercepts before the browser adds wire headers. Test the
        // actual Host/Origin gate with a harmless request on the same listener.
        assert.equal(req.method(),'POST');assert.equal(req.headers()['content-type'],'application/json');
        const [area,action]=p.split('/').slice(3);
        const result=await ops.handle(area,action,req.postDataJSON());
        if(action==='register'||req.postDataJSON().proof)proofCount++;
        return send({...result,ok:true});
      }
      if(p==='/api/cli/sessions'){sessionReads++;return send({sessions:[{projectKey:'-synthetic',title:'样例',sessionId:'00000000-1111-2222-3333-444444444444'}]});}
      if(p==='/api/accounts/status')return send(account);
      if(p==='/api/doctor')return send({ok:true,checks:[],score:100});
      if(p==='/api/maintenance/report')return send({schema:1,mode:'vps',mount:{},events:[],app:{version:'1.3.0',build:'fixture'}});
      if(req.method()!=='GET')throw Error('unexpected write '+p);
      return send({ok:false,items:[],mounts:[],jobs:[],drives:[],error:'合成服务未启用'});
    }catch(e){errors.push(p+': '+e.message);return send({ok:false,error:'fixture rejected'});}
  });
  const page=await ctx.newPage(),phone=await ctx.newPage();
  for(const p of [page,phone]){
    p.on('pageerror',e=>errors.push(e.message));
    p.on('console',m=>{if(m.type()==='error')errors.push(m.text().slice(0,150));});
    p.on('dialog',d=>{if(d.type()!=='confirm')errors.push(d.message());return d.accept();});
  }
  const click=(box,name)=>box.getByRole('button',{name,exact:true}).click();
  const shot=async(box,name)=>box.screenshot({path:path.join(out,name+'.png')});
  try {
    await page.goto(origin,{waitUntil:'domcontentloaded'});
    assert.equal(await page.evaluate(async()=> (await fetch('/api/app/window-closed',{method:'POST'})).status),200);
    await page.locator('#cfgVmIp').waitFor();
    await page.locator('#cfgVmIp').fill('local.invalid');await page.locator('#cfgConnMode').selectOption('vps');
    assert.equal(await page.locator('#cfgVmIp').inputValue(),'');
    for(const [id,value] of Object.entries({cfgVmIp:'example.invalid',cfgSshKey:f.file('absent.key'),cfgLocalVmIp:'vm.invalid',cfgLocalVmKey:f.file('absent-vm.key')}))await page.locator('#'+id).fill(value);
    await Promise.all([page.waitForResponse(res=>res.url().endsWith('/api/app-config')&&res.request().method()==='POST'),page.locator('#btnSaveAppCfg').click()]);
    assert.equal(form.localVmIp,'vm.invalid');assert.equal(form.connectionMode,'vps');
    await page.locator('[data-view="storage"]').click();const exp=page.locator('#experimentsPanel');
    await exp.getByText('没有符合条件的记录。').waitFor();
    for(const name of ['实验甲','实验乙']){
      await click(exp,'新建计划');await page.getByLabel('实验名称').fill(name);await page.getByLabel('数值指标 JSON').fill('{"loss":0.2}');
      await click(page.locator('dialog'),'保存');await exp.getByText(name).waitFor();
    }
    await click(exp,'上移');await exp.locator('tbody tr:first-child').getByText('实验乙').waitFor();
    await shot(exp,'plans');
    await exp.getByLabel('筛选名称、分组或状态').fill('实验甲');await click(exp,'编辑');await page.locator('dialog input[type=checkbox]').check();await click(page.locator('dialog'),'保存');
    await exp.getByText('没有符合条件的记录。').waitFor();await exp.getByLabel('归档范围').selectOption('1');
    const [download]=await Promise.all([page.waitForEvent('download'),click(exp,'导出筛选结果')]);
    assert.deepEqual(JSON.parse(fs.readFileSync(await download.path())).map(r=>r.name),['实验甲']);
    await click(exp,'移除');await exp.getByText('没有符合条件的记录。').waitFor();
    await page.locator('[data-view="diagnostics"]').click();const panel=page.locator('#operationsPanel');
    await panel.getByLabel('统计区间').selectOption('7');await page.waitForFunction(()=>document.querySelector('[aria-label="统计区间"]')?.value==='7');
    await panel.getByLabel('只读巡检').selectOption('5');await click(panel,'保存巡检');
    await click(panel,'开启完成通知');await click(panel,'关闭完成通知');await panel.getByText('开启完成通知').waitFor();
    assert.equal((await ops.handle('monitor','report',{})).minutes,5);
    await panel.getByLabel('签名清单文件').setInputFiles({name:'signed.json',mimeType:'application/json',buffer:Buffer.from(JSON.stringify(packet))});
    await click(panel,'检查更新');await panel.getByText(/已是此版本/).waitFor();
    await page.locator('#btnThemeToggle').click();await shot(panel,'maintenance');
    await phone.setViewportSize({width:390,height:844});await phone.goto(origin+'/phone.html');
    async function transfer(action){
      const d=page.locator('dialog.op-dialog');const raw=await d.locator('textarea[readonly]').inputValue();
      assert.equal(JSON.parse(raw)[1],action);await phone.locator('#input').fill(raw);await phone.locator('#review').click();
      await phone.locator('#approve').click();await phone.waitForFunction(()=>document.getElementById('answer').value.length>0);
      const answer=await phone.locator('#answer').inputValue();await d.locator('textarea:not([readonly])').fill(answer);
      await click(d,'核对签名');return JSON.parse(answer).publicKey;
    }
    await click(panel,'配对手机');const key=await transfer('pair');await click(panel,'启用强制审批');
    await phone.reload();await click(panel,'关闭强制审批');assert.equal(await transfer('disable'),key);
    await panel.getByText('启用强制审批').waitFor();assert.equal(proofCount,2);
    await phone.locator('#input').fill('invalid');await phone.locator('#review').click();assert.ok(await phone.locator('#approve').isDisabled());await shot(phone,'phone');
    await click(panel,'撤销设备');await panel.getByText(/已配对 0 台/).waitFor();
    await page.locator('#btnSbAccountsView').click();const history=page.locator('#historyPanel');
    await click(history,'核对账号与共享');await history.getByLabel('目标账号').waitFor();assert.equal(sessionReads,0);
    await click(history,'读取当前会话列表');await history.locator('option[value="0"]').waitFor({state:'attached'});await click(history,'预览共享文本');
    const d=page.locator('dialog.op-dialog');assert.match(await d.locator('pre').innerText(),/<b>合成文本<\/b>/);assert.equal(await d.locator('pre b').count(),0);
    await click(d,'确认共享');await click(history,'撤销');await history.getByText(/default → second/).waitFor({state:'detached'});
    assert.deepEqual((await ops.handle('history-share','list',{})).grants,[]);
    assert.deepEqual(errors,[]);console.log('Cage loopback + real pages: setup, plan CRUD/export, monitor, offline signature, persistent mobile pairing/disable, read-only preview/revoke OK');
  }catch(e){console.error(errors);await shot(page,'failure');throw e;}
}finally{
  await browser?.close();
  if(server.exitCode===null && server.signalCode===null){const done=once(server,'exit');server.kill();await done;}
  for(const cb of cleanup)cb();
}
