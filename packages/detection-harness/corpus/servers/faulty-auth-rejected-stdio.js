#!/usr/bin/env node
/** Faulty: the credential was rejected. Ground truth: auth.rejected. */
process.stderr.write('401 Unauthorized: invalid token for this workspace\n');
process.exit(1);
