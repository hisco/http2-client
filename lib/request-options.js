const { createHash } = require('crypto');
const net = require('net');
const { URL } = require('url');

// Options that decide which server we talk to and how its identity is checked.
// Two requests may share a connection only if all of these are the same.
const CONNECTION_OPTIONS = [
  'ca', 'cert', 'key', 'pfx', 'passphrase', 'crl', 'ciphers', 'ecdhCurve', 'dhparam', 'minDHSize',
  'honorCipherOrder', 'minVersion', 'maxVersion', 'secureProtocol', 'secureOptions', 'sigalgs',
  'sessionIdContext', 'clientCertEngine', 'privateKeyEngine', 'privateKeyIdentifier',
  'allowPartialTrustChain', 'checkServerIdentity', 'secureContext', 'servername', 'socketPath',
  'family', 'hints', 'localAddress', 'localPort', 'lookup', 'autoSelectFamily', 'autoSelectFamilyAttemptTimeout'
];

function isURL(value) {
  return value instanceof URL ||
    Boolean(value && typeof value === 'object' && value.href && value.protocol && value.searchParams);
}

function decode(value) {
  try {
    return decodeURIComponent(value);
  }
  catch (err) {
    return value;
  }
}

function stripBrackets(host) {
  return typeof host === 'string' && host[0] === '[' ? host.slice(1, -1) : host;
}

function urlToOptions(url) {
  const options = {
    protocol: url.protocol,
    hostname: stripBrackets(url.hostname),
    hash: url.hash,
    search: url.search,
    pathname: url.pathname,
    path: `${url.pathname}${url.search}`,
    href: url.href
  };
  if (url.port !== '')
    options.port = Number(url.port);
  if (url.username || url.password)
    options.auth = `${decode(url.username)}:${decode(url.password)}`;
  return options;
}

// Accepts the same call styles as Node: (options, cb), (url, cb), (url, options) and (url, options, cb)
function parseRequestArgs(input, options, cb) {
  let base = {};
  if (typeof input === 'string')
    base = urlToOptions(new URL(input));
  else if (isURL(input))
    base = urlToOptions(input);
  else {
    cb = options;
    options = input;
  }
  if (typeof options === 'function') {
    cb = options;
    options = undefined;
  }
  return {
    options: Object.assign(base, isURL(options) ? urlToOptions(options) : options),
    cb: typeof cb === 'function' ? cb : undefined
  };
}

// Fills in the defaults Node would use. `defaultProtocol` is used when the request doesn't name one.
function normalizeOptions(options, defaultProtocol) {
  const agent = options.agent || {};
  // The agent comes last: proxy agents built on agent-base say 'http:' unless Node's https module asks
  options.protocol = options.protocol || defaultProtocol || agent.protocol || 'http:';
  if (!options.port) {
    const agentPort = agent.protocol === options.protocol ? agent.defaultPort : undefined;
    options.port = options.defaultPort || agentPort || (options.protocol === 'https:' ? 443 : 80);
  }
  options.method = options.method ? String(options.method).toUpperCase() : 'GET';
  options.path = options.path || '/';
  return options;
}

function getHost(options) {
  return stripBrackets(options.hostname || options.host || 'localhost');
}

// The host in a Host header, without the port
function parseHostHeader(value) {
  const end = value.indexOf(']');
  return (value[0] === '[' && end !== -1 ? value.slice(1, end) : value.split(':', 1)[0]).toLowerCase();
}

// Prepares a request that sends its Host header over http2. Returns the host its certificate is checked against,
// or nothing if the caller picked a servername or turned the check off.
function verifyHostHeader(options, hostHeader, defaultAgent) {
  const agent = options.agent || defaultAgent;
  if (options.servername !== undefined || (agent.options && agent.options.servername !== undefined))
    return undefined;
  const host = hostHeader === undefined ? '' : parseHostHeader(String(hostHeader));
  const isName = host && !net.isIP(host);
  if (isName)
    options.servername = host;
  if (!verifiesCertificate(getConnectionOptions(options, defaultAgent)))
    return undefined;
  return isName ? host : getHost(options).toLowerCase();
}

// An agent's own options win over the request's, same as in Node
function getConnectionOptions(options, defaultAgent) {
  const agent = options.agent === undefined || options.agent === null ? defaultAgent : options.agent;
  const agentOptions = (agent && agent.options) || {};
  const connection = {};
  CONNECTION_OPTIONS.concat('rejectUnauthorized').forEach((name) => {
    const value = agentOptions[name] !== undefined ? agentOptions[name] : options[name];
    if (value !== undefined && value !== null)
      connection[name] = value;
  });
  connection.host = getHost(options);
  connection.port = options.port;
  return connection;
}

const objectIds = new WeakMap();
let lastObjectId = 0;

function describeValue(value) {
  if (Buffer.isBuffer(value))
    return `buffer:${value.toString('base64')}`;
  if (Array.isArray(value))
    return value.map(describeValue);
  if (value !== null && (typeof value === 'object' || typeof value === 'function')) {
    if (!objectIds.has(value))
      objectIds.set(value, ++lastObjectId);
    return `object:${objectIds.get(value)}`;
  }
  return `${typeof value}:${value}`;
}

function verifiesCertificate(connection) {
  if (connection.rejectUnauthorized !== undefined)
    return connection.rejectUnauthorized !== false;
  return process.env.NODE_TLS_REJECT_UNAUTHORIZED !== '0';
}

function getConnectionKey(protocol, connection) {
  const parts = [protocol, connection.host, String(connection.port), verifiesCertificate(connection)];
  CONNECTION_OPTIONS.forEach((name) => {
    if (connection[name] !== undefined)
      parts.push([name, describeValue(connection[name])]);
  });
  // Hashed, so that keys and passphrases aren't kept in memory
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

function allowsHttp2(options) {
  const protocols = options.ALPNProtocols;
  if (!protocols)
    return true;
  if (Array.isArray(protocols))
    return protocols.some((protocol) => Buffer.from(protocol).toString() === 'h2');
  return Buffer.from(protocols).includes('\u0002h2');
}

module.exports = {
  parseRequestArgs,
  normalizeOptions,
  parseHostHeader,
  verifyHostHeader,
  getConnectionOptions,
  getConnectionKey,
  allowsHttp2
};
