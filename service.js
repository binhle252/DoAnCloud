const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const name = process.argv[2];
const dir = process.env.DATA_DIR || path.join(__dirname,'data');
fs.mkdirSync(dir,{recursive:true});
const file = path.join(dir,`${name}.json`);
const defaults = {user:[],ride:[],payment:[],driver:[{id:'d1',name:'Nguyễn Minh',vehicle:'Honda Vision',plate:'59-A1 234.56',lat:10.7805,lng:106.6951},{id:'d2',name:'Trần An',vehicle:'Yamaha Grande',plate:'59-B2 456.78',lat:10.768,lng:106.688}]};
if(!defaults[name]) throw Error('Unknown service');
let records = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file,'utf8')) : defaults[name];
const save = () => fs.writeFileSync(file,JSON.stringify(records,null,2));
const urls = {user:process.env.USER_URL||'http://localhost:3001',driver:process.env.DRIVER_URL||'http://localhost:3002',payment:process.env.PAYMENT_URL||'http://localhost:3003'};
async function call(service,pathname,method='GET',body) { const r=await fetch(urls[service]+pathname,{method,headers:{'content-type':'application/json'},body:body&&JSON.stringify(body),signal:AbortSignal.timeout(8000)}); const v=await r.json(); if(!r.ok) throw Error(v.error||'Service unavailable'); return v; }
function distance(a,b){const rad=x=>x*Math.PI/180; const dlat=rad(b.lat-a.lat),dlng=rad(b.lng-a.lng); const h=Math.sin(dlat/2)**2+Math.cos(rad(a.lat))*Math.cos(rad(b.lat))*Math.sin(dlng/2)**2; return 6371*2*Math.asin(Math.sqrt(h));}
function point(p){return p && typeof p.lat==='number' && typeof p.lng==='number' && Number.isFinite(p.lat) && Number.isFinite(p.lng) && Math.abs(p.lat)<=90 && Math.abs(p.lng)<=180;}
http.createServer(async(req,res)=>{try{let raw=''; for await(const chunk of req){raw+=chunk; if(raw.length>10000) throw Error('Dữ liệu quá lớn');} const body=raw?JSON.parse(raw):{}; const u=new URL(req.url,'http://localhost'); const parts=u.pathname.split('/').filter(Boolean); let result;
if(u.pathname==='/health') result={service:name,status:'ok'};
else if(name==='user' && req.method==='POST' && u.pathname==='/users'){if(typeof body.name!=='string'||!body.name.trim()||body.name.length>80) throw Error('Vui lòng nhập tên hợp lệ'); result={id:crypto.randomUUID(),name:body.name.trim()}; records.push(result);save();}
else if(name==='user' && req.method==='GET' && parts[0]==='users'){result=records.find(x=>x.id===parts[1]); if(!result) throw Error('Không tìm thấy người dùng');}
else if(name==='driver' && req.method==='GET' && u.pathname==='/drivers') result=records;
else if(name==='driver' && req.method==='GET' && parts[0]==='drivers'){result=records.find(x=>x.id===parts[1]); if(!result) throw Error('Không tìm thấy tài xế');}
else if(name==='payment' && req.method==='POST' && u.pathname==='/payments'){if(!body.rideId||!Number.isInteger(body.amount)||body.amount<0||!['cash','demo'].includes(body.method)) throw Error('Thanh toán không hợp lệ'); result=records.find(x=>x.rideId===body.rideId); if(!result){result={id:crypto.randomUUID(),rideId:body.rideId,amount:body.amount,method:body.method,status:body.method==='cash'?'pay_on_arrival':'paid',createdAt:new Date().toISOString()};records.push(result);save();}}
else if(name==='ride' && req.method==='POST' && u.pathname==='/quote'){if(!point(body.pickup)||!point(body.destination)) throw Error('Tọa độ không hợp lệ'); const km=Math.max(.5,distance(body.pickup,body.destination)*1.25);result={distanceKm:Number(km.toFixed(2)),fare:Math.ceil((12000+km*7000)/1000)*1000};}
else if(name==='ride' && req.method==='POST' && u.pathname==='/rides'){if(!point(body.pickup)||!point(body.destination)||!['cash','demo'].includes(body.method)||!body.userId) throw Error('Thông tin chuyến đi không hợp lệ'); await call('user','/users/'+encodeURIComponent(body.userId)); const drivers=await call('driver','/drivers'); if(!drivers.length) throw Error('Không có tài xế'); const driver=drivers.sort((a,b)=>distance(a,body.pickup)-distance(b,body.pickup))[0]; const km=Math.max(.5,distance(body.pickup,body.destination)*1.25); const ride={id:crypto.randomUUID(),userId:body.userId,pickup:body.pickup,destination:body.destination,driverId:driver.id,distanceKm:Number(km.toFixed(2)),fare:Math.ceil((12000+km*7000)/1000)*1000,status:'driver_assigned',createdAt:new Date().toISOString()}; const payment=await call('payment','/payments','POST',{rideId:ride.id,amount:ride.fare,method:body.method}); ride.payment=payment;records.push(ride);save();result={...ride,driver};}
else if(name==='ride' && req.method==='GET' && parts[0]==='rides' && parts[1]){const ride=records.find(x=>x.id===parts[1]);if(!ride) throw Error('Không tìm thấy chuyến đi'); const driver=await call('driver','/drivers/'+encodeURIComponent(ride.driverId));result={...ride,driver};}
else {res.writeHead(404,{'content-type':'application/json'});res.end(JSON.stringify({error:'Not found'}));return;}
res.writeHead(200,{'content-type':'application/json; charset=utf-8'});res.end(JSON.stringify(result));}catch(e){res.writeHead(400,{'content-type':'application/json; charset=utf-8'});res.end(JSON.stringify({error:e.message}));}}).listen(Number(process.env.PORT),()=>console.log(`${name} listening on ${process.env.PORT}`));
