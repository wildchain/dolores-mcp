import { test } from "node:test";
import assert from "node:assert/strict";
import { usageRanking, usageScore, resourceKey } from "../src/usage.js";
import { buildBundle } from "./helpers.js";

const now = Date.now();
const stamp = new Date(now).toISOString();
const active = {calls30d:1000,payers30d:100,lastCalledAt:stamp,observedAt:stamp,payees:[]};
const zero = {...active,calls30d:0,payers30d:0,lastCalledAt:null};
test("usage v1 renormalizes absent history and distinguishes zero, stale and inconsistent observations", () => {
  assert.equal(usageScore(active,now),1);
  assert.equal(usageScore({...active,activeDays30d:15},now),.95);
  assert.equal(usageScore(zero,now),0);
  assert.equal(usageScore(active,now+3*86400000),null);
  assert.equal(usageScore({...active,calls30d:1},now),null);
});
test("reranking preserves unknown slots, excludes weak hits and separates methods", () => {
  const hits = buildBundle().entries.slice(0,4).map((entry,i)=>({entry,relevance:[.9,.85,.8,.3][i],similarity:1,matched_words:[]}));
  const keys = hits.map(({entry:e})=>resourceKey(e.endpoint.method,e.endpoint.url!));
  const rows = usageRanking(hits,{[keys[0]]:zero,[keys[2]]:active,[keys[3]]:active},now);
  assert.deepEqual(rows.map(r=>r.hit.relevance),[.8,.85,.9,.3]);
  assert.equal(rows[1].usage,null);
  assert.equal(rows[3].combined,null);
  assert.notEqual(resourceKey("GET","a"),resourceKey("POST","a"));
});
