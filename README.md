# Dolores MCP

Dolores helps AI agents choose paid APIs. Ask for a capability in plain language, and it finds matching x402 and MPP endpoints, compares prices and recorded usage, and reviews the payment terms. It never signs or sends a payment.

**Who it is for:** developers building agents that pay for APIs, who today compare marketplaces by hand.

## Try it

Live server: `https://dolores-mcp.fly.dev/mcp` (no account or token needed)

```bash
claude mcp add --transport http dolores https://dolores-mcp.fly.dev/mcp
```

Setup for Claude, ChatGPT, Cursor and other apps: https://dolores.id/connect

Then ask your agent:

> Using Dolores, find me an x402 web search API on Base and tell me its price. Don't make any payments.

Look for a Dolores tool call in the activity log.

## Tools

| Goal | Tools |
| --- | --- |
| Search the published catalogue | `find_endpoints`, `find_best_endpoint`, `get_endpoint`, `catalog_info` |
| Explore the combined index | `atlas_catalog`, `scout_chat` |
| Choose and explain | `recommend_endpoint`, `explain_recommendation`, `compare_endpoints` |
| Prices and activity | `estimate_cost`, `get_usage_intelligence` |
| Payment terms | `get_protocol_compatibility`, `get_payment_details`, `assess_payment_risk`, `validate_payment_requirements` |
| Sample code | `get_integration_example` |
| Live check | `preflight_endpoint` (off by default) |

The live server offers all 17 tools. It runs without a language model key, so its answers come from Dolores' own search and ranking. With a Fireworks API key, `scout_chat` also uses Fireworks models to read the request and compare the candidates.

## How we used Fireworks Nexus

**In the product:** Bristin connected `scout_chat` to Fireworks models using an API key from our Nexus account. One model call works out what the user is asking for, and a second compares the matching endpoints.

**While building:** Shubham used Nexus with Claude Code to harden the hosting gateway: stricter checks against exposing paid API keys, safer client IP handling, a capped rate limit and better error handling, with automated tests for them.

## Prior work

Dolores is an existing product by Wild Ventures. This repository holds only its MCP server.

- **Before the buildathon:** the wider Dolores product, its catalogue data, and a first read-only version of this server (23 November 2026).
- **During the buildathon (14 to 20 December 2026):** the server was largely rewritten. Catalogue loading, semantic search and usage ranking were committed on 16 December. Cross-market discovery, recommendations, cost estimates and payment-risk checks were committed on 18 December.

This repository was exported from a private one, so its commit dates don't show that history. AI coding assistants were used, including Claude.

## Limits

- Catalogue data is a snapshot, and usage coverage is partial.
- No endpoint has a published Dolores assessment yet, so trust scores are empty.
- Usage does not prove reliability, and a listing does not prove who owns it.
