// node deploy/smoke.mjs https://host/mcp   (MCP_TOKEN in the environment if needed)
const url = process.argv[2];
if (!url) throw Error("Usage: node deploy/smoke.mjs https://host/mcp");
let id = 0;
async function rpc(method, params) {
  const res = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...(process.env.MCP_TOKEN ? { authorization: "Bearer " + process.env.MCP_TOKEN } : {}),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }),
    signal: AbortSignal.timeout(30_000),
  });
  const text = await res.text();
  if (!res.ok) throw Error("HTTP " + res.status + " " + text.slice(0, 200));
  const line = text.split("\n").filter((l) => l.startsWith("data: ")).at(-1);
  const body = JSON.parse(line ? line.slice(6) : text);
  if (body.error || body.result?.isError) throw Error(method + " failed: " + JSON.stringify(body).slice(0, 300));
  return body.result;
}
const init = await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "smoke", version: "1" } });
const { tools } = await rpc("tools/list", {});
const catalog = JSON.parse((await rpc("tools/call", { name: "atlas_catalog", arguments: {} })).content[0].text);
const pick = (await rpc("tools/call", { name: "recommend_endpoint", arguments: { task: process.argv[3] ?? "web search", requests: 1000 } })).structuredContent;
console.log({ server: init.serverInfo, tools: tools.length, endpoints: catalog.total, sources: catalog.sources, fireworks: catalog.fireworks, answer: pick.answer, results: pick.results.length });
if (tools.length !== 17 || !catalog.total || !pick.results.length) {
  console.error("SMOKE FAILED");
  process.exit(1);
}
console.log("SMOKE PASSED");
