#!/usr/bin/env node
/** Faulty: the credential expired. Ground truth: auth.expired. */
process.stderr.write('Your session has expired. Reauthenticate with `aws login` and retry.\n');
process.exit(1);
