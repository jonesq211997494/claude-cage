// Test only: drive the shipped renderer over Playwright's private pipe. Serve static app assets
// via route.fulfill, not a listening socket; service calls limited to the disposable test app.
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict');
module.exports=async function ui({repo,svc,groupId,screenshot,browserEnv}) {
  const {chromium}=require(path.resolve(repo,'node_modules/playwright-core'));
  const assets=path.resolve(repo,'out/renderer');
  const edge=path.join(process.env['ProgramFiles(x86)'],'Microsoft/Edge/Application/msedge.exe');
  const browser=await chromium.launch({executablePath:edge,env:{...process.env,...browserEnv},headless:true,args:['--disable-background-networking','--disable-sync']});
  let push;
  try {
    const page=await browser.newPage({viewport:{width:1320,height:870}});
    await page.route('**/*',route=>{
      const u=new URL(route.request().url());
      const rel=decodeURIComponent(u.pathname.slice(1));
      if(u.origin!=='https://collab.invalid'||!(/^(index\.html|assets\/[\w.-]+)$/.test(rel)))return route.abort();
      const file=path.join(assets,rel); if(!fs.existsSync(file))return route.abort();
      return route.fulfill({path:file});
    });
    const allowed=new Set(['listRuns','listCliWindows','getSettings','listGroups','listEmployees','getGroup','getAgents','getCeo','getCeoEvents','sendGroupMessage','markGroupRead']);
    await page.exposeFunction('testService',async(method,args)=>{if(!allowed.has(method))throw Error('test API unavailable');return svc[method](...args);});
    await page.addInitScript(()=>{const subs=new Set();window.fromTestService=m=>{for(const f of subs)f(m);};window.collab={platform:'win32',call:(m,...a)=>window.testService(m,a),subscribe:f=>(subs.add(f),()=>subs.delete(f)),monitorState:async()=>({phase:'stopped'}),monitorCall:async()=>null};});
    push=m=>{void page.evaluate(m=>window.fromTestService?.(m),m).catch(()=>{});};svc.on('push',push);
    await page.goto('https://collab.invalid/index.html#group='+encodeURIComponent(groupId));
    await page.locator('.rail-btn:has-text("项目组")').click({timeout:9000});
    const composer=page.locator('.composer-input:visible').first();await composer.fill('@Cage-Claude 从界面读取虚构说明');await composer.press('Enter');
    const card=page.locator('.turn-card').filter({hasText:'fixture turn 33'}).last();
    await card.locator('.tool-row.done .tool-title').waitFor({timeout:12000});
    assert.equal(await card.locator('.tool-title').innerText(),'Read · 虚构说明.txt');
    await card.scrollIntoViewIfNeeded();if(screenshot)await page.screenshot({path:screenshot});
    console.log('PASS shipped AgentCollab renderer in Edge: composer @Cage-Claude, reply 33 and completed Read file card');
  } finally {if(push)svc.off('push',push);await browser.close();}
};
