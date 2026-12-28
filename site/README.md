# Public showcase

The existing GitHub Pages project is the only website. Build a standalone preview into an empty directory:

```sh
npm run site:check
npm run site:build -- --out /tmp/watchdog-site
python3 -m http.server 8000 --directory /tmp/watchdog-site
```

The deployment workflow validates the build, refreshes the Open VSX registry count at build time (the dated committed snapshot is the fallback), and saves browser screenshots before publishing from main. No analytics, API keys or model calls are required.

The old Effective Access console and all eight evidence downloads remain unchanged in Git. The staged report receives only the shared hidden-list CSS fix; legacy root hash links redirect to that report. The download URLs remain byte-identical. Claims and file digests are in the generated `claims.json` and `site-manifest.json`; source links are pinned. Review these claims when changing underlying evidence, including the real-host split and live negative result. Never infer a host catalog from an independent server probe.

The site describes released functionality separately from development and research. It does not certify the live swarm evaluation.
