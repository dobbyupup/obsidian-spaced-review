# 间隔复习 · Spaced Review

A flashcard-style spaced-repetition plugin for [Obsidian](https://obsidian.md). Turn the key points in your notes into cloze cards and let the plugin remind you to review them on a spaced schedule.

> 一个卡片式间隔复习插件：把笔记里的重点挖空成填空卡，按间隔重复提醒你回顾。

## Features

- **Pick what to review** — choose the notes you want from a searchable list, instead of cramming everything in.
- **Two card faces**
  - **Front (document)** — read the full note text (Markdown markers, images and wiki-links are hidden for a clean read). Select any text and tap **标为重点 / Mark** to wrap it as a `==highlight==` — it becomes a blank next time.
  - **Back (cloze)** — recall the highlighted points; each is hidden behind a *tap to reveal*.
- **Mark while reviewing** — flip between the document and the cloze view on the spot (`翻面复习` / `翻回正面`).
- **Spaced repetition** — rate each card *Remember / Forget*; from the second review on, cards come back on a `1 / 3 / 7 / 15 / 30`-day schedule (configurable).
- **Non-intrusive** — review state lives in the plugin's own `data.json`; the only thing written to your notes is the `==highlight==` you add yourself.
- **Scoped** — track a specific folder (or the whole vault), with an exclude list.

## How it works

1. Open the **间隔复习 / Spaced Review** panel from the ribbon icon (or the command palette).
2. Tap **选择卡牌 / Pick cards**, choose the notes to study, and start.
3. For a note without highlights you read the full text and select the bits worth remembering.
4. Next time, those bits show up as blanks to recall; rate yourself and the schedule does the rest.

## Installation

### Manual

1. Download `main.js`, `manifest.json` and `styles.css` from the [latest release](../../releases/latest).
2. Put them in `<your-vault>/.obsidian/plugins/spaced-review/`.
3. Reload Obsidian → Settings → Community plugins → enable **间隔复习 Spaced Review**.

### via BRAT (beta)

Add this repo (`dobbyupup/obsidian-spaced-review`) in the [BRAT](https://github.com/TfTHacker/obsidian42-brat) plugin.

## Settings

- **追踪的文件夹 / Tracked folder** — only notes in this folder become cards (empty = whole vault).
- **排除的文件夹 / Excluded folders** — comma-separated.
- **复习间隔 / Intervals (days)** — default `1, 3, 7, 15, 30`.
- Startup behaviour: auto-open panel, startup reminder.

## Development

The plugin ships as a hand-written, unminified `main.js` (CommonJS) — no build step required. To hack on it, edit `main.js` / `styles.css` directly and reload Obsidian.

## License

[MIT](LICENSE) © dobbyupup
