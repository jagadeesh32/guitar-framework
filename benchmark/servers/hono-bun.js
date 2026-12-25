'use strict'

const { HOST, PORT, ready } = require('./shared')
const app = require('./hono-app')

ready(Bun.serve({ fetch: app.fetch, port: PORT, hostname: HOST }).port)
