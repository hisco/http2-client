const fs = require('fs');
const path = require('path');
const http = require('http');
const http2 = require('http2');
const net = require('net');
const tls = require('tls');
const nodeHttps = require('https');
const { EventEmitter } = require('events');
const { execFile } = require('child_process');
const { expect } = require('chai');
const client = require('../../lib/index');

const { HttpRequestManager, https } = client;
const key = fs.readFileSync(path.join(__dirname, '../fixtures/key.pem'));
const cert = fs.readFileSync(path.join(__dirname, '../fixtures/cert.pem'));
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Tells a test that its request reached the server
const arrivals = new EventEmitter();

function handler(req, res) {
  const chunks = [];
  req.on('error', () => {});
  res.on('error', () => {});
  if (req.url === '/slow')
    return arrivals.emit('slow');
  if (req.url === '/late')
    return setTimeout(() => res.end('late'), 400);
  if (req.url === '/early') {
    res.writeHead(200);
    res.write('early');
    return setTimeout(() => req.on('end', () => res.end()).resume(), 300);
  }
  if (req.url === '/headersfirst') {
    res.writeHead(200);
    res.flushHeaders ? res.flushHeaders() : res.write('');
    return setTimeout(() => res.end('body'), 50);
  }
  if (req.url === '/big')
    return res.end(Buffer.alloc(4 << 20, 'a'));
  if (req.url === '/empty') {
    res.statusCode = 204;
    return res.end();
  }
  if (req.url === '/cancels') {
    res.write('partial');
    return setTimeout(() => req.stream.close(http2.constants.NGHTTP2_CANCEL), 50);
  }
  if (req.url === '/resets')
    return req.stream.close(http2.constants.NGHTTP2_INTERNAL_ERROR);
  if (req.url === '/dies') {
    res.write('partial');
    return setTimeout(() => (req.stream && req.stream.session ? req.stream.session.destroy() : req.socket.destroy()), 50);
  }
  req.on('data', (chunk) => chunks.push(chunk));
  req.on('end', () => res.end(JSON.stringify({
    method: req.method, headers: req.headers, body: Buffer.concat(chunks).toString()
  })));
}

function startServer(protocol, serverOptions) {
  // The system may hand out a port that an earlier http1.1 server used
  [client.globalManager, client.http.globalManager, https.globalManager].forEach((manager) => manager.cachedHTTP1Result.clear());
  const options = Object.assign({ key, cert, allowHTTP1: true }, serverOptions);
  const server = protocol === 'h2' ? http2.createSecureServer(options, handler) :
    protocol === 'h1' ? nodeHttps.createServer(options, handler) : http.createServer(handler);
  const sockets = new Set();
  const state = { server, sockets, connections: 0 };
  server.on('sessionError', () => {});
  server.on('tlsClientError', () => {});
  server.on(protocol === 'http' ? 'connection' : 'secureConnection', (socket) => {
    state.connections++;
    sockets.add(socket);
    socket.on('error', () => {});
    socket.on('close', () => sockets.delete(socket));
  });
  state.stop = () => {
    sockets.forEach((socket) => socket.destroy());
    return new Promise((resolve) => server.close(resolve));
  };
  return new Promise((resolve) => server.listen(0, () => {
    state.port = server.address().port;
    resolve(state);
  }));
}

function readBody(res) {
  return new Promise((resolve, reject) => {
    let body = '';
    res.on('data', (chunk) => { body += chunk; });
    res.on('end', () => resolve(body));
    res.on('error', reject);
  });
}

function send(module, options, prepare) {
  return new Promise((resolve, reject) => {
    const req = module.request(options, resolve);
    req.on('error', reject);
    if (prepare)
      prepare(req);
    else
      req.end();
  });
}

const code = (promise) => promise.then((res) => `status ${res.statusCode}`, (err) => err.code);

['h1', 'h2'].forEach((protocol) => {
  describe(`behavior over ${protocol}`, () => {
    let server;
    beforeEach(() => startServer(protocol).then((started) => { server = started; }));
    afterEach(() => server.stop());

    const options = (extra) => Object.assign({ hostname: 'localhost', port: server.port, path: '/echo', ca: cert }, extra);
    const echo = (extra, prepare) => send(https, options(extra), prepare).then(readBody).then(JSON.parse);

    describe('certificate check', () => {
      const untrusted = (extra) => code(send(https, Object.assign(
        { hostname: 'localhost', port: server.port, path: '/echo' }, extra)));

      it('refuses an untrusted certificate by default', () =>
        untrusted().then((result) => expect(result).eq('DEPTH_ZERO_SELF_SIGNED_CERT')));
      it('refuses an untrusted certificate with rejectUnauthorized: true', () =>
        untrusted({ rejectUnauthorized: true }).then((result) => expect(result).eq('DEPTH_ZERO_SELF_SIGNED_CERT')));
      it('refuses a certificate for a different host', () =>
        untrusted({ hostname: '127.0.0.1', ca: cert }).then((result) => expect(result).eq('ERR_TLS_CERT_ALTNAME_INVALID')));
      it('accepts a trusted certificate', () =>
        untrusted({ ca: cert }).then((result) => expect(result).eq('status 200')));
      it('accepts anything with rejectUnauthorized: false', () =>
        untrusted({ rejectUnauthorized: false }).then((result) => expect(result).eq('status 200')));
      it('uses the TLS options of the agent', () => Promise.all([
        untrusted({ agent: new nodeHttps.Agent({ rejectUnauthorized: false }) }),
        untrusted({ agent: new nodeHttps.Agent({ ca: cert }) })
      ]).then((results) => expect(results).deep.eq(['status 200', 'status 200'])));
      it('uses the TLS options of the global agent, also when it is replaced', () => {
        const original = nodeHttps.globalAgent;
        const version = () => send(https, { hostname: 'localhost', port: server.port, path: '/echo' })
          .then((res) => { res.resume(); return res.httpVersion; }, (err) => err.code);
        const expected = protocol === 'h2' ? '2.0' : '1.1';
        original.options.ca = cert;
        return version().then((result) => {
          delete original.options.ca;
          expect(result).eq(expected);
          return version();
        }).then((result) => {
          expect(result).eq('DEPTH_ZERO_SELF_SIGNED_CERT');
          nodeHttps.globalAgent = new nodeHttps.Agent({ ca: cert });
          return version();
        }).then((result) => {
          nodeHttps.globalAgent = original;
          expect(result).eq(expected);
        }, (err) => {
          delete original.options.ca;
          nodeHttps.globalAgent = original;
          throw err;
        });
      });
      it('does not reuse an unverified connection for a request that verifies', () =>
        untrusted({ rejectUnauthorized: false })
          .then(() => untrusted())
          .then((result) => expect(result).eq('DEPTH_ZERO_SELF_SIGNED_CERT')));
      it('calls checkServerIdentity', () => {
        const refuse = () => Object.assign(new Error('refused'), { code: 'REFUSED' });
        return untrusted({ ca: cert, checkServerIdentity: refuse }).then((result) => expect(result).eq('REFUSED'));
      });
      it('checks the certificate against the Host header, like Node', () =>
        untrusted({ hostname: '127.0.0.1', ca: cert, headers: { Host: 'other.test' } })
          .then((result) => expect(result).eq('status 200')));
      it('sends client certificates', () => startServer(protocol, { requestCert: true, rejectUnauthorized: true, ca: cert })
        .then((strict) => code(send(https, options({ port: strict.port, key, cert })))
          .then((result) => strict.stop().then(() => expect(result).eq('status 200')))));
    });

    describe('agent that opens its own connections', () => {
      it('is never bypassed', () => {
        let opened = 0;
        class CountingAgent extends nodeHttps.Agent {
          createConnection(connection, cb) {
            opened++;
            return super.createConnection(connection, cb);
          }
        }
        return code(send(https, options({ agent: new CountingAgent() }))).then((result) => {
          expect(result).eq('status 200');
          expect(opened).eq(server.connections);
        });
      });
      it('is asked for https even if it says http, like the agents built on agent-base', () => {
        class ProxyAgent extends nodeHttps.Agent {
          get protocol() {
            return new Error().stack.includes('https.js') || new Error().stack.includes('node:https') ? 'https:' : 'http:';
          }
          set protocol(value) {}
          get defaultPort() {
            return this.protocol === 'https:' ? 443 : 80;
          }
          set defaultPort(value) {}
        }
        const req = https.request({ hostname: 'localhost', agent: new ProxyAgent() });
        req.on('error', () => {});
        req.destroy();
        expect([req.protocol, req._options.port]).deep.eq(['https:', 443]);
        return code(send(https, options({ agent: new ProxyAgent() }))).then((result) => expect(result).eq('status 200'));
      });
      it('can refuse a connection', () => {
        const agent = new nodeHttps.Agent();
        agent.createConnection = () => { throw Object.assign(new Error('private address'), { code: 'BLOCKED' }); };
        return code(send(https, options({ agent }))).then((result) => {
          expect(result).eq('BLOCKED');
          expect(server.connections).eq(0);
        });
      });
    });

    describe('call styles', () => {
      const url = () => `https://localhost:${server.port}/echo`;
      it('(options) without a protocol', () => echo().then((res) => expect(res.method).eq('GET')));
      it('(URL, options)', () => echo().then(() => new Promise((resolve, reject) => {
        https.get(new URL(url()), { ca: cert, headers: { 'x-a': '1' } }, resolve).on('error', reject);
      })).then(readBody).then((body) => expect(JSON.parse(body).headers['x-a']).eq('1')));
      it('(url, options) without a callback', () => new Promise((resolve, reject) => {
        https.get(url(), { ca: cert, headers: { 'x-a': '1' } }).on('response', resolve).on('error', reject);
      }).then(readBody).then((body) => expect(JSON.parse(body).headers['x-a']).eq('1')));
    });

    describe('request', () => {
      it('lets headers be changed before sending', () => echo({ headers: { 'x-a': '1', 'x-b': '2' } }, (req) => {
        expect(req.getHeader('X-A')).eq('1');
        expect(req.hasHeader('nope')).eq(false);
        req.removeHeader('x-a');
        req.setHeader('X-C', '3');
        req.end();
      }).then((res) => {
        expect(res.headers).not.have.property('x-a');
        expect(res.headers['x-b']).eq('2');
        expect(res.headers['x-c']).eq('3');
      }));
      it('drops headers http2 forbids', () => echo({
        method: 'POST', headers: { 'Transfer-Encoding': 'chunked', 'Keep-Alive': 'timeout=5', Connection: 'keep-alive' }
      }, (req) => req.end('abc')).then((res) => expect(res.body).eq('abc')));
      it('sends auth', () => echo({ auth: 'u:p' }).then((res) => expect(res.headers.authorization).eq('Basic dTpw')));
      it('sends a body with DELETE', () => echo({ method: 'DELETE', headers: { 'Content-Length': 3 } }, (req) => req.end('abc'))
        .then((res) => expect(res.body).eq('abc')));
      it('accepts socket calls before connecting', () => echo({}, (req) => {
        req.setNoDelay(true);
        req.setSocketKeepAlive(true);
        req.flushHeaders();
        req.end();
      }).then((res) => expect(res.method).eq('GET')));
      it('asks the writer to wait and then emits drain', () => echo({ method: 'POST' }, (req) => {
        expect(req.write('a'.repeat(100000))).eq(false);
        req.once('drain', () => req.end('b'));
      }).then((res) => expect(res.body.length).eq(100001)));
      it('calls the callback of a write that was cancelled', () => new Promise((resolve) => {
        const req = https.request(options({ method: 'POST' }));
        req.on('error', () => {});
        const codes = [];
        const collect = (err) => codes.push(err.code) === 2 && resolve(codes);
        req.write('abc', collect);
        req.destroy();
        req.write('def', collect);
      }).then((result) => expect(result).deep.eq(['ECONNRESET', 'ERR_STREAM_DESTROYED'])));
      it('calls the callback of a write that could not be sent', () => new Promise((resolve) => {
        const req = https.request(options({ method: 'POST', path: '/a\r\n' }));
        req.on('error', () => {});
        const codes = [];
        const collect = (err) => codes.push(err.code) === 2 && resolve(codes);
        req.write('abc', collect);
        req.write('def', collect);
      }).then((result) => expect(result).deep.eq(['ERR_UNESCAPED_CHARACTERS', 'ERR_UNESCAPED_CHARACTERS'])));
      it('refuses line breaks in the path', () => code(send(https, options({ path: '/a\r\nx-injected: 1' })))
        .then((result) => expect(result).eq('ERR_UNESCAPED_CHARACTERS')));
      it('knows its own method, path and host', () => {
        const req = https.request(options({ method: 'post' }));
        expect([req.method, req.path, req.host, req.destroyed]).deep.eq(['POST', '/echo', 'localhost', false]);
        req.on('error', () => {});
        req.destroy();
        expect(req.destroyed).eq(true);
      });
    });

    describe('response', () => {
      it('keeps the body until it is read', () => send(https, options())
        .then((res) => wait(100).then(() => readBody(res)))
        .then((body) => expect(JSON.parse(body).method).eq('GET')));
      it('ends an empty response that is read late', () => send(https, options({ path: '/empty' }))
        .then((res) => wait(50).then(() => readBody(res)))
        .then((body) => expect(body).eq('')));
      it('does not repeat end for a response that was already read', () => send(https, options())
        .then((res) => readBody(res).then(() => wait(20)).then(() => {
          let calls = 0;
          res.on('end', () => calls++);
          return wait(20).then(() => expect(calls).eq(0));
        })));
      it('ends a HEAD response', () => send(https, options({ method: 'HEAD' }))
        .then((res) => wait(50).then(() => readBody(res)))
        .then((body) => expect(body).eq('')));
      it('fails when the server disappears halfway', () => send(https, options({ path: '/dies' }))
        .then((res) => new Promise((resolve) => {
          // Over http1.1, Node 14 and older only emit 'aborted'
          if (protocol === 'h1')
            res.on('aborted', () => resolve('ECONNRESET'));
          readBody(res).then(() => resolve('complete'), (err) => resolve(err.code));
        }))
        .then((result) => expect(result).eq('ECONNRESET')));
      it('does not crash when the server disappears and nobody listens for errors', () => new Promise((resolve) => {
        const req = https.get(options({ path: '/dies' }), (res) => res.resume());
        req.on('close', resolve);
      }));
    });

    describe('cancelling', () => {
      const cancel = (act, extra) => new Promise((resolve) => {
        const req = https.get(options(Object.assign({ path: '/slow' }, extra)));
        const errors = [];
        req.on('error', (err) => errors.push(err.code));
        req.on('close', () => setImmediate(resolve, errors));
        act(req);
      });
      it('abort before connecting', () => cancel((req) => req.abort()).then((errors) => expect(errors).deep.eq(['ECONNRESET'])));
      it('abort while waiting', () => cancel((req) => setTimeout(() => req.abort(), 150))
        .then((errors) => expect(errors).deep.eq(['ECONNRESET'])));
      it('destroy with an error', () => cancel((req) => setTimeout(() =>
        req.destroy(Object.assign(new Error('mine'), { code: 'MINE' })), 150)).then((errors) => expect(errors).deep.eq(['MINE'])));
      it('reports a dropped connection once', () => cancel(() => arrivals.once('slow', () =>
        server.sockets.forEach((socket) => socket.destroy()))).then((errors) => expect(errors).deep.eq(['ECONNRESET'])));
      it('signal', function () {
        if (typeof AbortController === 'undefined')
          return this.skip();
        const controller = new AbortController();
        return cancel(() => setTimeout(() => controller.abort(), 150), { signal: controller.signal })
          .then((errors) => expect(errors).deep.eq(['ABORT_ERR']));
      });
      it('timeout option', () => new Promise((resolve) => {
        const req = https.get(options({ path: '/slow', timeout: 100 }));
        req.on('error', () => {});
        req.on('timeout', () => { req.destroy(); resolve(); });
      }));
    });

    describe('connections', () => {
      it('serves parallel requests', () => Promise.all(Array.from({ length: 20 }, () => code(send(https, options()))))
        .then((results) => expect(new Set(results)).deep.eq(new Set(['status 200']))));
      it('serves the others when the first parallel request is aborted', () => {
        const first = https.get(options());
        first.on('error', () => {});
        const second = code(send(https, options()));
        first.abort();
        return second.then((result) => expect(result).eq('status 200'));
      });
      it('serves the others when a handler of the first one throws', () => new Promise((resolve) => {
        const script = `const { https } = require(${JSON.stringify(path.join(__dirname, '../../lib/index'))});
          process.on('uncaughtException', () => {});
          for (let i = 0; i < 3; i++)
            https.get({ hostname: 'localhost', port: ${server.port}, path: '/echo', rejectUnauthorized: false, agent: false },
              (res) => { res.resume(); if (i === 0) throw new Error('caller bug'); console.log(i); })
              .on('socket', () => { if (i === 0) throw new Error('caller bug'); });`;
        execFile(process.execPath, ['--no-warnings', '-e', script], { timeout: 1800 }, (err, stdout) =>
          resolve(stdout.trim().split('\n').sort().join()));
      }).then((answered) => expect(answered).eq('1,2')));
      it('fails every waiting request, then recovers', () => {
        const port = server.port;
        const attempt = () => code(send(https, options({ port })));
        return server.stop()
          .then(() => Promise.all([attempt(), attempt(), attempt()]))
          .then((results) => expect(results).deep.eq(['ECONNREFUSED', 'ECONNREFUSED', 'ECONNREFUSED']))
          .then(attempt)
          .then((result) => expect(result).eq('ECONNREFUSED'));
      });
      it('does not open a connection per request', () => {
        const agent = new nodeHttps.Agent({ keepAlive: true });
        const next = (left) => left && send(https, options({ agent })).then(readBody).then(() => next(left - 1));
        return next(10).then(() => {
          agent.destroy();
          // http1.1 needs one more, to find out that the server doesn't speak http2
          expect(server.connections).most(2);
        });
      });
      it('lets the process exit', () => new Promise((resolve, reject) => {
        const script = `const { https } = require(${JSON.stringify(path.join(__dirname, '../../lib/index'))});
          https.get({ hostname: 'localhost', port: ${server.port}, path: '/echo', rejectUnauthorized: false, agent: false },
            (res) => { console.log(res.statusCode); res.resume(); });`;
        execFile(process.execPath, ['--no-warnings', '-e', script], { timeout: 1800 }, (err, stdout) =>
          (err ? reject(new Error(`did not exit: ${err.message}`)) : resolve(expect(stdout.trim()).eq('200'))));
      }));
    });
  });
});

describe('http2 only', () => {
  let server;
  beforeEach(() => startServer('h2').then((started) => { server = started; }));
  afterEach(() => server.stop());
  const options = (extra) => Object.assign({ hostname: 'localhost', port: server.port, path: '/echo', ca: cert }, extra);

  it('fails when the server cancels halfway', () => send(https, options({ path: '/cancels' }))
    .then(readBody).then(() => 'complete', (err) => err.code)
    .then((result) => expect(result).eq('ECONNRESET')));
  it('keeps the error code of a refused stream', () => code(send(https, options({ path: '/resets' })))
    .then((result) => expect(result).eq('ERR_HTTP2_STREAM_ERROR')));
  it('respects the stream limit of the server from the first request', () =>
    startServer('h2', { settings: { maxConcurrentStreams: 5 } }).then((limited) =>
      Promise.all(Array.from({ length: 100 }, () => send(https, options({ port: limited.port })).then(readBody)))
        .then((bodies) => limited.stop().then(() => expect(bodies.length).eq(100)))));
  it('lets the process exit when nobody reads the response', () => new Promise((resolve, reject) => {
    const script = `const { https } = require(${JSON.stringify(path.join(__dirname, '../../lib/index'))});
      https.get({ hostname: 'localhost', port: ${server.port}, path: '/headersfirst', rejectUnauthorized: false },
        (res) => { console.log(res.statusCode); setTimeout(() => {}, 200); });`;
    execFile(process.execPath, ['--no-warnings', '-e', script], { timeout: 1800 }, (err, stdout) =>
      (err ? reject(new Error(`did not exit: ${err.message}`)) : resolve(expect(stdout.trim()).eq('200'))));
  }));
  describe('useHostHeader', () => {
    const ask = (extra, module) => send(module || https, options(Object.assign({ hostname: '127.0.0.1' }, extra)))
      .then((res) => readBody(res).then((body) => [res.httpVersion, JSON.parse(body).headers[':authority']]), (err) => err.code);
    const Host = 'other.test:8443';

    it('is off by default', () => ask({ hostname: 'localhost', headers: { Host } })
      .then((result) => expect(result).deep.eq(['2.0', `localhost:${server.port}`])));
    it('sends the header and checks the certificate against it', () => ask({ headers: { Host }, useHostHeader: true })
      .then((result) => expect(result).deep.eq(['2.0', Host])));
    it('refuses a certificate that does not match the header', () =>
      ask({ hostname: 'localhost', headers: { Host: 'wrong.test' }, useHostHeader: true })
        .then((result) => expect(result).eq('ERR_TLS_CERT_ALTNAME_INVALID')));
    it('does not reuse a connection that was checked for another host', () =>
      ask({ headers: { Host }, useHostHeader: true })
        .then(() => ask({ headers: { Host: 'wrong.test' }, useHostHeader: true }))
        .then((result) => expect(result).eq('ERR_TLS_CERT_ALTNAME_INVALID')));
    it('refuses a header that changed after the certificate was checked', () => {
      const change = (headers) => code(send(https, options({ headers, useHostHeader: true }), (req) => {
        req.setHeader('Host', 'wrong.test');
        req.end();
      }));
      return Promise.all([change({ Host: 'other.test' }), change({})])
        .then((results) => expect(results).deep.eq(['ERR_HOST_NOT_VERIFIED', 'ERR_HOST_NOT_VERIFIED']));
    });
    it('refuses an IP address that was not checked', () => Promise.all(['127.0.0.1:1', '[::1]:1'].map((ip) =>
      ask({ hostname: 'localhost', headers: { Host: ip }, useHostHeader: true })))
      .then((results) => expect(results).deep.eq(['ERR_HOST_NOT_VERIFIED', 'ERR_HOST_NOT_VERIFIED'])));
    it('sends any host when the caller picks the servername or skips the check', () => Promise.all([
      ask({ headers: { Host: 'wrong.test' }, servername: 'localhost', useHostHeader: true }),
      ask({ headers: { Host: 'wrong.test' }, agent: new nodeHttps.Agent({ servername: 'localhost' }), useHostHeader: true }),
      ask({ headers: { Host: '10.0.0.1' }, rejectUnauthorized: false, useHostHeader: true }),
      ask({ hostname: 'localhost', headers: { Host: '10.0.0.1' }, rejectUnauthorized: false, useHostHeader: true })
    ]).then((results) => expect(results).deep.eq(
      [['2.0', 'wrong.test'], ['2.0', 'wrong.test'], ['2.0', '10.0.0.1'], ['2.0', '10.0.0.1']])));
    it('can be set on a manager, and overridden by a request', () => {
      const manager = new HttpRequestManager({ useHttps: true, useHostHeader: true });
      return ask({ headers: { Host } }, manager)
        .then((result) => expect(result).deep.eq(['2.0', Host]))
        .then(() => ask({ hostname: 'localhost', headers: { Host }, useHostHeader: false }, manager))
        .then((result) => expect(result).deep.eq(['2.0', `localhost:${server.port}`]));
    });
    it('changes nothing without a Host header', () => ask({ hostname: 'localhost', useHostHeader: true })
      .then((result) => expect(result).deep.eq(['2.0', `localhost:${server.port}`])));
  });
  it('uses http1.1 when ALPNProtocols asks for it', () =>
    send(https, options({ ALPNProtocols: ['http/1.1'], headers: { Host: 'other.test' } }))
      .then((res) => readBody(res).then((body) => [res.httpVersion, JSON.parse(body).headers.host]))
      .then((result) => expect(result).deep.eq(['1.1', 'other.test'])));
  it('finishes an upload when the server answers early and nobody reads the response', () => new Promise((resolve) => {
    const script = `const { https } = require(${JSON.stringify(path.join(__dirname, '../../lib/index'))});
      const req = https.request({ hostname: 'localhost', port: ${server.port}, path: '/early', method: 'POST',
        rejectUnauthorized: false }, () => {});
      req.end(Buffer.alloc(1 << 20), () => console.log('sent'));`;
    execFile(process.execPath, ['--no-warnings', '-e', script], { timeout: 1900 }, (err, stdout) => resolve(err ? `failed: ${err.message}` : stdout.trim()));
  }).then((result) => expect(result).eq('sent')));
  it('keeps the connection for waiting requests when the first one is aborted', () => {
    // Delays everything the server says, including its settings
    const relay = tls.createServer({ key, cert, ALPNProtocols: ['h2'] }, (peer) => {
      const upstream = tls.connect({ port: server.port, ALPNProtocols: ['h2'], rejectUnauthorized: false });
      [peer, upstream].forEach((socket) => socket.on('error', () => {}));
      peer.on('close', () => upstream.destroy());
      peer.pipe(upstream);
      setTimeout(() => upstream.pipe(peer), 200);
    });
    return new Promise((resolve) => relay.listen(0, resolve)).then(() => {
      const manager = new HttpRequestManager({ useHttps: true, keepH2ConnectionFor: 50 });
      const relayed = options({ port: relay.address().port });
      const first = manager.get(relayed);
      first.on('error', () => {});
      first.on('finish', () => first.abort());
      return code(send(manager, relayed));
    }).then((result) => {
      relay.close();
      expect(result).eq('status 200');
    });
  });
  ['before the TLS handshake', 'after the TLS handshake'].forEach((when) => {
    it(`stops using a server connection that went silent ${when}`, () => {
      const manager = new HttpRequestManager({ useHttps: true });
      let connections = 0;
      const silent = when === 'before the TLS handshake' ? net.createServer() :
        tls.createServer({ key, cert, ALPNProtocols: ['h2'] });
      const good = [];
      // The first connection never gets an answer, the others reach the real server
      const front = net.createServer((peer) => {
        const target = ++connections === 1 ? silent : server.server;
        const upstream = net.connect(target.address().port);
        good.push(peer, upstream);
        [peer, upstream].forEach((socket) => socket.on('error', () => {}));
        peer.on('close', () => upstream.destroy());
        peer.pipe(upstream).pipe(peer);
      });
      silent.on(when === 'before the TLS handshake' ? 'connection' : 'secureConnection', (socket) => socket.resume());
      const attempt = () => new Promise((resolve) => {
        const req = manager.get(options({ port: front.address().port, timeout: 300 }), (res) => resolve(res.statusCode));
        req.on('timeout', () => req.destroy());
        req.on('error', (err) => resolve(err.code));
      });
      return Promise.all([silent, front].map((each) => new Promise((resolve) => each.listen(0, resolve)))).then(() => {
        const attempts = [];
        for (let i = 0; i < 16; i++)
          attempts.push(wait(i * 200).then(attempt));
        return Promise.all(attempts);
      }).then((results) => {
        good.forEach((socket) => socket.destroy());
        front.close();
        silent.close();
        expect(results[0]).eq('ECONNRESET');
        expect(results[15]).eq(200);
        expect(connections).eq(2);
      });
    }).timeout(6000);
  });
  it('does not give up on a slow server that is still answering others', () => {
    const manager = new HttpRequestManager({ useHttps: true });
    const attempt = (path) => new Promise((resolve) => {
      const req = manager.get(options({ path, timeout: 200 }), (res) => { res.resume(); resolve(); });
      req.on('timeout', () => req.destroy());
      req.on('error', resolve);
    });
    const attempts = [];
    for (let i = 0; i < 12; i++)
      attempts.push(wait(i * 120).then(() => attempt(i % 2 ? '/slow' : '/echo')));
    return Promise.all(attempts).then(() => expect(server.connections).eq(1));
  });
  it('keeps a quiet connection that is still alive', () => {
    const manager = new HttpRequestManager({ useHttps: true });
    const quiet = () => {
      const req = manager.get(options({ path: '/slow' }));
      req.on('error', () => {});
      return req;
    };
    return send(manager, options()).then(readBody).then(() => {
      const held = quiet();
      const cancelled = quiet();
      return wait(1150)
        .then(() => cancelled.destroy())
        .then(() => wait(1200))
        .then(() => code(send(manager, options())))
        .then((result) => {
          held.destroy();
          expect(result).eq('status 200');
          expect(server.connections).eq(1);
        });
    });
  }).timeout(5000);
  it('prefers the newer connection over one with a slow handshake', () => {
    const manager = new HttpRequestManager({ useHttps: true });
    let connections = 0;
    let finishSlowHandshake;
    const front = net.createServer((peer) => {
      const upstream = net.connect(server.port);
      const connect = () => peer.pipe(upstream).pipe(peer);
      [peer, upstream].forEach((socket) => socket.on('error', () => {}));
      peer.on('close', () => upstream.destroy());
      if (++connections === 1)
        finishSlowHandshake = connect;
      else
        connect();
    });
    const ports = [];
    const attempt = () => new Promise((resolve) => {
      const req = manager.get(options({ port: front.address().port }), (res) => readBody(res).then(() => resolve('ok')));
      req.on('socket', (socket) => ports.push(socket.localPort));
      req.on('error', (err) => resolve(err.code));
      attempt.last = req;
    });
    return new Promise((resolve) => front.listen(0, resolve)).then(() => {
      const first = attempt();
      attempt();
      const cancelled = attempt.last;
      return wait(1100)
        .then(() => cancelled.destroy())
        .then(attempt)
        .then(() => finishSlowHandshake())
        .then(() => first)
        .then(attempt)
        .then((result) => {
          front.close();
          expect(result).eq('ok');
          expect(connections).eq(2);
          // third request, first request, fourth request
          expect(ports[2]).eq(ports[0]);
          expect(ports[1]).not.eq(ports[0]);
        });
    });
  }).timeout(5000);
  it('never sends a header with a line break', () =>
    send(https, options({ headers: { 'x-a': '1\r\nx-injected: 1', 'x-b': '2' } })).then(readBody).then((body) => {
      expect(JSON.parse(body).headers).not.have.any.keys('x-a', 'x-injected');
      expect(JSON.parse(body).headers['x-b']).eq('2');
    }));
  it('closes an idle connection after keepH2ConnectionFor, without a content-length', () => {
    const manager = new HttpRequestManager({ useHttps: true, keepH2ConnectionFor: 100 });
    return send(manager, options()).then(readBody)
      .then(() => expect(server.sockets.size).eq(1))
      .then(() => wait(300))
      .then(() => expect(server.sockets.size).eq(0));
  });
  it('does not close a connection under a slow response', () => {
    const manager = new HttpRequestManager({ useHttps: true, keepH2ConnectionFor: 50 });
    const slow = send(manager, options({ path: '/late' })).then(readBody);
    return send(manager, options()).then(readBody).then(() => slow).then((body) => {
      expect(body).eq('late');
      expect(server.connections).eq(1);
    });
  });
  it('opens a new connection after the server says goodbye', () => {
    let session;
    server.server.on('session', (opened) => { session = opened; });
    return send(https, options()).then(readBody)
      .then(() => session.goaway())
      .then(() => wait(50))
      .then(() => code(send(https, options())))
      .then((result) => expect(result).eq('status 200'));
  });
});

describe('http1.1 identification', () => {
  it('forgets expired results', () => {
    const manager = new HttpRequestManager({ keepH1IdentificationCacheFor: 20 });
    manager.rememberHttp1('a');
    manager.rememberHttp1('b');
    expect(manager.isKnownHttp1('a')).eq(true);
    return wait(40).then(() => {
      expect(manager.isKnownHttp1('a')).eq(false);
      manager.rememberHttp1('c');
      expect(Array.from(manager.cachedHTTP1Result.keys())).deep.eq(['c']);
    });
  });
});

describe('plain http', () => {
  it('uses the agent directly, with one connection', () => startServer('http').then((server) => {
    const agent = new http.Agent({ keepAlive: true });
    const next = (left) => left && send(client.http, { hostname: 'localhost', port: server.port, path: '/echo', agent })
      .then(readBody).then(() => next(left - 1));
    return next(10).then(() => {
      agent.destroy();
      expect(server.connections).eq(1);
      return server.stop();
    });
  }));
});
