'use strict'

const { HOST, PORT, jsonPayload, userPayload, ready } = require('./shared')

const options = { headers: { 'content-type': 'application/json; charset=utf-8' } }

const server = Bun.serve({
  port: PORT,
  hostname: HOST,
  routes: {
    '/json': { GET: () => new Response(JSON.stringify(jsonPayload()), options) },
    '/users/:id': {
      GET: (req) => {
        const page = new URL(req.url).searchParams.get('page')
        return new Response(JSON.stringify(userPayload(req.params.id, page)), options)
      }
    }
  }
})
ready(server.port)
