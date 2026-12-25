'use strict'

const { HOST, PORT, jsonPayload, userPayload, ready, fail } = require('./shared')

async function main() {
  const { createApp } = require('../../dist')
  const app = createApp({ handleSignals: false })

  app.get('/json', (req, res) => {
    res.json(jsonPayload())
  })
  app.get('/users/:id', (req, res) => {
    res.json(userPayload(req.params.id, req.query.page))
  })

  const { port } = await app.listen(PORT, HOST)
  ready(port)
}

main().catch(fail)
