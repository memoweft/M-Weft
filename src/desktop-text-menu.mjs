import { Menu, clipboard, shell } from 'electron';

export function attachWindowsTextMenu(window) {
  if (process.platform !== 'win32') return;
  window.webContents.on('context-menu', (event, { isEditable, selectionText, editFlags, linkURL, linkText }) => {
    const items = isEditable ? [
      { role: 'undo', label: '撤销', enabled: editFlags.canUndo },
      { role: 'redo', label: '重做', enabled: editFlags.canRedo },
      { type: 'separator' },
      { role: 'cut', label: '剪切', enabled: editFlags.canCut },
      { role: 'copy', label: '复制', enabled: editFlags.canCopy },
      { role: 'paste', label: '粘贴', enabled: editFlags.canPaste },
      { role: 'delete', label: '删除', enabled: editFlags.canDelete },
      { type: 'separator' },
      { role: 'selectAll', label: '全选', enabled: editFlags.canSelectAll },
    ] : [];
    if (!isEditable) {
      if (selectionText && editFlags.canCopy) items.push({ role: 'copy', label: '复制' });
      if (typeof linkURL === 'string' && /^https?:\/\//i.test(linkURL)) {
        if (items.length) items.push({ type: 'separator' });
        items.push({ label: '在系统浏览器打开', click: () => { void shell.openExternal(linkURL).catch(() => {}); } });
        items.push({ label: '复制链接地址', click: () => { clipboard.writeText(linkURL); } });
        if (typeof linkText === 'string' && linkText.trim()) {
          items.push({ label: '复制链接文字', click: () => { clipboard.writeText(linkText.trim()); } });
        }
      }
    }
    if (!items.length) return;
    event.preventDefault();
    Menu.buildFromTemplate(items).popup({ window });
  });
}
