# Local TLS test fixtures

These certificates are generated public test data for parsing tests: the CA-bundle size bound, certificate counting and a root that must not authenticate localhost. They are valid until September 2036. TLS handshake tests do not use them as a server certificate, because macOS refuses a TLS server certificate valid for more than 825 days; each handshake test generates a two-day localhost certificate with the openssl command instead. Tests use loopback TCP and the ordinary verified native-TLS connector, and never connect to AWS or an external PostgreSQL.
