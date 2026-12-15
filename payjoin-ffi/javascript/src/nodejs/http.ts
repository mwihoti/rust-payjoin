import { X509Certificate } from "node:crypto";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import tls from "node:tls";
import { OhttpKeys } from "./generated/payjoin.js";

/**
 * RFC 9540 well-known path the payjoin directory serves its OHTTP key
 * configuration from.
 */
const KEYS_PATH = "/.well-known/ohttp-gateway";

/**
 * Upper bound on the size of an OHTTP key configuration response body.
 *
 * Derived from the key config wire format (RFC 9458): `key_id(1) + kem_id(2) +
 * public key(65) + cipher suite vector length(2) + cipher suites`. Each cipher
 * suite is four bytes (a KDF and an AEAD identifier), so the suites take at most
 * 65532 bytes: the largest multiple of four that a u16 length can hold. This
 * mirrors `MAX_OHTTP_KEYS_BODY_LEN` in the payjoin crate. A larger response
 * cannot decode, so it is rejected before being buffered, rather than letting a
 * hostile directory exhaust memory.
 */
const MAX_BODY_BYTES = 1 + 2 + 65 + 2 + 65532;

/** Limit for the whole fetch when the caller does not give one. */
const DEFAULT_TIMEOUT_MS = 10_000;

export interface FetchOhttpKeysOptions {
    /**
     * DER-encoded certificate the directory is expected to present, trusted in
     * addition to the roots bundled with Node. Intended for test setups that run
     * a directory with a self-signed certificate. Leave it unset in production,
     * so Node's default trust store applies.
     *
     * Setting it replaces the roots Node would otherwise load, including any
     * named by `NODE_EXTRA_CA_CERTS`, for this connection.
     */
    certificate?: Uint8Array;
    /** Serves the same purpose as `certificate`, for an HTTPS relay. */
    relayCertificate?: Uint8Array;
    /** Limit for the whole fetch, in milliseconds. Defaults to 10 seconds. */
    timeoutMs?: number;
}

/**
 * Fetches the OHTTP keys from a payjoin directory through an OHTTP relay, so
 * the directory never observes the client's IP address.
 *
 * The relay is used as an HTTP `CONNECT` proxy: the request for the keys is
 * tunnelled through it. For an `https:` directory, TLS runs inside that tunnel,
 * so the relay sees only ciphertext. For an `http:` directory the relay sees the
 * request and the response in clear, and can alter the keys it returns, so use
 * `https:` unless the relay is trusted.
 *
 * Node.js only. Browsers cannot open `CONNECT` tunnels, and expose no TLS
 * client to run inside one, so there is no web implementation yet.
 *
 * Decoding the configuration needs the bindings loaded, so call
 * `uniffiInitAsync()` first. {@link fetchOhttpKeysBytes} has no such
 * requirement.
 *
 * A redirect is reported as an error rather than followed.
 */
export async function fetchOhttpKeys(
    ohttpRelayUrl: string,
    directoryUrl: string,
    options: FetchOhttpKeysOptions = {},
): Promise<OhttpKeys> {
    const bytes = await fetchOhttpKeysBytes(
        ohttpRelayUrl,
        directoryUrl,
        options,
    );
    return OhttpKeys.decode(bytes);
}

/**
 * Fetches the encoded OHTTP key configuration, as {@link fetchOhttpKeys} does,
 * without decoding it.
 *
 * Useful to a caller that caches or persists the configuration, or that holds a
 * payjoin module other than this one and so must decode the bytes itself.
 */
export async function fetchOhttpKeysBytes(
    ohttpRelayUrl: string,
    directoryUrl: string,
    options: FetchOhttpKeysOptions = {},
): Promise<ArrayBuffer> {
    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const signal = AbortSignal.timeout(timeoutMs);

    let body: Buffer;
    try {
        body = await fetchKeys(ohttpRelayUrl, directoryUrl, options, signal);
    } catch (error) {
        if (signal.aborted) {
            throw new Error(`fetchOhttpKeys timed out after ${timeoutMs} ms`, {
                cause: error,
            });
        }
        throw error;
    }

    // Buffer.concat may return a view into Node's shared allocation pool, whose
    // backing ArrayBuffer holds unrelated bytes around ours, so copy out
    // exactly this body's range.
    return body.buffer.slice(
        body.byteOffset,
        body.byteOffset + body.byteLength,
    ) as ArrayBuffer;
}

async function fetchKeys(
    ohttpRelayUrl: string,
    directoryUrl: string,
    options: FetchOhttpKeysOptions,
    signal: AbortSignal,
): Promise<Buffer> {
    const relay = parseUrl(ohttpRelayUrl, "ohttpRelayUrl");
    const directory = parseUrl(directoryUrl, "directoryUrl");
    const keysUrl = new URL(KEYS_PATH, directory);

    const tunnel = await openTunnel(
        relay,
        keysUrl,
        options.relayCertificate,
        signal,
    );
    try {
        return await getThroughTunnel(
            tunnel,
            keysUrl,
            options.certificate,
            signal,
        );
    } finally {
        tunnel.destroy();
    }
}

function parseUrl(value: string, name: string): URL {
    let url: URL;
    try {
        url = new URL(value);
    } catch {
        throw new TypeError(`${name} is not a valid URL: ${value}`);
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") {
        throw new TypeError(`${name} scheme must be http or https`);
    }
    if (url.username !== "" || url.password !== "") {
        throw new TypeError(`${name} must not contain credentials`);
    }
    return url;
}

function portOf(url: URL): number {
    if (url.port !== "") return Number(url.port);
    return url.protocol === "https:" ? 443 : 80;
}

/** `URL.hostname` keeps the brackets around an IPv6 address; sockets want it bare. */
function bareHost(url: URL): string {
    return url.hostname.replace(/^\[(.*)\]$/, "$1");
}

function toPem(der: Uint8Array): string {
    return new X509Certificate(der).toString();
}

/**
 * The roots to trust for a connection: the default ones, plus `extra` when the
 * caller supplied it.
 *
 * Node's `ca` option replaces the default roots rather than adding to them, so
 * they are listed explicitly. Returns undefined when there is nothing extra to
 * trust, which leaves Node to use its defaults.
 */
function trustRoots(extra: Uint8Array | undefined): string[] | undefined {
    if (extra === undefined) return undefined;
    return [...tls.rootCertificates, toPem(extra)];
}

/** Asks the relay to open a TCP tunnel to the directory. */
function openTunnel(
    relay: URL,
    target: URL,
    relayCertificate: Uint8Array | undefined,
    signal: AbortSignal,
): Promise<net.Socket> {
    return new Promise((resolve, reject) => {
        const authority = `${target.hostname}:${portOf(target)}`;
        const relayHost = bareHost(relay);
        const requestOptions: https.RequestOptions = {
            host: relayHost,
            port: portOf(relay),
            method: "CONNECT",
            path: authority,
            headers: { Host: authority },
            // Node takes the TLS server name from the Host header when this is
            // unset, which would name the directory to the relay. Name the relay
            // instead. An empty name sends no SNI for an IP address, where
            // undefined would still fall back to the Host header.
            servername: net.isIP(relayHost) ? "" : relayHost,
            signal,
            ca: trustRoots(relayCertificate),
        };
        const request =
            relay.protocol === "https:"
                ? https.request(requestOptions)
                : http.request(requestOptions);

        // Node emits "connect" for any answer to a CONNECT request, including a
        // refusal, so the status decides whether a tunnel actually opened.
        request.once("connect", (response, socket) => {
            if (response.statusCode !== 200) {
                socket.destroy();
                reject(
                    new Error(
                        `relay refused CONNECT: HTTP ${response.statusCode}`,
                    ),
                );
                return;
            }
            resolve(socket);
        });
        request.once("error", reject);
        request.end();
    });
}

/**
 * Sends the request for the keys through the tunnel, running TLS inside it when
 * the directory is HTTPS.
 */
function getThroughTunnel(
    tunnel: net.Socket,
    url: URL,
    certificate: Uint8Array | undefined,
    signal: AbortSignal,
): Promise<Buffer> {
    return new Promise((resolve, reject) => {
        const host = bareHost(url);
        const connection =
            url.protocol === "https:"
                ? tls.connect({
                      socket: tunnel,
                      host,
                      // An IP address is not a valid SNI name.
                      servername: net.isIP(host) ? undefined : host,
                      ca: trustRoots(certificate),
                  })
                : tunnel;

        const request = http.request({
            // Reuse the tunnel rather than letting an agent dial out directly.
            createConnection: () => connection,
            method: "GET",
            path: url.pathname + url.search,
            headers: { Host: url.host, Accept: "application/ohttp-keys" },
            signal,
        });

        request.once("response", (response) => {
            const status = response.statusCode ?? 0;
            if (status < 200 || status >= 300) {
                response.resume();
                reject(new Error(`fetchOhttpKeys failed: HTTP ${status}`));
                return;
            }

            const chunks: Buffer[] = [];
            let size = 0;
            response.on("data", (chunk: Buffer) => {
                size += chunk.length;
                if (size > MAX_BODY_BYTES) {
                    reject(
                        new Error(
                            `response body exceeds ${MAX_BODY_BYTES} bytes`,
                        ),
                    );
                    request.destroy();
                    return;
                }
                chunks.push(chunk);
            });
            response.once("end", () => resolve(Buffer.concat(chunks)));
            response.once("close", () => {
                if (!response.complete) {
                    reject(new Error("response ended before it was complete"));
                }
            });
            response.once("error", reject);
        });
        request.once("error", reject);
        request.end();
    });
}
