'use strict'

const { HOST, PORT, ready, fail } = require('./shared')
const { serve } = require('@hono/node-server')
const app = require('./hono-app')

const server = serve({ fetch: app.fetch, port: PORT, hostname: HOST }, (info) => ready(info.port))
server.on('error', fail)
