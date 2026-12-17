#!/usr/bin/env node
/** Faulty: the server wants OAuth discovery before it will serve. Ground truth: auth.oauth_needed. */
process.stderr.write(
  'WWW-Authenticate: Bearer resource_metadata="https://example.invalid/.well-known/oauth-protected-resource"\n',
);
process.exit(1);
