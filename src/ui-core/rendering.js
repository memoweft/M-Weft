/* Shared content presentation. The host alone resolves file identities and provenance. */
(() => {
  const node = (tag, cls = '', text = '') => { const el = document.createElement(tag); el.className = cls; el.textContent = text; return el; };
  const action = (name, callback, icon) => {
    const el = node('button', 'render-action', name); el.type = 'button'; el.setAttribute('aria-label', name);
    if (icon && globalThis.WeftIcons) el.prepend(WeftIcons.create(icon, 16));
    el.addEventListener('click', callback); return el;
  };
  let id = 0, diagramModule, diagramQueue = Promise.resolve(), gallery;
  const diagramViews = new Set();
  const pendingDiagrams = new Map();
  const script = globalThis.document?.currentScript?.src || globalThis.location?.href;
  const lazyUrl = script ? new URL(script.startsWith('file:')?'../personal-access-ui/render-vendor/mermaid.js':'../render-vendor/mermaid.js', script).href : null;
  const lineCount = text => String(text).replace(/\n$/, '').split('\n').length;
  const collapsed = text => lineCount(text) > 30;
  function tableCopy(rows, format = 'markdown', alignments = []) {
    if (format === 'csv') return rows.map(row => row.map(cell => `"${String(cell).replace(/"/g, '""')}"`).join(',')).join('\r\n');
    const line = row => '| ' + row.map(cell => String(cell).replace(/\|/g, '\\|').replace(/\r?\n/g, '<br>')).join(' | ') + ' |';
    return rows.length ? [line(rows[0]), line(rows[0].map((_,i) => ({left:':---',center:':---:',right:'---:'})[alignments[i]] || '---')), ...rows.slice(1).map(line)].join('\n') : '';
  }
  async function copy(button, text, options) {
    const before = button.textContent;
    try { await (options.copy ? options.copy(text) : navigator.clipboard.writeText(text)); button.textContent = '已复制'; }
    catch { button.textContent = '复制失败，请选择文字'; }
    clearTimeout(button._feedback); button._feedback = setTimeout(() => { if (button.isConnected) button.textContent = before; }, 1800);
  }
  function codeBlock(pre, options) {
    const code = pre.querySelector('code'); if (!code) return;
    const source = code.textContent, language = pre.dataset.language || 'text';
    const block = node('section', 'render-code'), head = node('div', 'render-code-head'), controls = node('div', 'render-code-actions');
    block.dataset.language = language; pre.replaceWith(block); block.append(head, pre);
    head.append(node('span', 'render-language', language), controls);
    const wrap = action('自动换行', () => { const enabled = block.classList.toggle('is-wrapped'); wrap.setAttribute('aria-pressed', String(enabled)); });
    wrap.setAttribute('aria-pressed', 'false');
    const button = action('复制代码', () => void copy(button, code.textContent, options), 'copy'); controls.append(wrap, button);
    const fold = action(`展开全部（${lineCount(source)} 行）`, () => { const closed = block.classList.toggle('is-collapsed'); fold.textContent = closed ? `展开全部（${lineCount(code.textContent)} 行）` : '收起代码'; fold.setAttribute('aria-label',fold.textContent); fold.setAttribute('aria-expanded', String(!closed)); });
    fold.classList.add('render-code-fold'); fold.setAttribute('aria-expanded', 'false'); fold.hidden = !collapsed(source); block.classList.toggle('is-collapsed', collapsed(source)); block.append(fold);
    block._update = fresh => {
      const next = fresh.querySelector('code'); if (code.innerHTML !== next.innerHTML) { const before=code.textContent; code.innerHTML = next.innerHTML; if(block.closest('.reply-streaming')) globalThis.WeftReplyMotion?.fragment(code,before); }
      fold.hidden = !collapsed(next.textContent); if (!collapsed(next.textContent)) block.classList.remove('is-collapsed');
      if (block.classList.contains('is-collapsed')) fold.textContent = `展开全部（${lineCount(next.textContent)} 行）`;
    };
    if (language === 'mermaid') diagram(block, code, options);
    return block;
  }
  function diagram(block, code) {
    const view = node('div', 'render-diagram'), status = node('p', 'render-status', '图表正在准备…'); status.setAttribute('role', 'status');
    block.classList.add('render-mermaid'); view.append(status); block.append(view); block.querySelector('pre').hidden = true;
    let userSource=false;
    const toggle = action('看源码', () => { const source = !block.classList.contains('is-source');userSource=source; block.classList.toggle('is-source', source); block.querySelector('pre').hidden = !source; view.hidden = source; toggle.textContent = source ? '看图' : '看源码'; toggle.setAttribute('aria-label',toggle.textContent); toggle.setAttribute('aria-pressed', String(source)); });
    toggle.setAttribute('aria-pressed', 'false'); toggle.classList.add('render-diagram-toggle'); block.querySelector('.render-code-actions').append(toggle);
    const updateCode = block._update;
    let revision = 0, visible = false;
    const paint = () => {
      const ticket = ++revision, source = code.textContent;
      diagramQueue = diagramQueue.catch(() => {}).then(async () => {
        if (!block.isConnected || ticket !== revision) return;
        try {
          diagramModule ||= import(lazyUrl);
          const module = await diagramModule, css = getComputedStyle(block);
          const colors = {surface: css.getPropertyValue('--surface').trim(), ink: css.getPropertyValue('--ink').trim(), line: css.getPropertyValue('--line').trim(), font: css.fontFamily};
          const svg = await module.render(source, colors);
          if (block.isConnected && ticket === revision) {
            if(view._url)URL.revokeObjectURL(view._url);
            view._url=URL.createObjectURL(new Blob([svg],{type:'image/svg+xml'}));diagramViews.add(view);
            const image=node('img');image.alt='Mermaid 图表';image.src=view._url;view.replaceChildren(image);block.classList.remove('diagram-failed');
            block.classList.toggle('is-source',userSource);block.querySelector('pre').hidden=!userSource;view.hidden=userSource;toggle.textContent=userSource?'看图':'看源码';toggle.setAttribute('aria-label',toggle.textContent);toggle.setAttribute('aria-pressed',String(userSource));
          }
        } catch {
          diagramModule=null;
          if (ticket !== revision) return;
          block.classList.add('diagram-failed', 'is-source'); block.querySelector('pre').hidden = false;
          view.hidden = false; view.replaceChildren(node('p', 'render-status', '图表暂时无法绘制，已保留源码。')); toggle.textContent = '重试看图';toggle.setAttribute('aria-label',toggle.textContent);
        }
      });
    };
    const observer = typeof IntersectionObserver === 'function' ? new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) { visible = true; observer.disconnect(); pendingDiagrams.delete(block); paint(); }
      else if (!block.isConnected) {observer.disconnect();pendingDiagrams.delete(block);}
    }) : null;
    if (observer) {pendingDiagrams.set(block,observer);observer.observe(block);} else { visible = true; requestAnimationFrame(paint); }
    block._update = fresh => { updateCode(fresh); if (visible) paint(); };
    block._theme = paint;
    toggle.addEventListener('click', () => { if (block.classList.contains('diagram-failed')) paint(); });
  }
  function enhance(content, options = {}) {
    for (const pre of content.querySelectorAll('pre')) if (!pre.closest('.render-code')) codeBlock(pre, options);
    for (const scroll of content.querySelectorAll('.table-scroll')) {
      if (scroll.dataset.enhanced) continue; scroll.dataset.enhanced = 'true'; scroll.tabIndex = 0;
      scroll.setAttribute('role','region'); scroll.setAttribute('aria-label','表格，可横向滚动');
      const controls = node('div','render-table-actions');
      for (const [format,label] of [['markdown','复制为 Markdown'],['csv','复制为 CSV']]) {
        const button = action(label, () => void copy(button, tableCopy([...scroll.querySelectorAll('tr')].map(row => [...row.cells].map(cell => cell.innerText)), format, [...scroll.querySelectorAll('thead th')].map(cell=>cell.style.textAlign)), options), 'copy'); controls.append(button);
      }
      scroll.before(controls);
    }
    const INLINE_FILE_EXT_RE = /\.(?:md|markdown|txt|pdf|docx?|xlsx?|pptx?|csv|json|ya?ml|toml|ini|log|xml|html?|css|js|mjs|cjs|ts|tsx|jsx|py|kt|java|go|rs|c|cpp|h|hpp|cs|sh|ps1|bat|sql|png|jpe?g|webp|gif|bmp|svg|zip|tar|gz)$/i;
    const encodeLocalHref = value => {
      try {
        const bytes = new TextEncoder().encode(value);
        let bin = '';
        for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
        return '#weftmate:file:' + btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
      } catch { return ''; }
    };
    for (const codeEl of [...content.querySelectorAll('code')]) {
      if (codeEl.dataset.enhanced || codeEl.closest('pre, a, button, .render-code')) continue;
      const raw = codeEl.textContent.trim();
      if (!raw || raw.length > 260 || /[\r\n\t\s<>|"?*]/.test(raw) || raw.includes('://') || raw.startsWith('#')) continue;
      const stripped = raw.replace(/(?:#L\d+(?:-L?\d+)?|:\d+(?:-\d+)?)$/i, '');
      const hasSep = /[\\/]/.test(stripped);
      const isWinAbs = /^[A-Za-z]:[\\/]/.test(stripped);
      if (!INLINE_FILE_EXT_RE.test(stripped) || (!hasSep && !isWinAbs && !/^[A-Za-z0-9_.-]+\.(?:png|jpe?g|webp|gif|bmp|svg|pdf|md|txt|csv|json|docx?|xlsx?|pptx?)$/i.test(stripped))) continue;
      const encodedHref = encodeLocalHref(raw);
      if (!encodedHref) continue;
      const link = node('a', 'local-file-link render-file-link is-code-file');
      link.href = encodedHref;
      link.title = `点击在右侧面板打开 · ${raw}`;
      const badge = globalThis.WeftIcons?.fileBadge?.(stripped);
      if (badge) link.append(badge);
      link.append(node('span', 'local-file-code-label', raw));
      codeEl.replaceWith(link);
    }
    for (const link of content.querySelectorAll('a')) {
      const known = options.pages?.find(page => page.url === link.href && page.title);
      if(known&&!link.closest('.render-citation,.render-sources,.render-source-line')&&!link.classList.contains('render-link-card')){link.classList.add('render-link-card');link.replaceChildren(node('strong','',known.title),node('small','',new URL(link.href).hostname));}
      if (link.dataset.enhanced) continue; link.dataset.enhanced = 'true';
      const href = link.getAttribute('href') || '';
      const daily=/^#weftmate:(session|library):([A-Za-z0-9_-]+)$/.exec(href);
      if(daily){link.addEventListener('click',event=>{event.preventDefault();Promise.resolve(globalThis.WeftOpenDailySource?.(daily[1],daily[2])).catch(()=>{link.setAttribute('aria-label','来源暂时无法打开，请在对话或成果库中查看');});});continue;}
      const localFile=/^#weftmate:file:([A-Za-z0-9_-]+)$/.exec(href);
      if(localFile){
        link.addEventListener('click',event=>{
          event.preventDefault();
          let decoded='';
          try{
            const b64=localFile[1].replace(/-/g,'+').replace(/_/g,'/');
            const bin=atob(b64+'='.repeat((4-b64.length%4)%4));
            decoded=new TextDecoder().decode(Uint8Array.from(bin,c=>c.charCodeAt(0)));
          }catch{}
          Promise.resolve(globalThis.WeftOpenLocalFile?.(decoded||link.textContent?.trim()||'',link)).catch(()=>{});
        });
        continue;
      }
      if (href.startsWith('#')) {
        link.addEventListener('click', event => { event.preventDefault(); const target = content.querySelector(`[id="${href.slice(1).replace(/[^\w:.-]/g,'')}"]`); target?.scrollIntoView({block:'nearest'}); }); continue;
      }
      const url = globalThis.WeftFormat?.safeLink(href); if (!url) { link.removeAttribute('href'); continue; }
      link.addEventListener('click', async event => {
        const captured=globalThis.WeftOpenCapturedSource;
        if(captured||globalThis.weftmateDesktop?.openExternal||options.openExternal){
          event.preventDefault();
          if(captured){const children=[...link.childNodes];let consumed;try{consumed=await captured(url,link);}finally{if(link.isConnected)link.replaceChildren(...children);}if(consumed)return;}
          if(options.openExternal){await options.openExternal(url);return;}
          if(globalThis.weftmateDesktop?.openExternal){await weftmateDesktop.openExternal(url);return;}
          const external=node('a');external.href=url;external.target='_blank';external.rel='noopener noreferrer';external.click();
        }
      });
      const page = options.pages?.find(page => page.url === url && page.title);
      if (page && !link.closest('.render-citation,.render-sources,.render-source-line')) { link.classList.add('render-link-card'); link.replaceChildren(node('strong','',page.title),node('small','',new URL(url).hostname)); }
    }
    for (const image of content.querySelectorAll('img')) {
      if (image.dataset.enhanced) continue; image.dataset.enhanced = 'true'; image.tabIndex = 0; image.setAttribute('role','button'); image.setAttribute('aria-label',`查看图片 ${image.alt || '图片'}`);
      const images=()=>[...content.querySelectorAll('img')].filter(img=>!img.hidden&&!img.closest('.render-diagram'));
      const open = () => openGallery(images().map(img => ({url:img.src,name:img.alt || '图片'})), images().indexOf(image), image, options);
      image.addEventListener('click',open); image.addEventListener('keydown',e=>{if(e.key==='Enter'||e.key===' '){e.preventDefault();open();}});
      image.addEventListener('error',()=>{image.hidden=true;image.after(node('span','image-unavailable',`图片加载失败 · ${image.alt || '图片'}`));});
    }
    return content;
  }
  function sourceTypography(content) {
    const blocks=[...content.children];
    const heading=blocks.find(block=>/^(出处|来源|Sources|References)[:：]?$/i.test(block.textContent.trim()) && /^(H[1-6]|P)$/.test(block.tagName));
    if(heading) {
      heading.classList.add('render-sources-heading');
      const following=blocks.slice(blocks.indexOf(heading)+1);
      const entries=following.flatMap(block=>/^(OL|UL)$/.test(block.tagName)?[...block.children]:[block]);
      following.forEach(block=>block.classList.add('render-sources'));
      entries.forEach((entry,index)=>{entry.id=`${content._renderId}-source-${index+1}`});
      for(const block of blocks.slice(0,blocks.indexOf(heading))) {
        const walker=document.createTreeWalker(block,NodeFilter.SHOW_TEXT), texts=[];
        while(walker.nextNode()) if(!walker.currentNode.parentElement.closest('a,code,pre,button'))texts.push(walker.currentNode);
        for(const text of texts) {
          const matches=[...text.data.matchAll(/\[(\d+)\]/g)].filter(match=>entries[Number(match[1])-1]);
          if(!matches.length)continue;
          const fragment=document.createDocumentFragment();let offset=0;
          for(const match of matches){fragment.append(document.createTextNode(text.data.slice(offset,match.index)));const link=node('a','render-citation',match[0]);link.href=`#${content._renderId}-source-${match[1]}`;link.setAttribute('aria-label',`查看出处 ${match[1]}`);fragment.append(link);offset=match.index+match[0].length}
          fragment.append(document.createTextNode(text.data.slice(offset)));text.replaceWith(fragment);
        }
      }
    }
    for(const paragraph of content.querySelectorAll(':scope > p'))if(/^(来源|Source)[:：]/i.test(paragraph.textContent.trim()) && paragraph.querySelector('a'))paragraph.classList.add('render-source-line');
    for(const link of content.querySelectorAll('a')){
      const txt=link.textContent.trim();
      if(/^\[?\d+\]?$/.test(txt)){link.classList.add('render-citation');continue;}
      if(!link.querySelector('.wm-file-badge') && globalThis.WeftIcons?.fileBadge){
        const href=link.getAttribute('href')||'';
        const candidate=/^file:/i.test(href)?href:(/^[A-Za-z0-9_./\\-]+\.[A-Za-z0-9]{1,8}(?:\s*#L\d+(?:-L?\d+)?)?$/i.test(txt)?txt:'');
        const badge=candidate?globalThis.WeftIcons.fileBadge(candidate):null;
        if(badge){link.classList.add('render-file-link');link.prepend(badge);}
      }
    }
  }
  function create(text, cls = 'markdown-body', options = {}) {
    const content = node('div', cls); content._renderId = `wm-${++id}`; update(content,text,options); return content;
  }
  function update(content, text, options = {}) {
    if (globalThis.WeftReplyMotion?.stream) return WeftReplyMotion.stream(content, text, options, renderUpdate);
    return renderUpdate(content, text, options);
  }
  function appendInline(previous, next) {
    // Keep selected prose and already rendered emphasis mounted while the tail
    // grows. Structural Markdown changes still go through the parser below.
    const compatible=(a,b)=>a.nodeType===b.nodeType && (a.nodeType===3 ? b.data.startsWith(a.data) :
      a.nodeType===1 && a.tagName===b.tagName && /^(P|OL|UL|LI|BLOCKQUOTE|H[1-6]|STRONG|EM|S|CODE|BR)$/.test(a.tagName) &&
      a.attributes.length===b.attributes.length && [...a.attributes].every(attr=>b.getAttribute(attr.name)===attr.value) &&
      a.childNodes.length<=b.childNodes.length && [...a.childNodes].every((child,i)=>compatible(child,b.childNodes[i])));
    if(!compatible(previous,next))return false;
    const append=(a,b)=>{if(a.nodeType===3){if(b.data.length>a.data.length)a.appendData(b.data.slice(a.data.length));}else {const count=a.childNodes.length;[...a.childNodes].forEach((child,i)=>append(child,b.childNodes[i]));a.append(...[...b.childNodes].slice(count));}};
    append(previous,next);return true;
  }
  function updateList(previous, next) {
    if (!previous || previous.tagName!==next.tagName || !/^(OL|UL)$/.test(next.tagName) || previous.attributes.length!==next.attributes.length ||
        [...next.attributes].some(attr=>previous.getAttribute(attr.name)!==attr.value)) return false;
    const old=[...previous.children], items=[...next.children];
    for (const [index,item] of items.entries()) {
      const before=old[index], source=item._listSource;
      if (!before) previous.append(item);
      else if (before._listSource!==source) {
        if (!appendInline(before,item)) before.replaceWith(item);
        else before._listSource=source;
      }
    }
    for (const item of old.slice(items.length)) item.remove();
    return true;
  }
  function renderUpdate(content, text, options = {}) {
    if (content._renderText === text) { if(options.streaming!==undefined)globalThis.WeftReplyMotion?.indicator(content,options.streaming); return content; }
    const previousText=content._renderText;
    // Ordinary single-line list items are the common long-reply case. Parse
    // only the open item/new items, never the completed hundreds above them.
    if (previousText && text.startsWith(previousText)) {
      const last=content.lastElementChild?.classList.contains('reply-indicator') ? content.lastElementChild.previousElementSibling : content.lastElementChild;
      const line=previousText.slice(previousText.lastIndexOf('\n')+1), match=/^(?:\d+[.)]|[-+*]) (.+)$/.exec(line), item=last?.lastElementChild;
      const suffix=text.slice(previousText.length);
      if (/^(OL|UL)$/.test(last?.tagName) && match && item?.tagName==='LI' && item.childNodes.length===1 && item.firstChild.nodeType===3 && item.textContent===match[1] &&
          !/[\\`*_~\[\]<>!&:/|@$]/.test(line+suffix)) {
        const template=node('div');template.innerHTML=WeftFormat.render(line+suffix,{prefix:content._renderId});
        const next=template.firstElementChild, itemSource=next?.firstElementChild?.outerHTML;
        if (template.children.length===1 && next.tagName===last.tagName && next.children.length && appendInline(item,next.firstElementChild)) {
          item._listSource=itemSource;
          for (const child of [...next.children].slice(1)) {child._listSource=child.outerHTML;last.append(child);}
          content._renderText=text;delete last._sourceHTML;delete last._renderHTML;
          if(options.streaming!==undefined)globalThis.WeftReplyMotion?.indicator(content,options.streaming);
          return content;
        }
      }
    }
    // Appending plain prose to an existing paragraph must preserve its text
    // node and selection. Markdown boundaries still use the normal parser.
    if (previousText && text.startsWith(previousText)) {
      const suffix=text.slice(previousText.length), boundary=previousText.lastIndexOf('\n\n');
      const tail=previousText.slice(boundary<0?0:boundary+2), nextTail=tail+suffix;
      const last=[...content.children].filter(el=>!el.classList.contains('reply-indicator')).at(-1);
      const plain=last?.tagName==='P' && last.children.length===0 && last.textContent===tail;
      // Incomplete Markdown prefixes can become headings/lists/links when the
      // next chunk arrives. Only prose with no such boundary takes this path.
      if (plain && suffix && !/[\n\\`*_~\[\]<>!&:/|@$.]/.test(nextTail) && !/^(?:[ \t]{4}|[ \t]{0,3}[#>+\-])/.test(nextTail)) {
        last.firstChild.appendData(suffix); content._renderText=text;
        delete last._sourceHTML; delete last._renderHTML;
        if (options.streaming!==undefined)globalThis.WeftReplyMotion?.indicator(content,options.streaming);
        return content;
      }
    }
    // A completed prefix followed by the same plain paragraph needs no reparse of
    // earlier code/table blocks. Prove both boundaries with the rendered paragraph;
    // Markdown, references, open fences and new blocks keep the full parser path.
    const boundary=text.lastIndexOf('\n\n'), previousBoundary=previousText?.lastIndexOf('\n\n');
    if(globalThis.WeftFormat?.render && boundary>=0 && previousBoundary===boundary && text.slice(0,boundary)===previousText.slice(0,boundary)) {
      const last=[...content.children].filter(el=>!el.classList.contains('reply-indicator')).at(-1), tail=text.slice(boundary+2), before=previousText.slice(boundary+2);
      if(last?.tagName==='P' && last.textContent===before) {
        const template=node('div');template.innerHTML=WeftFormat.render(tail,{prefix:content._renderId,highlightCache:content._highlightCache});
        const next=template.firstElementChild;
        if(template.children.length===1 && next.tagName==='P' && next.children.length===0 && next.textContent===tail) {
          const beforeHTML=next.outerHTML;
          if(last.firstChild?.nodeType===3 && last.childNodes.length===1)last.firstChild.data=tail;
          else last.textContent=tail;
          last._sourceHTML=beforeHTML;delete last._renderHTML;content._renderText=text;
          const streaming=options.streaming===true || options.streaming!==false && content.classList.contains('reply-streaming');
          if(streaming && !options.motionFrame)globalThis.WeftReplyMotion?.fragment(last,before);
          if(options.streaming!==undefined || streaming)globalThis.WeftReplyMotion?.indicator(content,options.streaming ?? streaming);
          return content;
        }
      }
    }
    content._renderId ||= `wm-${++id}`; content._renderText = text;
    if (!globalThis.WeftFormat?.render) { content.textContent = text; return content; }
    content._highlightCache ||= new Map();
    const old = [...content.children].filter(el=>!el.classList.contains('render-table-actions') && !el.classList.contains('reply-indicator'));
    const streaming = options.streaming === true || content.classList.contains('reply-streaming');
    let fresh;
    if (streaming && WeftFormat.renderBlocks) {
      content._blockCache ||= new Map();
      const blocks=WeftFormat.renderBlocks(text,{prefix:content._renderId,highlightCache:content._highlightCache,blockCache:content._blockCache});
      const nodes=blocks.map((html,index)=>{
        if(old[index]?._renderHTML===html)return old[index];
        const block=node('div');block.innerHTML=html;
        if(block.children.length!==1)return null;
        const next=block.firstElementChild;next._renderHTML=html;return next;
      });
      if(nodes.every(Boolean))fresh=nodes;
    }
    const template = node('div');
    if(!fresh){template.innerHTML = WeftFormat.render(text, {prefix:content._renderId,highlightCache:content._highlightCache});fresh=[...template.children];}
    // A first streamed Markdown marker (e.g. "#") can otherwise render an
    // empty heading until a later token. Show that unfinished prefix literally.
    if (options.streaming === true && text.trim() && !fresh.some(child=>child.textContent.trim())) fresh=[node('p','',text)];
    // Preserve unchanged blocks, live code controls, horizontal offsets and diagram views.
    for (let i=0;i<fresh.length;i++) {
      const next=fresh[i], previous=old[i]; if(next===previous)continue; const html=next.outerHTML;
      for (const item of next.querySelectorAll('li')) item._listSource=item.outerHTML;
      if (previous?._sourceHTML===html) { previous._renderHTML=next._renderHTML; continue; }
      if (updateList(previous,next)) { previous._sourceHTML=html;previous._renderHTML=next._renderHTML;continue; }
      if (previous && appendInline(previous,next)) { previous._sourceHTML=html;previous._renderHTML=next._renderHTML;continue; }
      if (previous?.classList.contains('render-code') && next.tagName==='PRE' && previous.dataset.language===next.dataset.language) { previous._update(next); previous._sourceHTML=html; previous._renderHTML=next._renderHTML; continue; }
      next._sourceHTML=html; const beforeText=previous?.textContent || '';
      if(previous) { if(previous.previousElementSibling?.classList.contains('render-table-actions'))previous.previousElementSibling.remove(); previous.replaceWith(next); }
      else content.append(next);
      if(streaming && !options.motionFrame) globalThis.WeftReplyMotion?.fragment(next,beforeText);
    }
    for (const previous of old.slice(fresh.length)) { if(previous.previousElementSibling?.classList.contains('render-table-actions'))previous.previousElementSibling.remove(); previous.remove(); }
    sourceTypography(content);
    enhance(content,options);
    if (options.streaming !== undefined || streaming) globalThis.WeftReplyMotion?.indicator(content,options.streaming ?? streaming);
    for(const block of content.querySelectorAll('.render-code')) if(!block._sourceHTML) block._sourceHTML=block.querySelector('pre')._sourceHTML;
    return content;
  }
  function drawMarkupStroke(ctx, stroke, width, height, forExport = false) {
    if (!ctx || !stroke?.points || stroke.points.length < 2 || width <= 0 || height <= 0) return;
    const minEdge = Math.min(width, height);
    const strokePx = Math.max(forExport ? 4 : 2.5, Math.min(forExport ? 28 : 14, minEdge * (stroke.widthNorm || 0.009)));
    const pt = p => ({ x: p.x * width, y: p.y * height });
    ctx.save();
    ctx.strokeStyle = stroke.color || '#FF3B30';
    ctx.lineWidth = strokePx;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    if (stroke.tool === 'freehand') {
      const pts = stroke.points.map(pt);
      ctx.beginPath();
      ctx.moveTo(pts[0].x, pts[0].y);
      if (pts.length === 2) {
        ctx.lineTo(pts[1].x, pts[1].y);
      } else {
        for (let i = 1; i < pts.length - 1; i++) {
          const midX = (pts[i].x + pts[i + 1].x) / 2;
          const midY = (pts[i].y + pts[i + 1].y) / 2;
          ctx.quadraticCurveTo(pts[i].x, pts[i].y, midX, midY);
        }
        const last = pts[pts.length - 1];
        ctx.lineTo(last.x, last.y);
      }
      ctx.stroke();
    } else if (stroke.tool === 'oval') {
      const a = pt(stroke.points[0]), b = pt(stroke.points[stroke.points.length - 1]);
      const cx = (a.x + b.x) / 2, cy = (a.y + b.y) / 2;
      const rx = Math.abs(b.x - a.x) / 2, ry = Math.abs(b.y - a.y) / 2;
      if (rx >= 0.5 || ry >= 0.5) {
        ctx.beginPath();
        ctx.ellipse(cx, cy, Math.max(0.5, rx), Math.max(0.5, ry), 0, 0, Math.PI * 2);
        ctx.stroke();
      }
    } else if (stroke.tool === 'rect') {
      const a = pt(stroke.points[0]), b = pt(stroke.points[stroke.points.length - 1]);
      ctx.strokeRect(Math.min(a.x, b.x), Math.min(a.y, b.y), Math.abs(b.x - a.x), Math.abs(b.y - a.y));
    } else if (stroke.tool === 'arrow') {
      const a = pt(stroke.points[0]), b = pt(stroke.points[stroke.points.length - 1]);
      ctx.beginPath();
      ctx.moveTo(a.x, a.y);
      ctx.lineTo(b.x, b.y);
      const angle = Math.atan2(b.y - a.y, b.x - a.x);
      const headLen = Math.max(strokePx * 3.8, 10);
      ctx.moveTo(b.x, b.y);
      ctx.lineTo(b.x - headLen * Math.cos(angle - 0.5), b.y - headLen * Math.sin(angle - 0.5));
      ctx.moveTo(b.x, b.y);
      ctx.lineTo(b.x - headLen * Math.cos(angle + 0.5), b.y - headLen * Math.sin(angle + 0.5));
      ctx.stroke();
    }
    ctx.restore();
  }
  function openGallery(items, index = 0, trigger, options = {}) {
    gallery?.close();
    const list = (Array.isArray(items) ? items : []).map(entry => ({
      ...entry,
      url: entry?.url || entry?.src || '',
      name: entry?.name || entry?.alt || '图片',
    })).filter(entry => entry.url);
    if (!list.length) return null;
    index = Math.max(0, Math.min(index, list.length - 1));
    const dialog = node('dialog','message-action-dialog render-gallery');
    dialog.setAttribute('aria-label','图片画廊');
    // Skip heavy full-viewport DOM clone + blurred popover close animation to avoid 2s close stalls.
    dialog.setAttribute('data-motion-native-close','');
    const head=node('div','render-gallery-head'), title=node('h2'), stage=node('div','render-gallery-stage'), image=node('img');
    const close=action('关闭图片画廊',()=>dialog.close(),'deny'), controls=node('div','render-gallery-controls'), info=node('p','render-status');
    let zoom=1;
    let annotating = false;
    let selectedTool = 'freehand';
    let selectedColor = '#FF3B30';
    let strokes = [];
    let activeStroke = null;
    let media = null, canvas = null, annotateBar = null, hintBadge = null, undoBtn = null, clearBtn = null, annotateToggle = null, applyBtn = null;
    let resizeObserver = null;
    const previous=action('上一张',()=>{if(index>0){index--;paint();}},'back'), next=action('下一张',()=>{if(index<list.length-1){index++;paint();}},'right');
    const out=action('缩小',()=>{zoom=Math.max(.25,+(zoom-.25).toFixed(2));scale();}), into=action('放大',()=>{zoom=Math.min(4,+(zoom+.25).toFixed(2));scale();}), reset=action('适应窗口',()=>{zoom=1;scale();});
    async function renderAnnotatedBlob(item) {
      let source = null, srcW = 0, srcH = 0, cleanup = null;
      if (image.complete && image.naturalWidth > 0 && image.naturalHeight > 0) {
        try {
          const probe = document.createElement('canvas'); probe.width = 1; probe.height = 1;
          const pctx = probe.getContext('2d');
          pctx.drawImage(image, 0, 0, 1, 1);
          pctx.getImageData(0, 0, 1, 1);
          source = image; srcW = image.naturalWidth; srcH = image.naturalHeight;
        } catch { /* cross-origin fallback below */ }
      }
      if (!source) {
        const response = await fetch(item.url);
        const rawBlob = await response.blob();
        if (typeof createImageBitmap === 'function') {
          const bmp = await createImageBitmap(rawBlob);
          source = bmp; srcW = bmp.width; srcH = bmp.height; cleanup = () => bmp.close?.();
        } else {
          return rawBlob;
        }
      }
      try {
        const maxEdge = 2048;
        const ratio = Math.min(1, maxEdge / Math.max(srcW, srcH, 1));
        const outW = Math.max(1, Math.round(srcW * ratio));
        const outH = Math.max(1, Math.round(srcH * ratio));
        const off = document.createElement('canvas');
        off.width = outW; off.height = outH;
        const ctx = off.getContext('2d');
        ctx.drawImage(source, 0, 0, outW, outH);
        for (const s of strokes) drawMarkupStroke(ctx, s, outW, outH, true);
        let blob = await new Promise(res => off.toBlob(res, 'image/png'));
        if (blob && blob.size > 3.5 * 1024 * 1024) {
          const jpg = await new Promise(res => off.toBlob(res, 'image/jpeg', 0.92));
          if (jpg) blob = jpg;
        }
        return blob;
      } finally {
        cleanup?.();
      }
    }
    function markedFileName(baseName, mimeType) {
      const ext = mimeType === 'image/jpeg' ? 'jpg' : 'png';
      const stem = (baseName || '图片').replace(/\.[^./\\]{1,8}$/, '').replace(/[\\/:*?"<>|]+/g, '_').trim() || '图片';
      return `${stem}-marked.${ext}`;
    }
    const makeIcon = (iconName, size) => globalThis.WeftIcons?.create ? globalThis.WeftIcons.create(iconName, size) : node('span', '', '');
    const copyBtn=action('复制图片',async()=>{
      try{
        const item=list[index];
        let blob;
        if (strokes.length > 0) {
          blob = await renderAnnotatedBlob(item);
        } else {
          const response=await fetch(item.url);
          blob=await response.blob();
        }
        if(blob.type!=='image/png'&&typeof createImageBitmap==='function'){
          const bmp=await createImageBitmap(blob);
          const c=document.createElement('canvas'); c.width=bmp.width; c.height=bmp.height;
          c.getContext('2d').drawImage(bmp,0,0);
          blob=await new Promise(res=>c.toBlob(res,'image/png'))||blob;
          bmp.close?.();
        }
        await navigator.clipboard.write([new ClipboardItem({[blob.type||'image/png']:blob})]);
        copyBtn.replaceChildren(makeIcon('allow',18));
        setTimeout(()=>{if(copyBtn.isConnected)copyBtn.replaceChildren(makeIcon('copy',18));},1400);
      }catch{info.textContent='无法复制到剪贴板，请尝试下载图片。';}
    },'copy');
    const download=node(options.downloadImage?'button':'a','render-action','下载图片'); download.setAttribute('download','图片');
    if(options.downloadImage){download.type='button';download.textContent='保存 PNG';download.addEventListener('click',async event=>{event.preventDefault();download.disabled=true;download.setAttribute('aria-busy','true');try{await options.downloadImage(list[index].url,list[index].name);}catch{info.textContent='图片保存未完成，请重试。';}finally{download.disabled=false;download.removeAttribute('aria-busy');}});}
    else {
      download.addEventListener('click', async event => {
        if (strokes.length === 0) return;
        event.preventDefault();
        try {
          const item = list[index];
          const blob = await renderAnnotatedBlob(item);
          if (!blob) return;
          const url = URL.createObjectURL(blob);
          const link = document.createElement('a');
          link.href = url; link.download = markedFileName(item.name, blob.type);
          document.body.append(link); link.click(); link.remove();
          setTimeout(() => URL.revokeObjectURL(url), 1000);
        } catch { info.textContent = '导出标记图片失败，请重试。'; }
      });
    }
    const show=action('在文件夹中显示',()=>{const item=list[index];if(item.artifactId)void weftmateDesktop.artifact(item.artifactId,item.library?'library-show':'show');},'folder');
    const phone=options.phone===true||globalThis.WeftPhoneUnify?.isPhone();
    function redrawCanvas() {
      if (!canvas) return;
      const ctx = canvas.getContext?.('2d');
      if (!ctx) return;
      const dpr = Math.max(1, globalThis.devicePixelRatio || 1);
      const cssW = canvas.width / dpr;
      const cssH = canvas.height / dpr;
      ctx.save();
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, cssW, cssH);
      for (const s of strokes) drawMarkupStroke(ctx, s, cssW, cssH, false);
      if (activeStroke) drawMarkupStroke(ctx, activeStroke, cssW, cssH, false);
      ctx.restore();
    }
    function syncCanvasSize() {
      if (!canvas || !annotating) return;
      const w = image.clientWidth || 0;
      const h = image.clientHeight || 0;
      if (w < 2 || h < 2) return;
      const dpr = Math.max(1, globalThis.devicePixelRatio || 1);
      const nextW = Math.round(w * dpr);
      const nextH = Math.round(h * dpr);
      if (canvas.width !== nextW || canvas.height !== nextH) {
        canvas.width = nextW;
        canvas.height = nextH;
      }
      redrawCanvas();
    }
    function syncAnnotateButtons() {
      if (undoBtn) undoBtn.disabled = strokes.length === 0;
      if (clearBtn) clearBtn.disabled = strokes.length === 0;
      if (applyBtn) {
        const canAttach = typeof options.onAnnotate === 'function'
          || (typeof globalThis.WeftPanels?.services?.addFiles === 'function' && !document.getElementById('message-attachments')?.disabled);
        applyBtn.disabled = !canAttach;
        applyBtn.title = canAttach ? '将标记后的图片加入当前对话输入框' : '当前界面暂不可添加附件，仍可复制或下载标记图片';
      }
    }
    function setAnnotating(nextState) {
      if (phone) return;
      annotating = !!nextState;
      dialog.classList.toggle('is-annotating', annotating);
      if (annotating) {
        zoom = 1;
        scale();
      }
      if (canvas) canvas.hidden = !annotating;
      if (controls) controls.hidden = annotating;
      if (annotateBar) annotateBar.hidden = !annotating;
      if (hintBadge) hintBadge.hidden = !annotating;
      if (undoBtn) undoBtn.hidden = !annotating;
      if (clearBtn) clearBtn.hidden = !annotating;
      if (show) show.hidden = annotating || !globalThis.weftmateDesktop || !list[index]?.artifactId;
      syncAnnotateButtons();
      if (annotating) {
        if (typeof requestAnimationFrame === 'function') requestAnimationFrame(syncCanvasSize);
        else syncCanvasSize();
      }
    }
    function scale(){
      const target = media || image;
      target.style.transform = zoom === 1 ? '' : `scale(${zoom})`;
      if(!phone){ reset.textContent=`${Math.round(zoom*100)}%`; reset.title='点击恢复 100%'; }
      else { reset.title=`${Math.round(zoom*100)}% · 适应窗口`; }
      out.disabled=zoom<=.25; into.disabled=zoom>=4;
    }
    function paint(){
      const item=list[index]; zoom=1; strokes=[]; activeStroke=null;
      if (annotating) setAnnotating(false);
      scale();
      info.textContent='正在加载图片…'; image.src=item.url; image.alt=item.alt||item.name;
      title.textContent=list.length>1?`${item.name} · ${index+1} / ${list.length}`:item.name;
      download.href=item.url; download.download=item.name;
      previous.hidden=list.length<=1; next.hidden=list.length<=1;
      previous.disabled=index===0; next.disabled=index===list.length-1;
      show.hidden=!globalThis.weftmateDesktop||!item.artifactId;
      redrawCanvas();
      syncAnnotateButtons();
    }
    image.addEventListener('load',()=>{info.textContent=''; if(annotating) syncCanvasSize();});
    image.addEventListener('error',()=>{info.textContent='图片加载失败，可关闭后重试。';});
    dialog.addEventListener('keydown',e=>{
      if(e.key==='Escape'){
        e.stopPropagation();
        if(annotating && strokes.length>0){ e.preventDefault(); setAnnotating(false); return; }
        return;
      }
      if(annotating && (e.ctrlKey || e.metaKey) && e.key.toLowerCase()==='z'){
        e.preventDefault();
        if(strokes.length){ strokes.pop(); redrawCanvas(); syncAnnotateButtons(); }
        return;
      }
      if(!annotating && !phone && !e.ctrlKey && !e.metaKey && !e.altKey && e.key.toLowerCase()==='e'){
        e.preventDefault();
        setAnnotating(true);
        return;
      }
      if(!annotating && e.key==='ArrowLeft'&&index>0){e.preventDefault();index--;paint();}
      if(!annotating && e.key==='ArrowRight'&&index<list.length-1){e.preventDefault();index++;paint();}
    });
    const caption=node('p','render-status render-gallery-note',options.note||'');caption.hidden=!options.note;
    for(const [button,icon,label] of [[close,'deny','关闭图片画廊'],[previous,'back','上一张'],[next,'right','下一张'],[out,'minus','缩小'],[into,'plus','放大'],[copyBtn,'copy','复制图片'],[download,'download',options.downloadImage?'保存 PNG':'下载图片'],[show,'folder','在文件夹中显示']]) {button.classList.add('render-icon-action');button.setAttribute('aria-label',label);button.title=label;button.replaceChildren(makeIcon(icon,phone?20:18));}
    if(phone){
      reset.classList.add('render-icon-action'); reset.setAttribute('aria-label','适应窗口'); reset.title='适应窗口'; reset.replaceChildren(makeIcon('expand',20));
      dialog.classList.add('is-phone');
      const more=action('图片操作',()=>WeftPopover.menu(more,[
        {name:'保存到本机',icon:'download',action:()=>download.click()},
        {name:'分享',icon:'share',disabled:!globalThis.navigator?.share,description:!globalThis.navigator?.share?'这台设备暂不支持分享文件':undefined,action:async()=>{const item=list[index],blob=await (await fetch(item.url)).blob();await navigator.share({files:[new File([blob],item.name,{type:blob.type})],title:item.name});}}
      ]),'more');more.setAttribute('aria-label','图片操作');more.setAttribute('aria-haspopup','menu');more.classList.add('render-icon-action');more.replaceChildren(makeIcon('more',20));
      head.append(close,title,more);
      stage.append(image);
      controls.append(previous,next,out,into,reset,download,show);
      dialog.append(head,stage,caption,info,controls);
    } else {
      dialog.classList.add('is-desktop-lightbox');
      reset.classList.add('render-zoom-pct'); reset.setAttribute('aria-label','恢复 100% 缩放'); reset.textContent='100%';
      undoBtn = action('', () => { if (strokes.length) { strokes.pop(); redrawCanvas(); syncAnnotateButtons(); } });
      undoBtn.classList.add('render-icon-action'); undoBtn.setAttribute('aria-label', '撤销上一笔'); undoBtn.title = '撤销上一笔 (Ctrl+Z)'; undoBtn.replaceChildren(makeIcon('undo', 18)); undoBtn.hidden = true;
      clearBtn = action('', () => { strokes = []; activeStroke = null; redrawCanvas(); syncAnnotateButtons(); });
      clearBtn.classList.add('render-icon-action'); clearBtn.setAttribute('aria-label', '清空全部标注'); clearBtn.title = '清空全部标注'; clearBtn.replaceChildren(makeIcon('trash', 18)); clearBtn.hidden = true;
      const topActions=node('div','render-gallery-top-actions');
      topActions.append(undoBtn, clearBtn);
      if(typeof navigator!=='undefined'&&navigator.clipboard?.write)topActions.append(copyBtn);
      topActions.append(download,show,close);
      head.append(title, topActions);
      media = node('div', 'render-gallery-media');
      canvas = node('canvas', 'render-annotate-canvas');
      canvas.hidden = true;
      canvas.setAttribute('aria-label', '图片标注画布');
      media.append(image, canvas);
      stage.append(media);
      const toNormPoint = event => {
        const rect = canvas.getBoundingClientRect();
        if (!rect.width || !rect.height) return null;
        return {
          x: Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width)),
          y: Math.max(0, Math.min(1, (event.clientY - rect.top) / rect.height)),
        };
      };
      const constrainShift = (start, end) => {
        if (!canvas || selectedTool === 'freehand') return end;
        const rect = canvas.getBoundingClientRect();
        if (!rect.width || !rect.height) return end;
        const dxPx = (end.x - start.x) * rect.width;
        const dyPx = (end.y - start.y) * rect.height;
        const side = Math.max(Math.abs(dxPx), Math.abs(dyPx));
        return {
          x: Math.max(0, Math.min(1, start.x + (Math.sign(dxPx || 1) * side) / rect.width)),
          y: Math.max(0, Math.min(1, start.y + (Math.sign(dyPx || 1) * side) / rect.height)),
        };
      };
      canvas.addEventListener('pointerdown', event => {
        if (!annotating || event.button !== 0) return;
        const pt = toNormPoint(event);
        if (!pt) return;
        event.preventDefault();
        event.stopPropagation();
        canvas.setPointerCapture?.(event.pointerId);
        activeStroke = { tool: selectedTool, color: selectedColor, widthNorm: 0.009, points: [pt, pt] };
        redrawCanvas();
      });
      canvas.addEventListener('pointermove', event => {
        if (!activeStroke) return;
        let pt = toNormPoint(event);
        if (!pt) return;
        event.preventDefault();
        if (event.shiftKey && (activeStroke.tool === 'oval' || activeStroke.tool === 'rect')) {
          pt = constrainShift(activeStroke.points[0], pt);
        }
        if (activeStroke.tool === 'freehand') {
          activeStroke.points.push(pt);
        } else {
          activeStroke.points = [activeStroke.points[0], pt];
        }
        redrawCanvas();
      });
      const finishStroke = event => {
        if (!activeStroke) return;
        try { canvas.releasePointerCapture?.(event.pointerId); } catch {}
        strokes.push(activeStroke);
        activeStroke = null;
        redrawCanvas();
        syncAnnotateButtons();
      };
      canvas.addEventListener('pointerup', finishStroke);
      canvas.addEventListener('pointercancel', () => { activeStroke = null; redrawCanvas(); });
      if (typeof ResizeObserver === 'function') {
        resizeObserver = new ResizeObserver(() => { if (annotating) syncCanvasSize(); });
        resizeObserver.observe(image);
      }
      annotateToggle = node('button', 'render-action render-annotate-entry');
      annotateToggle.type = 'button';
      annotateToggle.setAttribute('aria-label', '标注图片');
      annotateToggle.title = '标注图片 (快捷键 E)';
      annotateToggle.append(makeIcon('edit', 15), node('span', '', '标注'));
      annotateToggle.addEventListener('click', () => setAnnotating(true));
      const controlsSep = node('span', 'render-controls-sep');
      controlsSep.setAttribute('aria-hidden', 'true');
      controls.append(previous, out, reset, into, next, controlsSep, annotateToggle);

      annotateBar = node('div', 'render-annotate-toolbar');
      annotateBar.hidden = true;
      const toolGroup = node('div', 'render-annotate-tools');
      toolGroup.setAttribute('role', 'group'); toolGroup.setAttribute('aria-label', '标注工具');
      const toolDefs = [
        ['freehand', '画笔'],
        ['oval', '画圈'],
        ['rect', '方框'],
        ['arrow', '箭头'],
      ];
      const toolButtons = [];
      for (const [id, label] of toolDefs) {
        const btn = node('button', 'render-annotate-tool', label);
        btn.type = 'button'; btn.dataset.tool = id;
        btn.setAttribute('aria-pressed', String(id === selectedTool));
        btn.classList.toggle('is-active', id === selectedTool);
        btn.addEventListener('click', () => {
          selectedTool = id;
          for (const b of toolButtons) {
            const active = b.dataset.tool === id;
            b.classList.toggle('is-active', active);
            b.setAttribute('aria-pressed', String(active));
          }
        });
        toolButtons.push(btn);
        toolGroup.append(btn);
      }
      const colorGroup = node('div', 'render-annotate-colors');
      colorGroup.setAttribute('role', 'group'); colorGroup.setAttribute('aria-label', '标注颜色');
      const colorDefs = [
        ['#FF3B30', '红色'],
        ['#FFCC00', '黄色'],
        ['#0A84FF', '蓝色'],
        ['#34C759', '绿色'],
        ['#FFFFFF', '白色'],
      ];
      const colorButtons = [];
      for (const [hex, label] of colorDefs) {
        const swatch = node('button', 'render-annotate-color');
        swatch.type = 'button'; swatch.dataset.color = hex;
        swatch.style.setProperty('--swatch', hex);
        swatch.setAttribute('aria-label', label); swatch.title = label;
        swatch.setAttribute('aria-pressed', String(hex === selectedColor));
        swatch.classList.toggle('is-active', hex === selectedColor);
        swatch.addEventListener('click', () => {
          selectedColor = hex;
          for (const b of colorButtons) {
            const active = b.dataset.color === hex;
            b.classList.toggle('is-active', active);
            b.setAttribute('aria-pressed', String(active));
          }
        });
        colorButtons.push(swatch);
        colorGroup.append(swatch);
      }
      const backBtn = node('button', 'render-annotate-secondary', '返回查看');
      backBtn.type = 'button';
      backBtn.addEventListener('click', () => setAnnotating(false));
      applyBtn = node('button', 'render-annotate-primary', '完成');
      applyBtn.type = 'button';
      applyBtn.addEventListener('click', async () => {
        const item = list[index];
        applyBtn.disabled = true;
        applyBtn.textContent = '处理中…';
        try {
          const blob = await renderAnnotatedBlob(item);
          if (!blob) throw new Error('EMPTY_BLOB');
          const file = new File([blob], markedFileName(item.name, blob.type), { type: blob.type || 'image/png' });
          if (typeof options.onAnnotate === 'function') {
            options.onAnnotate(file, item);
          } else if (typeof globalThis.WeftPanels?.services?.addFiles === 'function') {
            globalThis.WeftPanels.services.addFiles([file]);
            globalThis.WeftPanels.services.toast?.('已插入标注图片');
          } else {
            throw new Error('ATTACH_UNAVAILABLE');
          }
          dialog._restoreFocus = false;
          dialog.close();
          document.getElementById('message-text')?.focus?.();
        } catch {
          info.textContent = '无法生成标注图片，请重试或尝试下载。';
          applyBtn.textContent = '完成';
          syncAnnotateButtons();
        }
      });
      const sep1 = node('span', 'render-controls-sep'); sep1.setAttribute('aria-hidden', 'true');
      const sep2 = node('span', 'render-controls-sep'); sep2.setAttribute('aria-hidden', 'true');
      annotateBar.append(toolGroup, sep1, colorGroup, sep2, backBtn, applyBtn);

      stage.addEventListener('click',e=>{if(!annotating && e.target===stage)dialog.close();});
      dialog.addEventListener('click',e=>{if(!annotating && e.target===dialog)dialog.close();});
      stage.addEventListener('wheel',e=>{if(annotating)return;if(!e.ctrlKey&&Math.abs(e.deltaY)<4)return;e.preventDefault();zoom=Math.max(.25,Math.min(4,+(zoom+(e.deltaY<0?.15:-.15)).toFixed(2)));scale();},{passive:false});
      dialog.append(head,stage,caption,info,controls,annotateBar);
    }
    document.body.append(dialog);
    dialog.addEventListener('close',()=>{
      resizeObserver?.disconnect();
      resizeObserver = null;
      image.removeAttribute('src');
      dialog.remove();
      if(gallery===dialog)gallery=null;
      options.onClose?.();
      if(dialog._restoreFocus!==false&&trigger?.isConnected)trigger.focus({preventScroll:true});
    },{once:true});
    gallery=dialog;dialog._trigger=trigger;paint();dialog.showModal();
    if (!phone && options.startInEditMode) setAnnotating(true);
    close.focus();return dialog;
  }
  function fileCard(file, open) {
    const fileName = file.fileName || file.name || '';
    const ext=fileName.split('.').pop().toLowerCase(),icon=/^(png|jpg|jpeg|webp|gif)$/.test(ext)?'image':/^(xlsx|xls|csv)$/.test(ext)?'chart':/^(js|ts|py|rs|go|swift|kt|ps1|json|html|css)$/.test(ext)?'code':ext==='pdf'?'book':'file';
    const button=action('',()=>open(button),icon);button.classList.add('render-file-card');button.setAttribute('aria-label',`预览文件 ${fileName}`);
    const badge=globalThis.WeftIcons?.fileBadge?.(fileName);
    if(badge){const firstSvg=button.querySelector('svg');if(firstSvg)firstSvg.replaceWith(badge);}
    const size=Number.isFinite(file.size)&&file.size>=0?(file.size<1024?file.size+' B':file.size<1048576?(file.size/1024).toFixed(1)+' KB':(file.size/1048576).toFixed(1)+' MB'):'大小未记录';
    const text=node('span');text.append(node('strong','',fileName),node('small','',`${ext.toUpperCase()} · ${size}`));button.append(text);return button;
  }
  function artifactSummary(files, options = {}, saved = {}) {
    const families = globalThis.WeftUiCore.artifactFamilies(files), final = families.flat(), root = node('section','artifact-summary');
    root.setAttribute('aria-label','本轮成果');
    if (!final.length) { root.hidden = true; return root; }
    root.append(node('p','artifact-summary-label',final.length === 1 ? '文件已做好' : `这次整理出 ${final.length} 个文件`));
    const list = node('div','artifact-summary-files');
    let index = 0;
    for (const family of families) {
      const group = node('div','artifact-family');
      for (const file of family) {
        const line = node('div','artifact-file-row'); line.dataset.timelineArtifact = file.artifactId;
        line.dataset.artifactIndex = String(index++);
        const open = fileCard(file, trigger => options.openArtifact?.(file,trigger));
        open.classList.add('artifact-file-open');open.setAttribute('aria-label',`打开成果 ${file.fileName || file.name}`);
        line.append(open);
        if (file.exists === false || file.state === 'missing') line.append(node('small','artifact-warning','文件已不在原位置，请在成果库中查看。'));
        else if (file.verification?.status && !['observed','verified','passed','pending'].includes(file.verification.status))
          line.append(node('small','artifact-warning','文件暂时无法确认，可以重新打开检查。'));
        const more = action('',()=>{
          const entries = [];
          if(options.downloadArtifact)entries.push({name:'下载',icon:'download',action:()=>options.downloadArtifact(file)});
          const native = node('div');options.appendArtifactActions?.(native,file);
          for(const item of native.querySelectorAll('button,a'))entries.push({name:item.textContent,icon:/文件夹/.test(item.textContent)?'folder':'open',action:()=>item.click()});
          globalThis.WeftPopover?.menu(more,entries,options.onError);
        },'more');more.classList.add('render-icon-action','artifact-more');
        more.setAttribute('aria-label',`更多操作 ${file.fileName || file.name}`);more.setAttribute('aria-haspopup','menu');
        line.append(more);group.append(line);
      }
      list.append(group);
    }
    root.append(list);
    let expanded = saved.expanded === true;
    const fold = action('',()=>{expanded=!expanded;paint();},'chevron');fold.classList.add('artifact-fold');fold.hidden=final.length<=3;
    function paint(){for(const line of list.querySelectorAll('.artifact-file-row'))line.hidden=!expanded&&Number(line.dataset.artifactIndex)>=3;
      for(const family of list.children)family.hidden=[...family.children].every(line=>line.hidden);
      fold.replaceChildren(WeftIcons.create('chevron',16),node('span','',expanded?'收起文件':`还有 ${final.length-3} 个`));fold.setAttribute('aria-expanded',String(expanded));root.dataset.expanded=String(expanded);}
    paint();root.append(fold);
    if(options.openAllArtifacts){const all=action('在成果库中查看全部',()=>options.openAllArtifacts(all),'folder');all.classList.add('artifact-all');root.append(all);}
    return root;
  }
  function preview(content,data,{name='文件',artifactId,desktop=false}={}) {
    if(data.kind==='markdown'){content.append(create(data.text));return;}
    if(data.text!==undefined){const language=({py:'python',js:'javascript',ts:'typescript',ps1:'powershell',kt:'kotlin',sh:'bash',rs:'rust',html:'xml',cs:'csharp'})[name.split('.').pop()]||name.split('.').pop();const fence='`'.repeat(Math.max(3,...[...data.text.matchAll(/`+/g)].map(m=>m[0].length+1)));content.append(create(fence+language+'\n'+data.text+'\n'+fence));return;}
    if(data.kind==='image'){const image=node('img','preview-image');image.src=`data:${data.contentType};base64,${data.data}`;image.alt=name;image.tabIndex=0;image.setAttribute('role','button');image.setAttribute('aria-label',`查看图片 ${name}`);const open=()=>openGallery([{url:image.src,name,artifactId,library:true}],0,image);image.onclick=open;image.onkeydown=e=>{if(e.key==='Enter'){e.preventDefault();open();}};content.append(image);return;}
    if(data.kind==='pdf'){if(globalThis.WeftPhonePdf&&(globalThis.weftNative||globalThis.WeftPhoneUnify?.isPhone())){WeftPhonePdf.render(content,data,name);return;}const frame=node('iframe','library-pdf');frame.title=`预览 ${name}`;const url=URL.createObjectURL(data.blob||new Blob([Uint8Array.from(atob(data.data),c=>c.charCodeAt(0))],{type:'application/pdf'}));frame.src=url+'#toolbar=0&navpanes=0&scrollbar=0&view=FitH';content.append(frame);const watcher=new MutationObserver(()=>{if(!frame.isConnected){URL.revokeObjectURL(url);watcher.disconnect();}});watcher.observe(document.body,{childList:true,subtree:true});return;}
    const office=/\.(docx|xlsx|pptx)$/i.test(name),message=data.kind==='missing'?'已不在原位置。文件可能已移动或删除。':office?'Office 文件请在电脑上用默认程序打开。':'这个文件暂时无法预览，请在电脑上打开。';
    content.append(node('p','render-status',message));
    if(desktop&&artifactId){const open=action('用默认程序打开',()=>void weftmateDesktop.artifact(artifactId,'library-open'),'open');open.disabled=data.kind==='missing';content.append(open);}
  }
  async function exportCanvas(text, theme) {
    const host=node('div','render-export');host.dataset.theme=theme;
    const body=create(text,'markdown-body');host.append(body);document.body.append(host);
    try {
      for(const block of body.querySelectorAll('.render-code')){block.classList.remove('is-collapsed');block.classList.add('is-wrapped');block._theme?.();}
      await diagramQueue;await document.fonts?.ready;
      for(const image of body.querySelectorAll('img'))if(!image.complete)await new Promise(resolve=>{image.onload=image.onerror=resolve;});
      if(host.scrollHeight>30000)throw new Error('这段对话超过单张长图尺寸，请导出完整文字文件');
      return await WeftFormat.toCanvas(host,{pixelRatio:1,cacheBust:false,style:{position:'static',left:'auto',top:'auto'}});
    } finally {host.remove();}
  }
  function messageCompletionNotice(row, core, event, sessionId, failed = event.data?.fullTextReadFailed) {
    row.querySelector('.message-fulltext-notice')?.remove();
    if (!failed) return;
    const notice = node('span', 'truncated message-fulltext-notice'), label = node('span', '', '还有内容没显示。');
    const retry = node('button', 'button quiet small wm-btn wm-btn--quiet', '重试'); retry.type = 'button'; retry.setAttribute('aria-label', '重试读取完整回复');
    retry.onclick = async () => {
      retry.disabled = true; retry.textContent = '正在读取…';
      try {
        const full = await core.retryHistoryMessage(event, sessionId);
        if (!full || !notice.isConnected) return;
        const body = row.querySelector('.message-text,.markdown');
        if (body) update(body, full.data.text, { streaming: false });
        notice.remove();
      } catch { if (notice.isConnected) label.textContent = '还有内容没显示，请稍后重试。'; }
      finally { retry.disabled = false; retry.textContent = '重试'; }
    };
    notice.append(label, retry); row.append(notice);
  }
  globalThis.WeftContent={create,update,enhance,lineCount,collapsed,tableCopy,openGallery,fileCard,artifactSummary,preview,exportCanvas,messageCompletionNotice,isGalleryOpen:()=>!!gallery?.open,closeGallery:(restoreFocus=true)=>{if(gallery){gallery._restoreFocus=restoreFocus;gallery.close();return true;}return false;}};
  if(globalThis.document&&typeof MutationObserver==='function')new MutationObserver(()=>{for(const view of diagramViews)if(!view.isConnected){URL.revokeObjectURL(view._url);diagramViews.delete(view);}for(const [block,observer]of pendingDiagrams)if(!block.isConnected){observer.disconnect();pendingDiagrams.delete(block);}if(gallery?._trigger&&!gallery._trigger.isConnected){gallery._restoreFocus=false;gallery.close();}}).observe(document.body||document.documentElement,{childList:true,subtree:true});
  if(globalThis.document&&typeof MutationObserver==='function')new MutationObserver(()=>{for(const block of document.querySelectorAll('.render-mermaid'))block._theme?.();}).observe(document.documentElement,{attributes:true,attributeFilter:['data-theme','data-accent']});
})();
