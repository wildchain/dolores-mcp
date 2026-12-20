import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { parseBundle } from "./model.js";
import { resourceKey, usageScore, type UsageIndex } from "./usage.js";

const read = (file: string) => JSON.parse(readFileSync(file, "utf8"));
const entries = parseBundle(read("data/usage-catalog.json")).entries;
const hosts = new Set(entries.flatMap(e => e.endpoint.url ? [new URL(e.endpoint.url).hostname] : []));
const scope = new Set(entries.map(e => resourceKey(e.endpoint.method, e.endpoint.url ?? "")));
const index: UsageIndex = {};
const conflicts = new Set<string>();
// Refine capped host results using prefixes from published paths only.
const refine = process.argv.includes("--refine") || process.argv.includes("--fetch");
const partial: string[] = [], missing: string[] = [];
mkdirSync("data/usage", {recursive: true});
for (const host of hosts) {
  const file = "data/usage/" + host + ".json";
  if (process.argv.includes("--fetch")) {
    try {
      const response = await fetch("https://api.cdp.coinbase.com/platform/v2/x402/discovery/search?limit=20&urlSubstring=" + encodeURIComponent(host),
        {signal: AbortSignal.timeout(20000)});
      if (!response.ok) throw Error(String(response.status));
      const body = await response.json();
      if (!Array.isArray(body.resources)) throw Error("missing resources");
      writeFileSync(file, JSON.stringify({...body, observed: new Date().toISOString()}));
    } catch { missing.push(host); continue; }
  }
  if (!existsSync(file)) { missing.push(host); continue; }
  const page = read(file);
  if (page.partialResults) {
    const urls = [...new Set(entries.flatMap(e => e.endpoint.url && new URL(e.endpoint.url).hostname === host
      ? [host + new URL(e.endpoint.url).pathname] : []))];
    let prefix = urls[0] ?? host;
    while (!urls.every(u => u.startsWith(prefix))) prefix = prefix.slice(0,-1);
    const searches = new Set(urls.map(u => u.slice(0,prefix.length+1)));
    const seen = new Set(page.resources.map((r:any)=>r.resource));
    for (const query of searches) {
      const path = "data/usage/" + encodeURIComponent(query) + ".extra";
      if (refine) {
        try {
          const res = await fetch("https://api.cdp.coinbase.com/platform/v2/x402/discovery/search?limit=20&urlSubstring=" + encodeURIComponent(query),
            {signal: AbortSignal.timeout(15000)});
          if (!res.ok) throw Error(String(res.status));
          const data = await res.json();
          writeFileSync(path, JSON.stringify({...data,observed:new Date().toISOString()}));
        } catch { partial.push(query); continue; }
      }
      if (!existsSync(path)) { partial.push(query); continue; }
      const extra = read(path);
      if (extra.partialResults) partial.push(query);
      for (const r of extra.resources) {
        if (!seen.has(r.resource)) page.resources.push({...r,observed:extra.observed});
      }
      for (const r of extra.resources) seen.add(r.resource);
    }
  }
  for (const r of page.resources) {
    const method = r.extensions?.bazaar?.info?.input?.method;
    if (typeof method !== "string" || !URL.canParse(r.resource) || new URL(r.resource).hostname !== host) continue;
    const key = resourceKey(method, r.resource);
    if (!scope.has(key) || conflicts.has(key)) continue;
    if (index[key]) { delete index[key]; conflicts.add(key); continue; }
    const q = r.quality;
    if (!q) continue;
    const payees: {network:string; address:string}[] = [];
    for (const a of r.accepts ?? []) {
      if (typeof a.network === "string" && typeof a.payTo === "string" && a.payTo &&
          !payees.some(p => p.network === a.network && p.address === a.payTo))
        payees.push({network:a.network, address:a.payTo});
    }
    const obs = {calls30d:q.l30DaysTotalCalls, payers30d:q.l30DaysUniquePayers,
      lastCalledAt:q.lastCalledAt ?? null, observedAt:r.observed ?? page.observed, payees};
    if (usageScore(obs) !== null) index[key] = obs;
  }
}
const providers = new Map<string,{name:string;total:number;matched:number;active:number}>();
for (const e of entries) {
  const p = providers.get(e.provider.provider_id) ?? {name:e.provider.name,total:0,matched:0,active:0};
  p.total++;
  const o = index[resourceKey(e.endpoint.method,e.endpoint.url ?? "")];
  if (o) { p.matched++; if (o.calls30d) p.active++; }
  providers.set(e.provider.provider_id,p);
}
const rows = [...providers.values()];
const report = {hosts:hosts.size, missing, partial, conflicts:conflicts.size, resources:Object.keys(index).length,
  withPayee:Object.values(index).filter(o=>o.payees.length).length,
  providers:rows.length, matchedProviders:rows.filter(p=>p.matched).length,
  entries:entries.length, matchedEntries:rows.reduce((n,p)=>n+p.matched,0),activeEntries:rows.reduce((n,p)=>n+p.active,0)};
console.log(report);
console.table(rows.filter(p=>p.matched));
writeFileSync("data/usage-report.json",JSON.stringify({...report,providersDetail:rows},null,2));
if (!missing.length && Object.keys(index).length) {
  writeFileSync("data/usage.json.tmp", JSON.stringify(index,null,2));
  renameSync("data/usage.json.tmp","data/usage.json");
} else process.exitCode = 1;
