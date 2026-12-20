import { mkdirSync, writeFileSync, renameSync } from "node:fs";
const response = await fetch("https://mpp.dev/api/services", {
  signal: AbortSignal.timeout(25000),
});
if (!response.ok) throw Error("MPP directory HTTP " + response.status);
const data = await response.json();
if (!Array.isArray(data.services) || !data.services.length)
  throw Error("Invalid MPP directory");
mkdirSync("data", { recursive: true });
const dest = "data/usage-mpp.raw.json";
writeFileSync(dest + ".tmp", JSON.stringify(data));
renameSync(dest + ".tmp", dest);
console.log("Cached MPP services:", data.services.length);
