const { EventEmitter } = require('events');
const http = require('http');
const https = require('https');
const net = require('net');
const tls = require('tls');
const { ClientRequest } = require('./client-request');
const {
  parseRequestArgs, getConnectionOptions, getConnectionKey, allowsHttp2
} = require('./request-options');

let http2;
try {
  http2 = require('http2');
}
catch (err) {
  // This Node version has no http2, every request goes over http1.1
}

const DEFAULT_KEEP_H2_CONNECTION_FOR = 1000;
const DEFAULT_KEEP_H1_IDENTIFICATION_FOR = 30000;
// How long a server may say nothing before a request that gave up makes us check on it, and how long it has to answer
const SILENCE_LIMIT = 1000;

function opensOwnConnections(agent) {
  const isBuiltInConnection = agent.createConnection === https.Agent.prototype.createConnection ||
    agent.createConnection === http.Agent.prototype.createConnection;
  const isBuiltInRequest = agent.addRequest === https.Agent.prototype.addRequest ||
    agent.addRequest === http.Agent.prototype.addRequest;
  return !isBuiltInConnection || !isBuiltInRequest ||
    agent.createSocket !== http.Agent.prototype.createSocket ||
    // Node's own proxy support
    Boolean(agent.options && agent.options.proxyEnv);
}

// One http2 connection and the requests that currently use it
class Http2Connection {
  constructor(session, socket, keepFor, onDead) {
    this.session = session;
    this.socket = socket;
    this.keepFor = keepFor;
    this.onDead = onDead;
    this.isChecking = false;
    this.bytesRead = 0;
    this.silentSince = Date.now();
    this.requests = new Set();
    this.waiting = 0;
    this.timer = null;
    this.offered = false;
    this.settled = false;
    this.queue = new Set();
    const settle = () => this.settle();
    session.once('remoteSettings', settle);
    session.once('close', settle);
  }
  // Until the server says how many parallel requests it allows, only one is sent. A server refuses the ones over its limit.
  // Returns a function that stops waiting.
  whenReady(cb) {
    const waiter = { cb };
    this.beforeUse();
    this.queue.add(waiter);
    this.hold();
    if (this.settled || !this.offered) {
      this.offered = true;
      process.nextTick(() => this.answer(waiter));
    }
    return () => {
      if (this.queue.delete(waiter)) {
        this.checkSilence();
        this.leaveQueue();
      }
    };
  }
  settle() {
    this.settled = true;
    this.queue.forEach((waiter) => process.nextTick(() => this.answer(waiter)));
  }
  answer(waiter) {
    if (!this.queue.delete(waiter))
      return;
    try {
      waiter.cb(null, this);
    }
    finally {
      this.leaveQueue();
    }
  }
  leaveQueue() {
    this.unhold();
    this.closeWhenIdle();
  }
  get usable() {
    return !this.session.closed && !this.session.destroyed;
  }
  add(request) {
    this.beforeUse();
    this.requests.add(request);
    this.hold();
  }
  remove(request) {
    if (this.requests.delete(request)) {
      this.checkSilence();
      this.closeWhenIdle();
    }
  }
  beforeUse() {
    clearTimeout(this.timer);
    // Nobody expects an idle connection to say anything
    if (this.requests.size === 0 && this.queue.size === 0)
      this.silentSince = Date.now();
  }
  // Called when a request is done, or gave up. Without this, requests would keep joining a dead connection.
  checkSilence() {
    if (this.socket.bytesRead !== this.bytesRead) {
      this.bytesRead = this.socket.bytesRead;
      this.silentSince = Date.now();
    }
    else if (Date.now() - this.silentSince >= SILENCE_LIMIT)
      this.checkAlive();
  }
  checkAlive() {
    if (this.isChecking || !this.usable)
      return;
    this.isChecking = true;
    const timer = setTimeout(this.onDead, SILENCE_LIMIT);
    timer.unref();
    this.session.ping(() => {
      clearTimeout(timer);
      this.isChecking = false;
    });
  }
  closeWhenIdle() {
    clearTimeout(this.timer);
    if (this.requests.size > 0 || this.queue.size > 0)
      return;
    this.timer = setTimeout(() => {
      if (this.usable)
        this.session.close();
    }, this.keepFor);
    this.timer.unref();
  }
  // The connection keeps the process alive only while someone is waiting for something from it
  hold() {
    if (this.waiting++ === 0 && !this.session.destroyed)
      this.session.ref();
  }
  unhold() {
    if (--this.waiting === 0 && !this.session.destroyed)
      this.session.unref();
  }
}

class HttpRequestManager extends EventEmitter {
  constructor(options) {
    super();
    options = options || {};
    this.http2Support = Boolean(http2);
    this.http2Clients = {};
    this.cachedHTTP1Result = new Map();
    this.pendingIdentifications = new Map();
    this.keepH1IdentificationCacheFor = options.keepH1IdentificationCacheFor || DEFAULT_KEEP_H1_IDENTIFICATION_FOR;
    this.keepH2ConnectionFor = options.keepH2ConnectionFor >= 0 ?
      options.keepH2ConnectionFor : DEFAULT_KEEP_H2_CONNECTION_FOR;
    this.useHostHeader = Boolean(options.useHostHeader);
    if (options.useHttp)
      this.enforceProtocol = 'http:';
    else if (options.useHttps)
      this.enforceProtocol = 'https:';
  }

  // Read on every request, because the global agents can be replaced
  get httpAgent() {
    return this._httpAgent || http.globalAgent;
  }
  set httpAgent(agent) {
    this._httpAgent = agent;
  }
  get httpsAgent() {
    return this._httpsAgent || https.globalAgent;
  }
  set httpsAgent(agent) {
    this._httpsAgent = agent;
  }

  request(input, options, cb) {
    const args = parseRequestArgs(input, options, cb);
    if (!args.options.requestManager)
      args.options.requestManager = this;
    return new ClientRequest(args.options, args.cb);
  }

  get(input, options, cb) {
    const args = parseRequestArgs(input, options, cb);
    args.options.method = 'GET';
    const request = this.request(args.options, args.cb);
    request.end();
    return request;
  }

  // Calls back with an http2 connection, or with nothing if the request should go over http1.1.
  // Returns a function that stops waiting.
  acquireConnection(options, cb) {
    let cancelled = false;
    let cancelWait;
    const cancel = () => {
      cancelled = true;
      if (cancelWait)
        cancelWait();
    };
    // Each request is answered in its own tick, so an exception in one caller's code can't strand the others
    const answer = (err, connection) => {
      if (cancelled)
        return;
      if (connection)
        cancelWait = connection.whenReady(cb);
      else
        process.nextTick(() => {
          if (!cancelled)
            cb(err);
        });
    };

    // Only TLS can negotiate http2, and a caller who brings their own socket has already picked the protocol.
    // An agent that opens its own connections may be a proxy or a filter, so it must not be bypassed.
    if (options.protocol !== 'https:' || !this.http2Support || options.createConnection || options.socket ||
        !allowsHttp2(options) || opensOwnConnections(options.agent || this.httpsAgent)) {
      answer();
      return cancel;
    }

    const connectionOptions = getConnectionOptions(options, this.httpsAgent);
    const key = getConnectionKey(options.protocol, connectionOptions);
    const connection = this.http2Clients[key];
    if (connection && connection.usable)
      answer(null, connection);
    else if (this.isKnownHttp1(key))
      answer();
    else
      cancelWait = this.identify(key, connectionOptions, answer);
    return cancel;
  }

  isKnownHttp1(key) {
    const identifiedAt = this.cachedHTTP1Result.get(key);
    return identifiedAt !== undefined && Date.now() - identifiedAt < this.keepH1IdentificationCacheFor;
  }
  rememberHttp1(key) {
    // Oldest first, so everything after the first fresh one is fresh too
    for (const entry of this.cachedHTTP1Result) {
      if (Date.now() - entry[1] < this.keepH1IdentificationCacheFor)
        break;
      this.cachedHTTP1Result.delete(entry[0]);
    }
    this.cachedHTTP1Result.delete(key);
    this.cachedHTTP1Result.set(key, Date.now());
  }

  // Requests to the same server wait for one identification instead of each opening a connection
  identify(key, connectionOptions, cb) {
    let pending = this.pendingIdentifications.get(key);
    if (!pending) {
      pending = { waiters: new Set(), startedAt: Date.now() };
      this.pendingIdentifications.set(key, pending);
      this.openConnection(key, connectionOptions, pending);
    }
    const waiter = { cb };
    pending.waiters.add(waiter);
    return () => {
      if (!pending.waiters.delete(waiter) || pending.done)
        return;
      const isEmpty = pending.waiters.size === 0;
      if (isEmpty || Date.now() - pending.startedAt >= SILENCE_LIMIT)
        this.forgetIdentification(key, pending);
      if (isEmpty) {
        pending.done = true;
        if (pending.socket)
          pending.socket.destroy();
      }
    };
  }

  forgetIdentification(key, pending) {
    if (this.pendingIdentifications.get(key) === pending)
      this.pendingIdentifications.delete(key);
  }

  openConnection(key, connectionOptions, pending) {
    const finish = (err, connection) => {
      if (pending.done)
        return;
      pending.done = true;
      this.forgetIdentification(key, pending);
      pending.waiters.forEach((waiter) => waiter.cb(err, connection));
    };

    let socket;
    try {
      socket = pending.socket = tls.connect(this.getTLSOptions(connectionOptions));
    }
    catch (err) {
      process.nextTick(finish, err);
      return;
    }

    const onError = (err) => {
      // The certificate was refused and nothing was sent. Node's https does its own check, which also takes
      // the Host header into account, so let it either accept the server or report the error.
      if (socket.authorizationError)
        finish();
      else
        finish(err);
    };
    const onClose = () => {
      const err = new Error('Client network socket disconnected before secure TLS connection was established');
      err.code = 'ECONNRESET';
      finish(err);
    };
    socket.on('error', onError);
    socket.once('close', onClose);
    socket.once('secureConnect', () => {
      socket.removeListener('close', onClose);
      if (pending.done)
        return socket.destroy();
      if (socket.alpnProtocol !== 'h2') {
        this.rememberHttp1(key);
        socket.end();
        return finish();
      }
      socket.removeListener('error', onError);
      finish(null, this.addHttp2Connection(key, connectionOptions, socket));
    });
  }

  getTLSOptions(connectionOptions) {
    const options = Object.assign({}, connectionOptions, { ALPNProtocols: ['h2', 'http/1.1'] });
    if (options.socketPath) {
      options.path = options.socketPath;
      delete options.socketPath;
    }
    if (options.servername === undefined && !net.isIP(options.host))
      options.servername = options.host;
    return options;
  }

  addHttp2Connection(key, connectionOptions, socket) {
    // Many requests share this socket and each may add its own listeners
    socket.setMaxListeners(0);
    const session = http2.connect({
      protocol: 'https:',
      hostname: connectionOptions.host,
      port: connectionOptions.port
    }, { createConnection: () => socket, settings: { enablePush: false } });
    let connection;
    const forget = () => {
      if (this.http2Clients[key] === connection)
        delete this.http2Clients[key];
    };
    connection = new Http2Connection(session, socket, this.keepH2ConnectionFor, forget);
    session.setMaxListeners(0);
    session.on('close', () => {
      clearTimeout(connection.timer);
      forget();
    });
    session.on('goaway', forget);
    // Each request reports the error itself. This also keeps an error on an idle connection from crashing the process.
    session.on('error', forget);

    // A slow handshake may finish after a newer connection already took its place
    const current = this.http2Clients[key];
    if (!current || !current.usable)
      this.http2Clients[key] = connection;
    connection.closeWhenIdle();
    return connection;
  }
}

class HttpsRequest extends HttpRequestManager {
  constructor(options) {
    super(options);
    this.Agent = https.Agent;
    this.globalAgent = https.globalAgent;
    this.enforceProtocol = 'https:';
  }
}
HttpsRequest.globalManager = new HttpsRequest();
HttpsRequest.Manager = HttpsRequest;

class HttpRequest extends HttpRequestManager {
  constructor(options) {
    super(options);
    this.Agent = http.Agent;
    this.globalAgent = http.globalAgent;
    this.enforceProtocol = 'http:';
  }
}
HttpRequest.globalManager = new HttpRequest();
HttpRequest.Manager = HttpRequest;

HttpRequestManager.globalManager = new HttpRequestManager();
ClientRequest.getDefaultManager = () => HttpRequestManager.globalManager;

module.exports = {
  HttpRequest,
  HttpsRequest,
  HttpRequestManager
};
