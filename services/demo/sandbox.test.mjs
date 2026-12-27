import { test } from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import os from "node:os";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { findVerifiedReset } from "./evidence.mjs";

const script = fileURLToPath(new URL("./supervisor.mjs", import.meta.url));
const root = path.resolve(path.dirname(script), "../..");
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
async function freePort() {
  const s=net.createServer(); s.listen(0,"127.0.0.1"); await once(s,"listening");
  const p=s.address().port; await new Promise(r=>s.close(r)); return p;
}
async function waitFor(label, timeout, fn) {
  const deadline=Date.now()+timeout;
  while(Date.now()<deadline) { try { const x=await fn(); if(x)return x; } catch {} await sleep(400); }
  throw new Error("timeout: "+label);
}
async function reachable(host, port) {
  return new Promise(resolve => {
    const socket=net.createConnection({host,port});
    const done=(ok)=>{socket.destroy(); resolve(ok);};
    socket.setTimeout(1000,()=>done(false)); socket.on("connect",()=>done(true));
    socket.on("error",()=>done(false));
  });
}
test("missing demo secret fails before starting child services", () => {
  const r=spawnSync(process.execPath,[script],{cwd:root,env:{PATH:process.env.PATH,PORT:"19000"},encoding:"utf8",timeout:5000});
  assert.notEqual(r.status,0); assert.match(r.stderr,/DEMO_ACCESS_TOKEN/);
});

test("actual sandbox: authenticated fixed drill, public route isolation, alert and recovery", {timeout:150000}, async () => {
  const token=randomBytes(32).toString("base64url"), port=await freePort();
  const p=spawn(process.execPath,[script],{
    cwd:root,env:{PATH:process.env.PATH, PORT:String(port),DEMO_BIND_HOST:"127.0.0.1",DEMO_ACCESS_TOKEN:token},
    stdio:["ignore","pipe","pipe"],
  });
  let log="";p.stdout.on("data",x=>log+=x);p.stderr.on("data",x=>log+=x);
  const url=`http://127.0.0.1:${port}`, auth={authorization:"Bearer "+token};
  async function get(route,opts) {
    const r=await fetch(url+route,{...opts,signal:AbortSignal.timeout(5000)});
    const raw=await r.text(); let body; try{body=JSON.parse(raw);}catch{}
    return {status:r.status,body,raw,headers:r.headers};
  }
  try {
    await waitFor("five-service boot",30000,async()=> (await get("/healthz")).status===200);
    const page=await get("/");
    assert.equal(page.status,200);
    assert.match(page.raw,/Will the platform recover/);
    assert.match(page.headers.get("content-security-policy"),/frame-ancestors 'none'/);
    const status=await get("/api/status");
    assert.equal(status.body.ready,true);
    assert.equal(status.body.services.length,3);
    assert(!status.raw.includes(token));
    assert(!status.raw.includes("127.0.0.1:1808"));
    for(const route of ["/chaos/payments/kill","/api/payments","/chaos/payments","/audit","/metrics","/incidents","/dashboard"]) {
      assert.equal((await get(route,{method:route.startsWith("/chaos")?"POST":"GET",headers:auth})).status,404,route);
    }
    let lan;
    try { lan=Object.values(os.networkInterfaces()).flat().find(i=>i?.family==="IPv4"&&!i.internal)?.address; }
    catch { console.log("Network interface enumeration unavailable in this restricted runner; socket isolation check deferred to CI"); }
    if(lan) {
      for(const internalPort of [18080,18081,18082,18083,18084]) {
        assert.equal(await reachable(lan,internalPort),false,`internal service ${internalPort} bound beyond loopback`);
      }
    }
    assert.equal((await get("/api/scenario",{method:"POST"})).status,401);
    assert.equal((await get("/api/scenario",{method:"POST",headers:{authorization:"Bearer wrong"}})).status,401);
    assert.equal((await get("/api/scenario",{method:"POST",headers:auth,body:'{"service":"inventory"}'})).status,400);
    assert.equal((await get("/api/status")).body.scenario.state,"idle");

    assert.equal((await get("/api/scenario",{method:"POST",headers:auth})).status,202);
    assert.equal((await get("/api/scenario",{method:"POST",headers:auth})).status,409);
    const final=await waitFor("actual scenario evidence",100000,async()=>{
      const s=(await get("/api/status")).body.scenario;
      return ["passed","failed"].includes(s.state)&&s;
    });
    assert.equal(final.state,"passed",JSON.stringify(final.events));
    assert(final.evidence.failedRequests>=5);
    assert.equal(final.evidence.successfulBaseline,16);
    assert(final.evidence.incidentId);
    assert.equal(final.evidence.controllerResetBeforeExpiry,true);
    assert(final.events.some(e=>e.stage==="real_slo_alert_observed"));
    assert(final.events.some(e=>e.stage==="controller_incident_resolved"));
    assert(final.events.some(e=>e.stage==="real_business_recovery_verified"));
    assert.equal((await get("/api/scenario",{method:"POST",headers:auth})).status,429);
    console.log("Verified evidence:",JSON.stringify(final.evidence));
  } catch(e) {
    console.error(log.slice(-4000));throw e;
  } finally {
    if(p.exitCode===null){const exited=once(p,"exit"); p.kill("SIGTERM");await Promise.race([exited,sleep(4000)]);if(p.exitCode===null&&p.signalCode===null)p.kill("SIGKILL");}
  }
});

test("controller recovery proof rejects stale, rejected and naturally expired incidents", () => {
  const start=Date.parse("2026-01-01T00:00:00.000Z");
  const at=ms=>new Date(start+ms).toISOString();
  const verified={id:"inc-new", service:"payments", reason:"harmful_fault", state:"resolved",
    openedTs:at(1000), resolvedTs:at(9000), timeline:[
      {ts:at(1000),msg:"policy decision: rollback — budget burn"},
      {ts:at(5000),msg:"fault reset sent (config rollback)"},
      {ts:at(9000),msg:"verification passed (two consecutive healthy probes, chaos cleared) — incident resolved"},
    ]};
  const find=i=>findVerifiedReset([i],new Set(["inc-old"]),start,20000);
  assert.equal(find(verified),verified);
  for (const incorrect of [
    {...verified,id:"inc-old"},
    {...verified,openedTs:at(-1000)},
    {...verified,reason:"service_down"},
    {...verified,state:"verification_failed"},
    {...verified,timeline:verified.timeline.filter(t=>!t.msg.startsWith("fault reset"))},
    {...verified,timeline:verified.timeline.map(t=>t.msg.startsWith("fault reset")?{...t,msg:"fault reset rejected (HTTP 500)"}:t)},
    {...verified,timeline:verified.timeline.map(t=>t.msg.startsWith("fault reset")?{...t,ts:at(20000)}:t)},
    {...verified,timeline:verified.timeline.map(t=>t.msg.startsWith("verification passed")?{...t,msg:"recovered without another automated action (two healthy probes)"}:t)},
  ]) assert.equal(find(incorrect),undefined);
});
