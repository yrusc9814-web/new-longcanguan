import type { KitchenAiClient } from './ai-client.js';

export interface AiConfigModalDeps {
  readonly client: KitchenAiClient;
  readonly onConfigChanged: () => void;
  readonly toast: (message: string, tone?: string) => void;
}

function el<T extends HTMLElement = HTMLElement>(id: string): T | null {
  return typeof document !== 'undefined' ? (document.getElementById(id) as T | null) : null;
}

function setIcon(button: HTMLElement | null, iconName: string, size = 16): void {
  if (!button) return;
  const span = document.createElement('span');
  span.setAttribute('data-dafan-icon', iconName);
  span.setAttribute('data-dafan-icon-size', String(size));
  span.setAttribute('aria-hidden', 'true');
  button.replaceChildren(span);
  (window as unknown as { DafanIcons?: { mount?: (root?: Element) => void } }).DafanIcons?.mount?.(
    button,
  );
}

export function createAiConfigModalController(deps: AiConfigModalDeps) {
  let fetchedModels: string[] = [];
  let filterKeyword = '';
  let fetchController: AbortController | null = null;
  let testController: AbortController | null = null;
  let wired = false;

  function setResult(text: string, kind: '' | 'ok' | 'err' | 'pending' = ''): void {
    const node = el('aiCfgTestResult');
    if (!node) return;
    node.className = `ai-config-result${kind ? ` ${kind}` : ''}`;
    node.textContent = text;
  }

  function abortRequests(): void {
    if (fetchController) {
      try {
        fetchController.abort();
      } catch {
        // ignore
      }
      fetchController = null;
    }
    if (testController) {
      try {
        testController.abort();
      } catch {
        // ignore
      }
      testController = null;
    }
    const fetchBtn = el<HTMLButtonElement>('aiCfgFetchBtn');
    if (fetchBtn) {
      fetchBtn.disabled = false;
      fetchBtn.textContent = '获取模型';
    }
    const testBtn = el<HTMLButtonElement>('aiCfgTestBtn');
    if (testBtn) {
      testBtn.disabled = false;
      testBtn.textContent = '测试连接';
    }
  }

  function renderModelList(): void {
    const listEl = el('aiCfgModelList');
    const modelInput = el<HTMLInputElement>('aiCfgModel');
    if (!listEl || !modelInput) return;
    const kw = filterKeyword.trim().toLowerCase();
    const visible = fetchedModels
      .filter((id) => Boolean(id) && (!kw || id.toLowerCase().includes(kw)))
      .slice(0, 500);
    if (!visible.length) {
      listEl.hidden = true;
      listEl.replaceChildren();
      return;
    }
    const selected = modelInput.value.trim();
    const frag = document.createDocumentFragment();
    for (const id of visible) {
      const on = id === selected;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `ai-cfg-model-item${on ? ' is-selected' : ''}`;
      btn.dataset.model = id;
      const nameSpan = document.createElement('span');
      nameSpan.className = 'ai-cfg-model-name';
      nameSpan.textContent = id;
      btn.append(nameSpan);
      if (on) {
        const check = document.createElement('span');
        check.className = 'ai-cfg-model-check';
        check.textContent = '✓';
        btn.append(check);
      }
      btn.addEventListener('click', () => {
        modelInput.value = id;
        filterKeyword = '';
        renderModelList();
      });
      frag.append(btn);
    }
    listEl.hidden = false;
    listEl.replaceChildren(frag);
  }

  function invalidateFetchedModels(): void {
    fetchedModels = [];
    filterKeyword = '';
    renderModelList();
    deps.client.saveConfig({ fetchedModels: [] });
  }

  function wire(): void {
    if (wired) return;
    const modal = el('modalAiConfig');
    if (!modal) return;
    wired = true;

    const baseInput = el<HTMLInputElement>('aiCfgBaseUrl');
    const keyInput = el<HTMLInputElement>('aiCfgKey');
    const modelInput = el<HTMLInputElement>('aiCfgModel');
    const keyToggle = el<HTMLButtonElement>('aiCfgKeyToggle');
    const fetchBtn = el<HTMLButtonElement>('aiCfgFetchBtn');
    const testBtn = el<HTMLButtonElement>('aiCfgTestBtn');
    const clearBtn = el<HTMLButtonElement>('aiCfgClearBtn');
    const saveBtn = el<HTMLButtonElement>('aiCfgSaveBtn');

    if (baseInput && !baseInput.placeholder) {
      baseInput.placeholder = deps.client.DEFAULT_BASE_URL;
    }
    baseInput?.addEventListener('input', invalidateFetchedModels);
    keyInput?.addEventListener('input', invalidateFetchedModels);
    modelInput?.addEventListener('input', () => {
      filterKeyword = modelInput.value || '';
      renderModelList();
    });

    keyToggle?.addEventListener('click', () => {
      if (!keyInput) return;
      const show = keyInput.type === 'password';
      keyInput.type = show ? 'text' : 'password';
      setIcon(keyToggle, show ? 'eye-off' : 'eye', 16);
      keyToggle.setAttribute('aria-label', show ? '隐藏密钥' : '显示密钥');
    });

    fetchBtn?.addEventListener('click', () => {
      if (!baseInput || !keyInput || !modelInput) return;
      const baseUrl = baseInput.value.trim();
      const apiKey = keyInput.value.trim();
      if (!baseUrl || !deps.client.isValidBaseUrl(baseUrl)) {
        setResult('请先填写正确的 Base URL', 'err');
        return;
      }
      if (!apiKey) {
        setResult('请先填写 API Key', 'err');
        return;
      }
      if (fetchController) {
        try {
          fetchController.abort();
        } catch {
          // ignore
        }
      }
      const ctrl = new AbortController();
      fetchController = ctrl;
      fetchBtn.disabled = true;
      fetchBtn.textContent = '获取中…';
      setResult('正在获取模型…', 'pending');

      void deps.client
        .fetchModels({ baseUrl, apiKey }, { signal: ctrl.signal })
        .then((res) => {
          if (fetchController === ctrl) fetchController = null;
          if (res.aborted) return;
          if (res.ok && res.models.length) {
            fetchedModels = res.models.slice();
            filterKeyword = '';
            deps.client.saveConfig({ fetchedModels: fetchedModels.slice() });
            renderModelList();
            setResult(
              `获取到 ${fetchedModels.length} 个模型${res.filtered ? '（已隐藏非对话模型）' : ''}`,
              'ok',
            );
            if (!modelInput.value.trim()) modelInput.focus();
          } else if (res.ok) {
            fetchedModels = [];
            filterKeyword = '';
            renderModelList();
            setResult('未获取到模型，可直接在输入框手输模型名称', 'err');
            modelInput.focus();
          } else {
            setResult(res.message || '获取模型失败，可直接在输入框手输模型名称', 'err');
            modelInput.focus();
          }
        })
        .catch((err: unknown) => {
          if (fetchController === ctrl) fetchController = null;
          if (err instanceof Error && err.name === 'AbortError') return;
          setResult(
            err instanceof Error ? err.message : '获取模型失败，可直接在输入框手输模型名称',
            'err',
          );
          modelInput.focus();
        })
        .finally(() => {
          if (fetchController === ctrl) fetchController = null;
          fetchBtn.disabled = false;
          fetchBtn.textContent = '获取模型';
        });
    });

    testBtn?.addEventListener('click', () => {
      if (!baseInput || !keyInput || !modelInput) return;
      const baseUrl = baseInput.value.trim();
      const apiKey = keyInput.value.trim();
      const model = modelInput.value.trim();
      if (!apiKey) {
        setResult('请先填写 API Key', 'err');
        return;
      }
      if (!baseUrl || !deps.client.isValidBaseUrl(baseUrl)) {
        setResult('请先填写正确的 Base URL', 'err');
        return;
      }
      if (!model) {
        setResult('请先获取或输入模型名称', 'err');
        modelInput.focus();
        return;
      }
      if (testController) {
        try {
          testController.abort();
        } catch {
          // ignore
        }
      }
      const ctrl = new AbortController();
      testController = ctrl;
      testBtn.disabled = true;
      testBtn.textContent = '测试中…';
      setResult('正在测试连接…', 'pending');

      void deps.client
        .testConnection({ baseUrl, apiKey, model }, { signal: ctrl.signal })
        .then((res) => {
          if (testController !== ctrl) return;
          testController = null;
          setResult(`${res.ok ? '✓ ' : '✗ '}${res.message}`, res.ok ? 'ok' : 'err');
        })
        .catch((err: unknown) => {
          if (testController !== ctrl) return;
          testController = null;
          setResult(`✗ ${err instanceof Error ? err.message : '测试失败'}`, 'err');
        })
        .finally(() => {
          if (testController === ctrl) testController = null;
          testBtn.disabled = false;
          testBtn.textContent = '测试连接';
        });
    });

    clearBtn?.addEventListener('click', () => {
      abortRequests();
      const cleared = deps.client.clearConfig();
      if (baseInput) baseInput.value = cleared.baseUrl;
      if (keyInput) {
        keyInput.value = '';
        keyInput.type = 'password';
      }
      if (keyToggle) {
        setIcon(keyToggle, 'eye', 16);
        keyToggle.setAttribute('aria-label', '显示密钥');
      }
      if (modelInput) modelInput.value = '';
      fetchedModels = [];
      filterKeyword = '';
      renderModelList();
      setResult('已清除配置', 'ok');
      deps.onConfigChanged();
    });

    saveBtn?.addEventListener('click', () => {
      if (!baseInput || !keyInput || !modelInput) return;
      const baseUrl = baseInput.value.trim();
      const apiKey = keyInput.value.trim();
      const model = modelInput.value.trim();
      if (!apiKey) {
        setResult('请先填写 API Key', 'err');
        return;
      }
      if (!model) {
        setResult('请先获取或输入模型名称', 'err');
        modelInput.focus();
        return;
      }
      if (!baseUrl || !deps.client.isValidBaseUrl(baseUrl)) {
        setResult('请先填写正确的 Base URL', 'err');
        return;
      }
      deps.client.saveConfig({ baseUrl, apiKey, model, fetchedModels: fetchedModels.slice() });
      abortRequests();
      (window as unknown as { BentoModal?: { close?: (force?: boolean) => void } }).BentoModal?.close?.(
        true,
      );
      deps.onConfigChanged();
      deps.toast('已保存 AI 接口配置', 'success');
    });
  }

  function setup(): void {
    wire();
    const cfg = deps.client.getConfig();
    fetchedModels = cfg.fetchedModels.slice();
    filterKeyword = '';
    const baseInput = el<HTMLInputElement>('aiCfgBaseUrl');
    const keyInput = el<HTMLInputElement>('aiCfgKey');
    const modelInput = el<HTMLInputElement>('aiCfgModel');
    const keyToggle = el<HTMLButtonElement>('aiCfgKeyToggle');
    if (baseInput) {
      baseInput.placeholder = deps.client.DEFAULT_BASE_URL;
      baseInput.value = cfg.baseUrl;
    }
    if (keyInput) {
      keyInput.value = cfg.apiKey;
      keyInput.type = 'password';
    }
    if (keyToggle) {
      setIcon(keyToggle, 'eye', 16);
      keyToggle.setAttribute('aria-label', '显示密钥');
    }
    if (modelInput) modelInput.value = cfg.model;
    setResult('', '');
    renderModelList();
  }

  function open(): void {
    const modalApi = (window as unknown as { BentoModal?: { open?: (name: string) => void } })
      .BentoModal;
    if (modalApi?.open) {
      modalApi.open('aiConfig');
    } else {
      setup();
      el('modalAiConfig')?.classList.remove('hidden');
    }
  }

  return {
    setup,
    open,
    onClose: abortRequests,
    abortRequests,
  };
}
