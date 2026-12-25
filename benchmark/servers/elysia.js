'use strict'

const { HOST, PORT, jsonPayload, userPayload, ready } = require('./shared')
const { Elysia } = require('elysia')

const JSON_TYPE = 'application/json; charset=utf-8'

const app = new Elysia()
  .get('/json', ({ set }) => {
    set.headers['content-type'] = JSON_TYPE
    return jsonPayload()
  })
  .get('/users/:id', ({ params, query, set }) => {
    set.headers['content-type'] = JSON_TYPE
    return userPayload(params.id, query.page)
  })
  .listen({ port: PORT, hostname: HOST })
ready(app.server.port)
