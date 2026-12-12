import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {partition} from '../state-store.mjs';
export function fixture(t){
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'cage 测试 '));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const file=n=>path.join(dir,n);
  const put=(n,value)=>fs.writeFileSync(file(n),JSON.stringify(value));
  put('app-config.json',{connectionMode:'vps',vmIp:'example.invalid',vmUser:'dev',sshKey:'synthetic'});
  return {dir,file,put,scope:partition(dir)};
}
