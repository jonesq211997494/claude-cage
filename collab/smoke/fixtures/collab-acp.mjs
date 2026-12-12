// Offline fixture ONLY. No SSH, credentials, CLI, model, or caller-specified file reads.
import fs from 'node:fs';
import path from 'node:path';
import { serve, TurnFailure } from '../../acp-server.mjs';
const [base, project] = process.argv.slice(2);
if (!base || !path.basename(base).startsWith('cage-collab-test-') || !project) throw Error('test fixture requires isolated temporary directory');
const remoteRoot = '/fixture/project';
serve({ project, remoteRoot, stateDir: path.join(base,'bindings'), async runTurn({ sessionId, resume, signal, event }) {
  const mode = fs.readFileSync(path.join(base,'mode'),'utf8');
  fs.appendFileSync(path.join(base,'calls'), JSON.stringify({ sessionId, resume, mode })+'\n');
  if (mode === 'gate-blocked') throw new TurnFailure('自检失败，未启动');
  const store = path.join(base,sessionId+'.turn');
  let n;
  try { n = resume ? Number(fs.readFileSync(store,'utf8')) + 1 : 1; if (!resume && fs.existsSync(store)) throw Error(); }
  catch { throw new TurnFailure('原会话不存在，不会另开'); }
  fs.writeFileSync(store,String(n));
  event({ type:'system', subtype:'init', session_id:sessionId });
  const id='fixture-'+n;
  event({ type:'assistant', message:{ content:[{type:'tool_use',name:'Read',id,input:{file_path:remoteRoot+'/虚构说明.txt'}}] } });
  if (mode === 'disconnect') process.exit(4);
  if (mode === 'cancel') await new Promise((_,reject) => { signal.addEventListener('abort',()=>reject(Error('cancelled')),{once:true}); });
  const missed = mode === 'missing-file';
  event({ type:'user', message:{ content:[{type:'tool_result',tool_use_id:id,is_error:missed,content:missed?'not found':fs.readFileSync(path.join(base,'虚构说明.txt'),'utf8')}] } });
  const reply = `fixture turn ${n}`;
  event({type:'assistant',message:{content:[{type:'text',text:reply}]}});
  event({type:'result',subtype:'success',session_id:sessionId,result:reply});
} });
