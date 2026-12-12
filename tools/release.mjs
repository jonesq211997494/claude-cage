import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import assert from 'node:assert/strict';
import {hash, fingerprint, sourceMap, inspectBuild} from '../build-info.mjs';
import {verifyTree} from './installer.mjs';

const root=path.dirname(import.meta.dirname);
const read=(p)=>fs.readFileSync(path.join(root,p));
const pkg=JSON.parse(read('package.json'));
const version=pkg.version;
const lock=JSON.parse(read('package-lock.json'));
const manifestPath=path.join(root,'release-manifest.json');
const files=sourceMap(root);
assert.equal(version,lock.version); assert.equal(version,lock.packages[''].version);
assert.match(version,/^\d+\.\d+\.\d+$/);
for (const n of ['tools/test-offline.mjs','tools/WECOM.md','devices.mjs','monitor.mjs','operations.mjs','updates.mjs','state-store.mjs','tools/verify-install.mjs','tools/verify-ui.mjs','server.mjs','public/index.html','tools/Install.cmd','tools/Start.cmd','tools/Rollback.cmd','tools/Recover.cmd','tools/installer.mjs','tools/INSTALL.md','public/operations.mjs','public/phone.html','experiments.mjs','wecom.mjs','history-share.mjs','license.mjs','mount-daemon.mjs','collab/cage-acp.mjs','local-exec-bridge.mjs','win-local-exec.mjs','public/maintenance.mjs','tools/release.mjs']) assert.ok(files[n],n);
const fingerprintValue=fingerprint(files);
const dependencies={};
for(const base of Object.keys(lock.packages).filter(Boolean)) {
  assert.match(base,/^node_modules\/(?:@[\w-]+\/)?[\w-]+$/);
  const p=path.join(root,base);
  assert.equal(fs.lstatSync(p).isDirectory(),true);
  assert.equal(JSON.parse(read(`${base}/package.json`)).version,lock.packages[base].version);
  function visit(dir) {
    for (const e of fs.readdirSync(path.join(root,dir),{withFileTypes:true})) {
      assert.ok(!e.isSymbolicLink() && !e.name.startsWith('.') && !/\.(?:pem|key|token|log|env|pfx|sqlite)$/i.test(e.name));
      const n=dir+'/'+e.name;
      if (e.isDirectory()) visit(n);
      else { assert.ok(e.isFile());dependencies[n]=hash(read(n)); }
    }
  }
  visit(base);
}
const command=process.argv[2] || 'verify';
for (const p of Object.keys(files).filter(n=>n.endsWith('.mjs'))) {
  execFileSync(process.execPath,['--check',path.join(root,p)],{windowsHide:true});
}
for(const page of ['public/index.html','public/phone.html']) {
const html=read(page).toString();
if(page==='public/index.html')assert.ok(html.includes(`<title>Claude Cage · ${version}</title>`));
const modules=[...html.matchAll(/<script type="module">([\s\S]*?)<\/script>/g)];
assert.ok(modules.length);
for (const [,code] of modules) {
  execFileSync(process.execPath,['--input-type=module','--check'],{input:code,windowsHide:true});
  for (const [,name] of code.matchAll(/from\s+['"](?:\.?\/)([\w-]+\.mjs)['"]/g)) assert.ok(files['public/'+name],name);
  assert.ok(!/^(?:<<<<<<< |>>>>>>> |\|{7} |={7}$)/m.test(code),'Unresolved script merge');
}
}
for(const action of ['Install','Start','Rollback','Recover']) {
  const lines=read(`tools/${action}.cmd`).toString().split('\r\n');
  assert.ok(lines.includes(`"%~dp0..\\runtime\\node.exe" "%~dp0installer.mjs" ${action.toLowerCase()}`),action);
}
const runtime = {};
for (const name of ['node.exe','LICENSE']) {
  const file = path.join(path.dirname(process.execPath),name);
  assert.ok(fs.lstatSync(file).isFile());
  runtime['runtime/'+name]=hash(fs.readFileSync(file));
}
if (command==='stamp') {
  // Explicit maintainer operation; neither verify nor bundle may bless edited files.
  const next={version, builtAt:Date.now(), fingerprint:fingerprintValue,files,dependencies,runtime,platform:process.platform,arch:process.arch,node:process.versions.node};
  const tmp=manifestPath+'.new';
  fs.writeFileSync(tmp,JSON.stringify(next,null,2)+'\n',{flag:'wx'});
  fs.renameSync(tmp,manifestPath);
}
const info=inspectBuild(root);
assert.ok(info.verified,'release manifest mismatch');
const manifest=JSON.parse(read('release-manifest.json'));
assert.deepEqual(manifest.dependencies,dependencies,'dependency mismatch');
assert.deepEqual(manifest.runtime,runtime,'runtime mismatch');
assert.equal(manifest.platform,process.platform);assert.equal(manifest.arch,process.arch);
assert.equal(manifest.node,process.versions.node);
console.log(`Cage ${version} · ${info.build}: verified ${Object.keys(files).length} program and ${Object.keys(dependencies).length} dependency files`);
if(command==='bundle') {
  assert.equal(process.platform,'win32');
  const tar=path.join(process.env.SystemRoot,'System32','tar.exe');
  const output=path.resolve(process.argv[3] || path.join(root,'release'));
  fs.mkdirSync(output,{recursive:true});
  const dir=`Claude-Cage-${version}-win-${process.arch}`;
  const archive=path.join(output,`${dir}-${info.build}.zip`);
  if(fs.existsSync(archive)||fs.existsSync(archive+'.sha256')) throw Error('Archive already exists: '+archive);
  const temp=fs.mkdtempSync(path.join(os.tmpdir(),'cage-release-'));
  const dest=path.join(temp,dir);
  try {
    const included={...files,...dependencies,'release-manifest.json':hash(read('release-manifest.json'))};
    for(const [name,digest] of Object.entries(included)) {
      const target=path.join(dest,name);
      fs.mkdirSync(path.dirname(target),{recursive:true});
      const data=read(name);assert.equal(hash(data),digest);
      fs.writeFileSync(target,data,{flag:'wx'});
    }
    fs.mkdirSync(path.join(dest,'runtime'));
    for(const name of ['node.exe','LICENSE']) {
      const source=path.join(path.dirname(process.execPath),name);
      fs.copyFileSync(source,path.join(dest,'runtime',name));
      included['runtime/'+name]=runtime['runtime/'+name];
    }
    const zip=path.join(temp,'bundle.zip');
    execFileSync(tar,['-acf',zip,dir],{cwd:temp,windowsHide:true});
    const check=path.join(temp,'check'); fs.mkdirSync(check);
    execFileSync(tar,['-xf',zip],{cwd:check,windowsHide:true});
    const extracted=path.join(check,dir);
    assert.equal(verifyTree(extracted,included['release-manifest.json']).files.size,Object.keys(included).length);
    fs.copyFileSync(zip,archive,fs.constants.COPYFILE_EXCL);
    const sha=hash(fs.readFileSync(archive));
    fs.writeFileSync(archive+'.sha256',`${sha}  ${path.basename(archive)}\n`,{flag:'wx'});
    console.log('Unpacked and verified',Object.keys(included).length,'files:',archive,sha);
  } finally { fs.rmSync(temp,{recursive:true,force:true}); }
} else if(!['verify','stamp'].includes(command)) throw Error('Expected verify, stamp, or bundle');
