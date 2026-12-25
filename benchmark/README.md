# Benchmark

Results are in the [main README](../README.md#benchmark). Run these from the repository root.

```sh
npm run build
npm run bench                    # node:http, Express and Guitar Framework; about a minute

npm install --prefix benchmark   # the other frameworks
npm run bench:compare            # all 13 servers; about 2.5 minutes, needs wrk and Bun
```

- Each server runs in its own process with `NODE_ENV=production`, and only one is measured at a time.
- Before measuring, the script checks that all servers return the same status, content type and body.
- Each measurement starts a fresh server, warms it up, then records.
- CPU use covers all threads of the server process.
- The exit code is non-zero if any request failed or returned a non-2xx status.
- autocannon, the default load generator, reports latency in whole milliseconds. It can also be slower than the fastest servers, so use `--wrk` to compare those.

Close other programs first, and repeat with the order of `--targets` reversed: differences of a few percent mean nothing.

| Flag | Meaning | Default |
| --- | --- | --- |
| `-d, --duration <s>` | Measured seconds per route and target | 8 |
| `-w, --warmup <s>` | Warm-up seconds before each measurement, 0 to skip | 2 |
| `-c, --connections <n>` | Open connections, rounded down to a multiple of the workers | 100 |
| `-p, --pipelining <n>` | Pipelined requests per connection | 1 |
| `--workers <n>` | Load generator threads | half the cores, 1 to 4 |
| `-t, --targets <list>` | Comma-separated names, or `all`; `--help` lists them | `node,express,guitar-framework` |
| `--wrk` | Generate load with wrk instead of autocannon | off |
| `--json <file>` | Also write the results to a file | off |

## Using oha instead

[oha](https://github.com/hatoo/oha) is a load generator written in Rust (`brew install oha` or `cargo install oha`). It uses less CPU than autocannon and reports finer latencies. Start one server at a time:

```sh
NODE_ENV=production PORT=3001 node benchmark/servers/guitar-framework.js   # or express.js, node.js
```

Then, in another terminal:

```sh
oha -z 10s -c 100 http://127.0.0.1:3001/json
oha -z 10s -c 100 'http://127.0.0.1:3001/users/42?page=1'
```
