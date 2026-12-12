import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';

export const hash = bytes => createHash('sha256').update(bytes).digest('hex');
export const fingerprint = files => hash(JSON.stringify(Object.entries(files).sort(([a],[b])=>a<b?-1:a>b?1:0)));
// Only release artifacts are candidates. Never enumerate app data or browser profiles.
export function isSource(name) {
  return name === 'test/Cage.fixture.json' || /^[\w-]+\.(?:mjs|py)$/.test(name) || /^tools\/(?:Install|Start|Rollback|Recover)\.cmd$/.test(name) || ['.gitattributes','package.json','package-lock.json','RELEASE.md','.gitignore'].includes(name) ||
    /^(?:public|tools|collab|test)(?:\/[\w-]+)*\/[\w-]+(?:\.[\w-]+)*\.(?:html|svg|mjs|cjs|js|css|py|sh|md|ps1)$/.test(name) ||
    /^collab\/remote\/(?:claude-cage-(?:seat|account|collab)|win-run)$/.test(name);
}
export function sourceMap(root) {
  const files = {};
  function visit(sub) {
    for (const entry of fs.readdirSync(path.join(root,sub),{withFileTypes:true})) {
      const name = sub ? `${sub}/${entry.name}` : entry.name;
      if (entry.isDirectory() && /^(?:public|tools|collab|test)(?:\/[\w-]+)*$/.test(name)) visit(name);
      else if (isSource(name)) {
        if (!entry.isFile()) throw new Error('Expected regular release file');
        files[name] = hash(fs.readFileSync(path.join(root,name)));
      }
    }
  }
  visit('');
  return files;
}
export function inspectBuild(root) {
  const {version} = JSON.parse(fs.readFileSync(path.join(root,'package.json'),'utf8'));
  const digest = fingerprint(sourceMap(root));
  let manifest;
  try { manifest = JSON.parse(fs.readFileSync(path.join(root,'release-manifest.json'),'utf8')); } catch {}
  return {version, build:digest.slice(0,12), builtAt: Number.isSafeInteger(manifest?.builtAt) ? manifest.builtAt : null,
    verified: !!manifest && version === manifest.version && manifest.fingerprint === digest && digest === fingerprint(manifest.files || {})};
}
