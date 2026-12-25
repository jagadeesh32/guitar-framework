'use strict'

const { HOST, PORT, jsonPayload, userPayload, ready, fail } = require('./shared')
const HyperExpress = require('hyper-express')

const JSON_TYPE = 'application/json; charset=utf-8'
const app = new HyperExpress.Server()

app.get('/json', (req, res) => {
  res.header('content-type', JSON_TYPE).send(JSON.stringify(jsonPayload()))
})
app.get('/users/:id', (req, res) => {
  const user = userPayload(req.path_parameters.id, req.query_parameters.page)
  res.header('content-type', JSON_TYPE).send(JSON.stringify(user))
})

app.listen(PORT, HOST).then(() => ready(app.port), fail)
