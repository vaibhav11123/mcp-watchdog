#!/usr/bin/env node
/**
 * Faulty: refuses to start without a credential. Ground truth: auth.missing.
 * The wording is a server's own message, not a `token: value` pair, so the log
 * redactor leaves it readable (it redacts anything that looks like a secret).
 */
process.stderr.write('no token provided; set DEMO_TOKEN before starting this server\n');
process.exit(1);
