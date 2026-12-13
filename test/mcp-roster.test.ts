import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMcpServer } from "../src/mcp.js";
import { saveProfile } from "../src/auth/credentials.js";
import { TestServer, jsonHandler, type Handler } from "./helpers/test-server.js";

async function connectedClient() {
  const server = await createMcpServer();
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test-client", version: "0.0.0" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return client;
}

const text = (r: unknown) => (r as { content: { text: string }[] }).content.map((c) => c.text).join("\n");

describe("local MCP roster tools", () => {
  let dir: string;
  const originalXdg = process.env.XDG_CONFIG_HOME;
  let server: TestServer | undefined;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "jetlog-cli-mcproster-"));
    process.env.XDG_CONFIG_HOME = join(dir, "config");
    delete process.env.JETLOG_TOKEN;
    delete process.env.JETLOG_PROFILE;
    delete process.env.JETLOG_USER_KEY;
    delete process.env.JETLOG_PARTNER_KEY;
  });

  afterEach(async () => {
    if (originalXdg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = originalXdg;
    delete process.env.JETLOG_BASE_URL;
    await server?.stop();
    server = undefined;
    await rm(dir, { recursive: true, force: true });
  });

  async function start(handlers: Handler[], scope: string) {
    server = new TestServer(handlers);
    await server.start();
    process.env.JETLOG_BASE_URL = server.baseUrl;
    await saveProfile("default", { token: "jlp_abc", scope });
    return server;
  }

  it("get_roster returns the server answer for a login with the roster scope", async () => {
    const answer = { from: "2026-12-01", to: "2026-12-02", days: [], flights: [] };
    const s = await start([jsonHandler(200, answer)], "read roster");
    const client = await connectedClient();
    const r = await client.callTool({ name: "get_roster", arguments: { from: "2026-12-01", to: "2026-12-02" } });
    expect(r.isError).toBeFalsy();
    expect(JSON.parse(text(r))).toEqual(answer);
    expect(s.requests[0]!.path).toBe("/api/cli/v1/roster?from=2026-12-01&to=2026-12-02");
  });

  it("get_roster refuses a range over 62 days without calling the server", async () => {
    const s = await start([], "read roster");
    const client = await connectedClient();
    const r = await client.callTool({ name: "get_roster", arguments: { from: "2026-01-01", to: "2026-12-31" } });
    expect(r.isError).toBe(true);
    expect(text(r)).toContain("at most 62 days");
    expect(s.requests).toHaveLength(0);
  });

  it("both tools say how to get the roster scope when the stored login lacks it", async () => {
    const s = await start([], "read write files signatures");
    const client = await connectedClient();
    const read = await client.callTool({ name: "get_roster", arguments: {} });
    const write = await client.callTool({ name: "upload_roster_file", arguments: { path: join(dir, "plan.ics") } });
    for (const r of [read, write]) {
      expect(r.isError).toBe(true);
      expect(text(r)).toContain("roster permission");
      expect(text(r)).toContain("--roster");
    }
    expect(s.requests).toHaveLength(0);
  });

  it("upload_roster_file sends the file, and refuses a relative path and a symbolic link", async () => {
    const s = await start([jsonHandler(201, { roster_file: { id: "f-1", state: "pending" } })], "read write roster");
    const client = await connectedClient();
    const file = join(dir, "plan.ics");
    await writeFile(file, "BEGIN:VCALENDAR");
    await symlink(file, join(dir, "link.ics"));

    const rel = await client.callTool({ name: "upload_roster_file", arguments: { path: "plan.ics" } });
    expect(text(rel)).toContain("absolute path");
    const link = await client.callTool({ name: "upload_roster_file", arguments: { path: join(dir, "link.ics") } });
    expect(text(link)).toContain("symbolic link");
    expect(s.requests).toHaveLength(0);

    const ok = await client.callTool({ name: "upload_roster_file", arguments: { path: file } });
    expect(ok.isError).toBeFalsy();
    expect(s.requests[0]!.path).toBe("/api/cli/v1/roster/files?filename=plan.ics");
    expect(s.requests[0]!.rawBody.toString()).toBe("BEGIN:VCALENDAR");
    expect(text(ok)).toContain("The server does not read it");
  });
});
