import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { z } from "zod";

const client = new Client({ name: "usage-check", version: "1" });
const query = process.argv.slice(2).join(" ") || "Otto AI crypto news";
try {
  await client.connect(new StreamableHTTPClientTransport(new URL("http://127.0.0.1:8788/mcp")));
  const response = await client.callTool({name:"find_endpoints",arguments:{query}});
  const content = z.array(z.object({text:z.string()})).parse(response.content);
  if (response.isError) throw Error(content[0].text);
  const result = JSON.parse(content[0].text);
  if (!result.ranking) throw Error("Usage mode is disabled");
  console.log(result.ranking);
  console.table(result.results.map((r: any) => ({
    rank:r.rank, provider:r.provider, path:new URL(r.url ?? "https://unknown.invalid").pathname,
    relevance:r.relevance, calls:r.usage?.calls30d ?? "?", payers:r.usage?.payers30d ?? "?",
    usage:r.usage?.score ?? "?", combined:r.combined_score, trust:r.trust.score
  })));
} finally {
  await client.close();
}
