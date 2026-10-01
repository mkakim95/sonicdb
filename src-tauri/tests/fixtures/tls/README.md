# Local TLS test fixtures

These certificates and the deliberately public `localhost-key.pem` are generated test data, never production credentials. The self-signed localhost certificate names only `localhost`; the unrelated certificate must not authenticate it. They expire in September 2036.

Tests use loopback TCP and the ordinary verified native-TLS connector. They do not connect to AWS or require an external PostgreSQL instance. The two roots exercise CA-bundle order; a single root must still work, and untrusted roots and a different hostname must still fail.
