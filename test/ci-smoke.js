'use strict';
const https = require('node:https');
const fs = require('node:fs');
const cert = fs.readFileSync(process.env.SHARED_BROWSER_TLS_CERT);
const port = Number(process.env.SHARED_BROWSER_TLS_PORT || 8443);
function call(token, method, params, ca = cert, host = 'localhost') {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify({jsonrpc:'2.0', id:1, method, params});
    const headers = {'Content-Type':'application/json','Accept':'application/json, text/event-stream','Content-Length':Buffer.byteLength(body)};
    if (token) headers.Authorization = `Bearer ${token}`;
    const req = https.request({host, port, path:'/mcp', method:'POST', headers, ca}, res => {
      let text = ''; res.setEncoding('utf8'); res.on('data', data => text += data);
      res.on('end', () => {
        try {
          const event = text.split(/\r?\n/).find(line => line.startsWith('data:'));
          resolve([res.statusCode, JSON.parse(event ? event.slice(5).trim() : text)]);
        } catch { reject(new Error('Invalid gateway response')); }
      });
    });
    req.on('error', reject); req.end(body);
  });
}
async function main() {
  let tools;
  for (let i=0; i<600; i++) {
    try { const [status, body] = await call('fixture-alpha', 'tools/list', {});
      if (status === 200 && body.result?.tools) { tools = body.result.tools; break; } } catch {}
    if (i===599) throw Error('TLS proxy or upstream MCP server did not start');
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  const names = tools.map(tool => tool.name);
  if (!names.includes('snapshot') || names.includes('eval') || names.includes('settings')) throw Error('unsafe tools exposed');
  if ((await call('fixture-beta', 'tools/list', {}))[0] !== 200) throw Error('Beta credential rejected');
  if ((await call(null, 'tools/list', {}))[0] !== 401) throw Error('anonymous request accepted');
  await call('fixture-alpha', 'tools/list', {}, []).then(() => { throw Error('untrusted certificate accepted'); },
    e => { if (!['DEPTH_ZERO_SELF_SIGNED_CERT', 'SELF_SIGNED_CERT_IN_CHAIN'].includes(e.code)) throw e; });
  await call('fixture-alpha', 'tools/list', {}, undefined, '127.0.0.1').then(() => { throw Error('hostname mismatch accepted'); },
    e => { if (e.code !== 'ERR_TLS_CERT_ALTNAME_INVALID') throw e; });
  for (const [name,args] of [['tabs',{action:'new'}],['navigate',{url:'https://example.com'}],['eval',{tab:1,expression:'1'}],['snapshot',{tab:1}]]) {
    const [,reply] = await call('fixture-alpha','tools/call',{name,arguments:args});
    if (!reply.error) throw Error(`${name} accepted without a lent tab`);
  }
  fs.unlinkSync(`${process.env.SHARED_BROWSER_CREDENTIAL_DIR}/alpha/token`);
  if ((await call('fixture-alpha', 'tools/list', {}))[0] !== 401) throw Error('revoked token accepted');
  if ((await call('fixture-beta', 'tools/list', {}))[0] !== 200) throw Error('Alpha revocation affected OpenCode');
  console.log('TLS, per-agent credentials and lent-tab smoke: PASS');
}
main().catch(error => { console.error(error.message); process.exit(1); });
