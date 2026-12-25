'use strict'

require('reflect-metadata')
const { HOST, PORT, jsonPayload, userPayload, ready, fail } = require('./shared')
const { Controller, Get, Module, Param, Query } = require('@nestjs/common')
const { NestFactory } = require('@nestjs/core')

class AppController {
  json() {
    return jsonPayload()
  }

  user(id, page) {
    return userPayload(id, page)
  }
}

// The same calls TypeScript generates for decorator syntax.
const decorate = (name, decorator) =>
  decorator(AppController.prototype, name, Object.getOwnPropertyDescriptor(AppController.prototype, name))
decorate('json', Get('json'))
decorate('user', Get('users/:id'))
Param('id')(AppController.prototype, 'user', 0)
Query('page')(AppController.prototype, 'user', 1)
Controller()(AppController)

class AppModule {}
Module({ controllers: [AppController] })(AppModule)

async function main() {
  const app = await NestFactory.create(AppModule, { logger: false })
  // As for Express, whose adapter this is: the other targets send neither header.
  app.getHttpAdapter().getInstance().disable('etag').disable('x-powered-by')
  await app.listen(PORT, HOST)
  ready(app.getHttpServer().address().port)
}

main().catch(fail)
