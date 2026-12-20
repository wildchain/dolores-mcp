# Hosting the 17-tool Dolores MCP

`gateway.mjs` listens publicly and forwards `POST /mcp` to the MCP server on loopback, so the server's own localhost guard stays on. It adds access control, a per-IP limit and a body limit, and disables live provider preflight.

## 1. Data files

The catalogue data is not included in this repository, so the image can't be built from this repo alone. The build needs these files in `data/`:

    data/usage-catalog.json   data/usage.json   data/usage-mpp.raw.json   data/usage/

With those files in place, refresh them from this repository's root:

    npm ci
    npm run mpp:sync
    npm run usage:sync

Usage scores expire 48 hours after `usage:sync`, so redeploy with fresh data to keep them current.

## 2. Fly.io

    fly auth login
    fly apps create dolores-mcp
    fly deploy . --config deploy/fly.toml --dockerfile deploy/Dockerfile --ignorefile deploy/Dockerfile.dockerignore

URL: `https://<app>.fly.dev/mcp`. If the name is taken, change `app` in `deploy/fly.toml`.

## 3. Check it

    node deploy/smoke.mjs https://<host>/mcp

It must end with `SMOKE PASSED`. Then connect a real client:

    claude mcp add --transport http dolores https://<host>/mcp

## Access

`MCP_ACCESS=open` needs no token and refuses to start if `FIREWORKS_API_KEY` is set. `MCP_ACCESS=token` needs `MCP_TOKEN` (on Fly: `fly secrets set MCP_TOKEN=...`) and allows the key.
