'use strict'

const { Hono } = require('hono')
const { jsonPayload, userPayload } = require('./shared')

// Hono omits the charset by default; set so that every target sends the same header.
const headers = { 'content-type': 'application/json; charset=utf-8' }
const app = new Hono()

app.get('/json', (c) => c.body(JSON.stringify(jsonPayload()), 200, headers))
app.get('/users/:id', (c) =>
  c.body(JSON.stringify(userPayload(c.req.param('id'), c.req.query('page'))), 200, headers)
)

module.exports = app
