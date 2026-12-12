// Isolated WeCom application callback and independent group bot. No command dispatcher.
import http from 'node:http';
import {createHash,createCipheriv,createDecipheriv,randomBytes,timingSafeEqual} from 'node:crypto';
const deny=()=>{throw Error('企业微信请求无效');};
const id=s=>typeof s==='string'&&/^[a-zA-Z0-9_.@-]{1,64}$/.test(s);
const digest=(...parts)=>createHash('sha1').update(parts.sort().join('')).digest('hex');
function fields(xml){
  if(typeof xml!=='string'||Buffer.byteLength(xml)>32768||!/^\s*<xml>[\s\S]*<\/xml>\s*$/.test(xml))deny();
  const body=xml.trim().slice(5,-6), result=Object.create(null);
  const re=/\s*<([A-Za-z][A-Za-z0-9]{0,39})>(?:<!\[CDATA\[([^\]<>]*)\]\]>|([^<>&]*))<\/\1>/y;
  let i=0;
  while(i<body.trimEnd().length){const m=re.exec(body);if(!m||Object.hasOwn(result,m[1]))deny();result[m[1]]=m[2]??m[3];i=re.lastIndex;}
  return result;
}
function encode(key,corp,text){
  const size=Buffer.alloc(4);size.writeUInt32BE(Buffer.byteLength(text));
  const raw=Buffer.concat([randomBytes(16),size,Buffer.from(text),Buffer.from(corp)]),n=32-raw.length%32;
  const aes=createCipheriv('aes-256-cbc',key,key.subarray(0,16)).setAutoPadding(false);
  return Buffer.concat([aes.update(Buffer.concat([raw,Buffer.alloc(n,n)])),aes.final()]).toString('base64');
}
function decode(key,corp,enc){
  const bytes=Buffer.from(enc,'base64');if(!bytes.length||bytes.length%32||bytes.toString('base64')!==enc)deny();
  const aes=createDecipheriv('aes-256-cbc',key,key.subarray(0,16)).setAutoPadding(false);
  const buf=Buffer.concat([aes.update(bytes),aes.final()]),n=buf.at(-1),end=20+buf.readUInt32BE(16);
  if(!n||n>32||!buf.subarray(-n).equals(Buffer.alloc(n,n))||end>buf.length-n||!buf.subarray(end,-n).equals(Buffer.from(corp)))deny();
  return new TextDecoder('utf8',{fatal:true}).decode(buf.subarray(20,end));
}
export function statusText({groups:g,diagnosis}){
  const allowed=new Set(['logged-in','logged-out','idle','busy','none','matched','mismatch','mounted','unmounted','ready','disabled','unavailable']);
  const code=/^(OK|VM_OFF|SSH_(AUTH|HOST_KEY|TIMEOUT|UNAVAILABLE)|PROBE_(TIMEOUT|INCOMPLETE)|EGRESS_UNVERIFIED|ENV_REJECTED)$/.test(diagnosis?.root)?diagnosis.root:'UNKNOWN';
  return ['Cage 网络 '+code,...Object.entries({account:'账号',seat:'席位',authorization:'授权',mount:'挂载',compute:'算力'}).map(([k,label])=>label+' '+(allowed.has(g?.[k])?g[k]:'unknown'))].join(' · ');
}
export function createWecom({config={},status,enabled,clock=Date.now,request=fetch}){
  const {corp,agent,token,aes,users,bot}=config,port=Number(config.port);
  const recipients=String(users||'').split(',').map(x=>x.trim());
  const callback=id(corp)&&/^[0-9]{1,12}$/.test(agent)&&/^[A-Za-z0-9]{3,32}$/.test(token||'')&&/^[A-Za-z0-9+/]{43}$/.test(aes||'')&&recipients.every(id)&&Number.isInteger(port)&&port>=1024&&port<=65535;
  const key=callback?Buffer.from(aes+'=','base64'):null;
  const notifications=typeof bot==='string'&&/^[a-zA-Z0-9_-]{16,100}$/.test(bot);
  const seen=new Map();let server,failed=false;
  function receive(method,url,body=''){
    if(!callback||!enabled()||url.length>8192||!['GET','POST'].includes(method))deny();
    const u=new URL(url,'http://127.0.0.1');if(u.pathname!=='/wecom')deny();
    const param=k=>{const all=u.searchParams.getAll(k);if(all.length!==1)deny();return all[0];};
    const t=param('timestamp'),nonce=param('nonce'),sig=param('msg_signature'),now=Math.floor(clock()/1000);
    if(!/^\d{10}$/.test(t)||Math.abs(now-Number(t))>300||!id(nonce)||!/^[a-f0-9]{40}$/.test(sig))deny();
    const enc=method==='GET'?param('echostr'):fields(body).Encrypt;
    if(!enc||!timingSafeEqual(Buffer.from(sig),Buffer.from(digest(token,t,nonce,enc))))deny();
    for(const [k,end] of seen)if(now>end)seen.delete(k);
    if(seen.has(sig)||seen.size>=4096)deny();
    const text=decode(key,corp,enc);seen.set(sig,Number(t)+300);
    if(method==='GET')return text;
    const m=fields(text);
    if(m.ToUserName!==corp||m.AgentID!==agent||!recipients.includes(m.FromUserName)||m.MsgType!=='text'||m.Content!=='状态')deny();
    const msg=statusText(status());if(!enabled())deny();
    const reply=encode(key,corp,`<xml><ToUserName><![CDATA[${m.FromUserName}]]></ToUserName><FromUserName><![CDATA[${corp}]]></FromUserName><CreateTime>${now}</CreateTime><MsgType><![CDATA[text]]></MsgType><Content><![CDATA[${msg}]]></Content></xml>`);
    const salt=randomBytes(12).toString('hex');
    return `<xml><Encrypt><![CDATA[${reply}]]></Encrypt><MsgSignature><![CDATA[${digest(token,String(now),salt,reply)}]]></MsgSignature><TimeStamp>${now}</TimeStamp><Nonce><![CDATA[${salt}]]></Nonce></xml>`;
  }
  function start(){
    if(!callback||server||!enabled())return;
    server=http.createServer({requestTimeout:6000,headersTimeout:5000,maxHeaderSize:12288},async(req,res)=>{
      try{
        let size=0;const chunks=[];
        for await(const b of req){if((size+=b.length)>32768)deny();chunks.push(b);}
        const reply=receive(req.method,req.url,Buffer.concat(chunks).toString());
        res.writeHead(200,{'Content-Type':req.method==='GET'?'text/plain':'application/xml','Cache-Control':'no-store'});res.end(reply);
      }catch{res.writeHead(403);res.end();}
    });
    server.maxConnections=8;server.on('error',()=>{failed=true;});server.listen(port,'127.0.0.1');server.unref();
  }
  async function notify(text){
    if(!notifications||!enabled()||!/^Cage 实验 [0-9a-f]{8} · (completed|failed|killed|timeout)$/.test(text))return {rejected:true};
    try{
      const res=await request('https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key='+bot,{method:'POST',redirect:'error',credentials:'omit',signal:AbortSignal.timeout(6000),headers:{'Content-Type':'application/json'},body:JSON.stringify({msgtype:'text',text:{content:text}})});
      if(!res.ok)return {};
      const chunks=[];let n=0;for await(const b of res.body){if((n+=b.length)>8192)return {};chunks.push(b);}
      const {errcode}=JSON.parse(Buffer.concat(chunks));return errcode===0?{ok:true}:Number.isInteger(errcode)?{rejected:true}:{};
    }catch{return {};}
  }
  return {receive,start,stop(){server?.close();server=null;},notify,capabilities:()=>({callback:!!server?.listening,failed,notifications})};
}
