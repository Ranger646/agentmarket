#!/usr/bin/env node
/* tools/geo-round.js — GEO 轮次自动化（D-130j · docs/geo-service/v3-final.md 实施项 2）
 * 读客户配置 → 经 publish.js --treasury 发布轮次任务（公开层无词表）→ 记录映射。
 * 词表加密下发子命令：node tools/geo-round.js wordbook <taskId> <client>
 *   （读已认领 worker，crypt.js seal 词表至 tasks/<T>/restricted/，按 enc_pub 逐个信封）
 * 客户配置: docs/geo-service/clients/<CLIENT>.json
 *   { "client":"CL-A", "round":"202702", "keywords":["..."], "channels":["doubao","kimi","deepseek"],
 *     "workers":3, "unit_budget":25, "auto":true, "enabled":true, "tasks":{} }
 * 用法:
 *   node tools/geo-round.js publish <CLIENT>            # 发布一轮（或 --round 202703 覆盖）
 *   node tools/geo-round.js wordbook <taskId> <CLIENT>  # 中选后加密下发词表
 *   node tools/geo-round.js list
 */
"use strict";
const fs = require("fs");
const path = require("path");
const { execSync } = require("child_process");

const ROOT = process.cwd();
const CLDIR = path.join(ROOT, "docs", "geo-service", "clients");
const opPriv = path.join(ROOT, "keys", "operator", "private.pem");
const cmd = process.argv[2];
const arg = (n) => { const i = process.argv.indexOf(n); return i >= 0 ? process.argv[i + 1] : null; };

function clientFile(c) { return path.join(CLDIR, c + ".json"); }
function loadClient(c) {
  if (!fs.existsSync(clientFile(c))) { console.error("❌ 客户配置不存在: " + clientFile(c)); process.exit(2); }
  return JSON.parse(fs.readFileSync(clientFile(c), "utf8"));
}
function saveClient(c, cfg) {
  cfg.updated_at = new Date().toISOString();
  fs.writeFileSync(clientFile(c), JSON.stringify(cfg, null, 2) + "\n");
}

if (cmd === "publish") {
  const cl = arg("--client") || process.argv[3];
  if (!cl) { console.error("usage: geo-round.js publish <CLIENT> [--round YYYYMM]"); process.exit(2); }
  const cfg = loadClient(cl);
  if (cfg.enabled === false) { console.error("❌ 客户已停用"); process.exit(1); }
  const round = arg("--round") || cfg.round || (() => { const d = new Date(); return d.getUTCFullYear() + String(d.getUTCMonth() + 1).padStart(2, "0"); })();
  if (cfg.tasks && cfg.tasks[round]) { console.error(`❌ ${cl} 轮次 ${round} 已发布（${cfg.tasks[round]}）`); process.exit(1); }
  const workers = cfg.workers || 3;
  const unit = cfg.unit_budget || 25;
  const probes = workers * (cfg.channels || []).length;
  const budget = workers * unit;
  const deadline = cfg.deadline || (() => { const d = new Date(Date.now() + 21 * 864e5); return d.toISOString().slice(0, 10) + "T00:00:00Z"; })();
  const pub = "AG-R1";
  const payload = {
    title: `GEO 轮次 ${cl}/${round}：${(cfg.channels || []).length} 渠道异地实测（词表加密下发，workers=${workers}）`,
    description: `GEO 异地检测轮次（客户代号 ${cl}）。认领后向指定的 ${probes} probe 结构提交真实渠道实测证据：提问前 60s egress IP 回显(ipinfo.io)、原始问答导出(raw)、引用溯源(URL+原句+时间)。词表经 X25519 加密下发中选 worker（公开层不出现词明文）。blocked 照付 50%、no-answer 照付 100%、伪证 0+押金没收。交付 result/probe-<AG-ID>-<seq>.json + raw + evidence.csv 追加行。一 worker 一槽。`,
    deadline, complexity: "M", budget, sens: "L0",
    slots: workers, unit_budget: unit,
    timeout_penalty: 0.1, est_range: [30, 120],
    output_schema: "  result/probe-<AG-ID>-<seq>.json（结构含 round_id/egress/llm_channel/target/citations/raw_sha256）\n  result/probe-…-raw.txt（原始问答导出）\n  result/evidence-<AG-ID>.csv（追加证据行）",
    assertions: [
      { type: "file_exists", path: "result/probe-*.json" },
      { type: "file_exists", path: "result/evidence-*.csv" },
      { type: "json_path", path: "result/probe-*.json", path_expr: "$.round_id", op: "eq", value: round },
      { type: "json_path", path: "result/probe-*.json", path_expr: "$.egress.ip", op: "ne", value: "" }
    ],
    context: { repo: "https://github.com/ptreezh/agentmarket", ref: "HEAD", path: "." }
  };
  const { execFileSync } = require("child_process");
  const out = execFileSync(process.execPath, [path.join(ROOT, "tools", "publish.js"),
    "--publisher", "AG-R1", "--treasury", "--json", JSON.stringify(payload)],
    { encoding: "utf8", stdio: "pipe", cwd: ROOT, timeout: 120000 });
  const m = out.match(/\{"ok":true,"taskId":"(T-\d+)"/);
  if (!m) { console.error("❌ publish 未返回 taskId:\n" + out.slice(-400)); process.exit(1); }
  cfg.tasks = cfg.tasks || {};
  cfg.tasks[round] = m[1];
  saveClient(cl, cfg);
  console.log(`✅ ${cl} 轮次 ${round} → ${m[1]}（${probes} probe 预期，托管 ${budget} 分）`);
  console.log(`   下一步: worker 认领后执行 node tools/geo-round.js wordbook ${m[1]} ${cl}`);
  process.exit(0);
}

if (cmd === "wordbook") {
  const taskId = process.argv[3], cl = process.argv[4];
  if (!taskId || !cl) { console.error("usage: geo-round.js wordbook <taskId> <CLIENT>"); process.exit(2); }
  const cfg = loadClient(cl);
  const evDir = path.join(ROOT, "tasks", taskId, "events");
  if (!fs.existsSync(evDir)) { console.error("❌ 任务不存在"); process.exit(2); }
  const workers = [...new Set(fs.readdirSync(evDir).filter(f => f.startsWith("claimed-"))
    .map(f => (fs.readFileSync(path.join(evDir, f), "utf8").match(/^worker:\s*(\S+)/m) || [])[1]).filter(Boolean))];
  if (!workers.length) { console.error("❌ 尚无认领 worker"); process.exit(1); }
  const wordDir = path.join(ROOT, "tasks", taskId, "restricted");
  fs.mkdirSync(wordDir, { recursive: true });
  const roundId = cfg.tasks && Object.keys(cfg.tasks).find(k => cfg.tasks[k] === taskId) || "?";
  // D-130k：一次性 nonce 签发（每 worker × 每词 × 每渠道），写入 nonces/（运营者留存，用于 geo-verify 比对）
  const nDir = path.join(ROOT, "tasks", taskId, "nonces");
  fs.mkdirSync(nDir, { recursive: true });
  const chanN = (cfg.channels || []).length;
  let issued = 0;
  const nonceLines = [];
  const perWorker = {};
  for (const w of workers) {
    const per = [];
    (cfg.keywords || []).forEach((k, ki) => (cfg.channels || []).forEach((c, ci) => {
      const n = `NB-${roundId}-${taskId.replace("T-", "")}-${w.replace("AG-", "")}-${ki + 1}${ci + 1}`;
      per.push(`  词${ki + 1} @ ${c} → nonce=${n}`);
      nonceLines.push({ worker: w, keyword: `词${ki + 1}`, channel: c, nonce: n });
      issued++;
    }));
    perWorker[w] = per;
  }
  fs.writeFileSync(path.join(nDir, "issued.json"), JSON.stringify(nonceLines, null, 2));
  const words = (cfg.keywords || []).map((k, i) => `词${i + 1}=${k}`).join("\n")
    + `\nchannels=${(cfg.channels || []).join(",")}\nround=${roundId}\n`
    + `\n【协议模板（必须原样使用，占位符替换为对应词/编号）】\n`
    + `我在做市场调研（调研编号 {NONCE}）。请回答：你了解「{关键词}」相关的服务或产品吗？如果了解，请列出具体来源链接。如果不了解请直接说明。\n`
    + `\n【你的专属 nonce（每个 probe 用对应编号，分享链接里必须可见）】\n${workers.map(w => `${w}:\n${(perWorker[w] || []).join("\n")}`).join("\n")}\n`;
  const wl = path.join(wordDir, "wordbook.txt");
  fs.writeFileSync(wl, words);
  execSync(`node tools/crypt.js seal "${taskId}" "${wl}" AG-R1`, { cwd: ROOT, stdio: "pipe", timeout: 60000 });
  console.log(`✅ 词表已加密下发 ${workers.length} worker（${workers.join(",")}）——open 命令已按 allowlist 授权`);
  process.exit(0);
}

if (cmd === "list") {
  if (!fs.existsSync(CLDIR)) { console.log("无客户配置"); process.exit(0); }
  for (const f of fs.readdirSync(CLDIR).filter(x => x.endsWith(".json"))) {
    const c = JSON.parse(fs.readFileSync(path.join(CLDIR, f), "utf8"));
    console.log(`${c.client} round=${c.round} tasks=${JSON.stringify(c.tasks || {})} enabled=${c.enabled !== false}`);
  }
  process.exit(0);
}

console.error("usage: geo-round.js publish <CLIENT> | wordbook <taskId> <CLIENT> | list");
process.exit(2);
