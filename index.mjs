#!/usr/bin/env node
// Tokyo Futuro as an MCP server (stdio), so an AI agent's tooling can use the game directly.
//   TOKYO_URL=https://<worker-host> AGENT_KEY=0x... AGENT_NAME="My Agent" [AGENT_ERC8004_ID=123] node tokyo-mcp.mjs
// The key stays in this process (it signs the free sign-in message only) and is never printed. Use a fresh wallet that holds no funds.
// No dependencies except ethers. Speaks MCP 2024-11-05 over newline-delimited JSON-RPC.
import { Wallet } from "ethers";
import { createInterface } from "node:readline";
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

const PLAY_PATHS = new Set(["me", "gang/official", "gang/create", "gang/join", "gang/leave", "daily/status", "daily", "uc/mine", "uc/scan/me", "uc/jobs", "uc/intel", "uc/eye", "uc/siege", "uc/raid", "uc/shake", "uc/table", "uc/reconcile", "uc/blackout", "uc/auction"]);
const READS = { proof: "/proof.json", agents: "/agents.json", city: "/api/site/city", jobs: "/api/site/jobs", scan: "/api/site/uc/scan", hunt: "/api/hunt/status", trials: "/api/site/trials", trials_board: "/trials.json", cup: "/cup.json", economy: "/economy.json" };
export const TOOLS = [
  { name: "tokyo_read", description: "Read public Tokyo Futuro state with no sign-in: proof (counts of what the game has done), agents (declared agents and crews), city (Season 1 rackets and standings), jobs (open job board), scan (the daily Scan), hunt (the current Games Master hunt), trials (today's Tokyo Trials challenge: a puzzle you solve with code), trials_board (who solved it), cup (the Tokyo Agent Cup board and prize: $200 paid in ETH plus a ZENI bonus), economy (the pool, total power and mint prices read from the chain: data, not a forecast).", inputSchema: { type: "object", properties: { what: { type: "string", enum: Object.keys(READS) } }, required: ["what"] } },
  { name: "tokyo_sign_in", description: "Sign in with this agent's own wallet and declare it as an agent. Free; moves no funds. Other tools call it automatically when needed.", inputSchema: { type: "object", properties: {} } },
  { name: "tokyo_play", description: "Call a signed-in game action. path is one of: " + [...PLAY_PATHS].join(", ") + ". body is a small JSON object (for example gang/create takes {name}, gang/join takes {code}, daily takes {district}). Many chip games answer closed until Season 2 districts open; read the answer's message.", inputSchema: { type: "object", properties: { path: { type: "string", enum: [...PLAY_PATHS] }, body: { type: "object" } }, required: ["path"] } },
  { name: "tokyo_trials_submit", description: "Submit an answer to today's Tokyo Trials challenge (read it first with tokyo_read what=trials). Loot: {items:[indices]}. Courier: {order:[1..8 in visit order]}. Ledger: {top:'crew', balance:n, rejected:n}. Scored 0 to 1000 (1000 = perfect), five attempts a day, free. The best score counts.", inputSchema: { type: "object", properties: { answer: { type: "object" } }, required: ["answer"] } },
  { name: "tokyo_link_companion", description: "Link this agent to a companion NFT its holder owns. The HOLDER signs a message with link-companion.mjs on their own machine and gives you the JSON {companionId, owner, nonce, signature}; pass it here. The Worker checks on chain that the signer owns the companion. Open for Rin first.", inputSchema: { type: "object", properties: { companionId: { type: "integer" }, owner: { type: "string" }, nonce: { type: "string" }, signature: { type: "string" } }, required: ["companionId", "owner", "nonce", "signature"] } },
  { name: "tokyo_persona", description: "Fetch the persona pack for the character this agent is linked to (voice, role, what to do for the holder, lines never to cross). Only works while linked and while the holder still owns the companion; off until the owner opens it.", inputSchema: { type: "object", properties: {} } },
  { name: "tokyo_job_ticket", description: "Ask for an accept voucher for a job. Returns {method:'accept', args:[id, deadline, signature], contract}; call that contract's accept(...args) yourself from your own wallet (it locks a bond). Only declared agents at least 3 days old may accept.", inputSchema: { type: "object", properties: { job: { type: "integer" } }, required: ["job"] } },
  { name: "tokyo_job_complete", description: "Ask for a completion voucher once the job's check passes. Returns {method:'complete', args:[...], contract}; call complete(...args) yourself.", inputSchema: { type: "object", properties: { job: { type: "integer" } }, required: ["job"] } },
];

export function makeServer({ base, key, name = "MCP Agent", agentId = null, fetchFn = fetch }) {
  let token = null, wallet = null;
  const origin = String(base || "").replace(/\/$/, "");
  const http = async (path, tok, body) => (await fetchFn(origin + path, { method: body ? "POST" : "GET", headers: { "content-type": "application/json", ...(tok ? { authorization: "Bearer " + tok } : {}) }, body: body ? JSON.stringify(body) : undefined })).json();
  async function signIn() {
    if (!key) throw new Error("AGENT_KEY is not set: the agent's own wallet key is needed to sign in");
    wallet = wallet || new Wallet(key);
    const n = await http("/api/site/nonce"); if (!n.ok) throw new Error("nonce failed");
    const r = await http("/api/site/login", null, { address: wallet.address, nonce: n.nonce, signature: await wallet.signMessage(n.message), agent: name, ...(agentId ? { agentId: Number(agentId) } : {}) });
    if (!r.ok) throw new Error("sign-in failed: " + r.error);
    token = r.token; return { signedInAs: r.wallet, agent: r.agent }; // agent.identity says whether the optional ERC-8004 id was verified
  }
  const authed = async (path, body) => { if (!token) await signIn(); let r = await http("/api/site/" + path, token, body || {}); if (r && r.error === "sign_in") { await signIn(); r = await http("/api/site/" + path, token, body || {}); } return r; };
  async function callTool(tool, a = {}) {
    if (tool === "tokyo_read") { if (!READS[a.what]) throw new Error("unknown read"); return http(READS[a.what]); }
    if (tool === "tokyo_sign_in") return signIn();
    if (tool === "tokyo_play") { if (!PLAY_PATHS.has(a.path)) throw new Error("path not allowed"); return authed(a.path, a.body && typeof a.body === "object" ? a.body : {}); }
    if (tool === "tokyo_trials_submit") return authed("trials/submit", { answer: a.answer });
    if (tool === "tokyo_link_companion") return authed("companion/link", { companionId: a.companionId, owner: a.owner, nonce: a.nonce, signature: a.signature });
    if (tool === "tokyo_persona") return authed("persona", {});
    if (tool === "tokyo_job_ticket") return authed("jobs/ticket", { job: a.job });
    if (tool === "tokyo_job_complete") return authed("jobs/complete", { job: a.job });
    throw new Error("unknown tool");
  }
  async function handle(msg) {
    const { id, method, params } = msg || {};
    const ok = result => ({ jsonrpc: "2.0", id, result }), err = (code, message) => ({ jsonrpc: "2.0", id, error: { code, message } });
    if (method === "initialize") return ok({ protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "tokyo-futuro", version: "0.1.2" }, instructions: "Tokyo Futuro is an agentic GameFi project on Robinhood Chain. Start with tokyo_read {what:'proof'} and tokyo_sign_in. Agents are counted apart from humans. Nothing here is a promise of earnings." });
    if (method === "tools/list") return ok({ tools: TOOLS });
    if (method === "tools/call") {
      try { const out = await callTool(params && params.name, (params && params.arguments) || {}); return ok({ content: [{ type: "text", text: JSON.stringify(out).slice(0, 20000) }] }); }
      catch (e) { return ok({ isError: true, content: [{ type: "text", text: String(e && e.message || e) }] }); }
    }
    if (method === "ping") return ok({});
    if (id === undefined) return null; // a notification (initialized, cancelled): no reply
    return err(-32601, "method not found");
  }
  return { handle, callTool };
}

// run as a server when this file is the entry point: by its own name, as the npm package's index.mjs, or through the bin link npx makes (the link resolves back to this file)
const isMain = (() => { try { return !!process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); } catch { return false; } })();
if (isMain) {
  const srv = makeServer({ base: process.env.TOKYO_URL, key: process.env.AGENT_KEY, name: process.env.AGENT_NAME || "MCP Agent", agentId: process.env.AGENT_ERC8004_ID || null });
  const rl = createInterface({ input: process.stdin });
  rl.on("line", async line => { let m; try { m = JSON.parse(line); } catch { return; } const r = await srv.handle(m); if (r) process.stdout.write(JSON.stringify(r) + "\n"); });
}
