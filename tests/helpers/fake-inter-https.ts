import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type Server } from 'node:https';
import type { AddressInfo } from 'node:net';
import tls from 'node:tls';
import forge from 'node-forge';

/**
 * aperture-s7njl — fake Banco Inter over REAL mutual TLS, for composition-root
 * smoke tests that drive the production adapters exactly as `setup.ts` builds
 * them (InterHttpClient's own `node:https` mTLS agent, default TLS
 * verification ON, no transport seam).
 *
 * - The server presents a self-signed `localhost`/127.0.0.1 certificate.
 *   `trustServerCertificate()` adds it to Node's process-wide default CA set
 *   (`tls.setDefaultCACertificates`) for the duration of a test file — the
 *   production code keeps its "no custom CA" rule.
 * - The server requires a client certificate (`requestCert` +
 *   `rejectUnauthorized`) and only accepts the one minted here, which the test
 *   passes base64-encoded as INTER_CERT_BASE64 / INTER_KEY_BASE64.
 */
export interface FakeInterHttps {
  readonly baseUrl: string;
  readonly clientCertPem: string;
  readonly clientKeyPem: string;
  readonly requests: Array<{ method: string; path: string; clientCn: string | null }>;
  /** Raw JSON body served for every GET /banking/v2/extrato/completo page. */
  extratoTransacoes: unknown[];
  extratoStatus: number;
  trustServerCertificate(): () => void;
  close(): Promise<void>;
}

function selfSigned(commonName: string): { key: string; cert: string } {
  const keys = forge.pki.rsa.generateKeyPair(2048);
  const cert = forge.pki.createCertificate();
  cert.publicKey = keys.publicKey;
  cert.serialNumber = `01${randomBytes(6).toString('hex')}`;
  cert.validity.notBefore = new Date(Date.now() - 86_400_000);
  cert.validity.notAfter = new Date(Date.now() + 86_400_000);
  const attrs = [{ name: 'commonName', value: commonName }];
  cert.setSubject(attrs);
  cert.setIssuer(attrs);
  cert.setExtensions([
    { name: 'basicConstraints', cA: true },
    {
      name: 'subjectAltName',
      altNames: [
        { type: 7, ip: '127.0.0.1' },
        { type: 2, value: 'localhost' },
      ],
    },
  ]);
  cert.sign(keys.privateKey, forge.md.sha256.create());
  return {
    key: forge.pki.privateKeyToPem(keys.privateKey),
    cert: forge.pki.certificateToPem(cert),
  };
}

export async function startFakeInterHttps(): Promise<FakeInterHttps> {
  const server = selfSigned('localhost');
  const client = selfSigned('eunenem-inter-client');
  const requests: FakeInterHttps['requests'] = [];
  const state = { extratoTransacoes: [] as unknown[], extratoStatus: 200 };

  const https: Server = createServer(
    {
      key: server.key,
      cert: server.cert,
      requestCert: true,
      rejectUnauthorized: true,
      ca: [client.cert],
    },
    (req, res) => {
      const path = req.url ?? '/';
      const peer = (req.socket as tls.TLSSocket).getPeerCertificate();
      requests.push({
        method: req.method ?? '',
        path,
        clientCn: typeof peer?.subject?.CN === 'string' ? peer.subject.CN : null,
      });
      const send = (status: number, body: unknown) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(body));
      };
      req.resume();
      req.on('end', () => {
        if (path.startsWith('/oauth/v2/token')) {
          send(200, { access_token: 'fixture-token', token_type: 'Bearer', expires_in: 3600 });
        } else if (path.startsWith('/banking/v2/extrato/completo')) {
          if (state.extratoStatus !== 200) send(state.extratoStatus, { title: 'erro' });
          else
            send(200, { totalPaginas: 1, ultimaPagina: true, transacoes: state.extratoTransacoes });
        } else {
          send(404, {});
        }
      });
    },
  );
  https.listen(0, '127.0.0.1');
  await once(https, 'listening');
  const { port } = https.address() as AddressInfo;

  const fake: FakeInterHttps = {
    baseUrl: `https://localhost:${port}`,
    clientCertPem: client.cert,
    clientKeyPem: client.key,
    requests,
    get extratoTransacoes() {
      return state.extratoTransacoes;
    },
    set extratoTransacoes(value: unknown[]) {
      state.extratoTransacoes = value;
    },
    get extratoStatus() {
      return state.extratoStatus;
    },
    set extratoStatus(value: number) {
      state.extratoStatus = value;
    },
    trustServerCertificate() {
      const original = tls.getCACertificates('default');
      tls.setDefaultCACertificates([...original, server.cert]);
      return () => tls.setDefaultCACertificates(original);
    },
    close: () =>
      new Promise<void>((resolve, reject) => {
        https.closeAllConnections();
        https.close((error) => (error ? reject(error) : resolve()));
      }),
  };
  return fake;
}
