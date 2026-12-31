//! TLS for the HTTP and socket SQL engines. ureq's own connector cannot check a certificate chain
//! without the host name (`verify-ca`), and it panics on a client key that does not match its certificate.

use std::fmt;
use std::fs;
use std::io::{self, Write};
use std::path::Path;
use std::sync::Arc;

use rustls::client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier};
use rustls::client::{verify_server_cert_signed_by_trust_anchor, verify_server_name};
use rustls::crypto::{WebPkiSupportedAlgorithms, verify_tls12_signature, verify_tls13_signature};
use rustls::pki_types::pem::PemObject;
use rustls::pki_types::{CertificateDer, PrivateKeyDer, ServerName, UnixTime};
use rustls::server::ParsedCertificate;
use rustls::{
    CertificateError, ClientConfig, ClientConnection, DigitallySignedStruct, RootCertStore,
    SignatureScheme, StreamOwned,
};
use ureq::unversioned::transport::{
    Buffers, ConnectionDetails, Connector, LazyBuffers, NextTimeout, Transport, TransportAdapter,
};
use url::Host;

use crate::sql_engine::SqlDriverError;
use crate::sql_http::SslConfig;

/// Wraps a TCP connection in TLS for one host, under the connection's SSL mode.
#[derive(Debug, Clone)]
pub struct PinnedTls {
    config: Arc<ClientConfig>,
    name: ServerName<'static>,
}

impl PinnedTls {
    pub fn new(host: &Host<String>, ssl: &SslConfig) -> Result<Self, SqlDriverError> {
        let name = match host {
            Host::Ipv4(ip) => ServerName::IpAddress((*ip).into()),
            Host::Ipv6(ip) => ServerName::IpAddress((*ip).into()),
            Host::Domain(name) => ServerName::try_from(name.clone())
                .map_err(|err| tls_error("tls-hostname", err.to_string()))?,
        };
        let config = Arc::new(client_config(ssl)?);
        Ok(Self { config, name })
    }

    /// Completes a TLS handshake over an already-connected socket.
    pub fn wrap_stream<S: io::Read + io::Write>(
        &self,
        mut sock: S,
    ) -> Result<StreamOwned<ClientConnection, S>, SqlDriverError> {
        let mut conn = ClientConnection::new(Arc::clone(&self.config), self.name.clone())
            .map_err(|err| classify_rustls_error(&err))?;
        conn.complete_io(&mut sock).map_err(classify_tls_io_error)?;
        Ok(StreamOwned::new(conn, sock))
    }

    /// Completes a TLS handshake through a framing adapter (such as TDS PRELOGIN),
    /// then wraps the underlying socket directly for subsequent application traffic.
    /// Any unread bytes still buffered by the adapter are fed into `ClientConnection`
    /// so coalesced post-handshake records (such as TLS 1.3 `NewSessionTicket`) are kept.
    pub fn wrap_after_handshake_buffered<A, S, F>(
        &self,
        adapter: &mut A,
        sock: S,
        leftover: F,
    ) -> Result<StreamOwned<ClientConnection, S>, SqlDriverError>
    where
        A: io::Read + io::Write,
        S: io::Read + io::Write,
        F: FnOnce(&A) -> &[u8],
    {
        let mut conn = ClientConnection::new(Arc::clone(&self.config), self.name.clone())
            .map_err(|err| classify_rustls_error(&err))?;
        while conn.is_handshaking() {
            let (rd, wr) = conn.complete_io(adapter).map_err(classify_tls_io_error)?;
            if rd == 0 && wr == 0 && conn.is_handshaking() {
                return Err(tls_error("unknown", "Unexpected EOF during TLS handshake."));
            }
        }
        let rest = leftover(adapter);
        if !rest.is_empty() {
            let mut cursor = io::Cursor::new(rest);
            while (cursor.position() as usize) < rest.len() {
                if conn.read_tls(&mut cursor).map_err(classify_tls_io_error)? == 0 {
                    break;
                }
                conn.process_new_packets()
                    .map_err(|err| classify_rustls_error(&err))?;
            }
        }
        Ok(StreamOwned::new(conn, sock))
    }
}

pub(crate) fn classify_rustls_error(tls: &rustls::Error) -> SqlDriverError {
    let fix = match tls {
        rustls::Error::InvalidCertificate(
            CertificateError::NotValidForName | CertificateError::NotValidForNameContext { .. },
        ) => "tls-hostname",
        rustls::Error::InvalidCertificate(_) => "tls-untrusted",
        rustls::Error::InvalidMessage(rustls::InvalidMessage::InvalidContentType) => {
            "tls-unsupported"
        }
        _ => "unknown",
    };
    tls_error(fix, tls.to_string())
}

fn classify_tls_io_error(err: io::Error) -> SqlDriverError {
    if let Some(tls) = err
        .get_ref()
        .and_then(|inner| inner.downcast_ref::<rustls::Error>())
    {
        return classify_rustls_error(tls);
    }
    if matches!(
        err.kind(),
        io::ErrorKind::TimedOut | io::ErrorKind::WouldBlock
    ) {
        return SqlDriverError::connect("tls", "unreachable", "TLS handshake timed out.");
    }
    tls_error("unknown", err.to_string())
}

fn tls_error(fix: &'static str, message: impl Into<String>) -> SqlDriverError {
    SqlDriverError::connect("tls", fix, message)
}

fn read_certificates(path: &str, what: &str) -> Result<Vec<CertificateDer<'static>>, String> {
    let pem = fs::read(Path::new(path)).map_err(|err| format!("Could not read {what}: {err}"))?;
    let certs: Vec<_> = CertificateDer::pem_slice_iter(&pem)
        .filter_map(Result::ok)
        .collect();
    if certs.is_empty() {
        return Err(format!("The {what} file contained no PEM certificates."));
    }
    Ok(certs)
}

/// Refuses TLS settings no connection may be opened with, mirroring `sslProblem` in
/// `src/shared/sqlConnections.ts` for ClickHouse, PostgreSQL, MySQL, and SQL Server.
/// Unlike Electron's `tedious`, `PinnedTls` skips hostname verification under `verify-ca`,
/// so SQL Server also requires a CA file here.
pub fn check_settings(ssl: &SslConfig) -> Result<(), SqlDriverError> {
    if ssl.mode == "disable" {
        return Ok(());
    }
    // Without the host name, the public roots would accept anyone's certificate.
    if ssl.mode == "verify-ca" && ssl.ca_path.is_none() {
        let message = "verify-ca needs a CA file. Choose one, or use verify-full.";
        return Err(tls_error("tls-ca-needed", message));
    }
    if ssl.cert_path.is_some() != ssl.key_path.is_some() {
        let message = "Choose both the client certificate and its key, or neither.";
        return Err(tls_error("tls-client-pair", message));
    }
    Ok(())
}

fn client_config(ssl: &SslConfig) -> Result<ClientConfig, SqlDriverError> {
    check_settings(ssl)?;
    let mut roots = RootCertStore::empty();
    let mut own = Vec::new();
    if let Some(path) = &ssl.ca_path {
        own = read_certificates(path, "CA certificate")
            .map_err(|message| tls_error("tls-untrusted", message))?;
        if roots.add_parsable_certificates(own.iter().cloned()).0 == 0 {
            let message = "The CA certificate file contained no usable certificates.";
            return Err(tls_error("tls-untrusted", message));
        }
    } else {
        roots.extend(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
    }

    let provider = Arc::new(rustls::crypto::aws_lc_rs::default_provider());
    let algorithms = provider.signature_verification_algorithms;
    let builder = ClientConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()
        .map_err(|err| tls_error("unknown", err.to_string()))?;
    let builder = match ssl.mode.as_str() {
        "prefer" | "require" => builder
            .dangerous()
            .with_custom_certificate_verifier(Arc::new(AnyCertificate(algorithms))),
        mode => builder
            .dangerous()
            .with_custom_certificate_verifier(Arc::new(TrustedChain {
                roots,
                own,
                checks_name: mode != "verify-ca",
                algorithms,
            })),
    };

    let (Some(cert_path), Some(key_path)) = (&ssl.cert_path, &ssl.key_path) else {
        return Ok(builder.with_no_client_auth());
    };
    let certs = read_certificates(cert_path, "client certificate")
        .map_err(|message| tls_error("unknown", message))?;
    let key = fs::read(Path::new(key_path))
        .map_err(|err| tls_error("unknown", format!("Could not read client key: {err}")))?;
    let key = PrivateKeyDer::from_pem_slice(&key)
        .map_err(|err| tls_error("unknown", format!("Could not read client key: {err}")))?;
    builder.with_client_auth_cert(certs, key).map_err(|err| {
        let message = format!("The client certificate and key do not work together: {err}");
        tls_error("unknown", message)
    })
}

/// `verify-full`, and `verify-ca` without the host name: the chain and the handshake signatures.
#[derive(Debug)]
struct TrustedChain {
    roots: RootCertStore,
    /// The certificates of the user's CA file; empty when the public roots apply.
    own: Vec<CertificateDer<'static>>,
    checks_name: bool,
    algorithms: WebPkiSupportedAlgorithms,
}

/// webpki refuses a CA certificate as a server's own only after it has checked its dates.
fn is_ca_as_server(err: &rustls::Error) -> bool {
    let rustls::Error::InvalidCertificate(CertificateError::Other(other)) = err else {
        return false;
    };
    matches!(
        other.0.downcast_ref::<webpki::Error>(),
        Some(webpki::Error::CaUsedAsEndEntity)
    )
}

impl ServerCertVerifier for TrustedChain {
    fn verify_server_cert(
        &self,
        end_entity: &CertificateDer<'_>,
        intermediates: &[CertificateDer<'_>],
        server_name: &ServerName<'_>,
        _ocsp_response: &[u8],
        now: UnixTime,
    ) -> Result<ServerCertVerified, rustls::Error> {
        let cert = ParsedCertificate::try_from(end_entity)?;
        let chain = verify_server_cert_signed_by_trust_anchor(
            &cert,
            &self.roots,
            intermediates,
            now,
            self.algorithms.all,
        );
        if let Err(err) = chain {
            // A self-signed server certificate that is itself the user's CA file, as OpenSSL allows.
            let is_own = self.own.iter().any(|own| own == end_entity);
            if !(is_own && is_ca_as_server(&err)) {
                return Err(err);
            }
        }
        if self.checks_name {
            verify_server_name(&cert, server_name)?;
        }
        Ok(ServerCertVerified::assertion())
    }

    fn verify_tls12_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        verify_tls12_signature(message, cert, dss, &self.algorithms)
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        verify_tls13_signature(message, cert, dss, &self.algorithms)
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.algorithms.supported_schemes()
    }
}

/// `prefer` and `require`: encryption only, whoever answers.
#[derive(Debug)]
struct AnyCertificate(WebPkiSupportedAlgorithms);

impl ServerCertVerifier for AnyCertificate {
    fn verify_server_cert(
        &self,
        _end_entity: &CertificateDer<'_>,
        _intermediates: &[CertificateDer<'_>],
        _server_name: &ServerName<'_>,
        _ocsp_response: &[u8],
        _now: UnixTime,
    ) -> Result<ServerCertVerified, rustls::Error> {
        Ok(ServerCertVerified::assertion())
    }

    fn verify_tls12_signature(
        &self,
        _message: &[u8],
        _cert: &CertificateDer<'_>,
        _dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        Ok(HandshakeSignatureValid::assertion())
    }

    fn verify_tls13_signature(
        &self,
        _message: &[u8],
        _cert: &CertificateDer<'_>,
        _dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        Ok(HandshakeSignatureValid::assertion())
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.0.supported_schemes()
    }
}

impl<In: Transport> Connector<In> for PinnedTls {
    type Out = TlsTransport;

    fn connect(
        &self,
        details: &ConnectionDetails,
        chained: Option<In>,
    ) -> Result<Option<TlsTransport>, ureq::Error> {
        let Some(transport) = chained else {
            return Ok(None);
        };
        let mut conn = ClientConnection::new(Arc::clone(&self.config), self.name.clone())?;
        let mut sock = TransportAdapter::new(transport.boxed(), Arc::clone(&details.current_time));
        sock.set_timeout(details.timeout);
        conn.complete_io(&mut sock).map_err(handshake_error)?;
        let buffers = LazyBuffers::new(
            details.config.input_buffer_size(),
            details.config.output_buffer_size(),
        );
        let stream = StreamOwned::new(conn, sock);
        Ok(Some(TlsTransport { buffers, stream }))
    }
}

/// rustls reports a refused certificate inside an I/O error.
fn handshake_error(err: io::Error) -> ureq::Error {
    let tls = err
        .get_ref()
        .and_then(|inner| inner.downcast_ref::<rustls::Error>());
    match tls {
        Some(tls) => ureq::Error::Rustls(tls.clone()),
        None => err.into(),
    }
}

pub struct TlsTransport {
    buffers: LazyBuffers,
    stream: StreamOwned<ClientConnection, TransportAdapter>,
}

impl fmt::Debug for TlsTransport {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("TlsTransport").finish_non_exhaustive()
    }
}

impl Transport for TlsTransport {
    fn buffers(&mut self) -> &mut dyn Buffers {
        &mut self.buffers
    }

    fn transmit_output(&mut self, amount: usize, timeout: NextTimeout) -> Result<(), ureq::Error> {
        self.stream.get_mut().set_timeout(timeout);
        self.stream.write_all(&self.buffers.output()[..amount])?;
        Ok(self.stream.flush()?)
    }

    fn await_input(&mut self, timeout: NextTimeout) -> Result<bool, ureq::Error> {
        self.stream.get_mut().set_timeout(timeout);
        let amount = io::Read::read(&mut self.stream, self.buffers.input_append_buf())?;
        self.buffers.input_appended(amount);
        Ok(amount > 0)
    }

    fn is_open(&mut self) -> bool {
        self.stream.get_mut().get_mut().is_open()
    }

    fn is_tls(&self) -> bool {
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::BufReader;
    use std::net::TcpListener;
    use std::path::PathBuf;
    use std::thread;
    use std::time::Duration;

    use ed25519_dalek::{Signer, SigningKey};
    use rustls::pki_types::PrivatePkcs8KeyDer;
    use rustls::server::{ClientHello, ResolvesServerCert};
    use rustls::sign::CertifiedKey;
    use rustls::{ServerConfig, ServerConnection};

    use crate::fs_ops::base64_encode;
    use crate::ipc::generate_uuid_v4;
    use crate::sql_http::PinnedHttpTransport;
    use crate::sql_http::tests::read_request;

    fn der(tag: u8, parts: &[&[u8]]) -> Vec<u8> {
        let body = parts.concat();
        let mut out = vec![tag];
        match body.len() {
            len @ 0..=127 => out.push(len as u8),
            len @ 128..=255 => out.extend([0x81, len as u8]),
            len => out.extend([0x82, (len >> 8) as u8, len as u8]),
        }
        out.extend(body);
        out
    }

    const ED25519: &[u8] = &[0x30, 5, 6, 3, 0x2b, 0x65, 0x70];

    fn name(common_name: &str) -> Vec<u8> {
        let value = der(0x0c, &[common_name.as_bytes()]);
        let attribute = der(0x30, &[&[6, 3, 0x55, 4, 3], &value]);
        der(0x30, &[&der(0x31, &[&attribute])])
    }

    /// An Ed25519 certificate for `subject`, a CA or a server certificate for that DNS name.
    fn certificate(
        subject: &str,
        key: &SigningKey,
        issuer: &str,
        signer: &SigningKey,
        ca: bool,
    ) -> Vec<u8> {
        let extension = if ca { is_ca() } else { dns_name(subject) };
        signed(subject, key, issuer, signer, &extension, "49")
    }

    /// What `openssl req -x509` makes: one certificate that is a CA and also names the server.
    fn self_signed(key: &SigningKey, last_year: &str) -> Vec<u8> {
        let extensions = [is_ca(), dns_name("db.internal")].concat();
        signed(
            "db.internal",
            key,
            "db.internal",
            key,
            &extensions,
            last_year,
        )
    }

    fn is_ca() -> Vec<u8> {
        let value = der(0x30, &[&[1, 1, 0xff]]);
        der(0x30, &[&[6, 3, 0x55, 0x1d, 0x13], &der(4, &[&value])])
    }

    fn dns_name(name: &str) -> Vec<u8> {
        let value = der(0x30, &[&der(0x82, &[name.as_bytes()])]);
        der(0x30, &[&[6, 3, 0x55, 0x1d, 0x11], &der(4, &[&value])])
    }

    fn signed(
        subject: &str,
        key: &SigningKey,
        issuer: &str,
        signer: &SigningKey,
        extensions: &[u8],
        last_year: &str,
    ) -> Vec<u8> {
        let until = format!("{last_year}1231235959Z");
        let valid = der(
            0x30,
            &[
                &der(0x17, &[b"200101000000Z"]),
                &der(0x17, &[until.as_bytes()]),
            ],
        );
        let public = der(3, &[&[0], key.verifying_key().as_bytes()]);
        let body = der(
            0x30,
            &[
                &[0xa0, 3, 2, 1, 2, 2, 1, 1],
                ED25519,
                &name(issuer),
                &valid,
                &name(subject),
                &der(0x30, &[ED25519, &public]),
                &der(0xa3, &[&der(0x30, &[extensions])]),
            ],
        );
        let signature = der(3, &[&[0], &signer.sign(&body).to_bytes()]);
        der(0x30, &[&body, ED25519, &signature])
    }

    fn pkcs8(key: &SigningKey) -> Vec<u8> {
        let private = der(4, &[&der(4, &[key.as_bytes()])]);
        der(0x30, &[&[2, 1, 0], ED25519, &private])
    }

    #[derive(Debug)]
    struct Always(Arc<CertifiedKey>);

    impl ResolvesServerCert for Always {
        fn resolve(&self, _hello: ClientHello<'_>) -> Option<Arc<CertifiedKey>> {
            Some(Arc::clone(&self.0))
        }
    }

    struct Fixture {
        dir: PathBuf,
        ca: SigningKey,
        leaf: SigningKey,
    }

    impl Fixture {
        fn new() -> Self {
            let dir = std::env::temp_dir().join(format!("lingua-sql-tls-{}", generate_uuid_v4()));
            fs::create_dir_all(&dir).unwrap();
            let (ca, leaf) = (
                SigningKey::from_bytes(&[1; 32]),
                SigningKey::from_bytes(&[2; 32]),
            );
            Self { dir, ca, leaf }
        }

        fn pem(&self, file: &str, label: &str, der: &[u8]) -> Option<String> {
            let path = self.dir.join(file);
            let body = base64_encode(der);
            fs::write(
                &path,
                format!("-----BEGIN {label}-----\n{body}\n-----END {label}-----\n"),
            )
            .unwrap();
            Some(path.to_string_lossy().into_owned())
        }

        /// A TLS server for `db.internal` that proves its certificate with `key`.
        fn serve(&self, key: &SigningKey) -> u16 {
            let leaf = certificate("db.internal", &self.leaf, "Test CA", &self.ca, false);
            Self::serve_certificate(leaf, key)
        }

        fn serve_certificate(leaf: Vec<u8>, key: &SigningKey) -> u16 {
            let provider = Arc::new(rustls::crypto::aws_lc_rs::default_provider());
            let private = PrivatePkcs8KeyDer::from(pkcs8(key)).into();
            let signer = provider.key_provider.load_private_key(private).unwrap();
            let certified = Arc::new(CertifiedKey::new(vec![leaf.into()], signer));
            let config = ServerConfig::builder_with_provider(provider)
                .with_safe_default_protocol_versions()
                .unwrap()
                .with_no_client_auth()
                .with_cert_resolver(Arc::new(Always(certified)));
            let config = Arc::new(config);
            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            let port = listener.local_addr().unwrap().port();
            thread::spawn(move || {
                while let Ok((stream, _)) = listener.accept() {
                    let conn = ServerConnection::new(Arc::clone(&config)).unwrap();
                    let mut reader = BufReader::new(StreamOwned::new(conn, stream));
                    if read_request(&mut reader).is_some() {
                        let answer = b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok";
                        let _ = reader.get_mut().write_all(answer);
                    }
                }
            });
            port
        }
    }

    fn answer(
        host: &str,
        port: u16,
        mode: &str,
        ca_path: Option<String>,
    ) -> Result<String, SqlDriverError> {
        let ssl = SslConfig {
            mode: mode.to_string(),
            ca_path,
            ..Default::default()
        };
        let addrs = vec![([127, 0, 0, 1], port).into()];
        let transport =
            PinnedHttpTransport::new(host, port, addrs, true, &ssl, Duration::from_secs(5))?;
        let url = format!("{}/", transport.origin());
        transport.post(&url, &[], "x").map(|resp| resp.body)
    }

    #[test]
    fn each_mode_checks_what_it_promises_in_a_real_handshake() {
        let fixture = Fixture::new();
        let ca = certificate("Test CA", &fixture.ca, "Test CA", &fixture.ca, true);
        let other = SigningKey::from_bytes(&[3; 32]);
        let other_ca = certificate("Test CA", &other, "Test CA", &other, true);
        let ca = fixture.pem("ca.pem", "CERTIFICATE", &ca);
        let other_ca = fixture.pem("other.pem", "CERTIFICATE", &other_ca);
        let port = fixture.serve(&fixture.leaf);
        let outcome = |host: &str, mode: &str, ca: &Option<String>| {
            answer(host, port, mode, ca.clone()).map_err(|err| (err.step, err.fix))
        };
        let connected = Ok("ok".to_string());
        let refused = |fix| Err((Some("tls"), Some(fix)));

        assert_eq!(outcome("db.internal", "verify-full", &ca), connected);
        for wrong_name in ["other.internal", "127.0.0.1"] {
            assert_eq!(
                outcome(wrong_name, "verify-full", &ca),
                refused("tls-hostname")
            );
            assert_eq!(outcome(wrong_name, "verify-ca", &ca), connected);
        }
        for (mode, without_ca) in [
            ("verify-full", "tls-untrusted"),
            ("verify-ca", "tls-ca-needed"),
        ] {
            assert_eq!(
                outcome("db.internal", mode, &other_ca),
                refused("tls-untrusted")
            );
            assert_eq!(outcome("db.internal", mode, &None), refused(without_ca));
        }
        assert_eq!(outcome("other.internal", "require", &None), connected);

        // The certificate is genuine, but the server does not hold its key.
        let port = fixture.serve(&other);
        for mode in ["verify-full", "verify-ca"] {
            let stolen = answer("db.internal", port, mode, ca.clone()).unwrap_err();
            assert_eq!(stolen.step, Some("tls"), "{mode}");
        }
        let _ = fs::remove_dir_all(&fixture.dir);
    }

    #[test]
    fn a_self_signed_server_certificate_is_trusted_only_as_the_users_own_ca_file() {
        let fixture = Fixture::new();
        let key = &fixture.leaf;
        let other = SigningKey::from_bytes(&[3; 32]);
        let served = self_signed(key, "49");
        let expired = self_signed(key, "21");
        let own = fixture.pem("own.pem", "CERTIFICATE", &served);
        let own_expired = fixture.pem("expired.pem", "CERTIFICATE", &expired);
        // The same name and key, then the same name alone: neither is the served certificate.
        let renewed = fixture.pem("renewed.pem", "CERTIFICATE", &self_signed(key, "48"));
        let stranger = fixture.pem("other.pem", "CERTIFICATE", &self_signed(&other, "49"));
        let outcome = |host: &str, port: u16, mode: &str, ca: &Option<String>| {
            answer(host, port, mode, ca.clone()).map_err(|err| (err.step, err.fix))
        };
        let connected = Ok("ok".to_string());
        let refused = |fix| Err((Some("tls"), Some(fix)));

        let port = Fixture::serve_certificate(served.clone(), key);
        let expired_port = Fixture::serve_certificate(expired, key);
        let stolen_port = Fixture::serve_certificate(served, &other);
        for mode in ["verify-full", "verify-ca"] {
            assert_eq!(outcome("db.internal", port, mode, &own), connected);
            for ca in [&renewed, &stranger] {
                let result = outcome("db.internal", port, mode, ca);
                assert_eq!(result, refused("tls-untrusted"), "{mode} {ca:?}");
            }
            assert_eq!(
                outcome("db.internal", expired_port, mode, &own_expired),
                refused("tls-untrusted")
            );
            let stolen = outcome("db.internal", stolen_port, mode, &own).unwrap_err();
            assert_eq!(stolen.0, Some("tls"), "{mode}");
        }
        assert_eq!(
            outcome("other.internal", port, "verify-full", &own),
            refused("tls-hostname")
        );
        assert_eq!(
            outcome("other.internal", port, "verify-ca", &own),
            connected
        );
        let _ = fs::remove_dir_all(&fixture.dir);
    }

    #[test]
    fn a_client_certificate_that_cannot_be_used_is_a_tls_error() {
        let fixture = Fixture::new();
        let cert = certificate("client", &fixture.leaf, "Test CA", &fixture.ca, false);
        let raw = fixture.dir.join("client.der");
        fs::write(&raw, &cert).unwrap();
        let cert = fixture.pem("client.pem", "CERTIFICATE", &cert);
        let own = fixture.pem("own.pem", "PRIVATE KEY", &pkcs8(&fixture.leaf));
        let other = fixture.pem("key.pem", "PRIVATE KEY", &pkcs8(&fixture.ca));
        let open = |cert_path: &Option<String>, key_path: &Option<String>| {
            let ssl = SslConfig {
                cert_path: cert_path.clone(),
                key_path: key_path.clone(),
                ..Default::default()
            };
            PinnedTls::new(&Host::Domain("db.internal".into()), &ssl).map_err(|err| err.step)
        };
        assert!(open(&cert, &own).is_ok());
        assert_eq!(open(&cert, &other).unwrap_err(), Some("tls"));
        let raw = Some(raw.to_string_lossy().into_owned());
        assert_eq!(open(&raw, &own).unwrap_err(), Some("tls"));
        for (cert, key) in [(&cert, &None), (&None, &own)] {
            assert_eq!(open(cert, key).unwrap_err(), Some("tls"));
        }
        let _ = fs::remove_dir_all(&fixture.dir);
    }
}
