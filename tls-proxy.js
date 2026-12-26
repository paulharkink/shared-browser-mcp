'use strict';

// Browse and Supergateway bind their agent APIs to loopback. Every external
// operation authenticates a distinct agent and is limited to user-lent tabs.
const https = require('node:https');
const http = require('node:http');
const fs = require('node:fs');
const crypto = require('node:crypto');

const certFile = process.env.SHARED_BROWSER_TLS_CERT || '/run/shared-browser/tls/tls.crt';
const keyFile = process.env.SHARED_BROWSER_TLS_KEY || '/run/shared-browser/tls/tls.key';
const credentialDir = process.env.SHARED_BROWSER_CREDENTIAL_DIR || '/run/shared-browser/credentials';
const enabledDir = process.env.SHARED_BROWSER_ENABLED_DIR || '/run/shared-browser/enabled';
// The list is explicit: unexpected files in the credential directory never grant access.
const names = (process.env.SHARED_BROWSER_AGENTS || '').split(',').map(name => name.trim());
if (!names.length || names.some(name => !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(name)) ||
    new Set(names).size !== names.length || names.length > 100) {
  throw new Error('SHARED_BROWSER_AGENTS must contain 1-100 unique, comma-separated agent names');
}
const gatewayPort = Number(process.env.SHARED_BROWSER_GATEWAY_PORT || 8000);
const listenPort = Number(process.env.SHARED_BROWSER_TLS_PORT || 8443);
const discovery = new Set(['initialize', 'notifications/initialized', 'ping', 'tools/list']);
const tabTools = new Set(['navigate', 'snapshot', 'click', 'fill', 'type', 'press', 'select',
  'hover', 'drag', 'scroll', 'wait_for', 'dialog', 'upload', 'emulate', 'screenshot', 'screenshot_diff']);
const visibleTools = new Set(['tabs', 'status', ...tabTools]);
const maxBody = 12 * 1024 * 1024;

function credentials() { return {cert:fs.readFileSync(certFile), key:fs.readFileSync(keyFile)}; }
function identity(header) {
  const match = /^Bearer ([^\s]+)$/i.exec(header || '');
  if (!match) return null;
  const presented = crypto.createHash('sha256').update(match[1]).digest();
  const matched = [];
  for (const name of names) {
    try {
      if (fs.readFileSync(`${enabledDir}/${name}`, 'utf8').trim() !== 'true') continue;
      const token = fs.readFileSync(`${credentialDir}/${name}/token`, 'utf8').trim();
      if (!token || /\s/.test(token)) continue;
      const expected = crypto.createHash('sha256').update(token).digest();
      if (crypto.timingSafeEqual(presented, expected)) matched.push(name);
    } catch (error) {
      if (error.code !== 'ENOENT') console.error('Unable to read an agent credential');
    }
  }
  return matched.length === 1 ? matched[0] : null;
}
function reject(res, status, message, id = null) {
  res.writeHead(status, {'content-type':'application/json'});
  res.end(JSON.stringify({jsonrpc:'2.0', id, error:{code:-32001, message}}));
}
function sendResult(res, id, result) {
  res.writeHead(200, {'content-type':'application/json'});
  res.end(JSON.stringify({jsonrpc:'2.0', id, result}));
}
function upstreamCall(message) {
  return new Promise((resolve, reject) => {
    const body = Buffer.from(JSON.stringify(message));
    const request = http.request({host:'127.0.0.1', port:gatewayPort, method:'POST', path:'/mcp',
      headers:{'content-type':'application/json', accept:'application/json, text/event-stream', 'content-length':body.length},
      timeout:5000, agent:false}, response => {
      let size = 0;
      const chunks = [];
      response.on('data', chunk => { size += chunk.length; if (size > maxBody) request.destroy(); else chunks.push(chunk); });
      response.on('error', reject);
      response.on('end', () => {
        try {
          if (response.statusCode !== 200) throw new Error('upstream unavailable');
          const text = Buffer.concat(chunks).toString('utf8');
          const event = text.split(/\r?\n/).find(line => line.startsWith('data:'));
          const parsed = JSON.parse(event ? event.slice(5).trim() : text);
          if (parsed.error || !parsed.result || parsed.id !== message.id) throw new Error('upstream response invalid');
          resolve(parsed.result);
        } catch (error) { reject(error); }
      });
    });
    request.on('timeout', () => request.destroy());
    request.on('error', reject);
    request.end(body);
  });
}
async function lentTabs() {
  const result = await upstreamCall({jsonrpc:'2.0', id:'lent-tab-check', method:'tools/call',
    params:{name:'tabs', arguments:{action:'list'}}});
  if (result.isError || !Array.isArray(result.content) || result.content.length !== 1 ||
      result.content[0]?.type !== 'text' || typeof result.content[0].text !== 'string') throw new Error('tab list invalid');
  const parsed = JSON.parse(result.content[0].text);
  if (!Array.isArray(parsed.tabs)) throw new Error('tab list invalid');
  const seen = new Set();
  for (const tab of parsed.tabs) {
    if (!tab || !Number.isSafeInteger(tab.tab) || tab.tab < 0 || seen.has(tab.tab)) throw new Error('tab list invalid');
    seen.add(tab.tab);
  }
  return parsed.tabs.filter(tab => tab.lent === true);
}
async function handle(req, res) {
  if (req.url === '/healthz' && req.method === 'GET') {
    const health = http.get({host:'127.0.0.1', port:gatewayPort, path:'/healthz'}, upstream => {
      res.writeHead(upstream.statusCode); upstream.pipe(res);
    });
    health.on('error', () => res.writeHead(503).end());
    return;
  }
  const agent = identity(req.headers.authorization);
  if (!agent) return reject(res, 401, 'Unauthorized');
  if (req.method !== 'POST' || req.url !== '/mcp') return reject(res, 405, 'Unsupported request');
  const chunks = [];
  let bytes = 0;
  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes > maxBody) return reject(res, 413, 'Request too large');
    chunks.push(chunk);
  }
  const body = Buffer.concat(chunks);
  let message;
  try { message = JSON.parse(body.toString('utf8')); } catch { return reject(res, 400, 'Invalid JSON'); }
  if (!message || Array.isArray(message) || typeof message !== 'object' || typeof message.method !== 'string')
    return reject(res, 400, 'Invalid MCP request');
  if (message.method === 'tools/list') {
    try {
      const result = await upstreamCall(message);
      if (!Array.isArray(result.tools)) throw new Error('tools invalid');
      result.tools = result.tools.filter(tool => visibleTools.has(tool.name)).map(tool => {
        const outputSchema = {type:'object', properties:{tabs:{type:'array', items:{type:'object'}}}, required:['tabs']};
        if (tool.name === 'tabs') return {...tool, description:'List tabs explicitly lent by the user. Agents cannot create or close tabs.',
          inputSchema:{type:'object', properties:{action:{type:'string', enum:['list']}}, additionalProperties:false}, outputSchema};
        if (tool.name === 'status') return {...tool, outputSchema};
        if (!tabTools.has(tool.name)) return tool;
        const schema = tool.inputSchema || {};
        const properties = {...schema.properties, tab:{type:'integer', minimum:0, description:'Numeric ID of a tab explicitly lent by the user.'}};
        if (tool.name === 'navigate') for (const key of ['newWindow','windowOf','group','browser','id']) delete properties[key];
        return {...tool, description:`Use an explicitly lent tab. ${tool.description || ''}`,
          inputSchema:{...schema, properties, required:[...new Set([...(schema.required || []), 'tab'])]}};
      });
      return sendResult(res, message.id ?? null, result);
    } catch { return reject(res, 503, 'Browser tool discovery unavailable', message.id ?? null); }
  }
  let tab = null;
  if (!discovery.has(message.method)) {
    if (message.method !== 'tools/call' || !message.params || typeof message.params !== 'object' ||
        !visibleTools.has(message.params.name)) return reject(res, 200, 'Only explicitly lent tabs can be used', message.id ?? null);
    const {name, arguments: args = {}} = message.params;
    if (!args || typeof args !== 'object' || Array.isArray(args)) return reject(res, 400, 'Invalid tool arguments', message.id ?? null);
    if (name === 'tabs' || name === 'status') {
      if (name === 'tabs' && (Object.keys(args).some(key => key !== 'action') || (args.action && args.action !== 'list')))
        return reject(res, 200, 'Creating or closing tabs is disabled', message.id ?? null);
      if (name === 'status' && Object.keys(args).length) return reject(res, 400, 'Invalid tool arguments', message.id ?? null);
      try {
        const tabs = await lentTabs();
        return sendResult(res, message.id ?? null, {content:[{type:'text', text:JSON.stringify({tabs})}], structuredContent:{tabs}});
      } catch { return reject(res, 503, 'Unable to verify lent tabs', message.id ?? null); }
    }
    if (!tabTools.has(name) || !Number.isSafeInteger(args.tab) || args.tab < 0 ||
        (name === 'navigate' && ['newWindow','windowOf','group','browser','id'].some(key => key in args)))
      return reject(res, 200, 'An explicitly lent tab is required', message.id ?? null);
    tab = args.tab;
    try {
      if (!(await lentTabs()).some(item => item.tab === tab)) return reject(res, 200, 'Tab is not lent by the user', message.id ?? null);
    } catch { return reject(res, 503, 'Unable to verify lent tabs', message.id ?? null); }
  }
  const headers = {...req.headers, host:`127.0.0.1:${gatewayPort}`, 'content-length':String(body.length)};
  delete headers.authorization; delete headers['x-api-key']; delete headers['transfer-encoding'];
  const upstream = http.request({host:'127.0.0.1', port:gatewayPort, method:'POST', agent:false,
    path:'/mcp', headers}, response => { res.writeHead(response.statusCode, response.headers); response.pipe(res); });
  let checking = false, nextCheck = Date.now() + 1000;
  const guard = tab !== null && setInterval(async () => {
    if (identity(req.headers.authorization) !== agent) {
      upstream.destroy(); res.destroy(); return;
    }
    if (!checking && Date.now() >= nextCheck) {
      checking = true; nextCheck = Date.now() + 1000;
      let stillLent = false;
      try { stillLent = (await lentTabs()).some(item => item.tab === tab); } catch {}
      checking = false;
      if (!stillLent) { upstream.destroy(); res.destroy(); }
    }
  }, 200);
  upstream.on('error', () => { if (!res.headersSent) res.writeHead(502); res.end(); });
  res.on('close', () => { if (guard) clearInterval(guard); upstream.destroy(); });
  upstream.end(body);
}
const server = https.createServer(credentials(), (req, res) => {
  handle(req, res).catch(() => { if (!res.headersSent) reject(res, 500, 'Gateway unavailable'); else res.destroy(); });
});
let previous = '';
setInterval(() => {
  try {
    const next = credentials();
    const fingerprint = crypto.createHash('sha256').update(next.cert).update(next.key).digest('hex');
    if (fingerprint !== previous) { server.setSecureContext(next); previous = fingerprint; }
  } catch { console.error('Unable to reload browser TLS certificate'); }
}, 5000).unref();
server.listen(listenPort, '0.0.0.0');
