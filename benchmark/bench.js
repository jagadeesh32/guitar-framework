'use strict'

const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { fork, spawn, spawnSync } = require('node:child_process')
const { parseArgs } = require('node:util')

const ROOT = path.join(__dirname, '..')

const TARGETS = {
  node: 'node:http',
  express: 'Express',
  'guitar-framework': 'Guitar Framework',
  koa: 'Koa',
  fastify: 'Fastify',
  hono: 'Hono',
  nest: 'NestJS',
  'hyper-express': 'hyper-express',
  uws: 'uWebSockets.js',
  bun: 'Bun.serve (Bun)',
  elysia: 'Elysia (Bun)',
  'hono-bun': 'Hono (Bun)',
  'guitar-framework-bun': 'Guitar Framework (Bun)'
}
const DEFAULT_TARGETS = ['node', 'express', 'guitar-framework']
const BUN_TARGETS = new Set(['bun', 'elysia', 'hono-bun', 'guitar-framework-bun'])
// Need the packages in benchmark/package.json.
const EXTRA_TARGETS = new Set(['koa', 'fastify', 'hono', 'nest', 'hyper-express', 'uws', 'elysia', 'hono-bun'])
const SCRIPTS = { 'guitar-framework-bun': 'guitar-framework' }
const ROUTES = [
  { name: 'GET /json', path: '/json' },
  { name: 'GET /users/:id?page=', path: '/users/42?page=1' }
]
const START_TIMEOUT_MS = 10_000
const STOP_TIMEOUT_MS = 2_000

const HELP = `Usage: npm run bench -- [options]

  -d, --duration <s>      measured seconds per route and target (default 8)
  -w, --warmup <s>        warm-up seconds before each measurement, 0 to skip (default 2)
  -c, --connections <n>   open connections (default 100)
  -p, --pipelining <n>    pipelined requests per connection (default 1)
      --workers <n>       autocannon worker threads (default: half the cores, 1 to 4)
  -t, --targets <list>    comma-separated, or "all" (default ${DEFAULT_TARGETS.join(',')}):
                          ${Object.keys(TARGETS).join(', ')}
      --wrk               generate load with wrk (must be installed) instead of autocannon
      --json <file>       also write the results to a JSON file
  -h, --help              show this help
`

class UsageError extends Error {}

const children = new Set()
let activeRun = null
let interrupted = false

function parseOptions() {
  let values
  try {
    values = parseArgs({
      options: {
        duration: { type: 'string', short: 'd', default: '8' },
        warmup: { type: 'string', short: 'w', default: '2' },
        connections: { type: 'string', short: 'c', default: '100' },
        pipelining: { type: 'string', short: 'p', default: '1' },
        workers: { type: 'string' },
        targets: { type: 'string', short: 't', default: DEFAULT_TARGETS.join(',') },
        wrk: { type: 'boolean', default: false },
        json: { type: 'string' },
        help: { type: 'boolean', short: 'h', default: false }
      }
    }).values
  } catch (err) {
    throw new UsageError(err.message)
  }
  if (values.help) return null

  const integer = (name, min) => {
    const n = Number(values[name])
    if (!Number.isInteger(n) || n < min) {
      throw new UsageError(`--${name} must be an integer of at least ${min}`)
    }
    return n
  }

  if (values.targets === 'all') values.targets = Object.keys(TARGETS).join(',')
  const targets = [...new Set(values.targets.split(',').map((t) => t.trim()).filter(Boolean))]
  const unknown = targets.filter((t) => !Object.hasOwn(TARGETS, t))
  if (unknown.length > 0) throw new UsageError(`unknown target: ${unknown.join(', ')}`)
  if (targets.length === 0) throw new UsageError('--targets needs at least one target')

  values.workers ??= String(Math.min(4, Math.max(1, Math.floor(os.availableParallelism() / 2))))
  const connections = integer('connections', 1)
  const workers = Math.min(integer('workers', 1), connections)

  return {
    duration: integer('duration', 1),
    warmup: integer('warmup', 0),
    // autocannon gives every worker the same number of connections, so round down to a multiple.
    connections: Math.floor(connections / workers) * workers,
    pipelining: integer('pipelining', 1),
    workers,
    wrk: values.wrk,
    targets,
    json: values.json === undefined ? undefined : path.resolve(values.json)
  }
}

function assertBuilt() {
  const { napi } = require('../package.json')
  const missing = []
  if (!fs.existsSync(path.join(ROOT, 'dist', 'index.js'))) missing.push('dist/index.js')
  if (!fs.existsSync(path.join(ROOT, 'index.js'))) missing.push('index.js (native loader)')
  const isBinary = (f) => f.startsWith(`${napi.binaryName}.`) && f.endsWith('.node')
  if (!fs.readdirSync(ROOT).some(isBinary)) missing.push(`${napi.binaryName}.<platform>.node`)
  if (missing.length > 0) {
    throw new UsageError(
      `Guitar Framework is not built. Missing: ${missing.join(', ')}\n` +
      'Run `npm run build` first, or skip it with `--targets node,express`.'
    )
  }
}

function assertInstalled(options) {
  const works = (command, args) => spawnSync(command, args, { stdio: 'ignore' }).error === undefined
  if (options.targets.some((t) => EXTRA_TARGETS.has(t)) && !fs.existsSync(path.join(__dirname, 'node_modules'))) {
    throw new UsageError('These targets need extra packages. Run `npm install --prefix benchmark` first.')
  }
  if (options.targets.some((t) => BUN_TARGETS.has(t)) && !works('bun', ['--version'])) {
    throw new UsageError('These targets need Bun: https://bun.sh')
  }
  if (options.wrk && !works('wrk', ['--version'])) throw new UsageError('--wrk needs wrk to be installed.')
  if (options.wrk && options.pipelining !== 1) throw new UsageError('--wrk does not support --pipelining.')
}

function startServer(target) {
  return new Promise((resolve, reject) => {
    const child = fork(path.join(__dirname, 'servers', `${SCRIPTS[target] ?? target}.js`), [], {
      ...(BUN_TARGETS.has(target) && { execPath: 'bun', execArgv: [] }),
      env: { ...process.env, NODE_ENV: 'production', PORT: '0' }
    })
    children.add(child)

    const fail = (reason) => {
      clearTimeout(timer)
      reject(new Error(`${TARGETS[target]} server failed to start: ${reason}`))
    }
    const timer = setTimeout(() => fail(`no reply after ${START_TIMEOUT_MS} ms`), START_TIMEOUT_MS)

    child.once('error', (err) => fail(err.message))
    child.once('exit', (code, signal) => {
      children.delete(child)
      fail(`exited with ${signal ?? `code ${code}`}`)
    })
    child.once('message', (msg) => {
      if (msg.type !== 'ready') return fail(msg.message)
      clearTimeout(timer)
      resolve({ child, base: `http://127.0.0.1:${msg.port}` })
    })
  })
}

function stopServer(child) {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve()
  return new Promise((resolve) => {
    const timer = setTimeout(() => child.kill('SIGKILL'), STOP_TIMEOUT_MS)
    child.once('exit', () => {
      clearTimeout(timer)
      resolve()
    })
    child.kill('SIGTERM')
  })
}

async function withServer(target, fn) {
  const { child, base } = await startServer(target)
  try {
    return await fn(base, child)
  } finally {
    await stopServer(child)
  }
}

async function probe(base, route) {
  const res = await fetch(base + route.path, { signal: AbortSignal.timeout(5_000) })
  return {
    status: res.status,
    contentType: (res.headers.get('content-type') ?? '').toLowerCase().replace(/\s+/g, ''),
    body: await res.text()
  }
}

// Every target must answer exactly like the first one, otherwise the numbers are not comparable.
async function verifyTargets(targets) {
  const expected = new Map()
  for (const target of targets) {
    await withServer(target, async (base) => {
      for (const route of ROUTES) {
        const actual = await probe(base, route)
        if (actual.status !== 200) {
          throw new Error(`${TARGETS[target]} answered ${route.name} with status ${actual.status}`)
        }
        if (!expected.has(route)) expected.set(route, { target, response: actual })
        const reference = expected.get(route)
        for (const field of ['contentType', 'body']) {
          if (actual[field] !== reference.response[field]) {
            throw new Error(
              `${route.name}: ${field} differs between targets\n` +
              `  ${TARGETS[reference.target]}: ${reference.response[field]}\n` +
              `  ${TARGETS[target]}: ${actual[field]}`
            )
          }
        }
      }
    })
  }
}

const LATENCY_UNITS = { us: 0.001, ms: 1, s: 1000, m: 60_000 }

function wrkNumber(output, pattern) {
  const match = pattern.exec(output)
  return match ? Number(match[1]) * (LATENCY_UNITS[match[2]] ?? 1) : 0
}

/** Runs wrk and reports in the shape of an autocannon result. */
async function loadWithWrk(url, options, duration) {
  const args = ['-t', options.workers, '-c', options.connections, '-d', `${duration}s`, '--latency', url]
  const child = spawn('wrk', args.map(String), { stdio: ['ignore', 'pipe', 'inherit'] })
  activeRun = { stop: () => child.kill() }
  let output = ''
  child.stdout.on('data', (chunk) => (output += chunk))
  try {
    const code = await new Promise((resolve, reject) => child.once('error', reject).once('close', resolve))
    if (code !== 0) throw new Error(`wrk exited with code ${code}`)
  } finally {
    activeRun = null
  }
  const total = wrkNumber(output, /(\d+) requests in/)
  const non2xx = wrkNumber(output, /Non-2xx or 3xx responses: (\d+)/)
  const socket = /Socket errors: connect (\d+), read (\d+), write (\d+), timeout (\d+)/.exec(output)
  const counts = socket ? socket.slice(1).map(Number) : [0, 0, 0, 0]
  const rate = wrkNumber(output, /Requests\/sec:\s+([\d.]+)/)
  const [, size, unit] = /Transfer\/sec:\s+([\d.]+)(\w+)/.exec(output) ?? [null, 0, 'B']
  const seconds = rate > 0 ? total / rate : duration
  return {
    '2xx': total - non2xx,
    non2xx,
    errors: counts[0] + counts[1] + counts[2] + counts[3],
    timeouts: counts[3],
    duration: seconds,
    latency: {
      p50: wrkNumber(output, /50%\s+([\d.]+)(us|ms|s|m)/),
      p99: wrkNumber(output, /99%\s+([\d.]+)(us|ms|s|m)/),
      max: wrkNumber(output, /Latency\s+\S+\s+\S+\s+([\d.]+)(us|ms|s|m)/)
    },
    throughput: { total: size * { B: 1, KB: 1024, MB: 1024 ** 2, GB: 1024 ** 3 }[unit] * seconds }
  }
}

function cpuMicros(child) {
  return new Promise((resolve, reject) => {
    const settle = (action, value) => {
      child.off('message', onMessage)
      child.off('exit', onExit)
      action(value)
    }
    const onMessage = (msg) => msg.type === 'cpu' && settle(resolve, msg.micros)
    const onExit = () => settle(reject, new Error('server died while being measured'))
    child.on('message', onMessage)
    child.on('exit', onExit)
    child.send('cpu')
  })
}

async function load(url, options, duration) {
  if (options.wrk) return loadWithWrk(url, options, duration)
  const autocannon = require('autocannon')
  activeRun = autocannon({
    url,
    duration,
    connections: options.connections,
    pipelining: options.pipelining,
    workers: options.workers
  })
  try {
    return await activeRun
  } finally {
    activeRun = null
  }
}

async function measure(target, route, options) {
  return withServer(target, async (base, child) => {
    const url = base + route.path
    if (options.warmup > 0) await load(url, options, options.warmup)
    const cpuBefore = await cpuMicros(child)
    const started = process.hrtime.bigint()
    const r = await load(url, options, options.duration)
    const cpuCores = (await cpuMicros(child) - cpuBefore) / (Number(process.hrtime.bigint() - started) / 1000)
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(`${TARGETS[target]} server died during ${route.name}`)
    }
    return {
      target,
      route: route.name,
      requestsPerSecond: r['2xx'] / r.duration,
      latencyMs: { p50: r.latency.p50, p99: r.latency.p99, max: r.latency.max },
      bytesPerSecond: r.throughput.total / r.duration,
      cpuCores,
      completed: r['2xx'],
      errors: r.errors,
      timeouts: r.timeouts,
      non2xx: r.non2xx
    }
  })
}

function printTable(route, rows, options) {
  const express = rows.find((r) => r.target === 'express')
  const number = (n, digits = 0) =>
    n.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits })
  const cells = [
    ['target', 'req/s', 'p50 ms', 'p99 ms', 'MB/s', 'errors', 'non-2xx', 'CPU cores', 'req/s per core', 'vs Express'],
    ...rows.map((r) => [
      TARGETS[r.target],
      number(r.requestsPerSecond),
      number(r.latencyMs.p50, options.wrk ? 2 : 0),
      number(r.latencyMs.p99, options.wrk ? 2 : 0),
      number(r.bytesPerSecond / 1e6, 1),
      number(r.errors),
      number(r.non2xx),
      number(r.cpuCores, 1),
      number(r.requestsPerSecond / r.cpuCores),
      express && express.requestsPerSecond > 0
        ? `${number(r.requestsPerSecond / express.requestsPerSecond, 2)}x`
        : '-'
    ])
  ]
  const widths = cells[0].map((_, i) => Math.max(...cells.map((row) => row[i].length)))
  console.log(`\n${route.name}`)
  for (const row of cells) {
    console.log('  ' + row.map((c, i) => (i === 0 ? c.padEnd(widths[i]) : c.padStart(widths[i]))).join('  '))
  }
}

function killChildren() {
  for (const child of children) child.kill('SIGKILL')
}

function installCleanup() {
  for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143], ['SIGHUP', 129]]) {
    process.on(signal, () => {
      if (interrupted) return
      interrupted = true
      if (activeRun) activeRun.stop()
      killChildren()
      console.error('\nInterrupted, servers stopped.')
      process.exit(code)
    })
  }
  process.on('exit', killChildren)
}

async function main() {
  const options = parseOptions()
  if (options === null) {
    console.log(HELP)
    return
  }
  if (options.targets.some((t) => t.startsWith('guitar-framework'))) assertBuilt()
  assertInstalled(options)
  installCleanup()

  const cpu = os.cpus()[0]?.model ?? 'unknown CPU'
  const environment = {
    node: process.version,
    express: require('express/package.json').version,
    autocannon: require('autocannon/package.json').version,
    platform: `${os.platform()} ${os.arch()}`,
    cpu,
    cores: os.availableParallelism()
  }
  console.log(
    `Node ${environment.node}, Express ${environment.express}, ${environment.platform}, ${cpu}, ${environment.cores} cores\n` +
    `${options.connections} connections, pipelining ${options.pipelining}, ${options.workers} ${options.wrk ? 'wrk threads' : 'autocannon workers'}, ` +
    `${options.warmup}s warm-up + ${options.duration}s measured per run`
  )

  await verifyTargets(options.targets)
  console.log(
    options.targets.length > 1
      ? 'Verified: all targets return the same status, content type and body.'
      : 'Verified: the target answers every route with status 200.'
  )

  const results = []
  for (const route of ROUTES) {
    const rows = []
    for (const target of options.targets) {
      process.stderr.write(`Running ${route.name} on ${TARGETS[target]}...\n`)
      rows.push(await measure(target, route, options))
    }
    printTable(route, rows, options)
    results.push(...rows)
  }

  console.log(
    '\nThe load generator and the server share this machine and compete for CPU, so read the\n' +
    'ratios as indicative. Handlers here do almost no work; real applications usually differ less.'
  )

  if (options.json) {
    const { json, ...settings } = options
    const report = { date: new Date().toISOString(), environment, settings, results }
    fs.writeFileSync(json, JSON.stringify(report, null, 2) + '\n')
    console.log(`\nWrote ${json}`)
  }

  const failed = results.filter((r) => r.errors > 0 || r.non2xx > 0 || r.completed === 0)
  if (failed.length > 0) {
    console.error(`\nFailed: ${failed.map((r) => `${TARGETS[r.target]} ${r.route}`).join(', ')} had errors or non-2xx responses.`)
    process.exitCode = 1
  }
}

main().catch((err) => {
  if (interrupted) return
  killChildren()
  console.error(err instanceof UsageError ? err.message : err)
  process.exit(1)
})
