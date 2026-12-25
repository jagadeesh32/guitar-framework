'use strict'

const { HOST, PORT, jsonPayload, userPayload, ready, fail } = require('./shared')

const app = require('fastify')()

app.get('/json', (req, reply) => {
  reply.send(jsonPayload())
})
app.get('/users/:id', (req, reply) => {
  reply.send(userPayload(req.params.id, req.query.page))
})

app.listen({ port: PORT, host: HOST }).then(() => ready(app.server.address().port), fail)
