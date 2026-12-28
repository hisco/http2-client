# Changelog

## 1.4.1

### Fixed

- `https.get({ hostname, agent })` without a `protocol` failed with `https-proxy-agent` and `socks-proxy-agent`, and hung with `proxy-agent`.

## 1.4.0

### Security

#### Certificates

Certificates are now checked on http2 connections. Before this version they never were, even with `rejectUnauthorized: true`, so anyone able to intercept the traffic could pose as the server. The `ca`, `cert`, `key`, `checkServerIdentity` and other TLS options were ignored on http2 too, and now work.

**This can break requests to servers with a self-signed, expired or otherwise invalid certificate.** Those requests already failed over http1.1. If you see a certificate error after upgrading:

- For a private certificate authority, pass it as `ca`, or set the `NODE_EXTRA_CA_CERTS` environment variable.
- To accept any certificate for one request, pass `rejectUnauthorized: false`.
- As an emergency switch, `NODE_TLS_REJECT_UNAUTHORIZED=0` turns the check off for the whole process.

#### Agents

An agent that opens its own connections was bypassed when the server supported http2. A proxy agent leaked the real IP address (#33), and an agent that blocks private addresses didn't block them. Such an agent is now always used, and those requests go over http1.1. This also covers Node's `NODE_USE_ENV_PROXY`.

#### Smaller changes

- Headers and paths with line breaks are never sent over http2.
- Server push, which nothing here ever used, is turned off.
- A hidden character in `package.json` and `LICENSE` that security scanners flagged is removed (#34).

### Added

- `useHostHeader: true`, for a request or an `HttpRequestManager`, sends the `Host` header on http2 and checks the certificate against it. Without it the header is ignored on http2, as before.

### Fixed

- Parallel requests to the same server failed, except for the first one (#35). They also respect the server's limit on parallel requests.
- Options set on `https.globalAgent`, or a replaced `https.globalAgent`, were ignored over http2.
- After a failed connection, waiting and later requests to that server hung forever.
- One dead connection made every later request to that server time out. New requests now get a new connection.
- The response body was lost if it wasn't read right away over http2.
- A response cut off by the server looked complete over http2. It now fails with `ECONNRESET`.
- `req.abort()` crashed the process during an http2 request.
- `setHeader`, `removeHeader`, `flushHeaders`, `setNoDelay` and `setSocketKeepAlive` crashed over http2, and `getHeader` and `hasHeader` returned `true` for everything until connected.
- `Transfer-Encoding` and `Keep-Alive` headers crashed http2 requests. They are now left out, because http2 doesn't allow them.
- Invalid headers and paths crashed the process over http1.1. They now emit `error`.
- `timeout`, `auth`, `signal`, `lookup` and `createConnection` were ignored or crashed over http2.
- `request(new URL(...))`, `request(url, options)` without a callback, and `https.request` without a `protocol` didn't work.
- Http2 connections stayed open forever after a response without a `content-length`.
- Every http1.1 request opened an extra connection. Plain `http:` requests no longer open one, and `https:` requests open one per `keepH1IdentificationCacheFor`.
- `HttpRequestManager` is exported, as documented (#17), and its options are used.

### Changed

- Over http2, an unread response body is now kept until you read it, same as in Node. If you only need the status code, call `res.resume()`.
- Undocumented methods of `HttpRequestManager`, such as `connect` and `identifyConnection`, and the file `lib/utils.js` are gone.
