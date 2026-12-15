import { describe, test } from "node:test";
import assert from "node:assert";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { fetchOhttpKeysBytes } from "payjoin";

// A self-signed certificate for localhost and 127.0.0.1, used only by these
// tests. The same pair is the localhost fixture in the Dart suite.
const CERT_PEM = `-----BEGIN CERTIFICATE-----
MIIBmDCCAT+gAwIBAgIUZmuZcOJ7AKPKxmXUdl8mALQqLjkwCgYIKoZIzj0EAwIw
FDESMBAGA1UEAwwJbG9jYWxob3N0MB4XDTI2MDQyMzAyNDYzNloXDTM2MDQyMDAy
NDYzNlowFDESMBAGA1UEAwwJbG9jYWxob3N0MFkwEwYHKoZIzj0CAQYIKoZIzj0D
AQcDQgAEMbQWJrdEdXIX4hHIcRcpMlRY8+YpH9X9e5DkreID6fVh9tRIoqFSURL1
L8q2mLIxLl4W5L4HRJuPkKVCiUI9/qNvMG0wHQYDVR0OBBYEFKih01KF98UDEZg6
FOo4nHUVpKGLMB8GA1UdIwQYMBaAFKih01KF98UDEZg6FOo4nHUVpKGLMA8GA1Ud
EwEB/wQFMAMBAf8wGgYDVR0RBBMwEYIJbG9jYWxob3N0hwR/AAABMAoGCCqGSM49
BAMCA0cAMEQCIGCqHp/SwHSxkOxECoU6qEq+/kapotRRTSe3SsWRjQ38AiBITEBf
j3sL7LkmerQLhWwl7u7UMHb0rBeuFbSmRmxCGA==
-----END CERTIFICATE-----`;

const KEY_PEM = `-----BEGIN PRIVATE KEY-----
MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgUZxLsCYEttJjv9WN
6xUtRwFu40pdAk80R8tgCIlqbhahRANCAAQxtBYmt0R1chfiEchxFykyVFjz5ikf
1f17kOSt4gPp9WH21EiioVJREvUvyraYsjEuXhbkvgdEm4+QpUKJQj3+
-----END PRIVATE KEY-----`;

const CERT_DER = Buffer.from(
    CERT_PEM.replace(/-----[^-]+-----|\s/g, ""),
    "base64",
);

const KEYS = Buffer.from(
    "01001604ba48c49c3d4a92a3ad00ecc63a024da10ced02180c73ec12d8a7ad" +
        "2cc91bb483824fe2bee8d28bfe2eb2fc6453bc4d31cd851e8a6540e86c5382" +
        "af588d370957000400010003",
    "hex",
);

function listen(server: net.Server): Promise<void> {
    return new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
}

function close(server: net.Server): Promise<void> {
    return new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
    });
}

function portOf(server: net.Server): number {
    return (server.address() as net.AddressInfo).port;
}

/**
 * Starts a plain HTTP directory and an HTTPS relay that tunnels CONNECT
 * requests to it. The relay's certificate names `relayHost`. The directory is
 * reached by a name the certificate does not cover, so a relay check that uses
 * the directory's name fails.
 */
async function startDirectoryAndRelay(relayHost: string) {
    const directory = http.createServer((req, res) => {
        if (
            req.method === "GET" &&
            req.url === "/.well-known/ohttp-gateway" &&
            req.headers.accept === "application/ohttp-keys"
        ) {
            res.writeHead(200, { "Content-Type": "application/ohttp-keys" });
            res.end(KEYS);
        } else {
            res.writeHead(404).end();
        }
    });
    await listen(directory);
    const directoryPort = portOf(directory);

    const connectTargets: string[] = [];
    const relay = https.createServer({ key: KEY_PEM, cert: CERT_PEM });
    relay.on("connect", (req, client: net.Socket) => {
        connectTargets.push(req.url ?? "");
        const upstream = net.connect(directoryPort, "127.0.0.1", () => {
            client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
            upstream.pipe(client);
            client.pipe(upstream);
        });
        upstream.on("error", () => client.destroy());
        client.on("error", () => upstream.destroy());
    });
    await listen(relay);

    return {
        relayUrl: `https://${relayHost}:${portOf(relay)}`,
        directoryUrl: `http://directory.test:${directoryPort}`,
        directoryPort,
        connectTargets,
        async stop() {
            await Promise.all([close(directory), close(relay)]);
        },
    };
}

describe("fetchOhttpKeysBytes over an HTTPS relay", () => {
    for (const relayHost of ["localhost", "127.0.0.1"]) {
        test(`verifies the relay by ${relayHost}, not by the directory name`, async () => {
            const setup = await startDirectoryAndRelay(relayHost);
            try {
                const bytes = await fetchOhttpKeysBytes(
                    setup.relayUrl,
                    setup.directoryUrl,
                    { relayCertificate: CERT_DER, timeoutMs: 5000 },
                );
                assert.deepStrictEqual(Buffer.from(bytes), KEYS);
                assert.deepStrictEqual(setup.connectTargets, [
                    `directory.test:${setup.directoryPort}`,
                ]);
            } finally {
                await setup.stop();
            }
        });
    }
});
