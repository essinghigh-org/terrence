import { expect, test } from "bun:test";
import { isolatedProcess } from "../isolated-process";

// Each process owns a separate release index. No system engines are on PATH.
const runIsolated = isolatedProcess();

test("run creation checks the effective engine pin against the local catalog without fetching releases (#602)", async () => {
  const result = await runIsolated(`
    const root = process.env.TEST_DIR;
    process.env.PATH = root;
    process.env.TERRENCE_BINARY_CACHE_DIR = root + "/binaries";
    await Bun.write(process.env.STORAGE_DIR + "/version-cache.json",
      JSON.stringify({terraform:{versions:["1.10.0","1.8.5"],fetchedAt:Date.now()}}));
    const calls = [];
    globalThis.fetch = async url => { calls.push(String(url)); throw new Error("offline"); };
    const {app} = await import("./src/app");
    const {db} = await import("./src/db");
    const s = await import("./src/db/schema");
    const {hashAuthenticationToken} = await import("./src/lib/token-service");
    await db.insert(s.users).values({id:"user",username:"owner",passwordHash:"unused"});
    await db.insert(s.organizations).values({id:"org",name:"test"});
    await db.insert(s.organizationMemberships).values({id:"member",orgId:"org",userId:"user",role:"owner"});
    await db.insert(s.apiTokens).values({id:"token",token:hashAuthenticationToken("offline-key"),userId:"user"});
    const rows = [];
    for (const [pin, override] of [
      ["1.8.5"], ["1.9.0"], ["1.8.5","1.9.0"], ["1.9.0","1.10.0"],
      ["1.8.5","0.9.1"], ["1.8.5","2.0.1"], ["1.8.5","1.9.0-rc.1"],
      ["1.9.0","latest"], ["1.9.0","~> 1.8"], ["1.9.0",">= 1.8, < 2.0"], ["1.9.0",">= ..."],
    ]) {
      const id = "ws-" + rows.length;
      const cv = "cv-" + rows.length;
      await db.insert(s.workspaces).values({id,orgId:"org",name:id,iacBinary:"terraform",terraformVersion:pin});
      await db.insert(s.configurationVersions).values({id:cv,workspaceId:id,status:"uploaded"});
      const response = await app.handle(new Request("http://localhost/api/v2/runs",{
        method:"POST",headers:{Authorization:"Bearer offline-key","Content-Type":"application/vnd.api+json"},
        body:JSON.stringify({data:{type:"runs",attributes:{"terraform-version":override},relationships:{
          workspace:{data:{type:"workspaces",id}},
          "configuration-version":{data:{type:"configuration-versions",id:cv}},
        }}}),
      }));
      const body = await response.json();
      rows.push([response.status,body.errors?.[0]?.detail ?? null]);
    }
    console.log(JSON.stringify({rows,calls,queued:(await db.select({id:s.runs.id}).from(s.runs)).length}));
  `);
  const accepted = [201, null];
  const unavailable = (pin: string, closest: string) => [
    422,
    expect.stringContaining(`terraform version ${pin} is not available (closest known version: ${closest})`),
  ];
  expect(result).toEqual({
    rows: [
      accepted,
      unavailable("1.9.0", "1.8.5"),
      unavailable("1.9.0", "1.8.5"),
      accepted,
      unavailable("0.9.1", "1.10.0"),
      unavailable("2.0.1", "1.10.0"),
      accepted,
      accepted,
      accepted,
      accepted,
      [422, expect.any(String)],
    ],
    calls: [],
    queued: 6,
  });
}, 15000);
