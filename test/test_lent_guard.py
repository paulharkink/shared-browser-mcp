#!/usr/bin/env python3
"""Exercise the lent-tab boundary through the real TLS proxy."""
import json
import os
import socket
import ssl
import subprocess
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


class LentTabBoundary(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.temp = tempfile.TemporaryDirectory()
        root = Path(cls.temp.name)
        cert, key = root / 'cert.pem', root / 'key.pem'
        subprocess.run(['openssl', 'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
                        '-keyout', str(key), '-out', str(cert), '-subj', '/CN=localhost',
                        '-addext', 'subjectAltName=DNS:localhost'], check=True,
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        (root / 'credentials/alpha').mkdir(parents=True)
        (root / 'credentials/alpha/token').write_text('test-token')
        cls.token_file = root / 'credentials/alpha/token'
        (root / 'enabled').mkdir()
        (root / 'enabled/alpha').write_text('true')
        for name in ('beta', 'gamma', 'delta', 'epsilon'):
            (root / 'credentials' / name).mkdir()
            (root / 'credentials' / name / 'token').write_text('test-' + name)
            (root / 'enabled' / name).write_text('true')
        cls.state = {'tabs': [], 'calls': [], 'broken': False, 'delay': False, 'sse': False}
        cls.started = threading.Event()

        class Upstream(BaseHTTPRequestHandler):
            def log_message(self, *_): pass
            def do_POST(self):
                msg = json.loads(self.rfile.read(int(self.headers['content-length'])))
                cls.state['calls'].append(msg)
                if msg.get('method') == 'tools/list':
                    result = {'tools': [{'name': n, 'inputSchema': {'type': 'object'}} for n in
                                        ('tabs', 'status', 'snapshot', 'navigate', 'click', 'eval', 'settings')]}
                elif msg.get('params', {}).get('name') == 'tabs':
                    if cls.state['broken']:
                        self.send_response(503); self.end_headers(); return
                    result = {'content': [{'type': 'text', 'text': json.dumps({'tabs': cls.state['tabs']})}]}
                else:
                    if cls.state['delay']:
                        cls.started.set(); time.sleep(3)
                    result = {'content': [{'type': 'text', 'text': 'fixture result'}]}
                payload = json.dumps({'jsonrpc': '2.0', 'id': msg.get('id'), 'result': result}).encode()
                if cls.state['sse']: payload = b'event: message\ndata: ' + payload + b'\n\n'
                self.send_response(200); self.send_header('Content-Type', 'text/event-stream' if cls.state['sse'] else 'application/json')
                self.send_header('Content-Length', str(len(payload))); self.end_headers()
                try: self.wfile.write(payload)
                except (BrokenPipeError, ConnectionResetError): pass

        cls.upstream = ThreadingHTTPServer(('127.0.0.1', 0), Upstream)
        threading.Thread(target=cls.upstream.serve_forever, daemon=True).start()
        with socket.socket() as sock:
            sock.bind(('127.0.0.1', 0)); cls.port = sock.getsockname()[1]
        env = dict(os.environ, SHARED_BROWSER_AGENTS='alpha,beta,gamma,delta,epsilon', SHARED_BROWSER_TLS_CERT=str(cert), SHARED_BROWSER_TLS_KEY=str(key),
                   SHARED_BROWSER_TLS_PORT=str(cls.port), SHARED_BROWSER_GATEWAY_PORT=str(cls.upstream.server_port),
                   SHARED_BROWSER_CREDENTIAL_DIR=str(root / 'credentials'), SHARED_BROWSER_ENABLED_DIR=str(root / 'enabled'))
        cls.proxy = subprocess.Popen(['node', str(ROOT / 'tls-proxy.js')], env=env,
                                     stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        cls.opener = urllib.request.build_opener(urllib.request.ProxyHandler({}),
            urllib.request.HTTPSHandler(context=ssl.create_default_context(cafile=str(cert))))
        for _ in range(100):
            try:
                with socket.create_connection(('127.0.0.1', cls.port), timeout=.1): break
            except OSError: time.sleep(.05)
        else: raise RuntimeError('proxy failed to start')

    @classmethod
    def tearDownClass(cls):
        cls.proxy.terminate(); cls.proxy.wait(timeout=5)
        cls.upstream.shutdown(); cls.upstream.server_close(); cls.temp.cleanup()

    def setUp(self):
        self.state.update(tabs=[], calls=[], broken=False, delay=False, sse=False)
        self.started.clear()
        self.token_file.write_text('test-token')

    def call(self, name, args=None, method='tools/call', token='test-token'):
        message = {'jsonrpc': '2.0', 'id': 42, 'method': method,
                   'params': {'name': name, 'arguments': args or {}} if method == 'tools/call' else {}}
        req = urllib.request.Request(f'https://localhost:{self.port}/mcp', json.dumps(message).encode(),
                                    {'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json',
                                     'Accept': 'application/json, text/event-stream'})
        try:
            with self.opener.open(req, timeout=5) as response: raw = response.read().decode()
        except urllib.error.HTTPError as error:
            with error: raw = error.read().decode()
        events = [line[5:].strip() for line in raw.splitlines() if line.startswith('data:')]
        return json.loads(events[0] if events else raw)

    def test_only_explicitly_lent_tabs_can_be_listed_or_used(self):
        self.state['tabs'] = [{'tab': 10, 'lent': True, 'title': 'lent'},
                              {'tab': 20, 'lent': False, 'title': 'agent-owned'}]
        result = self.call('tabs', {'action': 'list'})
        self.assertIn('lent', json.dumps(result))
        self.assertNotIn('agent-owned', json.dumps(result))
        self.assertNotIn('agent-owned', json.dumps(self.call('status')))
        self.assertIn('result', self.call('snapshot', {'tab': 10}))
        self.assertIn('error', self.call('snapshot', {'tab': 20}))
        self.state['tabs'] = []
        self.assertIn('error', self.call('snapshot', {'tab': 10}))

    def test_tab_list_and_status_return_the_advertised_structured_content(self):
        self.state['tabs'] = [{'tab': 10, 'lent': True}, {'tab': 20, 'lent': False}]
        tools = {item['name']: item for item in self.call('', method='tools/list')['result']['tools']}
        for name in ('tabs', 'status'):
            with self.subTest(tool=name):
                schema = tools[name]['outputSchema']
                self.assertEqual('object', schema['type'])
                self.assertIn('tabs', schema['required'])
                result = self.call(name)['result']
                self.assertEqual([{'tab': 10, 'lent': True}], result['structuredContent']['tabs'])
                self.assertEqual(result['structuredContent'], json.loads(result['content'][0]['text']))

    def test_creation_scripting_and_unscoped_calls_are_blocked(self):
        self.state['tabs'] = [{'tab': 10, 'lent': True}]
        for tool, args in [('tabs', {'action': 'new'}), ('tabs', {'action': 'close', 'tab': 10}),
                           ('navigate', {'url': 'https://example.com'}),
                           ('eval', {'tab': 10, 'expression': 'window.open()'}),
                           ('execute', {'tab': 10, 'script': 'anything'}), ('settings', {}),
                           ('snapshot', {}), ('snapshot', {'tab': '10'})]:
            with self.subTest(tool=tool, args=args): self.assertIn('error', self.call(tool, args))
        self.assertFalse(any(c.get('params', {}).get('name') in ('eval', 'execute', 'settings')
                             for c in self.state['calls']))
        self.assertIn('result', self.call('click', {'tab': 10, 'x': 1, 'y': 1}))

    def test_unavailable_tab_listing_fails_closed(self):
        self.state['broken'] = True
        self.assertIn('error', self.call('snapshot', {'tab': 10}))

    def test_all_configured_agents_share_access_only_to_lent_tabs(self):
        self.state['tabs'] = [{'tab': 10, 'lent': True}, {'tab': 20, 'lent': False}]
        for token in ('test-token', 'test-beta', 'test-gamma', 'test-delta', 'test-epsilon'):
            with self.subTest(token=token):
                self.assertIn('result', self.call('snapshot', {'tab': 10}, token=token))
                self.assertIn('error', self.call('snapshot', {'tab': 20}, token=token))

    def test_opencode_credential_can_be_revoked_without_disabling_alpha(self):
        self.state['tabs'] = [{'tab': 10, 'lent': True}]
        enabled = Path(self.temp.name) / 'enabled' / 'beta'
        enabled.write_text('false')
        try:
            self.assertIn('error', self.call('snapshot', {'tab': 10}, token='test-beta'))
            self.assertIn('result', self.call('snapshot', {'tab': 10}, token='test-token'))
        finally:
            enabled.write_text('true')

    def test_files_for_unconfigured_agents_do_not_grant_access(self):
        self.state['tabs'] = [{'tab': 10, 'lent': True}]
        root = Path(self.temp.name)
        (root / 'credentials/outsider').mkdir()
        (root / 'credentials/outsider/token').write_text('test-outsider')
        (root / 'enabled/outsider').write_text('true')
        self.assertIn('error', self.call('snapshot', {'tab': 10}, token='test-outsider'))
        self.assertIn('result', self.call('snapshot', {'tab': 10}, token='test-token'))

    def test_duplicate_tokens_do_not_authenticate_either_identity(self):
        self.state['tabs'] = [{'tab': 10, 'lent': True}]
        other = Path(self.temp.name) / 'credentials/beta/token'
        other.write_text('test-token')
        try:
            self.assertIn('error', self.call('snapshot', {'tab': 10}))
            self.assertIn('result', self.call('snapshot', {'tab': 10}, token='test-gamma'))
        finally:
            other.write_text('test-beta')

    def test_invalid_or_missing_agent_lists_fail_at_startup(self):
        for names in ('', 'alpha,alpha', '../outside', 'alpha,,beta'):
            with self.subTest(names=names):
                env = dict(os.environ, SHARED_BROWSER_AGENTS=names)
                result = subprocess.run(['node', str(ROOT / 'tls-proxy.js')], env=env,
                                        capture_output=True, text=True, timeout=5)
                self.assertNotEqual(0, result.returncode)
                self.assertIn('SHARED_BROWSER_AGENTS', result.stderr)

    def test_taking_back_a_tab_stops_a_long_running_response(self):
        self.state.update(tabs=[{'tab': 10, 'lent': True}], delay=True)
        def revoke():
            if self.started.wait(2): self.state['tabs'] = []
        worker = threading.Thread(target=revoke); worker.start()
        try:
            with self.assertRaises((OSError, urllib.error.URLError)):
                self.call('snapshot', {'tab': 10})
            self.assertTrue(self.started.is_set())
        finally: worker.join(timeout=3)

    def test_revoking_a_credential_stops_a_long_running_response(self):
        self.state.update(tabs=[{'tab': 10, 'lent': True}], delay=True)
        def revoke():
            if self.started.wait(2): self.token_file.unlink()
        worker = threading.Thread(target=revoke); worker.start()
        try:
            with self.assertRaises((OSError, urllib.error.URLError)):
                self.call('snapshot', {'tab': 10})
            self.assertTrue(self.started.is_set())
        finally: worker.join(timeout=3)

    def test_batched_calls_cannot_bypass_the_tab_check(self):
        batch = [{'jsonrpc':'2.0', 'id':1, 'method':'tools/list', 'params':{}},
                 {'jsonrpc':'2.0', 'id':2, 'method':'tools/call',
                  'params':{'name':'tabs', 'arguments':{'action':'new'}}}]
        req = urllib.request.Request(f'https://localhost:{self.port}/mcp', json.dumps(batch).encode(),
                                    {'Authorization':'Bearer test-token', 'Content-Type':'application/json'})
        with self.assertRaises(urllib.error.HTTPError) as error: self.opener.open(req, timeout=5)
        self.assertEqual(error.exception.code, 400)
        error.exception.close()
        self.assertFalse(self.state['calls'])

    def test_ambiguous_or_malformed_tab_lists_fail_closed(self):
        for tabs in ([{'tab': 10, 'lent': True}, {'tab': 10, 'lent': False}],
                     [{'tab': '10', 'lent': True}], [{'tab': 10, 'lent': 'true'}]):
            with self.subTest(tabs=tabs):
                self.state['tabs'] = tabs
                self.assertIn('error', self.call('snapshot', {'tab': 10}))

    def test_discovery_does_not_advertise_forbidden_tools(self):
        reply = self.call('', method='tools/list')
        names = {t['name'] for t in reply['result']['tools']}
        self.assertIn('snapshot', names)
        self.assertNotIn('eval', names)
        self.assertNotIn('settings', names)

    def test_upstream_sse_responses_work_for_discovery_and_lent_tabs(self):
        self.state.update(tabs=[{'tab': 10, 'lent': True}], sse=True)
        self.assertIn('result', self.call('', method='tools/list'))
        self.assertIn('result', self.call('snapshot', {'tab': 10}))


if __name__ == '__main__': unittest.main()
