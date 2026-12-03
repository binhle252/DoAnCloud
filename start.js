const { spawn } = require('node:child_process');
const jobs = [['user',3001],['driver',3002],['payment',3003],['ride',3004]].map(([name,port]) => spawn(process.execPath,['service.js',name],{stdio:'inherit',env:{...process.env,PORT:String(port)}}));
jobs.push(spawn(process.execPath,['gateway.js'],{stdio:'inherit',env:process.env}));
for (const signal of ['SIGINT','SIGTERM']) process.on(signal,()=>{ for(const p of jobs) p.kill(); process.exit(); });
