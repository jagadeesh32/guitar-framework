'use strict'

const { HOST, PORT, jsonPayload, userPayload, ready, fail } = require('./shared')

const uWS = require('uWebSockets.js')
const JSON_TYPE = 'application/json; charset=utf-8'

uWS
  .App()
  .get('/json', (res) => {
    res.writeHeader('Content-Type', JSON_TYPE).end(JSON.stringify(jsonPayload()))
  })
  .get('/users/:id', (res, req) => {
    const user = userPayload(decodeURIComponent(req.getParameter(0)), req.getQuery('page'))
    res.writeHeader('Content-Type', JSON_TYPE).end(JSON.stringify(user))
  })
  .listen(HOST, PORT, (socket) => {
    if (socket) ready(uWS.us_socket_local_port(socket))
    else fail(new Error('could not listen'))
  })
