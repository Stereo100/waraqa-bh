const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto');
const rooms = new Map(), COLORS = ['r','y','g','b'], FACES = ['🦅','🐪','🐬','🦊','🐯','🐼'];

const rand = n => crypto.randomInt(n);

// ---- accounts, coins and shop ----
const CLIENT_ID=process.env.GOOGLE_CLIENT_ID||'';
const DB_URL=process.env.UPSTASH_REDIS_REST_URL||'', DB_TOKEN=process.env.UPSTASH_REDIS_REST_TOKEN||'';
const SECRET=process.env.SESSION_SECRET||DB_TOKEN||crypto.randomBytes(32).toString('hex');
const SHOP={back_red:0,back_gold:200,back_ocean:150,back_night:300,back_pearl:500,table_green:0,table_blue:200,table_red:250,table_black:400};
const mem=new Map(), locks=new Map();
async function redis(cmd){
  const r=await fetch(DB_URL,{method:'POST',headers:{authorization:'Bearer '+DB_TOKEN},body:JSON.stringify(cmd),signal:AbortSignal.timeout(8000)});
  if(!r.ok) throw new Error('db '+r.status);
  return (await r.json()).result;
}
async function load(uid){ if(!DB_URL) return mem.get(uid)||null; const v=await redis(['GET','bh:'+uid]); return v?JSON.parse(v):null; }
async function save(uid,p){ if(DB_URL) await redis(['SET','bh:'+uid,JSON.stringify(p)]); else mem.set(uid,p); }
// one change at a time per account, so coins are never lost or spent twice
function update(uid,fn){
  const next=(locks.get(uid)||Promise.resolve()).catch(()=>{}).then(async()=>{
    const p=await load(uid)||fresh(); const out=fn(p); await save(uid,p); return {p,out};
  });
  locks.set(uid,next); return next;
}
const fresh=()=>({name:'لاعب',avatar:'🦅',coins:100,gems:0,owned:['back_red','table_green'],back:'back_red',table:'table_green',wins:0,games:0,google:false,rp:0,xp:0,vip:0});
// real money through Tap Payments. Sales stay off until the key AND permanent storage are set.
const TAP_KEY=process.env.TAP_SECRET_KEY||'', BASE=process.env.BASE_URL||process.env.RENDER_EXTERNAL_URL||'';
const VIP={bhd:Number(process.env.VIP_BHD||1.5),days:30};
const canPay=()=>!!(TAP_KEY&&DB_URL&&BASE);
async function tap(path,body){
  const r=await fetch('https://api.tap.company/v2/'+path,{method:body?'POST':'GET',headers:{authorization:'Bearer '+TAP_KEY,'content-type':'application/json'},body:body&&JSON.stringify(body),signal:AbortSignal.timeout(15000)});
  if(!r.ok) throw new Error('tap '+r.status+' '+(await r.text()).slice(0,300));
  return r.json();
}
// never trust the browser or the webhook body: ask Tap what really happened, and grant each charge once
async function settle(id){
  if(!canPay()||!/^chg_[A-Za-z0-9_]+$/.test(id)) return false;
  const c=await tap('charges/'+id);
  const uid=c.metadata?.uid;
  if(c.status!=='CAPTURED'||c.currency!=='BHD'||c.metadata?.item!=='vip30'||Number(c.amount)<VIP.bhd||!uid) return false;
  await update(uid,p=>{
    p.paid=p.paid||[]; if(p.paid.includes(id)) return;
    p.paid.push(id); p.vip=Math.max(Date.now(),p.vip||0)+VIP.days*864e5;
  });
  return true;
}
const isVip=p=>(p.vip||0)>Date.now();
const today=()=>new Date(Date.now()+3*3600e3).toISOString().slice(0,10);
const MISSIONS={play3:['games',3,50,0],win1:['wins',1,80,0],rank1:['ranked',1,60,1]}; // [counter, goal, coins, gems]
const daily=p=>{if(p.day?.d!==today()) p.day={d:today(),games:0,wins:0,ranked:0,claimed:[]}; return p.day;};
let rankLock=Promise.resolve(); const rankMem={};
async function ranking(){ if(!DB_URL) return rankMem; const v=await redis(['GET','bh:ranking']); return v?JSON.parse(v):{}; }
function setRank(uid,name,rp){
  rankLock=rankLock.then(async()=>{
    const b=await ranking(); b[uid]={name,rp};
    if(DB_URL) await redis(['SET','bh:ranking',JSON.stringify(b)]);
  }).catch(e=>console.error(e.message));
}
const TURN_MS=Number(process.env.TURN_MS||20000), MATCH_MS=Number(process.env.MATCH_MS||8000);
const week=()=>{const d=new Date(Date.now()+3*3600e3);d.setUTCDate(d.getUTCDate()-(d.getUTCDay()+1)%7);return d.toISOString().slice(0,10);}; // weeks start Saturday, Bahrain time
let boardLock=Promise.resolve();
const boardMem=new Map();
async function board(){const k='bh:cup:'+week(); if(!DB_URL) return boardMem.get(k)||{}; const v=await redis(['GET',k]); return v?JSON.parse(v):{};}
function addCup(uid,name,pts){
  boardLock=boardLock.then(async()=>{
    const b=await board(); b[uid]={name,pts:(b[uid]?.pts||0)+pts};
    const k='bh:cup:'+week(); if(DB_URL) await redis(['SET',k,JSON.stringify(b),'EX',1209600]); else boardMem.set(k,b);
  }).catch(e=>console.error(e.message));
}
const sign=uid=>uid+'.'+crypto.createHmac('sha256',SECRET).update(uid).digest('base64url');
const who=t=>{t=String(t||'');const uid=t.slice(0,t.lastIndexOf('.'));const a=Buffer.from(t),b=Buffer.from(sign(uid));return uid&&a.length===b.length&&crypto.timingSafeEqual(a,b)?uid:null;};
async function googleUser(credential){
  const r=await fetch('https://oauth2.googleapis.com/tokeninfo?id_token='+encodeURIComponent(credential),{signal:AbortSignal.timeout(8000)});
  if(!r.ok) return null;
  const j=await r.json();
  if(!CLIENT_ID||j.aud!==CLIENT_ID||!['accounts.google.com','https://accounts.google.com'].includes(j.iss)||Number(j.exp)*1000<Date.now()) return null;
  return j;
}
const GPIC=/^https:\/\/lh\d\.googleusercontent\.com\/[\w\-\/=.]+$/;
function reward(room,winner){
  const humans=room.players.filter(p=>!p.bot);
  for(const p of humans){
    const won=room.players[winner]===p, many=humans.length>1;
    const coins=many?(won?60:15):(won?25:5);
    const rp=room.mode==='rank'?(won?(many?25:12):-8):0;
    const gems=room.mode==='cup'&&won?1:0;
    if(room.mode==='cup') addCup(p.uid,p.name,won?(many?10:5):1);
    update(p.uid,q=>{q.coins+=isVip(q)?Math.round(coins*1.5):coins;q.gems+=gems;q.rp=Math.max(0,(q.rp||0)+rp);q.games++;if(won)q.wins++;
      q.xp=(q.xp||0)+(won?30:10); const d=daily(q); d.games++; if(won)d.wins++; if(room.mode==='rank')d.ranked++;})
      .then(({p:q})=>{if(room.mode==='rank')setRank(p.uid,q.name,q.rp);}).catch(e=>console.error(e.message));
  }
}
async function account(path,m){
  if(path==='/auth'){
    let uid=who(m.session);
    if(m.credential){
      const g=await googleUser(String(m.credential));
      if(!g) return [401,{error:'فشل تسجيل الدخول'}];
      uid='g:'+g.sub;
      const {p}=await update(uid,p=>{
        if(!p.google){p.google=true;p.name=String(g.given_name||g.name||'لاعب').slice(0,14);if(GPIC.test(g.picture||''))p.avatar=g.picture;}
      });
      return [200,{session:sign(uid),profile:p}];
    }
    if(!uid) uid='x:'+crypto.randomUUID();
    const {p}=await update(uid,p=>{daily(p);});
    return [200,{session:sign(uid),profile:p}];
  }
  const uid=who(m.session); if(!uid) return [401,{error:'سجل الدخول من جديد'}];
  if(path==='/vip'){
    if(!canPay()) return [400,{error:'الدفع غير مفعّل بعد'}];
    const phone=String(m.phone||'').replace(/\D/g,'');
    if(!/^\d{8}$/.test(phone)) return [400,{error:'اكتب رقم هاتف من 8 أرقام'}];
    const p=await load(uid); if(!p) return [401,{error:'سجل الدخول من جديد'}];
    const c=await tap('charges',{amount:VIP.bhd,currency:'BHD',customer_initiated:true,threeDSecure:true,description:'VIP 30 days',
      metadata:{uid,item:'vip30'},customer:{first_name:p.name,phone:{country_code:973,number:Number(phone)}},
      source:{id:'src_all'},redirect:{url:BASE+'/paid'},post:{url:BASE+'/paid'}});
    return c.transaction?.url?[200,{url:c.transaction.url}]:[500,{error:'خطأ بالخادم'}];
  }
  const {p,out}=await update(uid,p=>{
    const d=daily(p);
    if(path==='/gift'){
      if(d.claimed.includes('gift')) return 'استلمت هدية اليوم';
      d.claimed.push('gift'); p.coins+=50; return;
    }
    if(path==='/mission'){
      const id=String(m.id); if(!Object.hasOwn(MISSIONS,id)) return 'غير موجود';
      const [key,goal,coins,gems]=MISSIONS[id];
      if(d.claimed.includes(id)||d[key]<goal) return 'ما تقدر تستلمها';
      d.claimed.push(id); p.coins+=coins; p.gems+=gems; return;
    }
    if(path==='/profile'){
      const name=String(m.name||'').trim().slice(0,14); if(name) p.name=name;
      const a=String(m.avatar||'');
      if(FACES.includes(a)||GPIC.test(a)||(a.length<=20000&&/^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/.test(a))) p.avatar=a;
      return;
    }
    const item=String(m.item); if(!Object.hasOwn(SHOP,item)) return 'غير موجود';
    if(!p.owned.includes(item)){
      if(p.coins<SHOP[item]) return 'النقود ما تكفي';
      p.coins-=SHOP[item]; p.owned.push(item);
    }
    p[item.split('_')[0]]=item;
  });
  return out?[400,{error:out}]:[200,{profile:p}];
}
function shuffle(a){ for(let i=a.length-1;i>0;i--){const j=rand(i+1);[a[i],a[j]]=[a[j],a[i]];} return a; }
function makeDeck(){
  const d=[]; let id=0; const add=(c,v)=>d.push({id:id++,c,v});
  for(const c of COLORS){ add(c,'0'); for(const v of ['1','2','3','4','5','6','7','8','9','skip','rev','+2']){add(c,v);add(c,v);} }
  for(let i=0;i<4;i++){add('w','wild');add('w','+4');}
  return shuffle(d);
}
function draw(room,p,n){
  for(let i=0;i<n;i++){
    if(!room.deck.length){ const top=room.pile.pop(); room.deck=shuffle(room.pile); room.pile=[top]; }
    const card=room.deck.pop(); if(!card) break; p.hand.push(card);
  }
}
function start(room){
  room.deck=makeDeck(); room.pile=[];
  for(const p of room.players){p.hand=[];p.said=false;draw(room,p,7);}
  let i=room.deck.findIndex(c=>/^\d$/.test(c.v));
  room.pile.push(room.deck.splice(i,1)[0]);
  room.color=room.pile[0].c; room.turn=rand(room.players.length); room.dir=1;
  room.state='play'; room.seq=(room.seq||0)+1; room.last=null; room.winner=null; room.drawn=null; room.msg='بدأت اللعبة';
}
const playable=(room,card)=>card.c==='w'||card.c===room.color||card.v===room.pile[room.pile.length-1].v;
const step=(room,n)=>{const len=room.players.length; room.turn=((room.turn+room.dir*n)%len+len)%len; room.drawn=null; room.seq++;};

const EMOJI=['😂','😎','😡','😭','😱','🔥','👏','❤️'];
function act(room,idx,m){
  const p=room.players[idx];
  if(m.type==='emoji'){
    if(!EMOJI.includes(m.e)) return 'غير موجود';
    if(Date.now()-(p.sent||0)<1500) return 'انتظر شوي';
    p.sent=Date.now(); room.emoji={from:idx,e:m.e,n:(room.emoji?.n||0)+1}; return;
  }
  if(room.mode&&(m.type==='bot'||(m.type==='start'&&room.state==='lobby'))) return 'المباراة تبدأ تلقائياً';
  if(m.type==='start'){
    if(idx!==0) return 'صاحب الغرفة فقط يبدأ';
    if(room.state==='play') return 'اللعبة شغالة';
    if(room.players.length<2) return 'تحتاج لاعبين على الأقل';
    start(room); return;
  }
  if(m.type==='bot'){
    if(idx!==0) return 'صاحب الغرفة فقط يضيف بوت';
    if(room.state!=='lobby') return 'اللعبة بدأت';
    if(room.players.length>=4) return 'الغرفة ممتلئة';
    room.players.push({name:'بوت '+room.players.length,avatar:'🤖',token:crypto.randomUUID(),hand:[],res:null,bot:true}); return;
  }
  if(room.state!=='play') return 'اللعبة لم تبدأ';
  if(m.type==='last'){ p.said=true; room.msg=p.name+': آخر ورقة!'; return; }
  if(room.turn!==idx) return 'مو دورك';
  if(m.type==='draw'){
    if(room.drawn!==null) return 'سحبت خلاص، العب أو مرّر';
    const before=p.hand.length; draw(room,p,1); p.said=false; room.msg=p.name+' سحب ورقة';
    const c=p.hand[before];
    if(c&&playable(room,c)) room.drawn=c.id; else step(room,1);
    return;
  }
  if(m.type==='pass'){ if(room.drawn===null) return 'اسحب أولاً'; step(room,1); return; }
  if(m.type!=='play') return 'أمر غير معروف';
  const i=p.hand.findIndex(c=>c.id===m.card); const card=p.hand[i];
  if(!card) return 'الورقة غير موجودة';
  if(room.drawn!==null&&card.id!==room.drawn) return 'العب الورقة المسحوبة أو مرّر';
  if(!playable(room,card)) return 'ما تنلعب هذه الورقة';
  if(card.c==='w'&&!COLORS.includes(m.color)) return 'اختر لون';
  p.hand.splice(i,1); room.pile.push(card); room.last=idx;
  room.color=card.c==='w'?m.color:card.c;
  room.msg=p.name+' لعب ورقة';
  if(!p.hand.length){ room.state='end'; room.winner=p.name; reward(room,idx); return; }
  if(p.hand.length===1&&!p.said){ draw(room,p,2); room.msg=p.name+' نسي "آخر ورقة" وسحب 2'; }
  if(p.hand.length!==1) p.said=false;
  const two=room.players.length===2;
  if(card.v==='rev'){ room.dir*=-1; step(room,two?2:1); }
  else if(card.v==='skip') step(room,2);
  else if(card.v==='+2'||card.v==='+4'){ step(room,1); const t=room.players[room.turn]; draw(room,t,Number(card.v)); t.said=false; step(room,1); }
  else step(room,1);
}
const view=(room,p)=>({code:room.code,state:room.state,you:room.players.indexOf(p),turn:room.turn,dir:room.dir,
  color:room.color,top:room.pile[room.pile.length-1]||null,winner:room.winner,msg:room.msg,
  hand:p.hand.map(c=>({...c,ok:room.state==='play'&&room.players[room.turn]===p&&playable(room,c)&&(room.drawn===null||room.drawn===c.id)})),
  drawn:room.players[room.turn]===p&&room.drawn!==null,
  mode:room.mode||null, startsIn:room.startAt?Math.max(0,room.startAt-Date.now()):0, timeLeft:room.clock?Math.max(0,room.deadline-Date.now()):0, turnMs:TURN_MS,
  last:room.last??null,emoji:room.emoji||null,won:room.state==='end'&&room.winner===p.name,players:room.players.map(q=>({vip:!!q.vip,avatar:q.avatar,name:q.name,count:q.hand.length,online:!!q.res||!!q.bot}))});
function botTurn(room){
  room.timer=null;
  const idx=room.turn, p=room.players[idx];
  if(room.state!=='play'||!p.bot) return;
  const ok=p.hand.filter(c=>playable(room,c)&&(room.drawn===null||room.drawn===c.id));
  const card=ok.find(c=>c.c!=='w')||ok[0];
  if(card){
    if(p.hand.length===2) p.said=true;
    const count=c=>p.hand.filter(x=>x.c===c&&x.id!==card.id).length;
    act(room,idx,{type:'play',card:card.id,color:[...COLORS].sort((a,b)=>count(b)-count(a))[0]});
  } else act(room,idx,{type:room.drawn===null?'draw':'pass'});
  push(room);
}
function timeUp(room){
  room.clock=null;
  if(room.state!=='play') return;
  const p=room.players[room.turn];
  draw(room,p,2); p.said=false; room.msg=p.name+' خلص وقته وسحب 2'; step(room,1); push(room);
}
function watchTurn(room){
  const live=room.state==='play'&&room.players.some(p=>p.res);
  if(!live||room.players[room.turn].bot){clearTimeout(room.clock);room.clock=null;room.timed=null;return;}
  if(room.clock&&room.timed===room.seq) return;
  clearTimeout(room.clock); room.timed=room.seq; room.deadline=Date.now()+TURN_MS; room.clock=setTimeout(timeUp,TURN_MS,room);
}
function matchStart(room){
  if(room.state!=='lobby') return;
  if(!room.players.some(p=>p.res)){rooms.delete(room.code);return;}
  while(room.players.length<(room.size||4)) room.players.push({name:'بوت '+room.players.length,avatar:'🤖',token:crypto.randomUUID(),hand:[],res:null,bot:true});
  start(room); push(room);
}
function push(room){
  watchTurn(room);
  // the room stays alive only while a person is connected
  if(room.players.some(p=>p.res)) room.used=Date.now();
  for(const p of room.players) if(p.res) p.res.write(`data: ${JSON.stringify(view(room,p))}\n\n`);
  if(room.state==='play'&&room.players[room.turn].bot&&!room.timer&&room.players.some(p=>p.res))
    room.timer=setTimeout(botTurn,Number(process.env.BOT_MS||1200),room);
}

function songs(){
  const out={};
  for(const dir of [__dirname,path.join(__dirname,'music')]){
    try{for(const n of fs.readdirSync(dir)) if(/\.mp3$/i.test(n)) out[n]=path.join(dir,n);}catch{}
  }
  return out;
}
const json=(res,code,o)=>{res.writeHead(code,{'content-type':'application/json; charset=utf-8'});res.end(JSON.stringify(o));};
const server=http.createServer((req,res)=>{
  const url=new URL(req.url,'http://x');
  if(req.method==='GET'&&url.pathname==='/'){
    res.writeHead(200,{'content-type':'text/html; charset=utf-8'}); return res.end(fs.readFileSync(path.join(__dirname,'index.html')));
  }
  if(req.method==='GET'&&url.pathname==='/events'){
    const room=rooms.get(url.searchParams.get('code')); const p=room&&room.players.find(q=>q.token===url.searchParams.get('token'));
    if(!p) return json(res,404,{error:'الغرفة غير موجودة'});
    res.writeHead(200,{'content-type':'text/event-stream','cache-control':'no-cache','x-accel-buffering':'no'});
    if(p.res) p.res.end(); p.res=res; push(room);
    const beat=setInterval(()=>res.write(': ping\n\n'),20000);
    req.on('close',()=>{clearInterval(beat); if(p.res===res){p.res=null;push(room);}});
    return;
  }
  if(req.method==='GET'&&url.pathname==='/ranking'){
    ranking().then(b=>json(res,200,Object.values(b).sort((x,y)=>y.rp-x.rp).slice(0,10)),()=>json(res,500,{error:'خطأ بالخادم'}));
    return;
  }
  if(req.method==='GET'&&url.pathname==='/cup'){
    board().then(b=>json(res,200,{week:week(),top:Object.values(b).sort((x,y)=>y.pts-x.pts).slice(0,10)}),()=>json(res,500,{error:'خطأ بالخادم'}));
    return;
  }
  // any .mp3 uploaded next to the game (or in /music) becomes part of the playlist
  if(req.method==='GET'&&url.pathname==='/songs') return json(res,200,Object.keys(songs()));
  if(req.method==='GET'&&url.pathname.startsWith('/song/')){
    let name; try{name=decodeURIComponent(url.pathname.slice(6));}catch{return json(res,404,{error:'غير موجود'});}
    const list=songs(); if(!Object.hasOwn(list,name)) return json(res,404,{error:'غير موجود'});
    const size=fs.statSync(list[name]).size, r=/^bytes=(\d+)-(\d*)$/.exec(req.headers.range||'');
    const from=r?Number(r[1]):0, to=r&&r[2]?Math.min(Number(r[2]),size-1):size-1;
    if(from>to){res.writeHead(416,{'content-range':'bytes */'+size});return res.end();}
    res.writeHead(r?206:200,{'content-type':'audio/mpeg','accept-ranges':'bytes','content-length':to-from+1,...(r&&{'content-range':`bytes ${from}-${to}/${size}`})});
    return fs.createReadStream(list[name],{start:from,end:to}).on('error',()=>res.destroy()).pipe(res);
  }
  // Tap sends the player back here (GET) and also notifies us here (POST)
  if(url.pathname==='/paid'&&req.method==='GET'){
    settle(url.searchParams.get('tap_id')||'').catch(e=>{console.error(e.message);return false;})
      .then(ok=>{res.writeHead(302,{location:'/?paid='+(ok?1:0)});res.end();});
    return;
  }
  if(url.pathname==='/paid'&&req.method==='POST'){
    let body=''; req.on('data',d=>{body+=d; if(body.length>30000) req.destroy();});
    req.on('end',async()=>{
      try{await settle(String(JSON.parse(body).id||'')); json(res,200,{ok:true});}
      catch(e){console.error(e.message); json(res,500,{error:'خطأ بالخادم'});}
    });
    return;
  }
  if(req.method==='GET'&&url.pathname==='/config') return json(res,200,{clientId:CLIENT_ID,saved:!!DB_URL,pay:canPay(),vipPrice:VIP.bhd});
  if(req.method==='POST'&&['/auth','/profile','/shop','/gift','/mission','/vip'].includes(url.pathname)){
    let body=''; req.on('data',d=>{body+=d; if(body.length>30000) req.destroy();});
    req.on('end',async()=>{
      try{const [code,out]=await account(url.pathname,JSON.parse(body)||{}); json(res,code,out);}
      catch(e){console.error(e.message); json(res,500,{error:'خطأ بالخادم'});}
    });
    return;
  }
  if(req.method==='POST'&&url.pathname==='/api'){
    let body=''; req.on('data',d=>{body+=d; if(body.length>30000) req.destroy();});
    req.on('end',async()=>{
      let m; try{m=JSON.parse(body)||{};}catch{return json(res,400,{error:'طلب خاطئ'});}
      if(['create','join','match'].includes(m.type)){
        const uid=who(m.session); let prof=null;
        try{prof=uid&&await load(uid);}catch(e){console.error(e.message);}
        if(!prof) return json(res,401,{error:'سجل الدخول من جديد'});
        const name=prof.name;
        let room;
        const mode=m.type==='match'&&['casual','rank','cup'].includes(m.mode)?m.mode:null;
        const size=[2,3,4].includes(m.size)?m.size:4;
        if(m.type==='match'&&!mode) return json(res,400,{error:'نوع غير معروف'});
        if(mode) room=[...rooms.values()].find(r=>r.mode===mode&&r.size===size&&r.state==='lobby'&&r.players.length<size&&!r.players.some(q=>q.uid===uid));
        if(m.type==='create'||(mode&&!room)){
          if(rooms.size>=500) return json(res,503,{error:'الخادم مزدحم'});
          let code; do{code=String(1000+rand(9000));}while(rooms.has(code));
          room={code,players:[],pile:[],state:'lobby',turn:0,dir:1,msg:'',used:Date.now()}; rooms.set(code,room);
          if(mode){room.mode=mode;room.size=size;room.startAt=Date.now()+MATCH_MS;setTimeout(matchStart,MATCH_MS,room);}
        } else if(m.type==='join'){
          room=rooms.get(String(m.code));
          if(room?.mode) return json(res,400,{error:'هذي مباراة تلقائية'});
          if(!room) return json(res,404,{error:'الرمز غير صحيح'});
          if(room.state!=='lobby') return json(res,400,{error:'اللعبة بدأت'});
          if(room.players.length>=4) return json(res,400,{error:'الغرفة ممتلئة'});
        }
        const p={name,uid,avatar:prof.avatar,vip:isVip(prof),token:crypto.randomUUID(),hand:[],res:null};
        room.players.push(p); push(room);
        return json(res,200,{code:room.code,token:p.token});
      }
      const room=rooms.get(String(m.code)); const idx=room?room.players.findIndex(q=>q.token===m.token):-1;
      if(idx<0) return json(res,404,{error:'انتهت الغرفة'});
      const err=act(room,idx,m); if(err) return json(res,400,{error:err});
      push(room); json(res,200,{ok:true});
    });
    return;
  }
  json(res,404,{error:'غير موجود'});
});
setInterval(()=>{for(const [c,r] of rooms) if(Date.now()-r.used>2*3600e3) rooms.delete(c);},600000).unref();
server.listen(process.env.PORT||3000);
