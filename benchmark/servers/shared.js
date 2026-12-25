'use strict'

const HOST = '127.0.0.1'
// bench.js forces 0 (an ephemeral port). Set PORT to run a server by hand, for example with oha.
const PORT = Number(process.env.PORT ?? 0)

// Built per request by every server, so each target pays for the same serialization work.
const jsonPayload = () => ({ message: 'Hello, World!', ok: true, items: [1, 2, 3] })
const userPayload = (id, page) => ({ id, page, name: `User ${id}` })

function ready(port) {
  if (process.send) process.send({ type: 'ready', port })
  else console.log(`Listening on http://${HOST}:${port}`)
}

function fail(err) {
  const message = err && err.stack ? err.stack : String(err)
  if (process.send) {
    process.send({ type: 'error', message }, () => process.exit(1))
  } else {
    console.error(message)
    process.exit(1)
  }
}

// If the harness dies for any reason the IPC channel closes, so no server is left behind.
process.on('disconnect', () => process.exit(0))

// CPU time of the whole process, native threads included, in microseconds.
process.on('message', (msg) => {
  if (msg !== 'cpu') return
  const { user, system } = process.cpuUsage()
  process.send({ type: 'cpu', micros: user + system })
})

module.exports = { HOST, PORT, jsonPayload, userPayload, ready, fail }
