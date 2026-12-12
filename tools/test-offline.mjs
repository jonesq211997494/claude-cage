// Standalone offline test runner. Never let tests inherit application credentials or profiles.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import net from 'node:net';
import {once} from 'node:events';
import {spawnSync} from 'node:child_process';
import assert from 'node:assert/strict';

const root=path.dirname(import.meta.dirname);
const python=process.env.CAGE_TEST_PYTHON;
if(process.platform==='win32' && (!python || !path.isAbsolute(python) || !fs.statSync(python).isFile())) {
  throw Error('请先将 CAGE_TEST_PYTHON 指向本机可用的 Python 3 解释器绝对路径，勿使用应用商店占位程序。');
}
const ports=[39825,39826,39828,39829,39835,39836,39845,39846,39854,39855,39856,39858];
async function checkPorts(){
  for(const p of ports){
    const listener=net.createServer();
    listener.listen(p,'127.0.0.1');await once(listener,'listening');
    await new Promise(resolve=>listener.close(resolve));
  }
}
await checkPorts();
const temp=fs.mkdtempSync(path.join(os.tmpdir(),'cage-tests-')), data=path.join(temp,'ClaudeCage');
try {
  fs.mkdirSync(data);
  fs.writeFileSync(path.join(data,'app-config.json'),JSON.stringify({connectionMode:'vmware',vmrunExe:path.join(temp,'absent.exe'),vmxPath:path.join(temp,'absent.vmx'),vmIp:'127.0.0.1',sshPort:1,sshKey:path.join(temp,'absent.key')}));
  const env=Object.fromEntries(Object.entries(process.env).filter(([name])=>/^(Path|SystemRoot|windir|ComSpec|PATHEXT|ProgramFiles.*|CommonProgramFiles.*|ProgramData|PROCESSOR_ARCHITECTURE|NUMBER_OF_PROCESSORS|OS|PSModulePath|CAGE_TEST_PYTHON)$/i.test(name)));
  Object.assign(env,{LOCALAPPDATA:temp,APPDATA:temp,HOME:temp,USERPROFILE:temp,TMP:temp,TEMP:temp,CAGE_APP_DATA_DIR:data,CAGE_EXEC_DISABLE_TUNNEL:'1',CAGE_UI_PORT:'39854',CAGE_WEBDAV_PORT:'39855',CAGE_MOUNT_CTL_PORT:'39856',CAGE_EXEC_PORT:'39858'});
  const files=fs.readdirSync(path.join(root,'test')).filter(n=>n.endsWith('.test.mjs')).map(n=>'test/'+n);
  assert.ok(files.length);
  const result=spawnSync(process.execPath,['--test','--test-concurrency=2','--test-reporter=spec',...files],{cwd:root,env,windowsHide:true,encoding:'utf8',timeout:120000,maxBuffer:4194304});
  if(result.error)throw result.error;
  console.log('Test files:',files.length);console.log(result.status===0?result.stdout.slice(-300):result.stdout);
  if(result.stderr)console.error(result.stderr);
  assert.equal(result.status,0);
  assert.match(result.stdout,/skipped 0\b/);assert.match(result.stdout,/cancelled 0\b/);assert.match(result.stdout,/todo 0\b/);
}finally{
  await checkPorts();console.log('Test listeners released');
  fs.rmSync(temp,{recursive:true,force:true,maxRetries:5,retryDelay:200});
}
