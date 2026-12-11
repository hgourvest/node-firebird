# node-firebird FAQ

Answers to recurring questions from the [issue tracker](https://github.com/hgourvest/node-firebird/issues). The rest of the documentation is in the [README](../README.md).

## Text comes back as `������` with a WIN1250/1251/1253/1257 database (issue [#319](https://github.com/hgourvest/node-firebird/issues/319))

Resolved — the driver now ships codepage codecs for the single-byte
charsets (`WIN1250`–`WIN1258`, `ISO8859_2`–`9`/`13`, `KOI8R`/`KOI8U`,
`DOS866`): just set the matching connection encoding and both reads and
writes transcode correctly, including parameters, SQL literals and
`blobAsText` blobs:

```js
const options = { /* ... */ encoding: 'WIN1253' };
```

See [§ Character Set & Encoding Support](../README.md#character-set--encoding-support).
For a charset *outside* that list (e.g. `DOS437`/`DOS850`), the
[iconv-lite](https://www.npmjs.com/package/iconv-lite) escape hatch still
works: connect with `encoding: 'NONE'`, read raw bytes via `latin1` in a
[`typeCast` hook](../README.md#custom-type-parsers-typecast) and decode with the real
codepage; write already-encoded bytes as Buffer parameters.

## Can I use aggregate functions like `LIST()`? I get "no database to handle" when I call the result.

Yes — `LIST()` is plain SQL and needs no special driver support. The error happens because `LIST()` returns a text blob (subtype 1), and blob columns come back from `db.query`/`transaction.query` as **async reader functions** bound to the transaction the query ran in (see [Reading Blobs](../README.md#reading-blobs-asynchronous)). Calling that function without a transaction — or with a different one — is what throws "no database to handle".

The simplest fix is `blobAsText: true`, which returns subtype-1 blobs as plain strings automatically, no callback needed:

```js
const options = { /* ...other options... */ blobAsText: true };

Firebird.attach(options, function (err, db) {
  if (err) throw err;
  db.query('SELECT LIST(RDB$FIELD_NAME) AS COLUMNS FROM RDB$RELATION_FIELDS', function (err, rows) {
    if (err) throw err;
    console.log(rows[0].columns); // plain string, not a function
    db.detach();
  });
});
```

If you need to read it manually instead, pass the **same** transaction the query used:

```js
db.transaction(function (err, tx) {
  tx.query('SELECT LIST(RDB$FIELD_NAME) AS COLUMNS FROM RDB$RELATION_FIELDS', function (err, rows) {
    rows[0].columns(tx, function (err, name, e) {
      let collected = '';
      e.on('data', (chunk) => (collected += chunk));
      e.on('end', () => console.log(collected));
    });
  });
});
```

## Is the wire protocol version hard-coded?

No. node-firebird negotiates the highest protocol version both the client and server support — up to Protocol 20 (Firebird 6.0) by default; see [Protocol Implementation Status](ROADMAP_DONE.md#4-protocol-implementation-status) in the roadmap for the full version table. Servers ignore protocol versions they do not know, so offering the full list is safe on old servers too. To cap negotiation at an older protocol, limit how many versions are offered (the list is ordered oldest first):

```js
options.maxNegotiatedProtocols = 10; // stop at Protocol 19 (pre-Firebird 6 behavior)
```

Historical note: Protocol 20 used to be excluded by default because of a query-preparation hang — the client did not send the `p_sqlst_flags` field that protocol 20 added to `op_prepare_statement`, leaving the server blocked mid-packet. The field is now sent and Protocol 20 is fully negotiated.

## BLOB reads/writes are very slow, especially for large files over a remote connection

This is almost always network round-trips, not the database. By default, blobs are streamed in small (1024-byte) segments; for a multi-megabyte file over a non-local connection that's thousands of round-trips. Raise `blobChunkSize` / `blobReadChunkSize` (up to the protocol max of `65535`) to fetch/send far larger segments per round-trip — see [Optimizing BLOB Read/Write Chunk Sizes](../README.md#optimizing-blob-readwrite-chunk-sizes):

```js
options.blobChunkSize = 65535;
options.blobReadChunkSize = 65535;
```

If your server and client are on the same host, this won't matter much — the slowdown is latency-bound, not throughput-bound.

## How do I use an encoding other than UTF-8 (e.g. WIN1252 or Latin1)?

Set `options.encoding` — no source changes required (see [Character Set & Encoding Support](../README.md#character-set--encoding-support) for the full mapping table):

```js
options.encoding = 'WIN1252'; // or 'ISO8859_1', 'LATIN1', 'ASCII', 'NONE'
```

`options.encoding` must match the character set the *database itself* was created with. If you set an encoding that doesn't match the database's charset, Firebird will reject transliteration of characters that don't exist in both charsets with an error like `Cannot transliterate character between character sets` — that's the server protecting you from silent data corruption, not a driver bug. When in doubt, check the database's `RDB$CHARACTER_SETS` / connection charset rather than guessing.

If your database uses `charset NONE` (no transliteration at all — the server stores whatever bytes it's given) and you need full control over the byte encoding yourself, pass a `Buffer` instead of a string for text-column parameters. node-firebird writes `Buffer` values through unchanged, bypassing Node's UTF-8 string handling entirely — combine with a transliteration library like [`iconv-lite`](https://www.npmjs.com/package/iconv-lite) to produce the bytes:

```js
const iconv = require('iconv-lite');
options.encoding = 'NONE';

db.query(
  'INSERT INTO NOTES (ID, BODY) VALUES (?, ?)',
  [1, iconv.encode('Café', 'win1252')], // pre-encoded bytes, written as-is
  function (err) { /* ... */ }
);
```

## I get "Dynamic SQL Error" (string truncation) using `LIKE` with a pattern longer than the column

```
SELECT * FROM ACTORS WHERE NAME LIKE 'James Wick%'  -- NAME is VARCHAR(10), literal is 11 chars
```

On some Firebird server versions, the optimizer infers a literal's type from the column it's compared against and can raise a truncation error at compile time if an inline string literal is longer than the column's declared length — even though the same query works fine as a parameterized query. This is server-side SQL compilation behavior, not something node-firebird controls; it did not reproduce against the Firebird 6.0 server used by this project's own test suite, so it appears to be limited to certain older engine versions/optimizer paths.

The reliable fix, which also happens to be the general best practice (see [Parametrized Queries](../README.md#parametrized-queries)), is to pass the pattern as a parameter instead of inlining it:

```js
// Instead of embedding the literal in the SQL text:
db.query("SELECT * FROM ACTORS WHERE NAME LIKE 'James Wick%'", ...);

// Bind it as a parameter:
db.query('SELECT * FROM ACTORS WHERE NAME LIKE ?', ['James Wick%'], function (err, rows) {
  if (err) throw err;
  console.log(rows);
});
```

## attach() *sometimes* fails with gdscode 335544472 ("Your user name and password are not defined") even though the credentials are correct

If the failure is intermittent — the same code with the same credentials succeeds on most attempts and fails on others — update the driver: versions before 2.8.1 had two serialization mismatches in the SRP (Srp/Srp256/384/512) proof-of-password computation that made roughly 1 in 80 attaches fail with exactly this error (whenever the ephemeral SRP values happened to have a leading zero byte). Fixed in 2.8.1; see [issue #421](https://github.com/hgourvest/node-firebird/issues/421) and [issue #347](https://github.com/hgourvest/node-firebird/issues/347). Switching the user to `Legacy_UserManager`/`Legacy_Auth` "fixed" it on older versions only because that avoids the SRP code path entirely — with 2.8.1+ this workaround is no longer needed.

If the failure is consistent, the credentials really don't match an account for the authentication plugin in use: check `AuthServer`/`UserManager` in `firebird.conf` and remember that SRP and Legacy user managers keep separate password stores — a user created under one plugin does not automatically exist for the other.

## `db.attachEvent()` never calls back, or hangs, in Docker or behind a firewall

Upgrade to **2.16.2 or later**: before that release the driver recorded a failure to open the
auxiliary event connection internally and never invoked the attachment callback, so
`attachEvent()` silently stalled and `attachEventAsync()` returned a promise that never settled.
From 2.16.2 the failure reaches your callback as an `Error` carrying Node's socket `code`.

The failure itself is a reachability problem, not a driver bug, and upgrading only makes it
visible. Firebird events use a **second TCP connection** to a port the *server* chooses, which
is not the port you connected to, so publishing `3050` alone is not enough: pin `RemoteAuxPort`
in `firebird.conf` and publish that port too. See
[§ The auxiliary connection](../README.md#the-auxiliary-connection-and-when-attachevent-fails) for the full
picture, including the `0.0.0.0`/`::` case and why a DROP firewall rule delays the error by
roughly two minutes.
