# Payjoin JavaScript Bindings

Welcome to the JavaScript language bindings for the [Payjoin Dev Kit](https://payjoindevkit.org/)!

## Usage

### Install

```shell
npm install payjoin
```

### Import

For node environments:

```js
import { uniffiInitAsync, payjoin } from "payjoin";

// initialize before usage
await uniffiInitAsync();
```

For web browser environments:

```js
import * as payjoin from "payjoin/web";
// or for usage with Vite
import * as payjoin from "payjoin/web-vite";

// initialize before usage
await payjoin.uniffiInitAsync();
```

### Fetch OHTTP keys

A v2 session needs the directory's OHTTP key configuration. Fetch it through an
OHTTP relay, so the directory never observes your IP address:

```js
import { fetchOhttpKeys, uniffiInitAsync } from "payjoin";

// Replace these with your relay and directory URLs.
const ohttpRelayUrl = "https://relay.example";
const directoryUrl = "https://directory.example";

await uniffiInitAsync();
const ohttpKeys = await fetchOhttpKeys(ohttpRelayUrl, directoryUrl);
```

The relay is used as an HTTP `CONNECT` proxy. For an `https://` directory, TLS
runs inside that tunnel, so the relay sees only ciphertext. For an `http://`
directory the relay sees the response in clear and can alter the keys, so use
`https://` unless the relay is trusted. Browsers can neither open
a `CONNECT` tunnel nor run a TLS client inside one, so this is available to node
consumers only. A web application needs its own backend, or another trusted
source, to supply the keys.

Made with [uniffi-bindgen-react-native](https://github.com/jhugman/uniffi-bindgen-react-native)
