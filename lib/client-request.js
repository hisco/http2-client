const { Stream } = require('stream');
const http = require('http');
const https = require('https');
const { parseRequestArgs, normalizeOptions, parseHostHeader, verifyHostHeader } = require('./request-options');

const HIGH_WATER_MARK = 16 * 1024;
const NGHTTP2_CANCEL = 8;

// http2 forbids these, and Node throws if they are sent
const HTTP1_ONLY_HEADERS = [
  'host', 'connection', 'keep-alive', 'proxy-connection', 'transfer-encoding', 'upgrade', 'http2-settings'
];

// Could be read as extra headers by a server that forwards the request over http1.1
const LINE_BREAKS = /[\0\r\n]/;

// Events that this class emits itself, everything else comes from the underlying request
const OWN_EVENTS = ['error', 'close', 'pipe', 'unpipe', 'newListener', 'removeListener'];
const OWN_HTTP2_EVENTS = OWN_EVENTS.concat('response', 'socket', 'abort');

function createError(message, code, name) {
  const err = new Error(message);
  err.code = code;
  if (name)
    err.name = name;
  return err;
}

function hangUpError() {
  return createError('socket hang up', 'ECONNRESET');
}

// A request that can be used right away, before we know which protocol the server speaks.
// Until then calls are queued. After that they go to a Node http request, or to an http2 stream.
class ClientRequest extends Stream {
  constructor(input, inputOptions, inputCb) {
    super();
    const args = parseRequestArgs(input, inputOptions, inputCb);
    const options = args.options;
    const manager = options.requestManager || ClientRequest.getDefaultManager();
    normalizeOptions(options, manager.enforceProtocol);

    this.http2Mimic = true;
    this.method = options.method;
    this.path = options.path;
    this.protocol = options.protocol;
    this.host = options.hostname || options.host || 'localhost';
    this.agent = options.agent;
    this.timeout = options.timeout;

    this._options = options;
    this._manager = manager;
    this._headers = new Map();
    this._queue = [];
    this._queuedBytes = 0;
    this._needDrain = false;
    this._error = undefined;
    this._http1 = null;
    this._connection = null;
    this._stream = null;
    this._response = null;
    this._forwarded = new Set();
    this._state = {
      aborted: false, destroyed: false, ended: false, headersSent: false, errored: false, closed: false
    };

    this._setInitialHeaders(options.headers);
    this._useHostHeader = Boolean(options.useHostHeader === undefined ? manager.useHostHeader : options.useHostHeader);
    if (this._useHostHeader)
      this._verifiedHost = verifyHostHeader(options, this.getHeader('host'), manager.httpsAgent);
    if (args.cb)
      this.once('response', args.cb);
    this._watchSignal(options.signal);
    this._startTimer();
    this._cancelConnect = manager.acquireConnection(options, (err, connection) => this._onConnect(err, connection));
  }

  // ---- headers ----

  _setInitialHeaders(headers) {
    if (Array.isArray(headers)) {
      const pairs = Array.isArray(headers[0]) ? headers : [];
      if (!pairs.length)
        for (let i = 0; i < headers.length; i += 2)
          pairs.push([headers[i], headers[i + 1]]);
      pairs.forEach((pair) => this._addHeader(pair[0], pair[1]));
    }
    else
      Object.keys(headers || {}).forEach((name) => this._storeHeader(name, headers[name]));
  }
  _storeHeader(name, value) {
    this._headers.set(String(name).toLowerCase(), { name: String(name), value });
  }
  _addHeader(name, value) {
    const existing = this._headers.get(String(name).toLowerCase());
    if (existing)
      existing.value = [].concat(existing.value, value);
    else
      this._storeHeader(name, value);
  }
  _checkHeader(name, value) {
    if (this.headersSent)
      throw createError('Cannot set headers after they are sent to the client', 'ERR_HTTP_HEADERS_SENT');
    if (http.validateHeaderName) {
      http.validateHeaderName(name);
      if (value !== undefined || arguments.length > 1)
        [].concat(value).forEach((item) => http.validateHeaderValue(name, item));
    }
  }
  setHeader(name, value) {
    if (this._http1)
      this._http1.setHeader(name, value);
    else {
      this._checkHeader(name, value);
      this._storeHeader(name, value);
    }
    return this;
  }
  setHeaders(headers) {
    headers.forEach((value, name) => this.setHeader(name, value));
    return this;
  }
  appendHeader(name, value) {
    if (this._http1)
      this._http1.appendHeader(name, value);
    else {
      this._checkHeader(name, value);
      this._addHeader(name, value);
    }
    return this;
  }
  getHeader(name) {
    if (this._http1)
      return this._http1.getHeader(name);
    const header = this._headers.get(String(name).toLowerCase());
    return header && header.value;
  }
  hasHeader(name) {
    return this._http1 ? this._http1.hasHeader(name) : this._headers.has(String(name).toLowerCase());
  }
  removeHeader(name) {
    if (this._http1)
      return this._http1.removeHeader(name);
    if (this.headersSent)
      throw createError('Cannot remove headers after they are sent to the client', 'ERR_HTTP_HEADERS_SENT');
    this._headers.delete(String(name).toLowerCase());
  }
  getHeaders() {
    if (this._http1)
      return this._http1.getHeaders();
    const headers = Object.create(null);
    this._headers.forEach((header, key) => { headers[key] = header.value; });
    return headers;
  }
  getHeaderNames() {
    return this._http1 ? this._http1.getHeaderNames() : Array.from(this._headers.keys());
  }
  getRawHeaderNames() {
    return this._http1 ? this._http1.getRawHeaderNames() : Array.from(this._headers.values(), (header) => header.name);
  }

  // ---- state ----

  get _target() {
    return this._http1 || this._stream;
  }
  get aborted() {
    return this._state.aborted;
  }
  get destroyed() {
    return this._state.destroyed || Boolean(this._target && this._target.destroyed);
  }
  get headersSent() {
    return this._http1 ? this._http1.headersSent : this._state.headersSent;
  }
  get writable() {
    return !this._state.ended && !this.destroyed;
  }
  get writableEnded() {
    return this._state.ended;
  }
  get finished() {
    return this._state.ended;
  }
  get writableFinished() {
    return Boolean(this._target && this._target.writableFinished);
  }
  get writableLength() {
    return this._target ? this._target.writableLength : this._queuedBytes;
  }
  get writableHighWaterMark() {
    return this._target ? this._target.writableHighWaterMark : HIGH_WATER_MARK;
  }
  get socket() {
    if (this._http1)
      return this._http1.socket;
    return this._connection ? this._connection.socket : null;
  }
  get connection() {
    return this.socket;
  }
  get reusedSocket() {
    return Boolean(this._http1 && this._http1.reusedSocket);
  }
  get res() {
    return this._http1 ? this._http1.res : this._response;
  }

  // ---- calls that need the server ----

  _call(method, args) {
    if (this._http1)
      return this._http1[method].apply(this._http1, args);
    if (this._connection)
      return this[`_http2_${method}`].apply(this, args);
    this._queue.push([method, args]);
  }
  write(chunk, encoding, cb) {
    if (this._http1 || this._connection)
      return this._call('write', [chunk, encoding, cb]);
    if (this._state.destroyed) {
      this._error = createError('Cannot call write after a stream was destroyed', 'ERR_STREAM_DESTROYED');
      this._failWrite([encoding, cb]);
      return false;
    }
    if (typeof chunk !== 'string' && !(chunk instanceof Uint8Array)) {
      const err = new TypeError('The "chunk" argument must be of type string or an instance of Buffer or Uint8Array');
      err.code = chunk === null ? 'ERR_STREAM_NULL_VALUES' : 'ERR_INVALID_ARG_TYPE';
      throw err;
    }
    this._state.headersSent = true;
    this._queuedBytes += chunk.length;
    this._call('write', [chunk, encoding, cb]);
    if (this._queuedBytes < HIGH_WATER_MARK)
      return true;
    this._needDrain = true;
    return false;
  }
  end(chunk, encoding, cb) {
    if (typeof chunk === 'function') {
      cb = chunk;
      chunk = encoding = undefined;
    }
    else if (typeof encoding === 'function') {
      cb = encoding;
      encoding = undefined;
    }
    if (!this._state.destroyed || this._target) {
      this._call('end', [chunk, encoding, cb]);
      this._state.headersSent = true;
    }
    this._state.ended = true;
    return this;
  }
  flushHeaders() {
    this._call('flushHeaders', []);
    this._state.headersSent = true;
  }
  addTrailers(trailers) {
    this._call('addTrailers', [trailers]);
  }
  setNoDelay(noDelay) {
    this._call('setNoDelay', [noDelay]);
  }
  setSocketKeepAlive(enable, initialDelay) {
    this._call('setSocketKeepAlive', [enable, initialDelay]);
  }
  cork() {
    this._call('cork', []);
  }
  uncork() {
    this._call('uncork', []);
  }

  // ---- timeout ----

  setTimeout(msecs, cb) {
    this.timeout = msecs;
    if (cb)
      this.once('timeout', cb);
    if (this._target)
      this._target.setTimeout(msecs);
    else
      this._startTimer();
    return this;
  }
  clearTimeout(cb) {
    if (cb)
      this.removeListener('timeout', cb);
    return this.setTimeout(0);
  }
  // Covers the time before there is an underlying request to do the timing
  _startTimer() {
    clearTimeout(this._timer);
    if (this.timeout > 0 && !this._state.destroyed)
      this._timer = setTimeout(() => this.emit('timeout'), this.timeout);
  }

  // ---- cancelling ----

  _watchSignal(signal) {
    if (!signal)
      return;
    const onAbort = () => {
      const err = createError('The operation was aborted', 'ABORT_ERR', 'AbortError');
      if (signal.reason !== undefined)
        err.cause = signal.reason;
      this.destroy(err);
    };
    if (signal.aborted)
      return process.nextTick(onAbort);
    signal.addEventListener('abort', onAbort, { once: true });
    this._unwatchSignal = () => signal.removeEventListener('abort', onAbort);
  }
  abort() {
    if (this._state.aborted)
      return;
    this._state.aborted = true;
    if (this._http1)
      return this._http1.abort();
    process.nextTick(() => this.emit('abort'));
    this.destroy();
  }
  destroy(err) {
    if (this._http1) {
      this._http1.destroy(err);
      return this;
    }
    if (this._state.destroyed)
      return this;
    this._state.destroyed = true;
    clearTimeout(this._timer);
    this._cancelConnect();
    this._failQueuedWrites(err || hangUpError());
    if (this._stream)
      this._destroyStream(err || (this._response ? undefined : hangUpError()));
    else
      process.nextTick(() => {
        this._fail(err || hangUpError());
        this._close();
      });
    return this;
  }
  // A caller may be waiting for the callback of a write that will never happen
  _failWrite(args) {
    const cb = args.find((arg) => typeof arg === 'function');
    if (cb)
      process.nextTick(cb, this._error);
  }
  _failQueuedWrites(err) {
    this._error = err;
    this._queue.forEach((call) => {
      if (call[0] === 'write')
        this._failWrite(call[1]);
    });
    this._queue = [];
  }
  // Tells the server to stop, then drops the stream
  _destroyStream(err) {
    const stream = this._stream;
    if (!stream.closed && !stream.destroyed)
      stream.close(NGHTTP2_CANCEL);
    stream.destroy(err);
  }
  // Errors from before there was an underlying request have never crashed a caller who doesn't listen for them
  _fail(err) {
    if (this._state.errored)
      return;
    this._state.errored = true;
    if (this.listenerCount('error') > 0)
      this.emit('error', err);
  }
  _close() {
    if (this._state.closed)
      return;
    this._state.closed = true;
    this._state.destroyed = true;
    clearTimeout(this._timer);
    if (this._unwatchSignal)
      this._unwatchSignal();
    if (this._connection) {
      this._stopWaiting();
      this._connection.remove(this);
    }
    this.emit('close');
  }

  // ---- connecting ----

  _onConnect(err, connection) {
    if (this._state.destroyed)
      return;
    if (err) {
      this._state.destroyed = true;
      this._failQueuedWrites(err);
      this._fail(err);
      return this._close();
    }
    if (connection)
      this._useHttp2(connection);
    else
      this._useHttp1();
  }
  _runQueue() {
    const queue = this._queue;
    this._queue = [];
    let accepted = true;
    queue.forEach((call) => {
      if (this._state.destroyed) {
        if (call[0] === 'write')
          this._failWrite(call[1]);
        return;
      }
      const result = this._call(call[0], call[1]);
      if (call[0] === 'write')
        accepted = result;
    });
    // If the last write was refused the underlying request emits 'drain' itself
    if (this._needDrain && accepted && !this._state.ended)
      process.nextTick(() => this.emit('drain'));
    this._needDrain = false;
  }
  on(name, listener) {
    super.on(name, listener);
    this._forward(name);
    return this;
  }
  addListener(name, listener) {
    return this.on(name, listener);
  }
  prependListener(name, listener) {
    super.prependListener(name, listener);
    this._forward(name);
    return this;
  }
  // Listens on the underlying request only for events someone asked for, because Node acts differently
  // when nobody listens to some of them
  _forward(name) {
    const target = this._target;
    const own = this._http1 ? OWN_EVENTS : OWN_HTTP2_EVENTS;
    if (!target || this._forwarded.has(name) || own.indexOf(name) !== -1)
      return;
    this._forwarded.add(name);
    target.on(name, (...args) => {
      const handled = this.emit(name, ...args);
      if (name === 'response' && !handled)
        args[0].resume();
    });
  }
  _forwardAll() {
    this.eventNames().forEach((name) => this._forward(name));
  }

  // ---- http1.1 ----

  _useHttp1() {
    const options = Object.assign({}, this._options, { timeout: this.timeout });
    delete options.signal;
    delete options.requestManager;
    const isHttps = options.protocol === 'https:';
    if (options.agent === undefined || options.agent === null) {
      delete options.agent;
      if (!options.createConnection)
        options.agent = isHttps ? this._manager.httpsAgent : this._manager.httpAgent;
    }
    options.headers = {};
    this._headers.forEach((header) => { options.headers[header.name] = header.value; });

    clearTimeout(this._timer);
    let request;
    try {
      request = (isHttps ? https : http).request(options);
    }
    catch (err) {
      this._state.destroyed = true;
      this._failQueuedWrites(err);
      this._fail(err);
      return this._close();
    }
    this._http1 = request;
    request.on('error', (err) => this.emit('error', err));
    request.on('close', () => this._close());
    this._forwardAll();
    this._runQueue();
  }

  // ---- http2 ----

  _useHttp2(connection) {
    this._connection = connection;
    connection.add(this);
    this._waiting = true;
    this.emit('socket', connection.socket);
    this._runQueue();
  }
  _stopWaiting() {
    if (this._waiting) {
      this._waiting = false;
      this._connection.unhold();
    }
  }
  _waitAgain() {
    if (!this._waiting && !this._state.closed) {
      this._waiting = true;
      this._connection.hold();
    }
  }
  _getHttp2Headers() {
    const headers = {};
    this._headers.forEach((header, key) => {
      const isAllowed = HTTP1_ONLY_HEADERS.indexOf(key) === -1 && (key !== 'te' || header.value === 'trailers');
      const isValid = header.value !== undefined && ![key].concat(header.value).some((value) => LINE_BREAKS.test(value));
      if (isAllowed && isValid)
        headers[key] = header.value;
    });
    if (this._options.auth && headers.authorization === undefined)
      headers.authorization = `Basic ${Buffer.from(this._options.auth).toString('base64')}`;
    const host = this._headers.get('host');
    if (this._useHostHeader && host && host.value && !LINE_BREAKS.test(host.value))
      headers[':authority'] = String(host.value);
    headers[':method'] = this.method;
    headers[':path'] = this.path;
    return headers;
  }
  // The header can change after the certificate was checked, and an IP address can't be checked this way
  _isHostVerified() {
    const host = this._useHostHeader && this.getHeader('host');
    return !host || this._verifiedHost === undefined ||
      parseHostHeader(String(host)) === this._verifiedHost;
  }
  // Sends the headers, once. Returns false if the request can't be sent.
  _openStream(endStream) {
    if (this._stream)
      return true;
    if (this._state.destroyed)
      return false;
    this._state.headersSent = true;
    if (!this._connection.usable) {
      this.destroy();
      return false;
    }
    if (LINE_BREAKS.test(this.path) || LINE_BREAKS.test(this.method)) {
      this.destroy(createError('Request path contains unescaped characters', 'ERR_UNESCAPED_CHARACTERS'));
      return false;
    }
    if (!this._isHostVerified()) {
      this.destroy(createError('The certificate was not checked against the Host header. Pass the header to request(), ' +
        'or set servername', 'ERR_HOST_NOT_VERIFIED'));
      return false;
    }
    let stream;
    try {
      stream = this._connection.session.request(this._getHttp2Headers(), {
        endStream,
        waitForTrailers: !endStream && Boolean(this._trailers || this._headers.has('trailer'))
      });
    }
    catch (err) {
      this.destroy(err);
      return false;
    }
    this._stream = stream;
    this._watchInterruption(stream);
    clearTimeout(this._timer);
    if (this.timeout > 0)
      stream.setTimeout(this.timeout);
    stream.on('wantTrailers', () => stream.sendTrailers(this._trailers || {}));
    stream.once('response', (headers) => this._onHttp2Response(headers));
    stream.on('error', (err) => {
      // The response is this same stream, so a listener there has already handled it
      if (this.listenerCount('error') > 0 || stream.listenerCount('error') === 1) {
        this._state.errored = true;
        this.emit('error', err);
      }
    });
    stream.once('close', () => {
      this._stopWaiting();
      if (!this._response && !this._state.destroyed)
        this._fail(hangUpError());
      this._close();
    });
    this._forwardAll();
    return true;
  }
  _onHttp2Response(headers) {
    const response = this._response = this._stream;
    response.httpVersion = '2.0';
    response.httpVersionMajor = 2;
    response.httpVersionMinor = 0;
    response.rawHeaders = headers;
    response.headers = headers;
    response.statusCode = headers[':status'];
    delete headers[':status'];

    // A response nobody reads shouldn't keep the process alive, unless the request is still being sent
    let isRead = false;
    const read = response.read;
    response.read = (size) => {
      // Node itself calls read(0) when data arrives, that doesn't mean anyone wants it
      if (size !== 0 || response.readableFlowing !== null || response.listenerCount('readable') > 0) {
        isRead = true;
        response.read = read;
        this._waitAgain();
      }
      return read.call(response, size);
    };
    if (response._writableState.finished)
      this._stopWaiting();
    else
      response.once('finish', () => {
        if (!isRead)
          this._stopWaiting();
      });
    this._replayMissedEnd(response);
    if (!this.emit('response', response))
      response.resume();
  }
  // Node ends an empty http2 response right away, even if nobody was ready for it yet
  _replayMissedEnd(response) {
    let missed = false;
    const on = response.on;
    on.call(response, 'end', () => {
      missed = response.readableFlowing === null && response.listenerCount('readable') === 0;
    });
    response.on = response.addListener = (name, listener) => {
      on.call(response, name, listener);
      if (name === 'end' && missed)
        process.nextTick(() => listener.call(response));
      return response;
    };
  }
  // Node ends a cut off response as if it was complete, so raise an error before it does
  _watchInterruption(stream) {
    const isInterrupted = () => !this._state.destroyed && !stream._readableState.ended &&
      // Node reports the other codes itself
      (stream.rstCode === NGHTTP2_CANCEL || (stream.rstCode === 0 && !stream.closed));

    let failed = false;
    const destroyStream = stream._destroy;
    stream._destroy = (err, cb) => {
      if (!err && isInterrupted()) {
        err = this._onInterrupted();
        failed = Boolean(err);
      }
      destroyStream.call(stream, err, cb);
    };
    // Node 16 and older emit 'end' while destroying, even with an error
    const push = stream.push;
    stream.push = (chunk, encoding) => (failed && chunk === null ? false : push.call(stream, chunk, encoding));
  }
  // Same as Node's http: the error is only raised if someone listens for it
  _onInterrupted() {
    const stream = this._stream;
    if (!this._response)
      return this.listenerCount('error') > 0 ? hangUpError() : undefined;
    if (!stream.aborted)
      stream.emit('aborted');
    if (this.listenerCount('error') > 0 || stream.listenerCount('error') > 1)
      return createError('aborted', 'ECONNRESET');
  }
  _http2_write(chunk, encoding, cb) {
    if (this._openStream(false))
      return this._stream.write(chunk, encoding, cb);
    this._failWrite([encoding, cb]);
    return false;
  }
  _http2_end(chunk, encoding, cb) {
    const hasBody = chunk !== undefined && chunk !== null;
    const isNew = !this._stream;
    if (!this._openStream(!hasBody))
      return;
    if (cb)
      this.once('finish', cb);
    if (hasBody)
      this._stream.end(chunk, encoding);
    else if (!isNew)
      this._stream.end();
  }
  _http2_flushHeaders() {
    this._openStream(false);
  }
  _http2_addTrailers(trailers) {
    this._trailers = Object.assign(this._trailers || {}, trailers);
  }
  // These tune a socket that one http1.1 request owns. Here it is shared, so one request can't change it.
  _http2_setNoDelay() {}
  _http2_setSocketKeepAlive() {}
  _http2_cork() {
    if (this._stream)
      this._stream.cork();
  }
  _http2_uncork() {
    if (this._stream)
      this._stream.uncork();
  }
}

module.exports = { ClientRequest };
