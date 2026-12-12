import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {fixture} from './synthetic.mjs';
import {hash} from '../build-info.mjs';
import {createWorkspaceFsActions} from '../workspace-fs.mjs';
const buffer=Buffer.from('合成附件'),expectedSha256=hash(buffer),name="a'b.txt";
test('mount checks input, final bytes, empty file and limits',async t=>{
  const f=fixture(t),dir='/home/dev/win-mount/test';let ro=false;
  const {uploadBuffer}=createWorkspaceFsActions({getMounts:()=>[{name:'test',localPath:f.dir,readOnly:ro}],getConnMode:()=>'vmware'});
  const send=(b,h)=>uploadBuffer({buffer:b,dir,name,expectedSha256:h});
  assert.equal((await send(buffer,'x')).ok,false);assert.ok(!fs.existsSync(f.file(name)));
  assert.equal((await send(buffer,expectedSha256)).sha256,expectedSha256);assert.deepEqual(fs.readFileSync(f.file(name)),buffer);
  assert.equal((await send(Buffer.alloc(0),hash(''))).bytes,0);
  assert.equal((await send(Buffer.alloc(25*1024*1024+1))).ok,false);
  ro=true;assert.equal((await send(buffer,expectedSha256)).ok,false);
  assert.equal(fs.statSync(f.file(name)).size,0);assert.ok(!fs.readdirSync(f.dir).some(n=>n.endsWith('.tmp')));
});
for(const confirmed of [true,false])test('lost SSH receipt: exactly one write and one read, verified='+confirmed,async()=>{
  const writes=[],reads=[];
  const {uploadBuffer}=createWorkspaceFsActions({spawnSsh(cmd){writes.push(cmd);throw Error('no receipt');},sshRun:async cmd=>{reads.push(cmd);return {ok:true,stdout:(confirmed?expectedSha256:hash('wrong'))+'  -\n'};}});
  const result=await uploadBuffer({dir:'/home/dev/projects/sample',name,buffer,expectedSha256});
  assert.equal(writes.length,1);assert.equal(reads.length,1);assert.match(writes[0],/mktemp/);assert.match(writes[0],/mv -fT/);assert.match(reads[0],/sha256sum/);assert.doesNotMatch(reads[0],/mv |mktemp|cat >/);
  assert.equal(result.ok,confirmed);assert.ok(confirmed?result.rechecked:result.unknown);
});
