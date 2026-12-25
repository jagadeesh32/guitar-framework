// HTTPS with HTTP/2. Clients that do not support HTTP/2 get HTTP/1.1 on the same port.
//
// Create a certificate for local use, outside the repository:
//   mkdir -p ~/.local-certs && (umask 077; openssl req -x509 -newkey rsa:2048 -nodes -days 30 \
//     -subj /CN=localhost -addext subjectAltName=DNS:localhost,IP:127.0.0.1 \
//     -keyout ~/.local-certs/key.pem -out ~/.local-certs/cert.pem)
// Then:
//   TLS_CERT=~/.local-certs/cert.pem TLS_KEY=~/.local-certs/key.pem npx tsx examples/https.ts
import { readFileSync } from 'node:fs';
import { createApp } from '../lib/index.js';

const { TLS_CERT, TLS_KEY } = process.env;
if (!TLS_CERT || !TLS_KEY) {
  console.error('Set TLS_CERT and TLS_KEY to the paths of a PEM certificate and its private key.');
  process.exit(1);
}

const app = createApp({ tls: { cert: readFileSync(TLS_CERT), key: readFileSync(TLS_KEY) } });

// HSTS makes browsers insist on HTTPS for the whole host. On localhost that would break other
// projects, so it is sent in production only.
app.useSecurityHeaders(process.env.NODE_ENV === 'production' ? {} : { hsts: false });

app.get('/', (req, res) => {
  // Cookies are marked Secure by themselves on a TLS connection.
  res.cookie('seen', 'yes').json({ protocol: req.protocol, secure: req.secure });
});

void app.listen(Number(process.env.PORT ?? 3443), '127.0.0.1', ({ port }) => {
  console.log(`Listening on https://localhost:${port}`);
});
