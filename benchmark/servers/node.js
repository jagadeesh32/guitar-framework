'use strict'

const http = require('node:http')
const querystring = require('node:querystring')
const { HOST, PORT, jsonPayload, userPayload, ready, fail } = require('./shared')

const USERS = '/users/'

function sendJson(res, status, value) {
  const body = JSON.stringify(value)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body)
  })
  res.end(body)
}

const server = http.createServer((req, res) => {
  const mark = req.url.indexOf('?')
  const path = mark === -1 ? req.url : req.url.slice(0, mark)

  if (req.method === 'GET' && path === '/json') {
    return sendJson(res, 200, jsonPayload())
  }
  if (req.method === 'GET' && path.startsWith(USERS) && path.length > USERS.length) {
    const query = mark === -1 ? {} : querystring.parse(req.url.slice(mark + 1))
    return sendJson(res, 200, userPayload(decodeURIComponent(path.slice(USERS.length)), query.page))
  }
  sendJson(res, 404, { error: 'Not Found' })
})

server.on('error', fail)
server.listen(PORT, HOST, () => ready(server.address().port))
