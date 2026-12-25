'use strict'

// Loads guitar-framework as installed in the given project and serves one request.
const assert = require('node:assert/strict')
const { createRequire } = require('node:module')
const path = require('node:path')

async function main() {
  const project = path.resolve(process.argv[2] ?? '.')
  const { createApp } = createRequire(path.join(project, 'package.json'))('guitar-framework')
  const app = createApp({ handleSignals: false })
  app.get('/users/:id', (req, res) => {
    res.json({ id: req.params.id })
  })
  const { port } = await app.listen(0, '127.0.0.1')
  const response = await fetch(`http://127.0.0.1:${port}/users/7`)
  assert.equal(response.status, 200)
  assert.deepEqual(await response.json(), { id: '7' })
  await app.close()
  console.log('The installed package works.')
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
