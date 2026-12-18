/* Desktop attachments component: paint data, bind controls, invoke shared actions. */
globalThis.WeftUiComponents.factories.attachments = (core, ui) => {
    const thumbnails = new Map();
    const phone = () => globalThis.WeftPhoneUnify?.isPhone() === true;
    const canObjectUrl = () => typeof URL?.createObjectURL === 'function';
    function clearThumbnails(keep = new Set()) {
        for (const [id, value] of thumbnails) {
            if (!keep.has(id)) {
                if (typeof URL?.revokeObjectURL === 'function') URL.revokeObjectURL(value.url);
                thumbnails.delete(id);
            }
        }
    }
    const releaseThumbnails = () => clearThumbnails();
    globalThis.addEventListener?.('pagehide', releaseThumbnails);
    function ensureThumbnail(item) {
        if (!canObjectUrl()) return null;
        let value = thumbnails.get(item.attachmentId);
        if (value && value.file !== item.file) {
            if (typeof URL?.revokeObjectURL === 'function') URL.revokeObjectURL(value.url);
            thumbnails.delete(item.attachmentId);
            value = null;
        }
        if (!value) {
            value = { file: item.file, url: URL.createObjectURL(item.file) };
            thumbnails.set(item.attachmentId, value);
        }
        return value;
    }
    function paintPhoneAttachmentState(message) {
        if (!phone()) return;
        const uploading = !!core.state.attachmentUpload;
        const failed = !uploading && /未完成|不足|超过|未通过|失败/.test(message || '');
        for (const row of ui.byId('attachment-draft-list').children) {
            row.classList.toggle('is-uploading', uploading); row.classList.toggle('is-failed', failed);
            const state = row.querySelector('small');
            if (state) state.textContent = uploading ? '正在上传…' : failed ? '发送未完成 · 可重试' : row.dataset.fileSize;
        }
    }
    function paintAttachmentStatus(message) {
        const status = ui.byId('attachment-status');
        status.textContent = message;
        status.hidden = !message;
        paintPhoneAttachmentState(message);
    }
    function renderAttachmentDrafts() {
        const drafts = core.state.activeChatSource === 'desktop' ? core.currentAttachmentDrafts() : [];
        const root = ui.byId('composer-attachments');
        const list = ui.byId('attachment-draft-list');
        const isPhone = phone();
        const imageDrafts = drafts.filter(item => /^image\//.test(item.contentType));
        clearThumbnails(new Set(imageDrafts.map(item => item.attachmentId)));
        const galleryItems = imageDrafts.map(item => ({
            attachmentId: item.attachmentId,
            url: ensureThumbnail(item)?.url || '',
            name: item.file.name,
        })).filter(entry => entry.url);
        list.replaceChildren();
        for (const item of drafts) {
            const isImage = /^image\//.test(item.contentType);
            const row = ui.element('div', 'attachment-draft');
            const remove = ui.element('button', 'attachment-remove icon-button');
            remove.append(WeftIcons.create('deny', isImage && !isPhone ? 12 : 16));
            remove.type = 'button';
            remove.disabled = !!core.state.attachmentUpload;
            remove.setAttribute('aria-label', `移除${isImage ? '图片' : '文件'} ${item.file.name}`);
            remove.title = isImage ? '移除图片' : `移除文件 ${item.file.name}`;
            remove.addEventListener('click', (event) => {
                event.stopPropagation();
                core.removeAttachmentDraft(item.attachmentId);
            });
            if (isImage) {
                const thumb = ensureThumbnail(item);
                row.classList.add('has-image');
                row.dataset.fileSize = core.originalFileSize(item.file.size);
                const oversized = item.file.size > core.sharedImageBytes;
                if (oversized) row.classList.add('is-oversized');
                const preview = ui.element('button', 'attachment-preview-trigger');
                preview.type = 'button';
                preview.setAttribute('aria-label', `预览待发送图片 ${item.file.name}`);
                preview.title = oversized ? '图片超过模型大小限制，点击预览大图' : '点击预览大图';
                if (thumb) {
                    const image = ui.element('img', 'attachment-draft-image');
                    image.src = thumb.url;
                    image.alt = item.file.name;
                    preview.append(image);
                    image.addEventListener('error', () => {
                        image.remove();
                        row.classList.remove('has-image');
                        preview.prepend(WeftIcons.create('file', 22));
                    });
                } else {
                    preview.append(WeftIcons.create('file', 22));
                }
                if (isPhone) {
                    const copy = ui.element('span', 'attachment-draft-copy');
                    copy.append(ui.element('strong', '', item.file.name), ui.element('small', '', `${core.originalFileSize(item.file.size)} · ${core.attachmentHint(item)}`));
                    preview.append(copy);
                }
                preview.onclick = () => {
                    const idx = Math.max(0, galleryItems.findIndex(entry => entry.attachmentId === item.attachmentId));
                    if (galleryItems.length) {
                        WeftContent.openGallery(galleryItems, idx, preview, isPhone ? { phone: true } : {
                            onAnnotate: (file, annotatedItem) => {
                                const targetId = annotatedItem?.attachmentId || item.attachmentId;
                                if (targetId) core.removeAttachmentDraft(targetId);
                                core.addAttachmentFiles([file]);
                                ui.toast?.('已替换为标记后的图片');
                            },
                        });
                    }
                };
                row.append(preview, remove);
            } else {
                const copy = ui.element('span', 'attachment-draft-copy');
                copy.append(ui.element('strong', '', item.file.name), ui.element('small', '', isPhone ? `${core.originalFileSize(item.file.size)} · ${core.attachmentHint(item)}` : core.originalFileSize(item.file.size)));
                const icon = WeftIcons.create('file', isPhone ? 24 : 16);
                icon.classList.add('attachment-draft-icon');
                if (isPhone) {
                    row.dataset.fileSize = core.originalFileSize(item.file.size);
                    row.title = `${item.file.name} · ${core.attachmentHint(item)}`;
                    const preview = ui.element('button', 'attachment-preview-trigger');
                    preview.type = 'button';
                    preview.setAttribute('aria-label', `预览待发送文件 ${item.file.name}`);
                    preview.append(icon, copy);
                    preview.onclick = () => WeftPhoneFiles.open({ name: item.file.name, trigger: preview, getBlob: async () => item.file });
                    row.append(preview, remove);
                } else {
                    row.classList.add('is-file');
                    row.title = `${item.file.name} · ${core.originalFileSize(item.file.size)} · ${core.attachmentHint(item)}`;
                    row.append(icon, copy, remove);
                }
            }
            list.append(row);
        }
        root.hidden = drafts.length === 0 && !core.state.attachmentStatus;
        ui.paintAttachmentStatus(core.state.attachmentStatus);
        ui.syncPhoneComposer?.();
    }
    return { paintAttachmentStatus, renderAttachmentDrafts, disposeAttachmentDraftView() { clearThumbnails(); globalThis.removeEventListener?.('pagehide', releaseThumbnails); } };
};
