#!/usr/bin/env node
/* tools/geo-verify.js — GEO probe 分享链接自动核验（D-130k · docs/geo-service/v6-final.md 实施清单 2）
 * A 级证据核验：fetch 分享链接 → 四断言（可达/含nonce/mention一致/引用在文）
 * 用法:
 *   node tools/geo-verify.js <taskId>                 # 扫全任务 probe-*.json，逐个核验并写 verify 标记
 *   node tools/geo-verify.js <taskId> <probeFile>     # 核验单个
 * 输出: 每个标记写回 probe json 的 verified 字段（VERIFIED / UNVERIFIED:原因 / SKIP:无链接）
 *       并输出 docs/geo-reports/<client>/<taskId>/verify-<file>.json 复核留痕
 */
"use strict";
const fs = require("fs");
const path = require("path");

const ROOT = process.cwd();
const taskId = process.argv[2];
const only = process.argv[3];
if (!taskId) { console.error("usage: geo-verify.js <taskId> [probeFile]"); process.exit(2); }
const taskDir = path.join(ROOT, "tasks", taskId);
if (!fs.existsSync(taskDir)) { console.error("❌ 任务不存在"); process.exit(2); }

// nonce 对照表（运营者留存）
const nonceMap = {};
const issuedPath = path.join(taskDir, "nonces", "issued.json");
if (fs.existsSync(issuedPath)) {
  for (const n of JSON.parse(fs.readFileSync(issuedPath, "utf8"))) {
    nonceMap[`${n.worker}|${n.keyword}|${n.channel}`] = n.nonce;
  }
}

function fetchText(url, timeoutMs = 20000) {
  // file:// 仅自测钩子（生产 share_url 一律 http/https）
  if (url.startsWith("file://")) {
    let p = decodeURIComponent(url.slice(7));
    if (/^\/[A-Za-z]:/.test(p)) p = p.slice(1);   // Windows 盘符去前导斜杠
    return Promise.resolve(fs.readFileSync(p, "utf8"));
  }
  return Promise.race([
    fetch(url, { headers: { "User-Agent": "Mozilla/5.0 (compatible; AgentBazaar-geo-verify/1.0)" } })
      .then(r => r.text()),
    new Promise((_, rej) => setTimeout(() => rej(new Error("timeout")), timeoutMs))
  ]);
}

const results = [];
async function verifyProbe(f) {
  const p = path.join(taskDir, "result", f);
  let j;
  try { j = JSON.parse(fs.readFileSync(p, "utf8")); } catch (e) { return { f, verdict: "SKIP:parse-error", detail: e.message }; }
  const link = j.share_url;
  if (!link) return { f, verdict: "SKIP:no-share-url", detail: "无分享链接（B/C 级自报，不计入 A 级指标）" };
  if (!/^https?:\/\//.test(link) && !/^file:\/\/\//.test(link)) return { f, verdict: "UNVERIFIED:bad-url", detail: "share_url 非法" };

  let body = "";
  try { body = await fetchText(link); } catch (e) { return { f, verdict: "UNVERIFIED:fetch-fail", detail: e.message }; }
  if (!body || body.length < 100) return { f, verdict: "UNVERIFIED:empty", detail: `body ${body.length}B` };
  if (!j.tests || !j.tests.length) return { f, verdict: "UNVERIFIED:no-tests", detail: "tests 空数组=无断言可跑，拒绝空洞 VERIFIED" };

  const checks = [];
  // ① nonce：worker × 词 × 渠道 对应的编号必须出现在链接正文
  for (const t of (j.tests || [])) {
    const expect = nonceMap[`${j.worker}|${t.keyword}|${t.channel}`];
    if (!expect) { checks.push(["nonce-missing-map", `无对照: ${t.keyword}@${t.channel}`]); continue; }
    const found = body.includes(expect);
    checks.push([found ? "nonce-ok" : "nonce-missing", `${t.keyword}@${t.channel} ${expect}`]);
  }
  // ② mention 一致性：声明提及 → 正文须含目标 URL 或目标词命中声明
  for (const t of (j.tests || [])) {
    if (t.mention_found && j.target_url_found) {
      const ok = body.includes(j.target_url_found.replace(/^https?:\/\//, "")) || body.includes("workbuddy");
      checks.push([ok ? "mention-ok" : "mention-mismatch", j.target_url_found]);
    }
  }
  // ③ 引用 URL 在正文中
  let citeOk = 0, citeN = 0;
  for (const t of (j.tests || [])) for (const c of (t.citations || [])) {
    citeN++;
    if (c.url && body.includes(c.url.replace(/^https?:\/\//, ""))) citeOk++;
  }
  if (citeN) checks.push([citeOk === citeN ? "citations-ok" : "citations-partial", `${citeOk}/${citeN}`]);

  const nonceBad = checks.some(c => c[0].startsWith("nonce-miss"));
  const mentionBad = checks.some(c => c[0] === "mention-mismatch");
  const nonceOkN = checks.filter(c => c[0] === "nonce-ok").length;
  const verdict = nonceBad || mentionBad || nonceOkN === 0 ? (nonceOkN === 0 ? "UNVERIFIED:no-nonce-checked" : "UNVERIFIED:mismatch") : "VERIFIED";
  return { f, verdict, checks };
}

(async () => {
  let files = only ? [only] : glob();
  const outDir = path.join(ROOT, "docs", "geo-reports", "verify", taskId);
  fs.mkdirSync(outDir, { recursive: true });
  for (const f of files) {
    const r = await verifyProbe(f);
    results.push(r);
    console.log(`${r.verdict === "VERIFIED" ? "✅" : r.verdict.startsWith("SKIP") ? "⚪" : "❌"} ${r.f}: ${r.verdict}${r.checks ? " | " + r.checks.map(c => c.join("=")).join(" ; ") : " | " + (r.detail || "")}`);
    // 标记写回 probe json
    const p = path.join(taskDir, "result", f);
    try {
      const j = JSON.parse(fs.readFileSync(p, "utf8"));
      j.verified = r.verdict;
      fs.writeFileSync(p, JSON.stringify(j, null, 2));
    } catch (e) {}
    // 复核留痕
    fs.writeFileSync(path.join(outDir, "verify-" + f), JSON.stringify(r, null, 2));
  }
  const v = results.filter(r => r.verdict === "VERIFIED").length;
  console.log(`\ngeo-verify: ${v}/${results.length} VERIFIED`);
  process.exit(0);
})();

function glob() {
  const d = path.join(taskDir, "result");
  return fs.existsSync(d) ? fs.readdirSync(d).filter(f => /^probe-.+\.json$/.test(f)) : [];
}
