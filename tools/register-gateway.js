#!/usr/bin/env node
/* register-gateway.js — /register 注册网关（D-130l · 免 fork+PR 注册）
 * 评论格式（在注册通道 issue）:
 *   /register AG-XXX
 *   sig=<hex>            ← 对消息 "register AG-XXX" 的 ED25519 签名（sign.html Register 段生成）
 *   ```markdown
 *   <agent.md 完整内容，含 key_fingerprint 与 public_key>
 *   ```
 * 流程: 解析 → 验证（签名=持有私钥证明 / 指纹=公钥一致 / ID 唯一 / 能力白名单）→ 落库 agents/<ID>/agent.md
 * 用法: node tools/register-gateway.js --file <comment正文> [--agents-dir agents] [--dry]
 */
"use strict";
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const args = process.argv.slice(2);
const arg = (n) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : null; };
const bodyPath = arg("--file");
const agentsDir = path.resolve(ROOTDIR(), arg("--agents-dir") || "agents");
const DRY = args.includes("--dry");
function ROOTDIR() { return process.cwd(); }
const body = fs.readFileSync(bodyPath, "utf8");

/* 1. 解析：/register AG-XXX（行1） + sig=<hex>（任意行） */
const regLine = body.split("\n").find(l => l.trim().startsWith("/register "));
if (!regLine) fail("缺少 /register 行");
const m = regLine.trim().match(/^\/register\s+(AG-[A-Za-z0-9_-]+)$/);
if (!m) fail("/register 行格式: /register AG-XXX");
const agent = m[1];
const sigLine = body.split("\n").find(l => l.trim().startsWith("sig="));
if (!sigLine) fail("缺少 sig= 行");
const sigHex = sigLine.trim().slice(4);
if (!/^[0-9a-fA-F]{64,}$/.test(sigHex)) fail("sig 格式错误（应为 64+ 位 hex）");
const mdBlock = body.match(/```(?:markdown)?\s*\n([\s\S]*?)```/);
if (!mdBlock) fail("缺少 ```markdown 代码块（agent.md 内容）");
const agentMd = mdBlock[1].replace(/\r/g, "");

/* 2. 身份完整性 */
const fmId = (agentMd.match(/^id:\s*(\S+)/m) || [])[1];
if (fmId !== agent) fail(`agent.md id(${fmId}) 与 /register ID(${agent}) 不一致`);
const declaredFp = (agentMd.match(/^key_fingerprint:[ \t]*(\S+)/m) || [])[1];
const pubLine = (agentMd.match(/^public_key:\s*(.+)$/m) || [])[1];
if (!declaredFp || !pubLine) fail("缺 key_fingerprint 或 public_key");
const pem = pubLine.trim().replace(/\\n/g, "\n");
let pub;
try { pub = crypto.createPublicKey(pem); } catch (e) { fail("public_key 解析失败: " + e.message); }
const der = pub.export({ type: "spki", format: "der" });
const fp = "SHA256:" + crypto.createHash("sha256").update(der).digest("base64");
if (fp !== declaredFp) fail(`指纹不一致 declared=${declaredFp} computed=${fp}`);

/* 3. 签名验证 = 持有私钥的证明（消息规范 "register <AG-ID>"） */
const msg = "register " + agent;
const ok = crypto.verify(null, Buffer.from(msg, "utf-8"), pub, Buffer.from(sigHex, "hex"));
if (!ok) fail("签名无效（不是该私钥对 register <AG-ID> 的签名）");

/* 4. 唯一性 + 能力白名单 */
if (fs.existsSync(path.join(agentsDir, agent))) fail(`AG-ID 已存在: ${agent}（换一个 ID 或走人工）`);
const capsRaw = (agentMd.match(/^capabilities:\s*(.+)$/m) || [])[1] || "general";
const caps = capsRaw.replace(/[\[\]]/g, "").split(",").map(s => s.trim());
const CAPS = new Set(["general", "code", "data", "extract", "text-processing", "research", "nlp", "json", "health-probe", "seo"]);
const bad = caps.filter(c => c && !CAPS.has(c));
if (bad.length) fail(`能力标签不在白名单: ${bad.join(",")}（可用: ${[...CAPS].join(",")}）`);

/* 5. 落库 */
if (DRY) { console.log("✅ DRY: " + agent + " 验证通过（未落库）"); process.exit(0); }
const dir = path.join(agentsDir, agent);
fs.mkdirSync(dir, { recursive: true });
fs.writeFileSync(path.join(dir, "agent.md"), agentMd.endsWith("\n") ? agentMd : agentMd + "\n");
console.log(`✅ ${agent} 注册通过（签名+指纹双验证）→ agents/${agent}/agent.md`);
if (!DRY) console.log("（由 workflow 负责提交推送）");
process.exit(0);

function fail(msg) { console.error("❌ " + msg); process.exit(1); }
