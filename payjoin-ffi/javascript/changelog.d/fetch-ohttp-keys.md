### API Additions

- Add `fetchOhttpKeys`, which fetches a payjoin directory's OHTTP key
  configuration through an OHTTP relay so the directory never sees the
  client's IP address, and `fetchOhttpKeysBytes`, which returns the encoded
  configuration without decoding it. Both are available to Node consumers
  only, because browsers cannot open the `CONNECT` tunnel they rely on.
