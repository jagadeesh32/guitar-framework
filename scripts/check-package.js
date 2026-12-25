'use strict'

// Stops a publish that would lack a platform's binary or the compiled JavaScript.
const fs = require('node:fs')
const path = require('node:path')

const root = path.join(__dirname, '..')
const { napi } = require('../package.json')
const PLATFORMS = {
  'aarch64-apple-darwin': 'darwin-arm64',
  'x86_64-apple-darwin': 'darwin-x64',
  'x86_64-unknown-linux-gnu': 'linux-x64-gnu',
  'aarch64-unknown-linux-gnu': 'linux-arm64-gnu',
  'x86_64-pc-windows-msvc': 'win32-x64-msvc'
}

const required = ['index.js', 'index.d.ts', 'dist/index.js', 'dist/index.d.ts', 'LICENSE', 'README.md']
for (const target of napi.targets) {
  if (!PLATFORMS[target]) throw new Error(`No platform name known for target ${target}`)
  required.push(`${napi.binaryName}.${PLATFORMS[target]}.node`)
}

const missing = required.filter((file) => !fs.existsSync(path.join(root, file)))
if (missing.length > 0) {
  console.error(`Not ready to publish. Missing:\n  ${missing.join('\n  ')}`)
  console.error('Publish the .tgz built by the CI workflow, which contains every platform.')
  process.exit(1)
}
console.log(`Package is complete: ${napi.targets.length} platforms.`)
