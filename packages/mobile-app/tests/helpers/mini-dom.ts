/**
 * 极简 DOM 夹具：只为 M4-1 家庭云设置 adapter 的测试提供
 * classList / dataset / textContent / append / replaceChildren / 事件派发。
 *
 * 不引入 jsdom（仓库没有该依赖），也不尝试模拟布局/选择器引擎。
 */

type Listener = (event: MiniEvent) => void;

export interface MiniEvent {
  readonly type: string;
  readonly target: MiniElement;
  readonly currentTarget: MiniElement;
  defaultPrevented: boolean;
  preventDefault(): void;
}

export class MiniClassList {
  private readonly values = new Set<string>();

  add(...names: string[]): void {
    for (const name of names) if (name) this.values.add(name);
  }

  remove(...names: string[]): void {
    for (const name of names) this.values.delete(name);
  }

  contains(name: string): boolean {
    return this.values.has(name);
  }

  toggle(name: string, force?: boolean): boolean {
    if (force === true) {
      this.values.add(name);
      return true;
    }
    if (force === false) {
      this.values.delete(name);
      return false;
    }
    if (this.values.has(name)) {
      this.values.delete(name);
      return false;
    }
    this.values.add(name);
    return true;
  }

  toArray(): string[] {
    return [...this.values];
  }
}

export class MiniElement {
  readonly classList = new MiniClassList();
  readonly dataset: Record<string, string> = {};
  readonly children: MiniElement[] = [];
  readonly listeners = new Map<string, Listener[]>();
  readonly attributes = new Map<string, string>();
  readonly style: Record<string, string> = {};
  parentElement: MiniElement | null = null;
  id = '';
  className = '';
  value = '';
  type = '';
  maxLength = -1;
  disabled = false;
  onclick: ((event: MiniEvent) => void) | null = null;
  private text = '';

  readonly tagName: string;

  constructor(tagName: string) {
    this.tagName = tagName.toUpperCase();
  }

  get textContent(): string {
    if (this.children.length === 0) return this.text;
    return this.children.map((child) => child.textContent).join('');
  }

  set textContent(value: string) {
    this.text = value == null ? '' : String(value);
    this.children.length = 0;
  }

  append(...nodes: (MiniElement | string)[]): void {
    for (const node of nodes) {
      if (typeof node === 'string') {
        const textNode = new MiniElement('#text');
        textNode.textContent = node;
        textNode.parentElement = this;
        this.children.push(textNode);
      } else {
        node.parentElement = this;
        this.children.push(node);
      }
    }
  }

  appendChild(node: MiniElement): MiniElement {
    this.append(node);
    return node;
  }

  replaceChildren(...nodes: MiniElement[]): void {
    this.text = '';
    this.children.length = 0;
    this.append(...nodes);
  }

  addEventListener(type: string, listener: Listener): void {
    const list = this.listeners.get(type) ?? [];
    list.push(listener);
    this.listeners.set(type, list);
  }

  removeEventListener(type: string, listener: Listener): void {
    const list = this.listeners.get(type);
    if (!list) return;
    this.listeners.set(
      type,
      list.filter((entry) => entry !== listener),
    );
  }

  dispatchEvent(event: MiniEvent): boolean {
    this.onclick?.(event);
    for (const listener of this.listeners.get(event.type) ?? []) listener(event);
    return !event.defaultPrevented;
  }

  dispatch(type: string): MiniEvent {
    const event: MiniEvent = {
      type,
      target: this,
      currentTarget: this,
      defaultPrevented: false,
      preventDefault() {
        this.defaultPrevented = true;
      },
    };
    this.dispatchEvent(event);
    return event;
  }

  click(): void {
    if (this.disabled) return;
    this.dispatch('click');
  }

  /** 模拟用户输入：按 maxLength 截断后派发 input 事件。 */
  typeText(value: string): void {
    const text = String(value);
    this.value = this.maxLength > 0 ? text.slice(0, this.maxLength) : text;
    this.dispatch('input');
  }

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, String(value));
    if (name === 'id') this.id = String(value);
    if (name === 'class') this.className = String(value);
    if (name.startsWith('data-')) this.dataset[dataKey(name)] = String(value);
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }

  removeAttribute(name: string): void {
    this.attributes.delete(name);
  }

  focus(): void {
    // 测试不需要真实焦点。
  }

  select(): void {
    // textarea 复制回退路径。
  }

  remove(): void {
    const parent = this.parentElement;
    if (!parent) return;
    parent.children.splice(parent.children.indexOf(this), 1);
    this.parentElement = null;
  }

  querySelector(): MiniElement | null {
    return null;
  }

  querySelectorAll(): MiniElement[] {
    return [];
  }
}

function dataKey(name: string): string {
  return name
    .slice('data-'.length)
    .replace(/-([a-z])/g, (_, letter: string) => letter.toUpperCase());
}

export interface MiniDocument {
  readonly readyState: string;
  readonly body: MiniElement;
  readonly head: MiniElement;
  readonly documentElement: MiniElement;
  readonly activeElement: MiniElement | null;
  readonly byId: Map<string, MiniElement>;
  getElementById(id: string): MiniElement | null;
  createElement(tagName: string): MiniElement;
  createElementNS(_namespace: string, tagName: string): MiniElement;
  createDocumentFragment(): MiniElement;
  addEventListener(): void;
  removeEventListener(): void;
  querySelector(): MiniElement | null;
  querySelectorAll(): MiniElement[];
  execCommand(): boolean;
}

export function createMiniDocument(): MiniDocument {
  const byId = new Map<string, MiniElement>();
  const documentStub: MiniDocument = {
    readyState: 'loading',
    body: new MiniElement('body'),
    head: new MiniElement('head'),
    documentElement: new MiniElement('html'),
    activeElement: null,
    byId,
    getElementById: (id) => byId.get(id) ?? null,
    createElement: (tagName) => new MiniElement(tagName),
    createElementNS: (_namespace, tagName) => new MiniElement(tagName),
    createDocumentFragment: () => new MiniElement('#fragment'),
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    querySelector: () => null,
    querySelectorAll: () => [],
    execCommand: () => true,
  };
  return documentStub;
}

/** 把节点挂到 document 的 id 表，返回节点本身。 */
export function mount(documentStub: MiniDocument, id: string, tagName = 'div'): MiniElement {
  const node = new MiniElement(tagName);
  node.id = id;
  documentStub.byId.set(id, node);
  return node;
}
