'use strict'

const { HOST, PORT, jsonPayload, userPayload, ready, fail } = require('./shared')

try {
  const express = require('express')
  const app = express()

  // The other targets send neither header. Computing an ETag per response would count against Express.
  app.disable('etag')
  app.disable('x-powered-by')

  app.get('/json', (req, res) => {
    res.json(jsonPayload())
  })
  app.get('/users/:id', (req, res) => {
    res.json(userPayload(req.params.id, req.query.page))
  })

  const server = app.listen(PORT, HOST, (err) => {
    if (err) fail(err)
    else ready(server.address().port)
  })
} catch (err) {
  fail(err)
}
