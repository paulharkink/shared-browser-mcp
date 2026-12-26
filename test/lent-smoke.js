'use strict';
const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const fs = require('node:fs');
const {spawn} = require('node:child_process');
const cert = fs.readFileSync(process.env.SHARED_BROWSER_TLS_CERT);
let tabs = [{tab:10, lent:true, title:'shared'}, {tab:20, lent:false, title:'unshared'}];
let child;
function listen(server) { return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port))); }
function close(server) { return new Promise(resolve => server.close(resolve)); }
function call(port, name, args) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify({jsonrpc:'2.0', id:1, method:'tools/call', params:{name, arguments:args}});
    const req = https.request({host:'localhost', port, path:'/mcp', method:'POST', ca:cert,
      headers:{authorization:'Bearer fixture-alpha', 'content-type':'application/json', 'content-length':Buffer.byteLength(body)}}, res => {
      let text = ''; res.setEncoding('utf8'); res.on('data', chunk => text += chunk);
      res.on('end', () => { try { resolve(JSON.parse(text)); } catch (e) { reject(e); } });
    });
    req.on('error', reject); req.end(body);
  });
}
async function main() {
  const upstream = http.createServer((req, res) => {
    let body = ''; req.on('data', chunk => body += chunk); req.on('end', () => {
      const request = JSON.parse(body);
      const result = request.params?.name === 'tabs'
        ? {content:[{type:'text', text:JSON.stringify({tabs})}]}
        : {content:[{type:'text', text:'ok'}]};
      res.writeHead(200, {'content-type':'application/json'});
      res.end(JSON.stringify({jsonrpc:'2.0', id:request.id, result}));
    });
  });
  const upstreamPort = await listen(upstream);
  const reservation = net.createServer(); const proxyPort = await listen(reservation); await close(reservation);
  child = spawn('node', [process.env.SHARED_BROWSER_PROXY_SCRIPT || '/opt/shared-browser/tls-proxy.js'], {
    env:{...process.env, SHARED_BROWSER_GATEWAY_PORT:String(upstreamPort), SHARED_BROWSER_TLS_PORT:String(proxyPort)},
    stdio:'ignore',
  });
  try {
    let listed;
    for (let i=0; i<100; i++) {
      try { listed = await call(proxyPort, 'tabs', {action:'list'}); break; } catch {}
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    if (!listed?.result || JSON.stringify(listed).includes('unshared')) throw Error('unshared tab was listed');
    if (!(await call(proxyPort, 'snapshot', {tab:10})).result) throw Error('lent tab was denied');
    for (const [name,args] of [['snapshot',{tab:20}],['tabs',{action:'new'}],['eval',{tab:10,expression:'1'}]]) {
      if (!(await call(proxyPort, name, args)).error) throw Error(`${name} was not blocked`);
    }
    tabs = [];
    if (!(await call(proxyPort, 'snapshot', {tab:10})).error) throw Error('taken-back tab was accepted');
    console.log('Lent-tab boundary smoke: PASS');
  } finally { child.kill('SIGTERM'); await close(upstream); }
}
main().catch(error => { if (child) child.kill('SIGTERM'); console.error(error.message); process.exit(1); });
