# herdr-team

Claude Code plugin：在 herdr 內工作時，Claude 自動當主管，把工作分給同一個工作區裡已經開好的 claude、codex、agy；一個隊友都沒有就自己開三個視窗。

## 安裝

在每台要用的裝置上（遠端機器要在那台機器上裝）：

```
/plugin marketplace add silver0416/claude-herdr-team
/plugin install herdr-team@claude-herdr-team
```

之後更新：`/plugin marketplace update claude-herdr-team`。

## 需要

- herdr：`hc` 在 PATH 裡；`herdr-app` 只有跑視窗的那台電腦需要
- Node.js
- claude、codex、agy 都裝好並登入

## 內容

- `skills/herdr-team/SKILL.md`：分工規則（角色、流程、誰做什麼、介面設計、審核、卡住時怎麼辦）
- `skills/herdr-team/scripts/team.mjs`：找隊友、開視窗、派工作並等結果
- `hooks/hooks.json`：session 開始時，在 herdr 內才加一段提示，讓 Claude 不用提醒就會分工；不在 herdr 內什麼都不輸出

## 行為

- 視窗排成 2×2：主控左上、codex 右上、claude 左下、agy 右下。主控跑在遠端機器時排不了，新視窗會出現在同一個分頁，位置由 herdr 決定。
- 新開的視窗用各自的預設模型和設定，啟動時問要不要信任資料夾會自動選 Yes。
- 介面設計不交給 codex 自由發揮；預設不互相審核，只有資安相關的程式才找不同模型審。
