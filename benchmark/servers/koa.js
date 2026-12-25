'use strict'

const { HOST, PORT, jsonPayload, userPayload, ready, fail } = require('./shared')

const Koa = require('koa')
const { Router } = require('@koa/router')
const app = new Koa()
const router = new Router()

router.get('/json', (ctx) => {
  ctx.body = jsonPayload()
})
router.get('/users/:id', (ctx) => {
  ctx.body = userPayload(ctx.params.id, ctx.query.page)
})
app.use(router.routes())

const server = app.listen(PORT, HOST, () => ready(server.address().port))
server.on('error', fail)
