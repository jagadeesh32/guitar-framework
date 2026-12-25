//! TLS termination with rustls and the ring provider.
#![forbid(unsafe_code)]

use std::io;
use std::sync::Arc;
use std::time::Duration;

use tokio::io::{AsyncRead, AsyncWrite};
use tokio_rustls::rustls::crypto::{ring, CryptoProvider};
use tokio_rustls::rustls::pki_types::pem::{self, PemObject};
use tokio_rustls::rustls::pki_types::{CertificateDer, PrivateKeyDer};
use tokio_rustls::rustls::sign::{CertifiedKey, SigningKey, SingleCertAndKey};
use tokio_rustls::rustls::{version, CertificateError, Error, ServerConfig};
use tokio_rustls::server::TlsStream;
use tokio_rustls::TlsAcceptor;

/// Bounds a whole handshake, which a client could otherwise stretch forever.
pub const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(10);

/// Deprecated in rustls only because ring has no post-quantum key exchange; it is kept
/// because its native build is far smaller than that of the alternative, aws-lc.
#[allow(deprecated)]
fn provider() -> CryptoProvider {
    ring::default_provider()
}

/// Builds the server configuration from a PEM certificate chain (leaf first) and its PEM key.
pub fn server_config(cert_pem: &[u8], key_pem: &[u8]) -> Result<Arc<ServerConfig>, String> {
    let chain = CertificateDer::pem_slice_iter(cert_pem)
        .collect::<Result<Vec<_>, _>>()
        .map_err(|error| format!("tls.cert is not valid PEM: {error}"))?;
    if chain.is_empty() {
        return Err("tls.cert contains no PEM certificate".into());
    }
    let key = PrivateKeyDer::from_pem_slice(key_pem).map_err(|error| match error {
        pem::Error::NoItemsFound => {
            let encrypted = b"BEGIN ENCRYPTED PRIVATE KEY";
            if key_pem.windows(encrypted.len()).any(|w| w == encrypted) {
                "tls.key is encrypted; provide an unencrypted private key".to_owned()
            } else {
                "tls.key contains no PEM private key".to_owned()
            }
        }
        error => format!("tls.key is not valid PEM: {error}"),
    })?;

    let provider = Arc::new(provider());
    // Checked on its own so that the error names the key and not the pair.
    let signing_key = provider
        .key_provider
        .load_private_key(key.clone_key())
        .map_err(|error| format!("tls.key is not a supported private key: {error}"))?;
    let builder = ServerConfig::builder_with_provider(provider)
        .with_protocol_versions(&[&version::TLS13, &version::TLS12])
        .map_err(|error| format!("tls: {error}"))?
        .with_no_client_auth();
    let mut config = match builder.clone().with_single_cert(chain.clone(), key) {
        Ok(config) => config,
        Err(Error::InconsistentKeys(_)) => return Err("tls.key does not match tls.cert".into()),
        // Rustls does not read X.509 version 1, which `openssl req -x509` creates on macOS. That
        // is for clients to judge; the server only has to know that the key belongs to it.
        Err(Error::InvalidCertificate(CertificateError::Other(_)))
            if contains_key(&chain[0], &*signing_key) =>
        {
            let certified = CertifiedKey::new(chain, signing_key);
            builder.with_cert_resolver(Arc::new(SingleCertAndKey::from(certified)))
        }
        Err(error) => return Err(format!("tls.cert is not a usable certificate: {error}")),
    };
    config.alpn_protocols = vec![b"h2".to_vec(), b"http/1.1".to_vec()];
    // Stateless resumption; the ticket keys rotate by themselves.
    config.ticketer = ring::Ticketer::new().map_err(|error| format!("tls: {error}"))?;
    Ok(Arc::new(config))
}

/// A certificate holds its public key in the same encoding that the private key yields.
fn contains_key(certificate: &[u8], key: &dyn SigningKey) -> bool {
    key.public_key().is_some_and(|public| {
        let public: &[u8] = public.as_ref();
        certificate.windows(public.len()).any(|part| part == public)
    })
}

/// Performs the handshake. Run it in the connection's own task, never in the accept loop.
pub async fn accept<S>(
    config: Arc<ServerConfig>,
    stream: S,
    limit: Duration,
) -> io::Result<TlsStream<S>>
where
    S: AsyncRead + AsyncWrite + Unpin,
{
    match tokio::time::timeout(limit, TlsAcceptor::from(config).accept(stream)).await {
        Ok(result) => result,
        Err(_) => Err(io::Error::new(
            io::ErrorKind::TimedOut,
            "TLS handshake timed out",
        )),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::convert::Infallible;
    use std::net::SocketAddr;

    use bytes::Bytes;
    use http_body_util::{BodyExt, Empty, Full};
    use hyper::service::service_fn;
    use hyper::{Request, Response, Version};
    use hyper_util::rt::{TokioExecutor, TokioIo};
    use hyper_util::server::conn::auto;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::{TcpListener, TcpStream};
    use tokio_rustls::rustls::pki_types::ServerName;
    use tokio_rustls::rustls::{
        ClientConfig, ProtocolVersion, RootCertStore, SupportedProtocolVersion,
    };
    use tokio_rustls::{client, TlsConnector};

    fn certificate() -> (String, String) {
        let pair = rcgen::generate_simple_self_signed(vec!["localhost".to_owned()]).unwrap();
        (pair.cert.pem(), pair.signing_key.serialize_pem())
    }

    /// Made by `openssl req -x509` of macOS.
    const VERSION_1_CERT: &str = "\
-----BEGIN CERTIFICATE-----
MIIBGjCBwAIJAI2pKjFpt+UdMAoGCCqGSM49BAMCMBQxEjAQBgNVBAMMCWxvY2Fs
aG9zdDAgFw0yNjEyMjUwMzQ1MDRaGA8yMTI2MTIwMTAzNDUwNFowFDESMBAGA1UE
AwwJbG9jYWxob3N0MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEVoo4jlkdBl6z
eFtOcJP7iEX51x+ypCE+rGZFMoV4LDOA7OuQEpApS0NaFICrhZJFLlUHhOLLZHaq
clPYiBe9ujAKBggqhkjOPQQDAgNJADBGAiEAtEk8AsaXEkyk1N+7Yb7E1usB6oic
Iv4o6iVPf2VUW4YCIQDV/zYtRYB6eG9nm/fXNOS19pHjQRsxxNLzR4OSYNKcTA==
-----END CERTIFICATE-----
";
    const VERSION_1_KEY: &str = "\
-----BEGIN EC PRIVATE KEY-----
MHcCAQEEIOgHEAhCU9HJUR207GdjxWEmI/yNgYmZF63ODaISwyEVoAoGCCqGSM49
AwEHoUQDQgAEVoo4jlkdBl6zeFtOcJP7iEX51x+ypCE+rGZFMoV4LDOA7OuQEpAp
S0NaFICrhZJFLlUHhOLLZHaqclPYiBe9ug==
-----END EC PRIVATE KEY-----
";

    #[test]
    fn accepts_version_1_certificates() {
        let (_, other_key) = certificate();
        assert!(server_config(VERSION_1_CERT.as_bytes(), VERSION_1_KEY.as_bytes()).is_ok());
        assert!(server_config(VERSION_1_CERT.as_bytes(), other_key.as_bytes()).is_err());
    }

    #[test]
    fn reports_bad_input() {
        let (cert, key) = certificate();
        let (other_cert, other_key) = certificate();
        let error = |cert: &str, key: &str| {
            server_config(cert.as_bytes(), key.as_bytes())
                .err()
                .unwrap()
        };
        assert!(error("", &key).contains("tls.cert contains no PEM certificate"));
        assert!(error(&key, &key).contains("tls.cert contains no PEM certificate"));
        assert!(error(&cert, "nonsense").contains("tls.key contains no PEM private key"));
        assert!(error(&cert, &cert).contains("tls.key contains no PEM private key"));
        assert_eq!(error(&cert, &other_key), "tls.key does not match tls.cert");
        assert_eq!(error(&other_cert, &key), "tls.key does not match tls.cert");

        let block = |label: &str, body: &str| {
            format!("-----BEGIN {label}-----\n{body}\n-----END {label}-----\n")
        };
        assert!(error(&block("CERTIFICATE", "!!!!"), &key).contains("tls.cert is not valid PEM"));
        assert!(error(&block("CERTIFICATE", "AAAA"), &key).contains("tls.cert is not a usable"));
        assert!(error(&cert, &block("PRIVATE KEY", "!!!!")).contains("tls.key is not valid PEM"));
        assert!(error(&cert, &block("PRIVATE KEY", "AAAA")).contains("not a supported private key"));
        assert!(error(&cert, &block("ENCRYPTED PRIVATE KEY", "AAAA")).contains("is encrypted"));
    }

    async fn serve(cert: &str, key: &str) -> SocketAddr {
        let config = server_config(cert.as_bytes(), key.as_bytes()).unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        tokio::spawn(async move {
            while let Ok((stream, _)) = listener.accept().await {
                let config = Arc::clone(&config);
                tokio::spawn(async move {
                    let Ok(stream) = accept(config, stream, HANDSHAKE_TIMEOUT).await else {
                        return;
                    };
                    let service = service_fn(|request: Request<_>| async move {
                        let version = format!("{:?}", request.version());
                        Ok::<_, Infallible>(Response::new(Full::new(Bytes::from(version))))
                    });
                    let _ = auto::Builder::new(TokioExecutor::new())
                        .serve_connection(TokioIo::new(stream), service)
                        .await;
                });
            }
        });
        address
    }

    async fn connect(
        address: SocketAddr,
        cert: &str,
        version: &'static SupportedProtocolVersion,
        alpn: &[&str],
    ) -> io::Result<client::TlsStream<TcpStream>> {
        let mut roots = RootCertStore::empty();
        roots
            .add(CertificateDer::from_pem_slice(cert.as_bytes()).unwrap())
            .unwrap();
        let mut config = ClientConfig::builder_with_provider(Arc::new(provider()))
            .with_protocol_versions(&[version])
            .unwrap()
            .with_root_certificates(roots)
            .with_no_client_auth();
        config.alpn_protocols = alpn.iter().map(|p| p.as_bytes().to_vec()).collect();
        TlsConnector::from(Arc::new(config))
            .connect(
                ServerName::try_from("localhost").unwrap(),
                TcpStream::connect(address).await?,
            )
            .await
    }

    #[tokio::test]
    async fn serves_http1_and_http2_on_both_tls_versions() {
        let (cert, key) = certificate();
        let address = serve(&cert, &key).await;
        for (version, expected) in [
            (&version::TLS12, ProtocolVersion::TLSv1_2),
            (&version::TLS13, ProtocolVersion::TLSv1_3),
        ] {
            for alpn in [&["h2", "http/1.1"][..], &["http/1.1"], &[]] {
                let stream = connect(address, &cert, version, alpn).await.unwrap();
                let (_, session) = stream.get_ref();
                assert_eq!(session.protocol_version(), Some(expected));
                assert_eq!(
                    session.alpn_protocol(),
                    alpn.first().map(|name| name.as_bytes())
                );
                let is_http2 = session.alpn_protocol() == Some(b"h2");
                let request = Request::get("https://localhost/")
                    .header("host", "localhost")
                    .body(Empty::<Bytes>::new())
                    .unwrap();
                let io = TokioIo::new(stream);
                let response = if is_http2 {
                    let (mut sender, connection) =
                        hyper::client::conn::http2::handshake(TokioExecutor::new(), io)
                            .await
                            .unwrap();
                    tokio::spawn(connection);
                    sender.send_request(request).await.unwrap()
                } else {
                    let (mut sender, connection) =
                        hyper::client::conn::http1::handshake(io).await.unwrap();
                    tokio::spawn(connection);
                    sender.send_request(request).await.unwrap()
                };
                let expected = if is_http2 {
                    Version::HTTP_2
                } else {
                    Version::HTTP_11
                };
                assert_eq!(response.version(), expected);
                let body = response.into_body().collect().await.unwrap().to_bytes();
                assert_eq!(body, format!("{expected:?}").as_bytes());
            }
        }
    }

    #[tokio::test]
    async fn refuses_unknown_protocols_and_plain_http() {
        let (cert, key) = certificate();
        let address = serve(&cert, &key).await;
        assert!(connect(address, &cert, &version::TLS13, &["spdy/3"])
            .await
            .is_err());

        let mut plain = TcpStream::connect(address).await.unwrap();
        plain.write_all(b"GET / HTTP/1.1\r\n\r\n").await.unwrap();
        let mut answer = Vec::new();
        let _ = plain.read_to_end(&mut answer).await;
        assert!(!answer.starts_with(b"HTTP/"));
    }

    #[tokio::test]
    async fn stalled_handshake_times_out() {
        let (cert, key) = certificate();
        let config = server_config(cert.as_bytes(), key.as_bytes()).unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let mut client = TcpStream::connect(listener.local_addr().unwrap())
            .await
            .unwrap();
        // The first bytes of a valid ClientHello record, never completed.
        client.write_all(&[0x16, 3, 1, 1]).await.unwrap();
        let (stream, _) = listener.accept().await.unwrap();
        let error = accept(config, stream, Duration::from_millis(50))
            .await
            .unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::TimedOut);
    }
}
