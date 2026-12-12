import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import assert from 'node:assert/strict';
import test from 'node:test';

// Exercise the exact handlers used by the inline UI, with controllable RFB, HTTP and timers.
const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
function section(start, end) {
  const a = html.indexOf(start), b = html.indexOf(end, a);
  assert.ok(a >= 0 && b > a);
  return html.slice(a,b);
}
function rig() {
  const canvas = {width:1000, height:600}, stage = {...canvas}, label = {textContent:'unchanged'};
  const requests = [], timers = new Map(); let seq=0, disconnects=0;
  const state = {view:'browser',broConnected:true,broStarted:true,broRfb:{disconnect:() => disconnects++}};
  const ctx = {state,broProfile:{value:'fast'},window:{devicePixelRatio:2},document:{hidden:false},
    $: id => ({broStage:{getBoundingClientRect:()=>stage},broCanvasWrap:{querySelector:()=>canvas},broStateText:label})[id],
    setTimeout(fn,ms) { timers.set(++seq,{fn,ms});return seq; }, clearTimeout: id=>timers.delete(id),
    api: (path,opts)=>new Promise(resolve=>requests.push({path,...JSON.parse(opts.body),resolve}))};
  const handlers=runInNewContext(section('function getBrowserPhysicalSize()', 'broProfile.onchange =')+
    section('function cancelBrowserIdleDisconnect()', 'function connectBrowserRfb(')+
    section('let browserResizeRequest =','async function sendChineseToBrowser(')+
    '({scheduleBrowserResize, scheduleBrowserIdleDisconnect, cancelBrowserIdleDisconnect})',ctx);
  function fire(ms) { const item=[...timers].find(([,t])=>t.ms===ms); assert.ok(item,`missing ${ms}ms timer`);timers.delete(item[0]);return item[1].fn(); }
  return {state,stage,canvas,label,ctx,timers,requests,fire,...handlers,disconnects:()=>disconnects};
}
test('unchanged backing size does not issue a remote resize',async()=>{
  const r=rig();r.scheduleBrowserResize();await r.fire(260);assert.equal(r.requests.length,0);
});
test('resize burst coalesces, including a return to the still-visible original size',async()=>{
  const r=rig();r.stage.width=1100;r.scheduleBrowserResize();r.scheduleBrowserResize();assert.equal(r.timers.size,1);
  const first=r.fire(260);r.stage.width=1200;r.scheduleBrowserResize();await r.fire(260);
  r.stage.width=1000;r.scheduleBrowserResize();await r.fire(260);assert.equal(r.requests.length,1);
  r.requests[0].resolve({ok:true});await first;const last=r.fire(260);
  assert.deepEqual(r.requests.map(x=>[x.path,x.width]),[['/api/browser/resize',1100],['/api/browser/resize',1000]]);
  r.requests[1].resolve({ok:true});await last;assert.equal(r.timers.size,0);
});
test('no follow-up when latest target matches in-flight request',async()=>{
  const r=rig();r.stage.width=1100;r.scheduleBrowserResize();const first=r.fire(260);
  for(const w of [1200,1100]){r.stage.width=w;r.scheduleBrowserResize();await r.fire(260);}
  r.requests[0].resolve({ok:true});await first;assert.equal(r.requests.length,1);assert.equal(r.timers.size,0);
});
test('stale completion cannot update the new connection or clear its pending request',async()=>{
  const r=rig();r.stage.width=1100;r.scheduleBrowserResize();const old=r.fire(260);
  r.state.broRfb={};r.stage.width=1150;r.scheduleBrowserResize();const fresh=r.fire(260);
  r.requests[0].resolve({ok:true});await old;assert.equal(r.label.textContent,'unchanged');
  r.scheduleBrowserResize();await r.fire(260);assert.equal(r.requests.length,2);
  r.requests[1].resolve({ok:true});await fresh;
});
test('leaving the pane pauses only RFB after five seconds; quick return cancels',()=>{
  const r=rig();r.state.view='storage';r.scheduleBrowserIdleDisconnect();assert.equal(r.disconnects(),0);
  r.state.view='browser';r.cancelBrowserIdleDisconnect();assert.equal(r.timers.size,0);assert.equal(r.disconnects(),0);
  r.state.view='storage';r.scheduleBrowserIdleDisconnect();r.fire(5000);assert.equal(r.disconnects(),1);
  assert.equal(r.state.broStarted,true);assert.equal(r.state.broRfb,null);assert.equal(r.requests.length,0);
});
