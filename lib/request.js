const { ClientRequest } = require('./client-request');
const { HttpRequest, HttpsRequest, HttpRequestManager } = require('./connection-manager');

module.exports = {
  HttpRequest,
  HttpsRequest,
  HTTP2OutgoingMessage: ClientRequest,
  ClientRequest,
  HttpRequestManager
};
