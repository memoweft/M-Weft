/* Shared model label presentation; CSS handles natural ellipsis without ResizeObserver feedback loops. */
globalThis.WeftModelLabel = (label, name) => {
    const raw = String(name || '');
    if (label.dataset.modelName === raw && label.textContent) return;
    label.dataset.modelName = raw;
    label.title = raw;
    let value = raw.trim();
    let prev = '';
    while (value && value !== prev) {
        prev = value;
        value = value.replace(/^(?:会话固定|自动选择|默认模型|无限制主力|本机模型|云端模型)\s*[·•]\s*/, '');
    }
    value = value.replace(/\s*[·•]\s*(?:电脑云端|本机|云端)$/, '').trim();
    label.textContent = value || raw;
};
