'use strict';

const obsidian = require('obsidian');

const VIEW_TYPE_REVIEW = 'spaced-review-view';
const DAY_MS = 24 * 60 * 60 * 1000;

const DEFAULT_SETTINGS = {
  // 复习间隔（天）。每成功复习一次，前进到下一档；到最后一档后保持不变。
  intervals: [1, 3, 7, 15, 30],
  // 只追踪这个文件夹（含子文件夹）。留空 = 整个库。
  scopeFolder: '',
  // 这些文件夹里的笔记不追踪。
  excludeFolders: [],
  // 启动 Obsidian 时自动打开复习面板。
  autoOpenOnStartup: true,
  // 启动时弹出一条提醒，告诉你有多少未读 / 待复习。
  notifyOnStartup: true,
  // 复习记录：path -> { status, level, firstSeen, lastReviewed, nextDue }
  records: {},
};

function now() {
  return Date.now();
}

function fmtDate(ts) {
  if (!ts) return '—';
  const d = new Date(ts);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

// 把 nextDue 转成人类可读的“还有 N 天 / 已过期 N 天”
function dueLabel(nextDue) {
  if (!nextDue) return '';
  const diff = nextDue - now();
  const days = Math.round(diff / DAY_MS);
  if (diff <= 0) {
    const overdue = Math.max(0, -days);
    return overdue === 0 ? '今天到期' : `已过期 ${overdue} 天`;
  }
  if (days === 0) return '今天到期';
  if (days === 1) return '明天';
  return `${days} 天后`;
}

const IMG_EXT = 'png|jpe?g|gif|webp|svg|bmp|avif';

// 去掉一行里的 Markdown 标记，留下干净的上下文文字
function cleanLine(s) {
  return s
    .replace(new RegExp(`!\\[\\[[^\\]]*?\\.(?:${IMG_EXT})(?:\\|[^\\]]*)?\\]\\]`, 'gi'), '')
    .replace(new RegExp(`!\\[[^\\]]*\\]\\([^)]*\\.(?:${IMG_EXT})[^)]*\\)`, 'gi'), '')
    .replace(/\[\[[^\]]*?\|([^\]]+)\]\]/g, '$1')
    .replace(/\[\[([^\]]+)\]\]/g, '$1')
    .replace(/^[\s>#\-*+]+/, '')
    .replace(/[*_`~]/g, '')
    .replace(/==/g, '')
    .trim();
}

class ReviewView extends obsidian.ItemView {
  constructor(leaf, plugin) {
    super(leaf);
    this.plugin = plugin;
    this.queue = [];
    this.index = 0;
    this.flipped = false;
    this.revealed = new Set();
    this.done = 0;
  }

  getViewType() {
    return VIEW_TYPE_REVIEW;
  }

  getDisplayText() {
    return '卡牌复习';
  }

  getIcon() {
    return 'gallery-vertical-end';
  }

  async onOpen() {
    await this.refresh();
  }

  async onClose() {}

  // 回到「选择卡牌」起始状态（不自动把所有卡塞进队列）
  async refresh() {
    this.queue = [];
    this.index = 0;
    this.flipped = false;
    this.revealed = new Set();
    this.done = 0;
    this.render();
  }

  // 用所选的文档构建复习队列并开始
  async startSelected(paths) {
    const recs = this.plugin.settings.records;
    const cards = [];
    for (const p of paths) {
      const file = this.plugin.app.vault.getAbstractFileByPath(p);
      if (!file) continue;
      cards.push(await this.buildCard({ file, record: recs[p] }));
    }
    this.queue = cards;
    this.index = 0;
    this.flipped = false;
    this.revealed = new Set();
    this.done = 0;
    this.render();
    this.plugin.app.workspace.revealLeaf(this.leaf);
  }

  // 解析一篇笔记：提取 ==高亮== 重点 + 第一张图片
  async parseCard(file) {
    const plugin = this.plugin;
    let content = '';
    try {
      content = await plugin.app.vault.cachedRead(file);
    } catch (e) {
      return { points: [], image: null, content: '' };
    }

    // 重点：逐行匹配 ==...==，记录前后文用于引导回忆
    const points = [];
    const lines = content.split('\n');
    let inCode = false;
    for (const line of lines) {
      if (/^\s*```/.test(line)) { inCode = !inCode; continue; }
      if (inCode) continue;
      const re = /==([^=]+?)==/g;
      let m;
      while ((m = re.exec(line))) {
        const answer = m[1].trim();
        if (!answer) continue;
        points.push({
          answer,
          before: cleanLine(line.slice(0, m.index)),
          after: cleanLine(line.slice(re.lastIndex)),
        });
      }
    }

    // 图片：优先 ![[...]] 嵌入，其次 ![](...)
    let image = null;
    const embed = content.match(new RegExp(`!\\[\\[([^\\]|]+?\\.(?:${IMG_EXT}))(?:\\|[^\\]]*)?\\]\\]`, 'i'));
    if (embed) {
      const dest = plugin.app.metadataCache.getFirstLinkpathDest(embed[1], file.path);
      if (dest) image = plugin.app.vault.getResourcePath(dest);
    }
    if (!image) {
      const md = content.match(new RegExp(`!\\[[^\\]]*\\]\\(([^)]+?\\.(?:${IMG_EXT}))[^)]*\\)`, 'i'));
      if (md) {
        const raw = decodeURIComponent(md[1]);
        if (/^https?:\/\//i.test(raw)) {
          image = raw;
        } else {
          const f = plugin.app.metadataCache.getFirstLinkpathDest(raw, file.path) ||
            plugin.app.vault.getAbstractFileByPath(raw);
          if (f) image = plugin.app.vault.getResourcePath(f);
        }
      }
    }

    return { points, image, content };
  }

  // 把一篇笔记构建成卡牌对象；mode 由是否已有标注决定
  async buildCard(it) {
    const parsed = await this.parseCard(it.file);
    return {
      file: it.file,
      record: it.record,
      face: parsed.points.length ? 'cloze' : 'full',
      ...parsed,
    };
  }

  render() {
    const container = this.contentEl;
    container.empty();
    container.addClass('spaced-review-panel');

    const plugin = this.plugin;

    // 队列为空：显示「选择卡牌」入口
    if (!this.queue || this.queue.length === 0) {
      const { due, unread } = plugin.collect();
      const total = due.length + unread.length;
      const stage = container.createDiv({ cls: 'sr-stage' });
      const box = this.renderMessage(
        stage,
        'list-checks',
        '选择要复习的卡牌',
        total
          ? `共 ${total} 张可复习（${due.length} 张到期 · ${unread.length} 张未复习）`
          : '范围内还没有卡牌，先去笔记里写点内容吧。'
      );
      if (total) {
        const pick = box.createEl('button', { cls: 'sr-restart', text: '选择卡牌' });
        pick.onclick = () => new PendingListModal(plugin, this).open();
      }
      return;
    }

    // 全部复习完
    if (this.index >= this.queue.length) {
      const stage = container.createDiv({ cls: 'sr-stage' });
      const box = this.renderMessage(stage, 'party-popper', '本次复习完成', `共复习 ${this.done} 张卡牌 🎉`);
      const again = box.createEl('button', { cls: 'sr-restart', text: '再选卡牌' });
      again.onclick = () => new PendingListModal(plugin, this).open();
      return;
    }

    this.renderCard(container, this.queue[this.index]);
  }

  renderMessage(container, icon, title, desc) {
    const box = container.createDiv({ cls: 'sr-message' });
    const ic = box.createDiv({ cls: 'sr-message-icon' });
    obsidian.setIcon(ic, icon);
    box.createEl('div', { cls: 'sr-message-title', text: title });
    if (desc) box.createEl('div', { cls: 'sr-message-desc', text: desc });
    return box;
  }

  renderCard(container, card) {
    const plugin = this.plugin;

    // 顶栏：进度 + 打开原文 + 跳过
    const bar = container.createDiv({ cls: 'sr-bar' });
    bar.createEl('div', { cls: 'sr-progress', text: `${this.index + 1} / ${this.queue.length}` });
    const tools = bar.createDiv({ cls: 'sr-tools' });
    const prevBtn = tools.createEl('div', { cls: 'sr-tool', attr: { 'aria-label': '上一张' } });
    obsidian.setIcon(prevBtn, 'chevron-left');
    prevBtn.onclick = () => this.prev();
    const listBtn = tools.createEl('div', { cls: 'sr-tool', attr: { 'aria-label': '待复习列表' } });
    obsidian.setIcon(listBtn, 'list');
    listBtn.onclick = () => new PendingListModal(plugin, this).open();
    const openBtn = tools.createEl('div', { cls: 'sr-tool', attr: { 'aria-label': '打开原文' } });
    obsidian.setIcon(openBtn, 'file-text');
    openBtn.onclick = () => plugin.app.workspace.getLeaf(false).openFile(card.file);
    const skipBtn = tools.createEl('div', { cls: 'sr-tool', attr: { 'aria-label': '跳过' } });
    obsidian.setIcon(skipBtn, 'chevron-right');
    skipBtn.onclick = () => this.next();

    const stage = container.createDiv({ cls: 'sr-stage' });
    const cardEl = stage.createDiv({ cls: 'sr-card' });

    // 两个内容面：full = 正面（文档内容）／ cloze = 背面（填空）
    const back = cardEl.createDiv({ cls: `sr-card-back sr-face-${card.face}` });

    if (card.image) {
      const wrap = back.createDiv({ cls: 'sr-card-image' });
      wrap.createEl('img', { attr: { src: card.image, alt: card.file.basename } });
    }

    if (card.face === 'cloze') {
      // 背面 · 填空复习：标题突出，下面是挖空内容
      back.createEl('div', { cls: 'sr-card-heading', text: card.file.basename });
      const ptsEl = back.createDiv({ cls: 'sr-points' });
      card.points.forEach((pt, i) => this.renderPoint(ptsEl, pt, i));

      const revealAll = back.createEl('button', { cls: 'sr-reveal-all', text: '显示全部重点' });
      revealAll.onclick = () => {
        card.points.forEach((_, i) => this.revealed.add(i));
        this.render();
      };

      // 「翻回正面」按钮：仅背面出现，点击回到文档内容（正面）
      const flipBack = back.createEl('button', { cls: 'sr-flip-back', text: '翻回正面' });
      flipBack.onclick = (e) => {
        e.stopPropagation();
        card.face = 'full';
        this.revealed = new Set();
        this.render();
      };
    } else {
      // 正面 · 文档内容：小标题 + 全文 + 标注（含「翻面复习」去填空）
      back.createEl('div', { cls: 'sr-card-subtitle', text: card.file.basename });
      this.renderAnnotate(back, card);
    }

    // 评价：决定下次间隔
    const rate = cardEl.createDiv({ cls: 'sr-rate' });
    const forgot = rate.createEl('button', { cls: 'sr-rate-btn sr-rate-forgot', text: '不记得' });
    forgot.onclick = () => {
      plugin.markForgot(card.file);
      this.advance();
    };
    const remember = rate.createEl('button', { cls: 'sr-rate-btn sr-rate-remember', text: '记得' });
    remember.onclick = () => {
      plugin.markReviewed(card.file, true);
      this.advance();
    };
  }

  renderPoint(container, pt, i) {
    const row = container.createDiv({ cls: 'sr-point' });
    if (pt.before) row.createSpan({ cls: 'sr-ctx', text: pt.before + ' ' });

    const blank = row.createSpan({ cls: 'sr-blank' });
    if (this.revealed.has(i)) {
      blank.setText(pt.answer);
      blank.addClass('sr-blank-revealed');
    } else {
      blank.setText('点击显示');
      blank.onclick = (e) => {
        e.stopPropagation();
        this.revealed.add(i);
        blank.setText(pt.answer);
        blank.addClass('sr-blank-revealed');
        blank.onclick = null;
      };
    }

    if (pt.after) row.createSpan({ cls: 'sr-ctx', text: ' ' + pt.after });
  }

  // 整体复习：显示全文，选中文字即可标注为重点（写回笔记，下次变填空）
  renderAnnotate(back, card) {
    const pre = back.createEl('div', { cls: 'sr-fulltext' });
    // 逐行渲染 Markdown：**加粗**、*斜体*、`代码`、~~删除~~ 按格式显示，
    // # 标题、- 列表、> 引用转成对应排版，==重点== 显示成高亮，图片/双链隐藏。
    // segMap 记录每个文本节点 → 它在源文中的起始位置，用于把选区映射回原文。
    this.segMap = new Map();
    const paint = () => {
      pre.empty();
      this.segMap.clear();
      const content = card.content || '';
      if (!content.trim()) {
        pre.setText('（这篇笔记没有可显示的文字）');
        return;
      }
      const lines = content.split('\n');
      let offset = 0;
      for (const line of lines) {
        const lineStart = offset;
        offset += line.length + 1; // +1 还原换行符

        // 整行只有图片 / 双链：整行隐藏
        if (this.isHiddenLine(line)) continue;

        // 行首标记：标题 / 列表 / 引用
        let rest = line;
        let base = lineStart;
        let cls = 'sr-md-line';
        let mm;
        if ((mm = line.match(/^(#{1,6})\s+/))) {
          cls = 'sr-md-line sr-md-heading';
          base = lineStart + mm[0].length;
          rest = line.slice(mm[0].length);
        } else if ((mm = line.match(/^\s*[-*+]\s+/))) {
          cls = 'sr-md-line sr-md-li';
          base = lineStart + mm[0].length;
          rest = line.slice(mm[0].length);
        } else if ((mm = line.match(/^\s*>\s?/))) {
          cls = 'sr-md-line sr-md-quote';
          base = lineStart + mm[0].length;
          rest = line.slice(mm[0].length);
        }

        const lineEl = pre.createDiv({ cls });
        if (rest === '') {
          lineEl.addClass('sr-md-empty');
          continue;
        }
        this.tokenizeLine(lineEl, rest, base);
      }
    };
    paint();

    const actions = back.createDiv({ cls: 'sr-annotate-actions' });
    const markBtn = actions.createEl('button', { cls: 'sr-annotate-btn', text: '标为重点' });
    markBtn.onclick = async () => {
      if (!card.content) return;
      const sel = window.getSelection();
      if (!sel || sel.rangeCount === 0 || sel.isCollapsed) {
        new obsidian.Notice('请先在卡片文本里选中要标注的文字');
        return;
      }
      const range = sel.getRangeAt(0);
      let a = this.mapPoint(range.startContainer, range.startOffset);
      let b = this.mapPoint(range.endContainer, range.endOffset);
      if (a == null || b == null) {
        new obsidian.Notice('请在卡片文本范围内选中');
        return;
      }
      if (a > b) [a, b] = [b, a];
      if (b <= a) return;

      const content = card.content || '';
      // 收紧选区边缘：去掉首尾的标记符号 / 空白，避免把 ** 等包进重点
      const isEdge = (ch) => ch === '*' || ch === '`' || ch === '=' || ch === ' ' || ch === '\n' || ch === '\t';
      while (a < b && isEdge(content[a])) a++;
      while (b > a && isEdge(content[b - 1])) b--;
      if (b <= a) return;

      const seg = content.slice(a, b);
      if (seg.includes('=')) {
        new obsidian.Notice('选区和已有重点重叠，请重新选择');
        return;
      }

      const next = content.slice(0, a) + '==' + seg + '==' + content.slice(b);
      try {
        await this.plugin.app.vault.modify(card.file, next);
      } catch (err) {
        new obsidian.Notice('写入失败：' + err.message);
        return;
      }
      card.content = next;
      sel.removeAllRanges();
      paint(); // 重新渲染，新重点直接显示为高亮；仍可继续标注
      new obsidian.Notice('已标注 ✓');
    };

    // 翻面：用刚标好的重点，当场切到填空模式复习
    const flipBtn = actions.createEl('button', { cls: 'sr-annotate-btn', text: '翻面复习' });
    flipBtn.onclick = async () => {
      const parsed = await this.parseCard(card.file);
      if (!parsed.points.length) {
        new obsidian.Notice('还没有标注重点，先选中文字标注');
        return;
      }
      card.points = parsed.points;
      card.content = parsed.content;
      card.face = 'cloze';
      this.revealed = new Set();
      this.render(); // 切到背面（填空）复习
    };
  }

  // 选区端点（DOM 文本节点 + 偏移）→ 源文位置（用每个片段的字符映射表）
  mapPoint(container, offset) {
    if (this.segMap && this.segMap.has(container)) {
      const map = this.segMap.get(container);
      return map[Math.min(offset, map.length - 1)];
    }
    return null;
  }

  // 整行是否只有图片 / 双链（这种行整行隐藏）
  isHiddenLine(line) {
    const t = line.trim();
    if (!t) return false; // 空行是段落间隔，保留
    const imgFull = new RegExp(
      `^(?:!\\[\\[[^\\]]*?\\.(?:${IMG_EXT})(?:\\|[^\\]]*)?\\]\\]|!\\[[^\\]]*\\]\\([^)]*?\\.(?:${IMG_EXT})[^)]*\\))$`,
      'i'
    );
    return imgFull.test(t) || /^!?\[\[[^\]\n]*\]\]$/.test(t);
  }

  // 在一行内解析行内 Markdown，渲染成带样式的（可嵌套）文本节点，并记录源文映射
  tokenizeLine(el, text, base) {
    const addText = (s, srcStart) => {
      if (!s) return;
      const node = document.createTextNode(s);
      el.appendChild(node);
      const map = [];
      for (let k = 0; k <= s.length; k++) map.push(srcStart + k);
      this.segMap.set(node, map);
    };
    // 样式片段：递归解析内部，使 ==重点== 能嵌在 **加粗** 里
    const addStyled = (cls, inner, innerBase) => {
      const span = el.createSpan({ cls });
      this.tokenizeLine(span, inner, innerBase);
    };

    const re = new RegExp(
      `(!\\[\\[[^\\]]*?\\.(?:${IMG_EXT})(?:\\|[^\\]]*)?\\]\\]|!\\[[^\\]]*\\]\\([^)]*?\\.(?:${IMG_EXT})[^)]*\\))` + // 1 图片
        `|(!?\\[\\[[^\\]\\n]*\\]\\])` + // 2 双链
        `|==([^=\\n]+?)==` + // 3 重点
        `|\\*\\*([^\\n]+?)\\*\\*` + // 4 加粗
        `|~~([^\\n]+?)~~` + // 5 删除线
        '|`([^`\\n]+?)`' + // 6 代码（不递归）
        `|\\*([^*\\n]+?)\\*`, // 7 斜体
      'gi'
    );
    let last = 0;
    let m;
    while ((m = re.exec(text))) {
      if (m.index > last) addText(text.slice(last, m.index), base + last);
      if (m[1] != null || m[2] != null) {
        // 图片 / 双链：隐藏
      } else if (m[3] != null) {
        addStyled('sr-hl', m[3], base + m.index + 2);
      } else if (m[4] != null) {
        addStyled('sr-md-bold', m[4], base + m.index + 2);
      } else if (m[5] != null) {
        addStyled('sr-md-strike', m[5], base + m.index + 2);
      } else if (m[6] != null) {
        // 代码：原样显示，不再递归解析内部
        const span = el.createSpan({ cls: 'sr-md-code' });
        const node = document.createTextNode(m[6]);
        span.appendChild(node);
        const b = base + m.index + 1;
        const map = [];
        for (let k = 0; k <= m[6].length; k++) map.push(b + k);
        this.segMap.set(node, map);
      } else if (m[7] != null) {
        addStyled('sr-md-italic', m[7], base + m.index + 1);
      }
      last = m.index + m[0].length;
    }
    if (last < text.length) addText(text.slice(last), base + last);
  }

  // 评价后推进（已写入复习记录）
  advance() {
    this.done++;
    this.next();
  }

  // 仅跳到下一张（不改记录）
  next() {
    this.index++;
    this.flipped = false;
    this.revealed = new Set();
    this.render();
  }

  // 回到上一张（不改记录）
  prev() {
    if (this.index <= 0) return;
    this.index--;
    this.flipped = false;
    this.revealed = new Set();
    this.render();
  }

  // 从列表跳转：定位（或临时插入）到某篇文档的卡牌并翻到它
  async jumpToFile(file) {
    let idx = this.queue.findIndex((c) => c.file.path === file.path);
    if (idx === -1) {
      const rec = this.plugin.settings.records[file.path];
      const card = await this.buildCard({ file, record: rec });
      if (this.index > this.queue.length) this.index = this.queue.length;
      this.queue.splice(this.index, 0, card);
      idx = this.index;
    }
    this.index = idx;
    this.flipped = false;
    this.revealed = new Set();
    this.render();
    this.plugin.app.workspace.revealLeaf(this.leaf);
  }

  // 后台数据变化时调用：只重绘当前状态，不打断已选好的复习队列
  softRefresh() {
    this.render();
  }
}

// 弹窗：列出所有待复习 / 未读的文档
class PendingListModal extends obsidian.Modal {
  constructor(plugin, view) {
    super(plugin.app);
    this.plugin = plugin;
    this.view = view;
  }

  onOpen() {
    const { contentEl, titleEl } = this;
    titleEl.setText('选择要复习的卡牌');
    contentEl.empty();
    contentEl.addClass('sr-list-modal');

    const { due, unread } = this.plugin.collect();
    this.due = due;
    this.unread = unread;
    this.selected = new Set();

    if (due.length === 0 && unread.length === 0) {
      contentEl.createEl('div', { cls: 'sr-list-empty', text: '没有待复习或未读的文档 🎉' });
      return;
    }

    // 搜索框
    const search = contentEl.createEl('input', {
      cls: 'sr-list-search',
      attr: { type: 'text', placeholder: '搜索文档…' },
    });
    search.addEventListener('input', () => this.renderList(search.value));

    // 结果容器
    this.resultsEl = contentEl.createDiv({ cls: 'sr-list-results' });

    // 底部：全选 + 开始复习
    const footer = contentEl.createDiv({ cls: 'sr-list-footer' });
    const selectAll = footer.createEl('button', { cls: 'sr-list-selectall', text: '全选' });
    selectAll.onclick = () => this.toggleAll();
    this.startBtn = footer.createEl('button', { cls: 'sr-list-start', text: '复习选中 (0)' });
    this.startBtn.disabled = true;
    this.startBtn.onclick = () => {
      if (!this.selected.size) return;
      const paths = [...this.selected];
      this.close();
      if (this.view) this.view.startSelected(paths);
    };

    this.renderList('');
    setTimeout(() => search.focus(), 0);
  }

  // 当前过滤结果里的全部条目
  filtered(query) {
    const q = (query || '').trim().toLowerCase();
    const match = (it) => {
      if (!q) return true;
      const name = it.file.basename.toLowerCase();
      const folder = (it.file.parent ? it.file.parent.path : '').toLowerCase();
      return name.includes(q) || folder.includes(q);
    };
    return { due: this.due.filter(match), unread: this.unread.filter(match) };
  }

  toggleAll() {
    const { due, unread } = this.filtered(this.lastQuery || '');
    const all = [...due, ...unread];
    const everyOn = all.length > 0 && all.every((it) => this.selected.has(it.file.path));
    for (const it of all) {
      if (everyOn) this.selected.delete(it.file.path);
      else this.selected.add(it.file.path);
    }
    this.renderList(this.lastQuery || '');
  }

  updateFooter() {
    if (this.startBtn) {
      this.startBtn.setText(`复习选中 (${this.selected.size})`);
      this.startBtn.disabled = this.selected.size === 0;
    }
  }

  renderList(query) {
    this.lastQuery = query;
    const { due, unread } = this.filtered(query);

    const results = this.resultsEl;
    results.empty();

    if (due.length === 0 && unread.length === 0) {
      results.createEl('div', { cls: 'sr-list-empty', text: '没有匹配的文档' });
      this.updateFooter();
      return;
    }

    const section = (label, items, isDue) => {
      if (!items.length) return;
      results.createEl('div', { cls: 'sr-list-group', text: `${label} · ${items.length}` });
      const list = results.createDiv({ cls: 'sr-list-items' });
      for (const it of items) {
        const path = it.file.path;
        const row = list.createDiv({ cls: 'sr-list-row' });
        const check = row.createDiv({ cls: 'sr-check' });
        row.createEl('span', { cls: 'sr-list-name', text: it.file.basename });
        const meta = isDue
          ? dueLabel(it.record.nextDue)
          : (it.file.parent && it.file.parent.path !== '/' ? it.file.parent.path : '');
        row.createEl('span', { cls: 'sr-list-meta', text: meta });

        const sync = () => {
          const on = this.selected.has(path);
          row.toggleClass('is-selected', on);
          check.empty();
          if (on) obsidian.setIcon(check, 'check');
        };
        row.onclick = () => {
          if (this.selected.has(path)) this.selected.delete(path);
          else this.selected.add(path);
          sync();
          this.updateFooter();
        };
        sync();
      }
    };

    section('待复习', due, true);
    section('未读', unread, false);
    this.updateFooter();
  }

  onClose() {
    this.contentEl.empty();
  }
}

class ReviewPlugin extends obsidian.Plugin {
  async onload() {
    await this.loadSettings();

    this.registerView(VIEW_TYPE_REVIEW, (leaf) => new ReviewView(leaf, this));

    this.addRibbonIcon('gallery-vertical-end', '卡牌复习', () => this.activateView());

    this.addCommand({
      id: 'open-review-panel',
      name: '打开复习面板',
      callback: () => this.activateView(),
    });
    this.addCommand({
      id: 'mark-current-read',
      name: '把当前笔记标记为已读 / 已复习',
      checkCallback: (checking) => {
        const file = this.app.workspace.getActiveFile();
        if (!file || file.extension !== 'md') return false;
        if (!checking) {
          const rec = this.settings.records[file.path];
          if (!rec || rec.status === 'unread') this.markRead(file, true);
          else this.markReviewed(file);
          this.refreshView();
        }
        return true;
      },
    });
    this.addCommand({
      id: 'ignore-current',
      name: '忽略当前笔记（不再追踪）',
      checkCallback: (checking) => {
        const file = this.app.workspace.getActiveFile();
        if (!file || file.extension !== 'md') return false;
        if (!checking) {
          this.ignore(file);
          this.refreshView();
        }
        return true;
      },
    });

    this.addSettingTab(new ReviewSettingTab(this.app, this));

    // 重命名 / 删除时同步记录
    this.registerEvent(
      this.app.vault.on('rename', (file, oldPath) => {
        if (this.settings.records[oldPath]) {
          this.settings.records[file.path] = this.settings.records[oldPath];
          delete this.settings.records[oldPath];
          this.saveSettings();
          this.refreshView();
        }
      })
    );
    this.registerEvent(
      this.app.vault.on('delete', (file) => {
        if (this.settings.records[file.path]) {
          delete this.settings.records[file.path];
          this.saveSettings();
          this.refreshView();
        }
      })
    );

    // 启动后处理
    this.app.workspace.onLayoutReady(() => {
      if (this.settings.autoOpenOnStartup) this.activateView();
      if (this.settings.notifyOnStartup) this.notifyStartup();
    });
  }

  onunload() {}

  async loadSettings() {
    const data = (await this.loadData()) || {};
    this.settings = Object.assign({}, DEFAULT_SETTINGS, data);
    // records 是对象，单独保证存在
    if (!this.settings.records) this.settings.records = {};
  }

  async saveSettings() {
    await this.saveData(this.settings);
  }

  // ——— 范围判定 ———
  inScope(file) {
    if (!file || file.extension !== 'md') return false;
    const path = file.path;
    const scope = (this.settings.scopeFolder || '').trim();
    if (scope) {
      const prefix = scope.endsWith('/') ? scope : scope + '/';
      if (path !== scope && !path.startsWith(prefix)) return false;
    }
    for (const ex of this.settings.excludeFolders || []) {
      const e = (ex || '').trim();
      if (!e) continue;
      const prefix = e.endsWith('/') ? e : e + '/';
      if (path === e || path.startsWith(prefix)) return false;
    }
    return true;
  }

  // 收集待复习 + 未读
  collect() {
    const files = this.app.vault.getMarkdownFiles().filter((f) => this.inScope(f));
    const due = [];
    const unread = [];
    const t = now();
    for (const file of files) {
      const rec = this.settings.records[file.path];
      if (!rec || rec.status === 'unread') {
        if (rec && rec.status === 'ignored') continue;
        unread.push({ file, record: rec });
      } else if (rec.status === 'ignored') {
        continue;
      } else if (rec.status === 'reviewing') {
        if (rec.nextDue <= t) due.push({ file, record: rec });
      }
    }
    due.sort((a, b) => a.record.nextDue - b.record.nextDue);
    unread.sort((a, b) => a.file.stat.mtime - b.file.stat.mtime);
    return { due, unread };
  }

  intervalMs(level) {
    const arr = this.settings.intervals && this.settings.intervals.length
      ? this.settings.intervals
      : DEFAULT_SETTINGS.intervals;
    const i = Math.min(Math.max(0, level), arr.length - 1);
    return arr[i] * DAY_MS;
  }

  // 第一次看过：进入复习序列
  markRead(file, manual) {
    if (!this.inScope(file)) return;
    const t = now();
    const existing = this.settings.records[file.path];
    if (existing && existing.status === 'reviewing') {
      // 已在复习序列中：到期才算一次复习，否则只更新时间
      if (existing.nextDue <= t) {
        this.markReviewed(file);
      } else {
        existing.lastReviewed = t;
        this.saveSettings();
      }
      return;
    }
    this.settings.records[file.path] = {
      status: 'reviewing',
      level: 0,
      firstSeen: t,
      lastReviewed: t,
      nextDue: t + this.intervalMs(0),
    };
    this.saveSettings();
    if (manual) new obsidian.Notice(`已记录：${file.basename}，${this.settings.intervals[0]} 天后提醒复习`);
  }

  // 复习一次：前进到下一档间隔
  markReviewed(file, quiet) {
    if (!this.inScope(file)) return;
    const t = now();
    const rec = this.settings.records[file.path];
    if (!rec || rec.status === 'unread' || rec.status === 'ignored') {
      this.markRead(file, false);
      return;
    }
    rec.level = Math.min(rec.level + 1, this.settings.intervals.length - 1);
    rec.lastReviewed = t;
    rec.nextDue = t + this.intervalMs(rec.level);
    rec.status = 'reviewing';
    this.saveSettings();
    if (!quiet) new obsidian.Notice(`已复习：${file.basename}，下次 ${fmtDate(rec.nextDue)}`);
  }

  // 不记得：回到第一档，很快再考
  markForgot(file) {
    if (!this.inScope(file)) return;
    const t = now();
    const rec = this.settings.records[file.path] || {};
    rec.status = 'reviewing';
    rec.level = 0;
    rec.firstSeen = rec.firstSeen || t;
    rec.lastReviewed = t;
    rec.nextDue = t + this.intervalMs(0);
    this.settings.records[file.path] = rec;
    this.saveSettings();
  }

  snooze(file, days) {
    const rec = this.settings.records[file.path];
    if (!rec) return;
    rec.nextDue = now() + days * DAY_MS;
    this.saveSettings();
  }

  ignore(file) {
    this.settings.records[file.path] = {
      status: 'ignored',
      level: 0,
      firstSeen: now(),
      lastReviewed: 0,
      nextDue: 0,
    };
    this.saveSettings();
  }

  notifyStartup() {
    const { due, unread } = this.collect();
    if (due.length === 0 && unread.length === 0) return;
    const parts = [];
    if (unread.length) parts.push(`${unread.length} 篇未读`);
    if (due.length) parts.push(`${due.length} 篇待复习`);
    new obsidian.Notice(`📚 间隔复习：${parts.join('，')}`, 6000);
  }

  async activateView() {
    const { workspace } = this.app;
    let leaf = workspace.getLeavesOfType(VIEW_TYPE_REVIEW)[0];
    if (!leaf) {
      leaf = workspace.getRightLeaf(false);
      await leaf.setViewState({ type: VIEW_TYPE_REVIEW, active: true });
    }
    workspace.revealLeaf(leaf);
    this.refreshView();
  }

  refreshView() {
    for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE_REVIEW)) {
      if (leaf.view instanceof ReviewView) leaf.view.softRefresh();
    }
  }
}

class ReviewSettingTab extends obsidian.PluginSettingTab {
  constructor(app, plugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display() {
    const { containerEl } = this;
    containerEl.empty();
    containerEl.createEl('h2', { text: '间隔复习设置' });

    new obsidian.Setting(containerEl)
      .setName('追踪的文件夹')
      .setDesc('只追踪此文件夹（含子文件夹）里的笔记。留空 = 整个库。例如：文章 或 Articles/读书')
      .addText((text) =>
        text
          .setPlaceholder('例如：文章')
          .setValue(this.plugin.settings.scopeFolder)
          .onChange(async (v) => {
            this.plugin.settings.scopeFolder = v.trim();
            await this.plugin.saveSettings();
            this.plugin.refreshView();
          })
      );

    new obsidian.Setting(containerEl)
      .setName('排除的文件夹')
      .setDesc('这些文件夹里的笔记不追踪，用英文逗号分隔。例如：模板, 日记')
      .addText((text) =>
        text
          .setPlaceholder('模板, 日记')
          .setValue((this.plugin.settings.excludeFolders || []).join(', '))
          .onChange(async (v) => {
            this.plugin.settings.excludeFolders = v
              .split(',')
              .map((s) => s.trim())
              .filter(Boolean);
            await this.plugin.saveSettings();
            this.plugin.refreshView();
          })
      );

    new obsidian.Setting(containerEl)
      .setName('复习间隔（天）')
      .setDesc('每复习一次就前进到下一档，用英文逗号分隔。默认：1, 3, 7, 15, 30')
      .addText((text) =>
        text
          .setPlaceholder('1, 3, 7, 15, 30')
          .setValue((this.plugin.settings.intervals || []).join(', '))
          .onChange(async (v) => {
            const arr = v
              .split(',')
              .map((s) => parseInt(s.trim(), 10))
              .filter((n) => Number.isFinite(n) && n > 0);
            if (arr.length) {
              this.plugin.settings.intervals = arr;
              await this.plugin.saveSettings();
            }
          })
      );

    new obsidian.Setting(containerEl)
      .setName('启动时自动打开复习面板')
      .addToggle((t) =>
        t.setValue(this.plugin.settings.autoOpenOnStartup).onChange(async (v) => {
          this.plugin.settings.autoOpenOnStartup = v;
          await this.plugin.saveSettings();
        })
      );

    new obsidian.Setting(containerEl)
      .setName('启动时弹出提醒')
      .setDesc('用一条通知告诉你有多少待复习 / 未复习的卡牌。')
      .addToggle((t) =>
        t.setValue(this.plugin.settings.notifyOnStartup).onChange(async (v) => {
          this.plugin.settings.notifyOnStartup = v;
          await this.plugin.saveSettings();
        })
      );

    containerEl.createEl('h3', { text: '维护' });
    new obsidian.Setting(containerEl)
      .setName('清空所有复习记录')
      .setDesc('把所有笔记重置为“未读”。此操作不可撤销。')
      .addButton((b) =>
        b
          .setButtonText('清空记录')
          .setWarning()
          .onClick(async () => {
            this.plugin.settings.records = {};
            await this.plugin.saveSettings();
            this.plugin.refreshView();
            new obsidian.Notice('复习记录已清空');
          })
      );
  }
}

module.exports = ReviewPlugin;
