/** Presentation helper shared by the desktop and mobile scroll surfaces. */
globalThis.WeftConversationScroll = (box, content, button, onPinned = () => {}) => {
    let pinned = true, pending = false, followingTop = null, disposed = false;
    const removals = [];
    const listen = (target, type, handler, options) => {
        target?.addEventListener?.(type, handler, options);
        removals.push(() => target?.removeEventListener?.(type, handler, options));
    };
    let mutation, resize;
    let scrollbarDrag=false,lastTop=box.scrollTop;
    let moving = null, frame = null;
    const stop = () => { if (frame !== null) cancelAnimationFrame(frame); frame = null; moving = null; };
    const reduced = () => globalThis.WeftReplyMotion?.reduced ?? globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? true;
    const gap = () => box.scrollHeight - box.clientHeight - box.scrollTop;
    button.textContent = '';
    if (globalThis.WeftIcons) { const arrow=WeftIcons.create('send',20); arrow.style.transform='rotate(180deg)'; button.append(arrow); }
    button.setAttribute('aria-label', '回到底部');
    button.title = '回到底部';
    const paint = () => {
        // Visibility is geometry, never an input gesture or a "new content" flag.
        button.hidden = gap() <= Math.max(48, box.clientHeight * .15);
        onPinned(pinned);
    };
    const follow = (smooth = false) => {
        if (pinned) {
            followingTop = Math.max(0, box.scrollHeight - box.clientHeight);
            if (!smooth || reduced() || (globalThis.WeftReplyMotion?.paused ?? document.hidden)) { stop(); if (Math.abs(box.scrollTop-followingTop)>1) box.scrollTop = followingTop; }
            else if (Math.abs(box.scrollTop-followingTop)>1) {
                if (!moving) { const css=getComputedStyle(document.documentElement); const curve=css.getPropertyValue('--wm-easing-desktop').match(/[\d.]+/g)?.map(Number); const started=performance.now(); moving={from:box.scrollTop, to:followingTop, started, lastTime:started, duration:globalThis.WeftReplyMotion?.milliseconds('replyScroll') || parseFloat(css.getPropertyValue('--dur-1')), curve}; }
                if (frame === null) {
                    const tick = time => {
                        frame = null; if (!pinned || !moving) return;
                        // Read layout now: resize delivery can follow this frame.
                        // Retarget from the actual viewport, never the old origin.
                        followingTop = Math.max(0, box.scrollHeight - box.clientHeight);
                        if (Math.abs(box.scrollTop-followingTop)<=1) { stop(); followingTop=null; return; }
                        if (moving.to !== followingTop) {
                            moving.from=box.scrollTop;moving.to=followingTop;
                            // Rebase at the previous frame, so a new target every
                            // frame still advances and keeps the original deadline.
                            moving.duration=Math.max(1,moving.duration-(moving.lastTime-moving.started));moving.started=moving.lastTime;
                        }
                        const fraction = Math.min(1, (time-moving.started)/moving.duration);
                        const bezier=(t,a,b)=>3*(1-t)*(1-t)*t*a+3*(1-t)*t*t*b+t*t*t;
                        let eased=fraction; if(moving.curve?.length===4){let low=0,high=1;for(let index=0;index<12;index++){const mid=(low+high)/2;if(bezier(mid,moving.curve[0],moving.curve[2])<fraction)low=mid;else high=mid;}eased=bezier((low+high)/2,moving.curve[1],moving.curve[3]);}
                        box.scrollTop = moving.from + (followingTop-moving.from)*eased;
                        moving.lastTime=time;
                        if (fraction < 1) frame=requestAnimationFrame(tick); else stop();
                    };
                    frame=requestAnimationFrame(tick);
                }
            } else { stop(); followingTop = null; }
        }
        paint();
    };
    const changed = () => {
        if (disposed) return;
        if (pending) return;
        // stream-type: follow the current layout, without a second animation
        // chasing the text frames. User scrolling still unpins immediately.
        pending = true; requestAnimationFrame(() => { pending = false; if (!disposed) follow(); });
    };
    const scrolled = () => {
        const top = box.scrollTop;
        if(scrollbarDrag&&top<lastTop-1){stop();pinned=false;followingTop=null;}
        if (followingTop !== null && Math.abs(top - followingTop) <= 1) { if (!moving) followingTop = null; }
        else if (gap() <= (pinned ? 48 : 1)) { pinned = true; }
        // Layout clamping (keyboard, composer/approval resize, virtual rows) can
        // reduce scrollTop without user intent. Only input handlers unpin.
        lastTop=top;paint();
    };
    listen(box, 'pointerdown',event=>{const gutter=box.offsetWidth-box.clientWidth;scrollbarDrag=event.pointerType!=='touch'&&gutter>0&&event.clientX>=box.getBoundingClientRect().right-gutter;lastTop=box.scrollTop;});
    const endScrollbarDrag=()=>{scrollbarDrag=false;};
    listen(globalThis, 'pointerup',endScrollbarDrag);
    listen(globalThis, 'pointercancel',endScrollbarDrag);
    listen(box, 'scroll', scrolled, {passive:true});
    const nestedConsumes = (target, deltaY) => {
        for(;target && target!==box;target=target.parentElement) {
            if(target.scrollHeight>target.clientHeight && /auto|scroll/.test(getComputedStyle(target).overflowY) &&
                (deltaY<0 ? target.scrollTop>0 : target.scrollTop+target.clientHeight<target.scrollHeight))return true;
        }
        return false;
    };
    listen(box, 'wheel', event => {
        // A command output scrolls locally before the wheel reaches the chat.
        if(nestedConsumes(event.target,event.deltaY))return;
        if (event.deltaY < 0 && box.scrollTop > 0) { stop(); pinned = false; followingTop = null; }
    }, {passive:true});
    let touchY = null;
    listen(box, 'touchstart', event => {touchY=event.touches[0]?.clientY;}, {passive:true});
    listen(box, 'touchmove', event => {const y=event.touches[0]?.clientY;if(touchY!==null && y>touchY && box.scrollTop>0 && !nestedConsumes(event.target,touchY-y)){stop();pinned=false;followingTop=null;}touchY=y;}, {passive:true});
    listen(box, 'keydown', event => {if(box.scrollTop>0 && ['ArrowUp','PageUp','Home'].includes(event.key) && !event.target.closest?.('input,textarea,[contenteditable=true]')){stop();pinned=false;followingTop=null;}});
    listen(globalThis, 'weft-reply-motion-change', () => {if((globalThis.WeftReplyMotion?.paused ?? document.hidden) || reduced()) {stop();if(pinned)follow();}});
    const latest = () => {
        stop();
        pinned = true;
        follow();
        requestAnimationFrame(() => { if (!disposed && pinned) follow(); });
    };
    listen(button, 'click', () => { pinned = true; follow(true); });
    listen(content, 'weft-stream-frame', () => follow());
    if (globalThis.MutationObserver) { mutation = new MutationObserver(changed); mutation.observe(content, {subtree:true, childList:true, characterData:true}); }
    if (globalThis.ResizeObserver) {
        resize = new ResizeObserver(changed); resize.observe(content); resize.observe(box);
    }
    listen(globalThis.visualViewport, 'resize', changed);
    listen(globalThis, 'resize', changed);
    listen(content, 'load', changed, true);
    // A disclosure changes geometry, not the reader's bottom-follow intent.
    const beforeToggle = event => { if (event.target.closest?.('summary')) {stop();followingTop=null;paint();} };
    listen(content, 'pointerdown', beforeToggle, true);
    listen(content, 'keydown', event=>{if(['Enter',' '].includes(event.key))beforeToggle(event)}, true);
    listen(content, 'toggle', changed, true);
    paint();
    return {latest, changed, follow, scrolled, dispose() { disposed = true; stop(); mutation?.disconnect(); resize?.disconnect(); removals.forEach(remove => remove()); }, hold() {stop();pinned=false; followingTop=null; paint();}, get pinned() {return pinned;}};
};
