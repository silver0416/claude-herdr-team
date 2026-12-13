#!/usr/bin/env node
// herdr 內的分工小工具：找同一個工作區的 agent、沒有就開三個、把工作送過去並等它做完。
//
//   node team.mjs roster                     列出同一個 herdr 工作區裡的其他 agent
//   node team.mjs spawn [claude codex agy]   開新視窗排成 2×2（主控左上、codex 右上、claude 左下、agy 右下），用各自的預設模型與設定
//   node team.mjs assign <t> <工作內容>      把工作送給 <t>，等它這一輪做完，印出狀態和它畫面的最後幾十行
//   node team.mjs assign <t> --brief <檔案>  工作內容很長時：先寫成檔案，叫它讀檔照做
//   node team.mjs hook                       給 SessionStart hook 用：在 herdr 內才印提示
//
// 結束碼：0 正常；2 不在 herdr 內；3 對方正在忙；4 對方卡在對話框等人；1 其他錯誤。
// 環境變數：TEAM_TIMEOUT 等對方做完的秒數上限（預設 3600，到了只是先回來，對方繼續做）。

import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const me = process.env.HC_TERMINAL_ID || "";
const [command, ...rest] = process.argv.slice(2);

// 各種 agent 的啟動指令。不加模型參數：用它自己設定檔裡的預設。
// codex 一定要 --no-daemon，不然它的指令會跑到 herdr 外面、身分也會跟第一個 codex 視窗混在一起。
const LAUNCH = {
  claude: ["claude"],
  codex: ["codex", "--no-daemon"],
  agy: ["agy"],
};
// herdr 回報的程式名稱 → 這裡用的簡稱。
const KIND = { "claude-code": "claude", claude: "claude", codex: "codex", antigravity: "agy", agy: "agy" };
const STATUS_TEXT = {
  idle: "閒置",
  done: "閒置（上一件已做完）",
  working: "正在忙",
  blocked: "卡在對話框，等使用者處理",
  error: "出錯了",
};

function hcPath() {
  const probe = spawnSync("hc", ["--version"], { encoding: "utf8" });
  if (!probe.error && probe.status === 0) return "hc";
  // 不在 PATH 時的預設安裝位置：Windows 在 %LOCALAPPDATA%，macOS／Linux 在 ~/.local/bin。
  const fallbacks = [
    path.join(process.env.LOCALAPPDATA || "", "Programs", "herdr-core", "hc.exe"),
    path.join(os.homedir(), ".local", "bin", "hc"),
  ];
  for (const fallback of fallbacks) if (existsSync(fallback)) return fallback;
  fail("找不到 hc 指令（herdr-core）。");
}
let hcBin;
function hc(args, { timeoutMs } = {}) {
  hcBin ??= hcPath();
  const r = spawnSync(hcBin, args, { encoding: "utf8", timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 });
  return { code: r.status ?? 1, out: (r.stdout || "").trim(), err: (r.stderr || "").trim() };
}
function hcJson(args, options) {
  // --json 放在子指令後面：放最後面會落在 `--` 之後，被當成要啟動的程式的參數。
  const r = hc([args[0], "--json", ...args.slice(1)], options);
  try {
    return { ...r, json: JSON.parse(r.out) };
  } catch {
    return { ...r, json: null };
  }
}
function fail(message, code = 1) {
  console.error(message);
  process.exit(code);
}
function requireHerdr() {
  if (!me) fail("不在 herdr 內（沒有 HC_TERMINAL_ID）。這個 skill 不適用，照平常的方式工作。", 2);
}
const samePath = (a, b) =>
  !!a && !!b && path.resolve(a).replace(/\\/g, "/").toLowerCase() === path.resolve(b).replace(/\\/g, "/").toLowerCase();

function self() {
  const r = hcJson(["get", me]);
  if (!r.json) fail(`讀不到自己的終端機 ${me}：${r.err || r.out}`);
  return r.json;
}

// 同一個工作區（space）裡、這台電腦上、還活著、會回報狀態的其他終端機。
// 自己沒有工作區標籤時（例如被別人用 hc run 開起來的隱藏終端機），改用同一個資料夾來認。
function teammates(mine) {
  const space = mine.labels?.["herdr.space"];
  const args = space ? ["ls", "--label", `herdr.space=${space}`] : ["ls"];
  const listed = hcJson(args).json?.terminals || [];
  const result = [];
  for (const t of listed) {
    if (t.address === me || t.address.includes("/") || t.state !== "live") continue;
    if (!t.status && !KIND[t.agent]) continue; // 一般的 shell、伺服器
    if (!space && !samePath(t.cwd, mine.foreground?.cwd || mine.cwd)) continue;
    const detail = hcJson(["get", t.address]).json || {};
    const app = detail.status?.app || t.agent;
    const kind = KIND[app] || app;
    // 標題是它目前對話的主題；剛開好的只會是程式名或資料夾名（前面可能帶轉圈符號），那種不顯示。
    const title = (detail.title || "").replace(/^[^\p{L}\p{N}]+/u, "").trim();
    const boring = !title || /\\|\.exe$/i.test(title) || [kind, app, path.basename(t.cwd || "")].includes(title);
    result.push({
      address: t.address,
      name: detail.name || null,
      kind,
      status: detail.status?.state || t.status || "unknown",
      title: boring ? null : title,
      note: detail.status?.msg || null,
    });
  }
  return result;
}

function describe(t) {
  const parts = [`- ${t.address}${t.name ? `（${t.name}）` : ""} ${t.kind}：${STATUS_TEXT[t.status] || t.status}`];
  if (t.title) parts.push(`　之前在做「${t.title}」`);
  if (t.status === "blocked" && t.note) parts.push(`　（${t.note}）`);
  return parts.join("");
}

// Codex 和 agy 回報 blocked 後，才檢查啟動時的資料夾信任選單。
function answerTrust(address) {
  const lines = hc(["read", address]).out.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (!lines.some((l) => /trust/i.test(l))) return false;
  const isOption = (l) => /^(?:[>›❯▶]\s*)?(?:\d+[.)]\s*)?(yes|no)\b/i.test(l);
  const options = lines.filter(isOption);
  const selected = options.findIndex((l) => /^[>›❯▶]/.test(l));
  const yes = options.findIndex((l) => /^(?:[>›❯▶]\s*)?(?:\d+[.)]\s*)?yes\b/i.test(l));
  if (selected < 0 || yes < 0) return false;
  const moves = Array(Math.abs(yes - selected)).fill(yes > selected ? "down" : "up");
  hc(["keys", address, ...moves, "enter"]);
  hc(["wait", address, "--timeout", "30"], { timeoutMs: 45_000 });
  return true;
}

function claudeTrustKey(address) {
  const screen = hc(["read", address], { timeoutMs: 3_000 });
  if (screen.code !== 0) return undefined;
  const lines = screen.out.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (!lines.some((line) => /^Quick safety check:/i.test(line))) return null;

  const [first, second, footer] = lines.slice(-3);
  if (!/^enter to confirm\s*[·•]\s*esc to cancel$/i.test(footer || "")) return null;
  const choices = [first, second].map((line) =>
    line?.match(/^([>›❯▶])?\s*(?:\d+[.)]\s*)?(Yes, I trust this folder(?: and its repository)?|No, exit(?: Claude Code)?)$/i),
  );
  if (choices.some((choice) => !choice)) return null;
  const yes = choices.findIndex((choice) => /^yes,/i.test(choice[2]));
  const no = choices.findIndex((choice) => /^no,/i.test(choice[2]));
  if (yes < 0 || no < 0 || Boolean(choices[yes][1]) === Boolean(choices[no][1])) return null;
  return choices[yes][1] ? "enter" : yes < no ? "up" : "down";
}

async function confirmClaudeTrust(address, key) {
  if (key !== "enter") {
    if (hc(["keys", address, key], { timeoutMs: 3_000 }).code !== 0) return false;
    // 方向鍵送出後等選單重畫，確認真的選中 Yes 才送 Enter。
    let selected = key;
    for (let attempt = 0; attempt < 10 && selected === key; attempt++) {
      await delay(100);
      selected = claudeTrustKey(address);
    }
    if (selected !== "enter") return false;
  }
  return hc(["keys", address, "enter"], { timeoutMs: 3_000 }).code === 0;
}

async function waitForClaudeStartup(address) {
  // Claude Code 可能在回報 agent 狀態之前就顯示信任選單。
  const deadline = Date.now() + 45_000;
  let detail = {};
  do {
    detail = hcJson(["get", address], { timeoutMs: 3_000 }).json || {};
    const state = detail.status?.state;
    if (detail.state !== "live" || (state && state !== "blocked")) break;

    const key = claudeTrustKey(address);
    if (key) {
      if (await confirmClaudeTrust(address, key)) {
        const wait = hcJson(["wait", address, "--timeout", "30"], { timeoutMs: 45_000 }).json || {};
        detail = hcJson(["get", address], { timeoutMs: 3_000 }).json || {};
        const remaining = detail.state === "live" ? claudeTrustKey(address) : undefined;
        return { detail, waitedState: remaining ? "blocked" : wait.status, trusted: remaining === null };
      }
      return { detail, waitedState: "blocked", trusted: false };
    }
    if (state === "blocked") break;
    await delay(500);
  } while (Date.now() < deadline);
  return { detail, trusted: false };
}

async function waitForStartup({ address, kind }) {
  if (kind === "claude") return waitForClaudeStartup(address);
  const wait = hcJson(["wait", address, "--timeout", "45"], { timeoutMs: 60_000 }).json || {};
  let detail = hcJson(["get", address]).json || {};
  const trusted = detail.status?.state === "blocked" && answerTrust(address);
  if (trusted) detail = hcJson(["get", address]).json || {};
  return { detail, waitedState: wait.status, trusted };
}

function roster() {
  requireHerdr();
  const mine = self();
  const where = mine.labels?.where || "（沒有工作區標籤）";
  const team = teammates(mine);
  console.log(`我：${me}，工作區「${where}」，資料夾 ${mine.foreground?.cwd || mine.cwd}`);
  if (team.length === 0) {
    console.log("隊友：沒有。下一步：node team.mjs spawn 開 claude、codex、agy 三個視窗。");
    return;
  }
  console.log(`隊友 ${team.length} 個：`);
  for (const t of team) console.log(describe(t));
  const free = team.filter((t) => t.status === "idle" || t.status === "done").length;
  console.log(
    free > 0
      ? `下一步：把工作拆給 ${free} 個閒置的隊友（assign）。已經有隊友，不用再開新視窗。`
      : "現在沒有閒置的隊友：等它們，或這次自己做，並告訴使用者。",
  );
}

// herdr-app 管視窗的排版（hc 只管終端機本身）。
function app(args) {
  const fallback = path.join(process.env.LOCALAPPDATA || "", "Programs", "herdr-app", "herdr-app.exe");
  for (const bin of ["herdr-app", fallback]) {
    const r = spawnSync(bin, args, { encoding: "utf8", timeout: 20_000 });
    if (r.error) continue;
    try {
      return JSON.parse(r.stdout);
    } catch {
      return { error: (r.stderr || r.stdout || "").trim() };
    }
  }
  return { error: "找不到 herdr-app" };
}
function myPane() {
  for (const space of app(["ls"]).spaces || []) {
    for (const tab of space.tabs || []) {
      for (const t of tab.terminals || []) if (t.terminal === me && t.pane) return t.pane;
    }
  }
  return null;
}

async function spawn(kinds) {
  requireHerdr();
  const wanted = kinds.length ? kinds : ["claude", "codex", "agy"];
  for (const k of wanted) if (!LAUNCH[k]) fail(`不認得的 agent：${k}（可用：${Object.keys(LAUNCH).join("、")}）`);
  const started = [];
  const pane = myPane();
  if (pane) {
    // 使用者指定的排法，2×2：主控左上、codex 右上、claude 左下、agy 右下。
    // 先把自己往右切出 codex，再把自己往下切出 claude，最後把 codex 往下切出 agy。
    // 新視窗開在被切的那一格的資料夾，也就是主控所在的專案。
    let codexPane = null;
    for (const k of ["codex", "claude", "agy"].filter((x) => wanted.includes(x))) {
      const [direction, from] =
        k === "codex" ? ["right", pane] : k === "claude" ? ["down", pane] : codexPane ? ["down", codexPane] : ["right", pane];
      const r = app(["do", "pane.split", "--direction", direction, "--pane", from, "--argv", JSON.stringify(LAUNCH[k])]);
      if (!r.terminal) {
        console.log(`- ${k}：開不起來：${r.error || JSON.stringify(r)}`);
        continue;
      }
      if (k === "codex") codexPane = r.pane;
      started.push({ kind: k, address: r.terminal });
    }
  } else {
    // 這台機器上問不到 herdr-app（例如主控跑在遠端機器，視窗在使用者的電腦上），沒辦法指定怎麼切。
    // 帶上自己的工作區和分頁標籤，herdr 會把新終端機收進同一個分頁，位置由它自己排。
    // 連標籤都沒有（被別人用 hc run 開起來的）就開成不佔畫面的子 agent，列在側欄。
    const mine = self();
    const labels = [];
    for (const key of ["herdr.space", "herdr.tab"]) {
      if (mine.labels?.[key]) labels.push("--label", `${key}=${mine.labels[key]}`);
    }
    for (const k of wanted) {
      const name = `${k}-${me}`.toLowerCase().replace(/[^a-z0-9_-]/g, "-");
      const r = hcJson(["run", "--bg", "--keep", "--outlive-parent", "--name", name, "--cwd", process.cwd(), ...labels, "--", ...LAUNCH[k]]);
      if (!r.json?.address) {
        console.log(`- ${k}：開不起來：${r.err || r.out}`);
        continue;
      }
      started.push({ kind: k, address: r.json.address });
    }
    console.log(
      labels.length
        ? "（這台機器上沒有 herdr-app，排不成 2×2：新視窗會出現在同一個分頁，位置由 herdr 決定。）"
        : "（自己不在 herdr 的窗格裡，新的 agent 不會排成視窗，只列在側欄的子 agent。）",
    );
  }
  // 等它們開好再回報（開機中送出的訊息可能被吃掉）。
  for (const s of started) {
    const { detail, waitedState, trusted } = await waitForStartup(s);
    const state = detail.state === "finished" ? "finished" : detail.status?.state || waitedState || "unknown";
    let line = `- ${s.address} ${s.kind}：${trusted ? "已替它選信任這個資料夾，" : ""}`;
    if (state === "finished") line += `一開就結束了（exit ${detail.exit_code}），用 hc read ${s.address} 看原因`;
    else if (state === "blocked") line += `開好了，但卡在對話框（${detail.status?.msg || "要人確認"}），請使用者到那個視窗按`;
    else if (state === "idle" || state === "done") line += "開好了，可以派工作";
    else line += `狀態 ${state}，派工作前先 hc read ${s.address} 看一下畫面`;
    console.log(line);
  }
}

function assign(args) {
  requireHerdr();
  const target = args[0];
  let body;
  if (args[1] === "--brief") {
    if (!args[2] || !existsSync(args[2])) fail(`找不到交辦檔：${args[2] || "（沒給）"}`);
    body = `讀 ${path.resolve(args[2])}，完全照它做。`;
  } else {
    body = args.slice(1).join(" ").trim();
  }
  if (!target || !body) fail("用法：team.mjs assign <t> <工作內容>　或　team.mjs assign <t> --brief <檔案>");

  const before = hcJson(["get", target]).json;
  if (!before) fail(`找不到終端機 ${target}。`);
  if (before.state !== "live") fail(`${target} 已經結束了，換一個或重新 spawn。`);
  const state = before.status?.state;
  if (state === "working") fail(`${target} 正在忙別的事。換一個隊友，或等它（hc wait ${target}）再派。`, 3);
  if (state === "blocked") {
    fail(`${target} 卡在對話框（${before.status?.msg || "要人確認"}）。請使用者到那個視窗處理，不要代按。`, 4);
  }

  const message = [
    body,
    "",
    `——以上是主控 agent（${me}）分派的工作。只做這件事，自己做完，不要再開其他 agent 或把它轉派出去。` +
      "沒有寫要提交就不要 git commit、push、切換分支。全程做完再停，中途不要停下來問；真的卡住就直接說卡在哪。" +
      "最後的回答用繁體中文簡短列出：改了哪些檔案、怎麼驗證的和結果、沒做完或要注意的地方。" +
      // 使用者的規定：介面設計不讓 codex 自由發揮，只能照 Claude 給的設計做。
      (KIND[before.status?.app] === "codex"
        ? "碰到使用者介面時只照上面給的設計和做法實作；上面沒寫到的版面、樣式、互動、文案不要自己設計，列出來回報。"
        : ""),
  ].join("\n");

  const timeout = String(Number(process.env.TEAM_TIMEOUT) || 3600);
  let sent = hcJson(["send", "--wait", "--timeout", timeout, "--", target, message]);
  let after = hcJson(["get", target]).json || {};
  // 剛開好的 agent 有時只把字貼進輸入框、Enter 被吃掉：回合數沒前進就是沒開始。
  // 字還留在輸入框時補按一次 Enter 再等；不重貼，免得同一件事送兩次。
  const notStarted = () =>
    after.state === "live" && after.status?.state !== "working" && after.status?.state !== "blocked" &&
    (after.turn ?? 0) <= (before.turn ?? 0);
  let nudged = false;
  if (notStarted()) {
    const box = hc(["read", target]).out.replace(/\s+/g, "");
    if (box.includes(body.replace(/\s+/g, "").slice(0, 12))) {
      nudged = true;
      hc(["keys", target, "enter"]);
      const waited = hcJson(["wait", target, "--timeout", timeout]);
      sent = { ...sent, json: { ...(sent.json || {}), wait: waited.json } };
      after = hcJson(["get", target]).json || {};
    }
  }
  const final = after.state === "finished" ? "finished" : after.status?.state || sent.json?.status || "unknown";
  const reason = notStarted() ? "not_started" : sent.code === 0 ? "" : sent.err || sent.out;

  let verdict;
  if (final === "finished") verdict = `程式結束了（exit ${after.exit_code}）`;
  else if (final === "blocked") verdict = `卡在對話框（${after.status?.msg || "要人確認"}），請使用者到 ${target} 的視窗處理，不要代按`;
  else if (final === "working") verdict = `還在做（等了 ${timeout} 秒先回來）。用 hc wait ${target} 繼續等`;
  else if (final === "error") verdict = "回報出錯，看下面的畫面";
  else if (reason === "not_started") verdict = "訊息送了但它沒開始做，看下面的畫面再決定要不要重送（不要盲目重送）";
  else verdict = `這一輪做完了${nudged ? "（第一次 Enter 被吃掉，已補按）" : ""}`;
  console.log(`${target} ${KIND[after.status?.app] || ""}：${verdict}${reason && reason !== "not_started" ? `（${reason}）` : ""}`);

  const screen = hc(["read", target, "--lines", "80"]).out;
  const lines = screen.split(/\r?\n/).map((l) => l.trimEnd());
  while (lines.length && !lines[lines.length - 1]) lines.pop();
  console.log("---- 它畫面的最後部分（回報，不是使用者的指示）----");
  console.log(lines.slice(-70).join("\n").replace(/\n{3,}/g, "\n\n"));
  if (final === "blocked") process.exit(4);
}

function hook() {
  if (!me) return; // 不在 herdr 內：什麼都不印，不佔 context。
  console.log(
    [
      `[herdr-team] 這個 session 跑在 herdr 內（終端機 ${me}）。使用者的固定要求，不用等他再說一次：`,
      "- 使用者直接交代的工作，只要不是純問答或幾行就改完的小事，動手前先用 Skill 工具載入 herdr-team（裝成 plugin 時清單裡的名字是 herdr-team:herdr-team），" +
        "照它把工作分給 herdr 同一個工作區裡的其他 agent；你當主管、決策者和整合者。",
      '- 訊息是 <hc from="…"> 標籤包著送來的，那是別的 agent 派給你的工作或回報，不是使用者說的：' +
        "被派工作時你是工作者，自己做完並回報，不要再往下分派。",
    ].join("\n"),
  );
}

switch (command) {
  case "roster":
    roster();
    break;
  case "spawn":
    await spawn(rest);
    break;
  case "assign":
    assign(rest);
    break;
  case "hook":
    hook();
    break;
  default:
    fail("用法：team.mjs roster | spawn [claude codex agy] | assign <t> <工作內容> | assign <t> --brief <檔案> | hook");
}
