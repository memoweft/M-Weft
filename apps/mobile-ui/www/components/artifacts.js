/* Per-turn output summary; the shared renderer also serves the phone. */
(() => {
    function artifactCard(row, data, options) {
        const saved = { expanded: row.querySelector('.artifact-summary')?.dataset.expanded === 'true' };
        row.replaceChildren(globalThis.WeftContent.artifactSummary(data.artifacts || [data], options, saved));
    }
    function changes(events) {
        const files=new Map(), calls=new Set();
        for(const event of events) {
            const step=event.type==='artifact.created'?event.data.completedStep:event.type==='step.completed'?event.data:null;
            if(!step || step.state!=='completed' || calls.has(`${step.taskId}/${step.stepId}`))continue;
            calls.add(`${step.taskId}/${step.stepId}`);
            for(const change of step.fileChanges || []) {
                const file=files.get(change.path) || {...change,added:0,removed:0,knownCount:false,steps:[]};
                if(typeof change.added === 'number' && typeof change.removed === 'number') {
                    file.added += change.added;
                    file.removed += change.removed;
                    file.knownCount = true;
                } else if (!file.knownCount) {
                    file.added = null;
                    file.removed = null;
                }
                file.steps.push({...step,sessionId:event.sourceRef?.sessionId || event.sessionId});files.set(change.path,file);
            }
        }
        return [...files.values()].map(({knownCount: _known, ...file}) => file);
    }
    function changeCard(row, files, options) {
        row.classList.add('file-changes');row.setAttribute('aria-label','本轮文件改动');
        const signature=JSON.stringify(files);if(row.dataset.changes===signature)return;
        const wasOpen=row.querySelector('.file-changes-disclosure')?.open ?? false;
        row.dataset.changes=signature;
        row.replaceChildren();
        const disclosure=document.createElement('details');disclosure.className='file-changes-disclosure';disclosure.open=wasOpen;
        const summary=document.createElement('summary');summary.className='file-changes-summary';
        const badge=document.createElement('span');badge.className='file-changes-badge';badge.setAttribute('aria-hidden','true');
        if(globalThis.WeftIcons?.create)badge.append(globalThis.WeftIcons.create('file',12));
        const names=files.map(f=>f.path.split(/[\\/]/).at(-1));
        const headingText=files.length===1?`已编辑 ${names[0]}`:`已修改 ${files.length} 个文件`;
        const heading=document.createElement('span');heading.className='file-changes-heading';heading.textContent=headingText;heading.setAttribute('aria-hidden','true');
        const hasCounts=files.some(f=>typeof f.added==='number'&&typeof f.removed==='number');
        const totalAdded=files.reduce((sum,f)=>sum+(typeof f.added==='number'?f.added:0),0);
        const totalRemoved=files.reduce((sum,f)=>sum+(typeof f.removed==='number'?f.removed:0),0);
        summary.append(badge,heading);
        if(hasCounts){
            const totals=document.createElement('span');totals.className='file-changes-totals';totals.setAttribute('aria-hidden','true');
            const add=document.createElement('span');add.className='change-added';add.textContent=`+${totalAdded}`;
            const remove=document.createElement('span');remove.className='change-removed';remove.textContent=`−${totalRemoved}`;
            totals.append(add,remove);summary.append(totals);
        }
        const previewText=files.length>1?`${names.slice(0,3).join('、')}${files.length>3?' 等':''}`:'';
        if(previewText){
            const preview=document.createElement('span');preview.className='file-changes-preview';preview.textContent=previewText;preview.setAttribute('aria-hidden','true');
            summary.append(preview);
        }
        const chevron=document.createElement('span');chevron.className='file-changes-chevron';chevron.setAttribute('aria-hidden','true');
        if(globalThis.WeftIcons?.create)chevron.append(globalThis.WeftIcons.create('chevron',14));
        summary.append(chevron);
        summary.setAttribute('aria-label',[headingText,hasCounts?`合计增加 ${totalAdded} 行、删除 ${totalRemoved} 行`:'',previewText].filter(Boolean).join('，'));
        const list=document.createElement('div');list.className='file-changes-list';
        for(const file of files) {
            const line=document.createElement('div');line.className='file-change-row';
            const name=document.createElement('span');name.className='file-change-name';name.textContent=file.path.split(/[\\/]/).at(-1);name.title=file.path;
            const icon=document.createElement('span');icon.className='file-change-icon';icon.append(WeftIcons.create('file',14));
            const copy=document.createElement('div');copy.className='file-change-copy';
            const title=document.createElement('div');title.className='file-change-title';
            const verb=document.createElement('span');verb.className='file-change-verb';verb.textContent='已编辑';title.append(verb,name);
            const counts=document.createElement('span');counts.className='file-change-counts';
            if(file.added===null)counts.textContent='点击审阅改动';
            else {const add=document.createElement('span'),remove=document.createElement('span');add.className='change-added';remove.className='change-removed';add.textContent=`+${file.added}`;remove.textContent=`−${file.removed}`;counts.append(add,remove);counts.setAttribute('aria-label',`增加 ${file.added} 行，删除 ${file.removed} 行`);}
            const review=document.createElement('button');review.type='button';review.className='button secondary small file-change-review';review.textContent='审阅';review.setAttribute('aria-label',`审阅 ${name.textContent}`);review.onclick=()=>options.openChange(file,review);
            copy.append(title,counts);line.append(icon,copy,review);list.append(line);
        }
        disclosure.append(summary,list);row.append(disclosure);
    }
    globalThis.WeftTimelineCards = { ...globalThis.WeftTimelineCards, artifact: artifactCard, changes, change:changeCard };
})();
