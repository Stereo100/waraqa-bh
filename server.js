const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto');
const rooms = new Map(), COLORS = ['r','y','g','b'], FACES = ['🦅','🐪','🐬','🦊','🐯','🐼'];

const rand = n => crypto.randomInt(n);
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
  room.state='play'; room.last=null; room.winner=null; room.drawn=null; room.msg='بدأت اللعبة';
}
const playable=(room,card)=>card.c==='w'||card.c===room.color||card.v===room.pile[room.pile.length-1].v;
const step=(room,n)=>{const len=room.players.length; room.turn=((room.turn+room.dir*n)%len+len)%len; room.drawn=null;};

function act(room,idx,m){
  const p=room.players[idx];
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
  if(!p.hand.length){ room.state='end'; room.winner=p.name; return; }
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
  last:room.last??null,players:room.players.map(q=>({avatar:q.avatar,name:q.name,count:q.hand.length,online:!!q.res||!!q.bot}))});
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
function push(room){
  // the room stays alive only while a person is connected
  if(room.players.some(p=>p.res)) room.used=Date.now();
  for(const p of room.players) if(p.res) p.res.write(`data: ${JSON.stringify(view(room,p))}\n\n`);
  if(room.state==='play'&&room.players[room.turn].bot&&!room.timer&&room.players.some(p=>p.res))
    room.timer=setTimeout(botTurn,Number(process.env.BOT_MS||1200),room);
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
  if(req.method==='POST'&&url.pathname==='/api'){
    let body=''; req.on('data',d=>{body+=d; if(body.length>30000) req.destroy();});
    req.on('end',()=>{
      let m; try{m=JSON.parse(body)||{};}catch{return json(res,400,{error:'طلب خاطئ'});}
      if(m.type==='create'||m.type==='join'){
        const name=String(m.name||'').trim().slice(0,14); if(!name) return json(res,400,{error:'اكتب اسمك'});
        let room;
        if(m.type==='create'){
          if(rooms.size>=500) return json(res,503,{error:'الخادم مزدحم'});
          let code; do{code=String(1000+rand(9000));}while(rooms.has(code));
          room={code,players:[],pile:[],state:'lobby',turn:0,dir:1,msg:'',used:Date.now()}; rooms.set(code,room);
        } else {
          room=rooms.get(String(m.code));
          if(!room) return json(res,404,{error:'الرمز غير صحيح'});
          if(room.state!=='lobby') return json(res,400,{error:'اللعبة بدأت'});
          if(room.players.length>=4) return json(res,400,{error:'الغرفة ممتلئة'});
        }
        const a=String(m.avatar||'');
        const avatar=a.length<=20000&&/^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/.test(a)?a:(FACES.includes(a)?a:FACES[0]);
        const p={name,avatar,token:crypto.randomUUID(),hand:[],res:null}; room.players.push(p); push(room);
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
