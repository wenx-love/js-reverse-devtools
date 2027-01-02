/** 请求详情的算法结果卡。只负责排版；页面提供的值始终作为文本，交互行沿用原节点。 */
export function cardNode(tag: keyof HTMLElementTagNameMap, cls: string, text?: string): HTMLElement {
  const node = document.createElement(tag);
  node.className = cls;
  if (text !== undefined) node.textContent = text;
  return node;
}

export function algorithmCard(label: string, ...blocks: HTMLElement[]): HTMLElement {
  const card = cardNode('section', 'req-arith');
  card.setAttribute('aria-label', label);
  card.append(...blocks);
  return card;
}

/** 把标题后面已经生成的明细放进卡片。标题、后续定位行和隐藏的依据仍可独立更新。 */
export function groupAlgorithmDetails(lines: HTMLElement[], start: number, label: string): void {
  if (start >= lines.length) return;
  const details = lines.splice(start);
  lines.push(algorithmCard(label, ...details));
}

interface CardSide { label: string; text: string; note?: string }

export function cardPair(left: CardSide, right: CardSide): HTMLElement {
  const side = (data: CardSide): HTMLElement => {
    const part = cardNode('div', 'arith-side');
    const caption = cardNode('div', 'arith-caption', data.label);
    if (data.note) caption.append(cardNode('span', 'arith-note', data.note));
    part.append(caption, cardNode('code', 'arith-value', data.text));
    return part;
  };
  const pair = cardNode('div', 'arith-pair');
  const arrow = cardNode('span', 'arith-arrow', '→');
  arrow.setAttribute('aria-hidden', 'true');
  pair.append(side(left), arrow, side(right));
  return pair;
}

export function samplePair(input: string, output: string, inputLabel = '本次输入'): HTMLElement {
  const sample = (label: string, value: string): CardSide => ({
    label, note: value.length + ' 个字符', text: JSON.stringify(value.length > 160 ? value.slice(0, 160) + '…' : value),
  });
  return cardPair(sample(inputLabel, input), sample('本次输出', output));
}

export function cardFields() {
  const facts = cardNode('dl', 'arith-facts');
  const row = (label: string, ...items: HTMLElement[]): void => {
    if (!items.length) return;
    const line = cardNode('div', 'arith-row');
    const content = cardNode('dd', 'arith-content');
    content.append(...items);
    line.append(cardNode('dt', 'arith-label', label + '：'), content);
    facts.append(line);
  };
  return { facts, row };
}

/** 计算步骤里的一步。text：「第 2 步：…」；key：里面要加粗的几个字；tip：怎么知道的；out：这次请求在这一步算出的（note：它是什么） */
export interface FlowStep {
  text: string; key?: string; tip?: string;
  out?: { text: string; note?: string };
  /** 改过的常量：标准的 → 脚本里的 */
  swaps?: { from: string; to: string; note?: string }[];
  /** 最后一步：算出的就是线上的值 */
  final?: boolean;
}
const OUT_SHOWN = 300;
/**
 * 2027-01-01 用户：「自定义算法这里能不能美化一下」（原来六步挤在一个框里，改过的常量写成一大段，也看不到中间算出了什么）。
 * 一步一条：左边圆圈里是第几步，用竖线连着；右边一句话说做什么，改过的常量排成对照表，下面是这次请求在这一步算出的值
 */
export function stepFlow(steps: FlowStep[]): HTMLElement {
  const box = cardNode('div', 'arith-flow');
  box.append(...steps.map((s, i) => {
    const step = cardNode('div', 'arith-step' + (s.final ? ' final' : ''));
    step.dataset.no = String(i + 1);
    const row = cardNode('div', 'req-prov-line info'), cut = s.text.indexOf('：') + 1, rest = s.text.slice(cut), at = s.key ? rest.indexOf(s.key) : -1;
    row.dataset.role = 'param';
    if (s.tip) row.title = s.tip;
    // 「第 2 步：」：圆圈里已经有数字，这几个字不显示，复制、读屏时还在
    row.append(cardNode('span', 'pk', s.text.slice(0, cut)));
    const said = cardNode('span', 'pn', at < 0 ? rest : rest.slice(0, at));
    if (at >= 0) said.append(cardNode('b', 'arith-op', s.key!), rest.slice(at + s.key!.length));
    row.append(said);
    step.append(row);
    if (s.swaps?.length) {
      const list = cardNode('div', 'arith-swaps');
      list.append(cardNode('span', 'arith-note', '标准的 → 脚本里的'));
      for (const x of s.swaps) {
        const one = cardNode('span', 'arith-swap' + (x.note ? ' wide' : ''));
        one.append(cardNode('code', 'from', x.from), cardNode('span', 'arith-note', '→'), cardNode('code', 'to', x.to));
        if (x.note) one.append(cardNode('span', 'arith-note', x.note));
        list.append(one);
      }
      step.append(list);
    }
    if (s.out) {
      const line = cardNode('div', 'arith-out'), full = s.out.text, short = full.length > OUT_SHOWN ? full.slice(0, OUT_SHOWN) + '…' : full;
      const val = cardNode('code', 'arith-got', short), notes = [...(s.out.note ? [s.out.note] : []), ...(short !== full ? ['共 ' + full.length + ' 个字符，点一下展开'] : [])];
      if (short !== full) {
        val.classList.add('more');
        val.addEventListener('click', () => { val.textContent = val.textContent === full ? short : full; });
      }
      line.append(val);
      if (notes.length) line.append(cardNode('span', 'arith-note', notes.join(' · ')));
      step.append(line);
    }
    return step;
  }));
  return box;
}

interface RuleAction { label: string; tip: string; run: () => void }

/** 在顶层打开，避免详情栏的滚动容器裁掉菜单。只在展开时创建操作项。 */
export function ruleActionMenu(actions: () => RuleAction[]): HTMLElement {
  const wrap = cardNode('span', 'rule-menu');
  const trigger = document.createElement('button');
  trigger.type = 'button';
  trigger.className = 'rule-menu-btn';
  trigger.textContent = '⋯';
  trigger.title = '规则操作';
  trigger.setAttribute('aria-label', trigger.title);
  trigger.setAttribute('aria-haspopup', 'menu');
  trigger.setAttribute('aria-expanded', 'false');
  const pop = cardNode('span', 'rule-menu-pop');
  pop.setAttribute('role', 'menu');
  pop.setAttribute('aria-label', trigger.title);
  pop.setAttribute('popover', 'manual');
  pop.hidden = true;
  wrap.append(trigger, pop);

  const close = (): void => {
    if (pop.hidden) return;
    document.removeEventListener('click', outside, true);
    document.removeEventListener('scroll', close, true);
    window.removeEventListener('resize', close);
    if (pop.isConnected) pop.hidePopover?.();
    pop.hidden = true;
    pop.replaceChildren();
    trigger.setAttribute('aria-expanded', 'false');
  };
  const outside = (event: Event): void => { if (!wrap.contains(event.target as Node)) close(); };
  const open = (last = false): void => {
    const items = actions().map(({ label, tip, run }) => {
      const item = document.createElement('button');
      item.type = 'button';
      item.className = 'rule-menu-item';
      item.setAttribute('role', 'menuitem');
      item.textContent = label;
      item.title = tip;
      item.addEventListener('click', () => { close(); trigger.focus(); run(); });
      return item;
    });
    if (!items.length) return;
    pop.replaceChildren(...items);
    pop.hidden = false;
    pop.showPopover?.();
    const rect = trigger.getBoundingClientRect();
    const left = Math.min(rect.right, window.innerWidth - 4) - pop.offsetWidth;
    const top = rect.bottom + 4 + pop.offsetHeight <= window.innerHeight ? rect.bottom + 4 : rect.top - 4 - pop.offsetHeight;
    pop.style.left = Math.max(4, left) + 'px';
    pop.style.top = Math.max(4, top) + 'px';
    trigger.setAttribute('aria-expanded', 'true');
    items[last ? items.length - 1 : 0].focus({ preventScroll: true });
    document.addEventListener('click', outside, true);
    document.addEventListener('scroll', close, true);
    window.addEventListener('resize', close);
  };
  trigger.addEventListener('click', () => { if (pop.hidden) open(); else close(); });
  wrap.addEventListener('focusout', (e) => { if (!wrap.contains(e.relatedTarget as Node | null)) close(); });
  wrap.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !pop.hidden) {
      e.preventDefault(); close(); trigger.focus();
    } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const up = e.key === 'ArrowUp';
      if (pop.hidden) { open(up); return; }
      const items = Array.from(pop.querySelectorAll('button'));
      const i = items.indexOf(e.target as HTMLButtonElement);
      items[(i + (up ? -1 : 1) + items.length) % items.length]?.focus();
    }
  });
  return wrap;
}
