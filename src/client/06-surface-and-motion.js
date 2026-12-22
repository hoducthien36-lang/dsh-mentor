  function useComposerPosition(anchor) {
    const [position, setPosition] = React.useState(null);
    const [compact, setCompact] = React.useState(false);
    React.useLayoutEffect(() => {
      const seat = anchor.current?.closest('[data-composer-seat]');
      if (!seat) return;
      let frame = 0;
      const update = () => {
        frame = 0;
        const card = seat.querySelector('[data-composer-card]');
        const r = card?.getBoundingClientRect();
        const viewport = window.visualViewport;
        const vx = viewport?.offsetLeft || 0, vy = viewport?.offsetTop || 0;
        const vw = viewport?.width || window.innerWidth, vh = viewport?.height || window.innerHeight;
        if (!r || r.width <= 0 || r.height <= 0 || r.right <= vx || r.left >= vx + vw || r.top >= vy + vh || r.bottom <= vy) {
          setPosition(null);
          return;
        }
        const parentRect = seat.parentElement?.getBoundingClientRect();
        if (!parentRect) {
          setPosition(null);
          return;
        }
        const width = Math.max(0, Math.min(r.width, vw - 24));
        const left = Math.max(vx + 12, Math.min(r.left + (r.width - width) / 2, vx + vw - width - 12));
        const topEdge = Math.max(vy + 12, parentRect.top + 8);
        const bottomEdge = Math.min(vy + vh - 12, Math.max(topEdge + 96, r.top - 8));
        const available = Math.max(0, Math.floor(bottomEdge - topEdge));
        // Below the threshold the whole card becomes the single scroll container.
        setCompact(prev => nextCompact(prev, available));
        const next = {
          position: 'fixed', left: Math.round(left) + 'px', width: Math.floor(width) + 'px',
          bottom: Math.round(window.innerHeight - bottomEdge) + 'px',
          maxHeight: available + 'px',
        };
        setPosition(old => old && Object.keys(next).every(k => old[k] === next[k]) ? old : next);
      };
      const schedule = () => { if (!frame) frame = requestAnimationFrame(update); };
      const resize = typeof ResizeObserver === 'function' ? new ResizeObserver(schedule) : null;
      for (let element = seat; element; element = element.parentElement) resize?.observe(element);
      const mutation = new MutationObserver(schedule);
      mutation.observe(seat, { childList: true, subtree: true, attributes: true, attributeFilter: ['class', 'style', 'hidden'] });
      window.addEventListener('resize', schedule);
      window.addEventListener('scroll', schedule, true);
      window.visualViewport?.addEventListener('resize', schedule);
      window.visualViewport?.addEventListener('scroll', schedule);
      update();
      return () => {
        cancelAnimationFrame(frame); resize?.disconnect(); mutation.disconnect();
        window.removeEventListener('resize', schedule);
        window.removeEventListener('scroll', schedule, true);
        window.visualViewport?.removeEventListener('resize', schedule);
        window.visualViewport?.removeEventListener('scroll', schedule);
      };
    }, [anchor]);
    return { position, compact };
  }
  const PANEL_APPEARANCE_KEY = 'dsh-mentor:panel-appearance';
  // motion: light (default, single-layer fade, honours reduced motion) / paper (the explicit sheet effect) / off.
  const DEFAULT_PANEL_APPEARANCE = {transparency:6, blur:16, theme:'system', motion:'light', followSystemTransparency:true};
  function readPanelAppearance() {
    try {
      const saved=JSON.parse(localStorage.getItem(PANEL_APPEARANCE_KEY));
      return {
        followSystemTransparency:saved?.followSystemTransparency ?? !Number.isFinite(saved?.transparency),
        transparency:Number.isFinite(saved?.transparency)?Math.max(0,Math.min(100,saved.transparency)):DEFAULT_PANEL_APPEARANCE.transparency,
        blur:Number.isFinite(saved?.blur)?Math.max(0,Math.min(40,saved.blur)):DEFAULT_PANEL_APPEARANCE.blur,
        theme:['system','light','dark'].includes(saved?.theme)?saved.theme:'system',
        // Legacy "on"/"system" used the 24-layer sheet by default; they migrate to the light default.
        motion:['paper','off','light'].includes(saved?.motion)?saved.motion:'light',
      };
    } catch { return {...DEFAULT_PANEL_APPEARANCE}; }
  }
  function useReducedTransparency() {
    const query = '(prefers-reduced-transparency: reduce)';
    const [reduced, setReduced] = React.useState(() => window.matchMedia?.(query)?.matches === true);
    React.useEffect(() => {
      const media = window.matchMedia?.(query);
      if (!media) return;
      const sync = () => setReduced(media.matches);
      sync();
      media.addEventListener?.('change', sync);
      return () => media.removeEventListener?.('change', sync);
    }, []);
    return reduced;
  }
  function PanelAppearanceSettings({value,onChange,onClose,transparency = value.transparency,blur = value.blur}) {
    const change=patch=>onChange({...value,...patch});
    const pills=(options, current, field, label)=>h('div',{className:'mt-work-appearance-pills',role:'group','aria-label':label},
      options.map(([v,text])=>h('button',{key:v,type:'button',className:current===v?'selected':'','aria-pressed':current===v,onClick:()=>change({[field]:v})},text)));
    return h('div',{className:'mt-work-appearance',role:'group','aria-label':'任务面板外观'},
      h('div',{className:'mt-work-appearance-title'},
        h('span',null,'面板外观'),
        h('button',{type:'button',className:'mt-work-link',onClick:onClose,'aria-label':'收起外观设置'},'完成')),
      h('div',{className:'mt-work-appearance-grid'},
        h('label',null,
          h('span',{className:'mt-work-appearance-head'},h('span',null,'透明度'),h('output',null,transparency+'%')),
          h('input',{type:'range',min:0,max:100,step:1,value:transparency,'aria-label':'背景透明度','aria-valuetext':transparency+'%，0% 为不透明',onChange:e=>change({transparency:Number(e.target.value),followSystemTransparency:false})})),
        h('label',null,
          h('span',{className:'mt-work-appearance-head'},h('span',null,'毛玻璃模糊'),h('output',null,blur+' px')),
          h('input',{type:'range',min:0,max:40,step:1,value:blur,'aria-label':'背景模糊','aria-valuetext':blur+' 像素',onChange:e=>change({blur:Number(e.target.value),followSystemTransparency:false})})),
        h('label',null,h('span',null,'配色'),pills([['system','自动'],['light','浅色'],['dark','深色']], value.theme, 'theme', '面板配色')),
        h('label',null,h('span',null,'收放动效'),pills([['light','轻量'],['paper','纸张'],['off','关闭']], value.motion, 'motion', '收放动画'))),
      h('div',{className:'mt-work-appearance-actions'},
        h('button',{type:'button',onClick:()=>change({transparency:0,blur:0,followSystemTransparency:false})},'纯色背景'),
        h('button',{type:'button',onClick:()=>onChange({...DEFAULT_PANEL_APPEARANCE})},'恢复默认')));
  }
  // Project one rectangular texture band onto its four corners, without rotating the whole card.
  function sheetBandMatrix(width,height,points) {
    const [p0,p1,p2,p3]=points;
    const dx1=p1.x-p2.x,dx2=p3.x-p2.x,dx3=p0.x-p1.x+p2.x-p3.x;
    const dy1=p1.y-p2.y,dy2=p3.y-p2.y,dy3=p0.y-p1.y+p2.y-p3.y;
    const determinant=dx1*dy2-dx2*dy1;
    const g=Math.abs(determinant)>1e-8?(dx3*dy2-dx2*dy3)/determinant:0;
    const k=Math.abs(determinant)>1e-8?(dx1*dy3-dx3*dy1)/determinant:0;
    return 'matrix3d('+[
      (p1.x-p0.x+g*p1.x)/width,(p1.y-p0.y+g*p1.y)/width,0,g/width,
      (p3.x-p0.x+k*p3.x)/height,(p3.y-p0.y+k*p3.y)/height,0,k/height,
      0,0,1,0,p0.x,p0.y,0,1,
    ].join(',')+')';
  }
  function makeSheetScene(panel,button,opening) {
    const started=performance.now(),bounds=panel.getBoundingClientRect(),dock=button.getBoundingClientRect();
    const layer=document.createElement('div');
    layer.className='mt-sheet-flight';layer.setAttribute('aria-hidden','true');layer.inert=true;
    Object.assign(layer.style,{position:'fixed',inset:'0',pointerEvents:'none',zIndex:'41',contain:'layout style paint'});
    // A single live backdrop follows the whole sheet. Texture bands only carry content.
    const surface=getComputedStyle(panel),glass=document.createElement('div');
    glass.className='mt-sheet-glass';
    Object.assign(glass.style,{position:'absolute',inset:'0',backgroundColor:surface.backgroundColor,backdropFilter:surface.backdropFilter,webkitBackdropFilter:surface.backdropFilter,pointerEvents:'none'});
    const shadow=document.createElement('div');
    shadow.className='mt-sheet-shadow';
    Object.assign(shadow.style,{position:'absolute',left:bounds.left+'px',top:bounds.top+'px',width:bounds.width+'px',height:bounds.height+'px',borderRadius:surface.borderRadius,boxShadow:surface.boxShadow,pointerEvents:'none',opacity:'0'});
    layer.appendChild(shadow);layer.appendChild(glass);
    const material={color:surface.backgroundColor,radius:parseFloat(surface.borderTopLeftRadius)||0};
    const bands=[],count=24,bandHeight=bounds.height/count;
    const sourceNodes=[panel,...panel.querySelectorAll('*')];
    const scrolls=sourceNodes.map((el,index)=>({index,top:el.scrollTop,left:el.scrollLeft})).filter(v=>v.top||v.left);
    for(let i=0;i<count;i++){
      const strip=document.createElement('div'),clone=panel.cloneNode(true);
      const top=i*bandHeight,height=Math.min(bounds.height-top,bandHeight+.35);
      Object.assign(strip.style,{position:'absolute',left:'0',top:'0',width:bounds.width+'px',height:height+'px',overflow:'hidden',transformOrigin:'0 0',willChange:'transform'});
      clone.dataset.motion='snapshot';clone.classList.add('mt-sheet-snapshot');
      clone.removeAttribute('id');clone.removeAttribute('aria-label');clone.setAttribute('aria-hidden','true');clone.inert=true;
      clone.querySelectorAll('[id]').forEach(el=>el.removeAttribute('id'));
      Object.assign(clone.style,{position:'absolute',left:'0',top:-top+'px',bottom:'auto',width:bounds.width+'px',height:bounds.height+'px',maxHeight:'none',maxWidth:'none',margin:'0',visibility:'visible',transform:'none',pointerEvents:'none',boxShadow:'none',background:'transparent',backdropFilter:'none',webkitBackdropFilter:'none'});
      strip.appendChild(clone);layer.appendChild(strip);
      bands.push({element:strip,clone,top,height});
    }
    document.body.appendChild(layer);
    for(const band of bands){
      const nodes=[band.clone,...band.clone.querySelectorAll('*')];
      for(const scroll of scrolls){nodes[scroll.index].scrollTop=scroll.top;nodes[scroll.index].scrollLeft=scroll.left;}
    }
    return {panel,layer,glass,shadow,material,bands,bounds,dock,width:bounds.width,height:bounds.height,progress:opening?0:1,velocity:0,target:opening?1:0,started,last:performance.now(),frames:0,maxGap:0,slowFrames:0,buildMs:performance.now()-started,reversals:0};
  }
  function drawSheet(scene) {
    const progress=Math.max(0,Math.min(1,scene.progress)),collapse=1-progress,r=scene.bounds,b=scene.dock;
    const ease=value=>{const t=Math.max(0,Math.min(1,value));return t*t*t*(t*(t*6-15)+10);};
    const mix=(a,b,t)=>a+(b-a)*t;
    // First form the neck at the button. Only then lift the trailing edge into it.
    // Keeping these phases separate avoids the old uniformly compressed trapezoid.
    const pinch=ease(collapse/.48),gather=ease((collapse-.22)/.78);
    const leading=ease(collapse/.66),trailing=ease((collapse-.30)/.70);
    const topY=mix(r.top,b.top,leading),bottomY=mix(r.bottom,b.bottom,trailing);
    const edge=(fraction,right)=>{
      const influence=mix(pinch,gather,ease(fraction));
      return {x:mix(right?r.right:r.left,right?b.right:b.left,influence),y:mix(topY,bottomY,fraction)};
    };
    const destination=scene.target?r:b;
    scene.endpointError=Math.max(Math.abs(topY-destination.top),Math.abs(bottomY-destination.bottom),
      Math.abs(edge(0,false).x-destination.left),Math.abs(edge(1,false).x-destination.left),
      Math.abs(edge(0,true).x-destination.right),Math.abs(edge(1,true).x-destination.right));
    // Match the resting shadow before handing the sheet back to the real panel.
    scene.shadowOpacity=ease((progress-.94)/.04);
    Object.assign(scene.shadow.style,{left:r.left+'px',top:r.top+'px',width:r.width+'px',height:r.height+'px',opacity:String(scene.shadowOpacity)});
    for(const band of scene.bands){
      const top=band.top/scene.height,bottom=(band.top+band.height)/scene.height;
      band.element.style.transform=sheetBandMatrix(scene.width,band.height,[edge(top,false),edge(top,true),edge(bottom,true),edge(bottom,false)]);
    }
    // Clip the live backdrop to the same curved outline, including rounded corners.
    const radius=Math.min(scene.material.radius,scene.width/2,scene.height/2);
    const fractions=new Set(Array.from({length:49},(_,i)=>i/48));
    for(let i=0;i<=8;i++){fractions.add(radius*i/8/scene.height);fractions.add(1-radius*i/8/scene.height);}
    const rows=[...fractions].sort((a,b)=>a-b);
    const outline=(fraction,right)=>{
      const left=edge(fraction,false),end=edge(fraction,true),y=fraction*scene.height;
      const distance=Math.min(y,scene.height-y);
      const inset=distance<radius?radius-Math.sqrt(Math.max(0,radius*radius-(radius-distance)**2)):0;
      return {x:(right?end.x:left.x)+(right?-1:1)*inset/scene.width*(end.x-left.x),y:left.y};
    };
    const points=[...rows.map(y=>outline(y,false)),...rows.slice().reverse().map(y=>outline(y,true))];
    scene.glass.style.clipPath='polygon('+points.map(p=>p.x+'px '+p.y+'px').join(',')+')';
    const fade=Math.max(0,Math.min(1,(progress-.012)*24));
    scene.fade=fade;
    // Parent opacity would isolate the backdrop from the page, so fade only paint/content.
    scene.glass.style.backgroundColor=fade===1?scene.material.color:'color-mix(in srgb, '+scene.material.color+' '+fade*100+'%, transparent)';
    scene.glass.style.visibility=fade>0?'visible':'hidden';
    for(const band of scene.bands)band.element.style.opacity=String(fade);
    scene.panel.style.visibility='hidden';
    scene.panel.style.opacity='';
  }
  // light: one CSS layer (opacity + 4px lift, 160/100ms), skipped under reduced motion.
  // paper: the 24-band sheet, only when the user explicitly picks it. off: no motion.
  function usePaperMotion(panelRef,open,position,policy) {
    const motion=React.useRef({open:null,scene:null,frame:0,timer:0});
    React.useLayoutEffect(()=>{
      const panel=panelRef.current,state=motion.current;
      if(!panel||!position){
        cancelAnimationFrame(state.frame);clearTimeout(state.timer);state.scene?.layer.remove();state.scene=null;state.open=null;return;
      }
      const previous=state.open;state.open=open;
      let button=barOpenState.trigger;
      if(!button?.isConnected||!button.getClientRects().length)button=[...document.querySelectorAll('[data-mentor-toggle]')].find(el=>el.getClientRects().length);
      if(!open&&panel.contains(document.activeElement))button?.focus({preventScroll:true});
      const settle=()=>{
        const scene=state.scene;
        cancelAnimationFrame(state.frame);state.frame=0;clearTimeout(state.timer);state.timer=0;
        if(scene){scene.progress=state.open?1:0;scene.velocity=0;drawSheet(scene);}
        panel.style.opacity='';
        panel.style.visibility=state.open?'visible':'hidden';panel.style.pointerEvents=state.open?'auto':'none';
        panel.dataset.motion=state.open?'open':'closed';
        scene?.layer.remove();state.scene=null;
        if(scene)globalThis.__mtDiag={...(globalThis.__mtDiag||{}),motion:{renderer:'genie-live-glass-crisp',result:panel.dataset.motion,frames:scene.frames,elapsedMs:Math.round(performance.now()-scene.started),buildMs:Math.round(scene.buildMs),maxFrameGapMs:Math.round(scene.maxGap),slowFrames:scene.slowFrames,reversals:scene.reversals}};
      };
      const systemReduced = typeof window !== 'undefined' && typeof window.matchMedia === 'function'
        ? Boolean(window.matchMedia('(prefers-reduced-motion: reduce)')?.matches)
        : false;
      globalThis.__mtDiag={...(globalThis.__mtDiag||{}),motionPolicy:policy,systemReducedMotion:systemReduced};
      // 用户在外观里显式选择「纸张(paper)」缩放收放动效时尊重显式意图，不因 Windows MinAnimate=0 静默吞掉
      if(policy!=='paper'){
        if(state.scene){state.scene.layer.remove();state.scene=null;cancelAnimationFrame(state.frame);}
        if(policy==='off'||systemReduced||previous===null||previous===open){settle();return;}
        clearTimeout(state.timer);
        panel.style.visibility='visible';panel.style.pointerEvents=open?'auto':'none';
        panel.dataset.motion=open?'opening':'closing';
        state.timer=setTimeout(settle,open?160:100);
        return;
      }
      if(!button){settle();return;}
      if(state.scene){
        if(previous!==open)state.scene.reversals++;
        state.scene.target=open?1:0;
        state.scene.bounds=panel.getBoundingClientRect();state.scene.dock=button.getBoundingClientRect();
        panel.dataset.motion=open?'opening':'closing';return;
      }
      if(previous===null||previous===open){settle();return;}
      const panelRect = panel.getBoundingClientRect?.();
      const dockRect = button.getBoundingClientRect?.();
      if (!panelRect || !dockRect || panelRect.width <= 0 || panelRect.height <= 0 || dockRect.width <= 0 || dockRect.height <= 0) {
        settle();
        return;
      }
      const scene=makeSheetScene(panel,button,open);state.scene=scene;
      panel.style.visibility='hidden';panel.style.pointerEvents='none';panel.dataset.motion=open?'opening':'closing';
      drawSheet(scene);
      const tick=now=>{
        if(state.scene!==scene)return;
        const gap=now-scene.last,dt=Math.max(0,gap/1000);scene.last=now;scene.frames++;
        scene.maxGap=Math.max(scene.maxGap,gap);if(gap>34)scene.slowFrames++;
        const omega=scene.target?12.5:14,delta=scene.progress-scene.target,c=scene.velocity+omega*delta,decay=Math.exp(-omega*dt);
        scene.progress=scene.target+(delta+c*dt)*decay;
        scene.velocity=(scene.velocity-omega*c*dt)*decay;
        drawSheet(scene);
        const arrived=scene.endpointError<.25&&(scene.target?scene.shadowOpacity===1:scene.fade===0);
        if(arrived){settle();return;}
        state.frame=requestAnimationFrame(tick);
      };
      state.frame=requestAnimationFrame(tick);
    },[open,position,panelRef,policy]);
    React.useEffect(()=>()=>{const state=motion.current;cancelAnimationFrame(state.frame);clearTimeout(state.timer);state.scene?.layer.remove();state.scene=null;},[]);
  }
  function ComposerSurface({children, appearance, open, ...props}) {
    const anchor = React.useRef(null);
    const panel = React.useRef(null);
    const { position, compact } = useComposerPosition(anchor);
    usePaperMotion(panel,open,position,appearance.motion);
    // React 18 / 19 双兼容的声明式 inert 同步（避免 React 19 下 inert="" 被判 falsy）
    React.useLayoutEffect(() => {
      const el = panel.current;
      if (!el) return;
      try { el.inert = !open; } catch {}
    }, [open, position]);
    const panelAlpha = String((100 - appearance.transparency) / 100);
    const panelBlur = Number.isFinite(appearance.blur) ? Math.max(0, appearance.blur) : 0;
    const backdrop = panelBlur > 0 ? 'blur(' + panelBlur + 'px) saturate(1.8)' : 'none';
    return h(React.Fragment, null,
      h('span', {ref:anchor, hidden:true, 'data-mentor-anchor':''}),
      position ? portalTo(h('section', {...props, ref:panel, 'aria-hidden':!open, 'data-appearance-theme':appearance.theme,
        'data-motion-policy':appearance.motion,
        ...(compact ? {'data-compact':'1'} : {}),
        'data-short':parseFloat(position.maxHeight) < 455 ? '1' : undefined,
        style:{...position,visibility:'hidden',transformOrigin:'50% 50%','--mt-panel-alpha':panelAlpha,'--mt-panel-blur':panelBlur+'px',backgroundColor:'rgba(var(--mt-panel-rgb,250,250,252), '+panelAlpha+')',backdropFilter:backdrop,WebkitBackdropFilter:backdrop}}, children), document.body) : null);
  }
  function TaskPicker({live, minCount = 2}) {
    const tasks=Array.isArray(live.tasks)?live.tasks.filter(t=>t&&t.taskId):[];
    // 没有可选项时不渲染切换器（即使 liveState.taskId 仍记着已选/失效任务）。
    if (!tasks.length) return null;
    const selected=liveState.taskId||'';
    // 已选任务不在列表里 = 失效选择；即使列表不足两项也要露出切换器，
    // 让用户能看到并切走，而不是被旧选择卡在错误态。
    const staleSelection=Boolean(selected)&&!tasks.some(t=>t.taskId===selected);
    if (tasks.length < minCount && !staleSelection) return null;
    return h('select', {className:'mt-work-picker', 'aria-label':'选择导师任务', value:selected, disabled:live.busy, onChange:e=>selectTask(e.target.value)},
      h('option', {value:''}, '当前任务'),
      staleSelection?h('option',{key:'stale-'+selected, value:selected, disabled:true}, '已失效任务 · 请重新选择'):null,
      tasks.map(t=>h('option', {key:t.taskId, value:t.taskId}, (t.objective||'未命名任务').slice(0,28)+' · '+labelStatus(t.phase))));
  }
  const PRIMARY_ACTIONS=new Set(['mentor_task_approve','mentor_task_resume','mentor_task_continue','mentor_review_retry','mentor_task_on']);
  const scrollMemory=new Map();
  function mentorFocus(task, error) {
    const stages = (task.stages || []).filter(Boolean);
    const runs = currentStageRuns(task);
    const done = stages.filter(s => runs.get(s.id)?.status === 'accepted').length;
    const active = stages.filter(s => ['running', 'in_progress', 'executing'].includes(runs.get(s.id)?.status));
    const next = task.nextStep?.text || '';
    const blocking = (task.findings || []).find(f => f.severity === 'blocking' && f.status !== 'closed');
    const normal = task.progress?.headline || active[0]?.title || next || task.objective || '等待任务更新';
    let title = normal;
    let label = labelStatus(task.phase);
    let tone = 'normal';
    let showIssues = false;
    if (error || task.lastPersistError) {
      label = '需要处理'; tone = 'error'; title = error || ('任务保存失败 · ' + textValue(task.lastPersistError));
    } else if (task.phase === 'completed' || task.phase === 'archived') {
      label = labelStatus(task.phase); tone = 'done'; title = task.phase === 'completed' ? '任务已完成' : '任务已归档';
    } else if (task.continuation?.status === 'needs-attention' || task.continuation?.kind === 'rework-circuit-breaker') {
      label = '需要处理'; tone = 'attention'; title = task.continuation.reason || task.continuation.summary || next || '查看执行详情';
    } else if (task.phase === 'awaiting-approval' || task.nextStep?.allowedActions?.includes('mentor_task_approve')) {
      label = '等待确认'; tone = 'attention'; title = '计划等待你批准';
    } else if (task.phase === 'paused' || task.enabled === false) {
      label = task.enabled === false ? '已停止' : '已暂停'; title = task.enabled === false ? '导师已关闭' : '任务已暂停';
    } else if (task.ambiguityReport?.questions?.some(q => q.severity === 'blocking')) {
      label = '等待澄清'; tone = 'attention'; title = task.ambiguityReport.questions.find(q => q.severity === 'blocking').question || '有一个问题需要你确认';
    } else if (blocking || task.unresolved?.blocking > 0) {
      label = '阻断问题'; tone = 'attention'; showIssues = true; title = textValue(blocking) || '有阻断问题待处理';
    }
    const detail = next && next !== title ? next : '';
    return {title, label, tone, detail, done, total: stages.length, showIssues};
  }

  const panelGlyphs = {
    play: 'M7 4.8a1 1 0 0 1 1.5-.86l12 7.2a1 1 0 0 1 0 1.72l-12 7.2A1 1 0 0 1 7 19.2z',
    speed: 'M3 18a10 10 0 1 1 18 0 M12 14l5-6 M5 13h1 M8 8l1 1 M12 6v1 M18 13h1 M13 15a1.5 1.5 0 1 1-3 0 1.5 1.5 0 1 1 3 0',
    down: 'm6 9 6 6 6-6',
    map: 'M2 9h6v6H2z M16 3h6v6h-6z M16 15h6v6h-6z M8 12h4V6h4 M12 12v6h4',
    list: 'M4 6h.01 M4 12h.01 M4 18h.01 M9 6h12 M9 12h12 M9 18h12',
    export: 'M12 3v12 M7 10l5 5 5-5 M4 15v5h16v-5',
    bars: 'M4 19V9 M10 19V4 M16 19v-7 M22 19V7',
    split: 'M5 4v16 M5 16c0-8 14 0 14-10 M16 6l3-3 3 3 M2 17l3 3 3-3',
    clock: 'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0 M12 7v5l3 2',
    pause: 'M8 6v12 M16 6v12',
    minus: 'M5 12h14',
    plus: 'M5 12h14 M12 5v14',

    overview: 'M3 3h7v7H3z M14 3h7v7h-7z M3 14h7v7H3z M14 14h7v7h-7z',
    reviews: 'M9 4H6a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V6a2 2 0 0 0-2-2h-3 M9 2h6v5H9z M8 13l3 3 5-5',
    issues: 'M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0 M12 7v6 M12 17h.01',
    agents: 'M14 8a4 4 0 1 1-8 0 4 4 0 0 1 8 0 M2 20c0-7 16-7 16 0 M17 5a3.5 3.5 0 0 1 0 6.5 M19 15q3 1 3 5',
    archive: 'M3 4h18v4H3z M5 8v12h14V8 M10 12h4',
    branch: 'M5 12h4c4 0 2-7 7-7h2 M5 12h13 M5 12h4c4 0 2 7 7 7h2',
    arrow: 'M5 12h14 M13 6l6 6-6 6',
    check: 'M5 12l4 4L19 6',
    more: 'M5 12h.01 M12 12h.01 M19 12h.01',
  };
  function panelIcon(name, size = 16) {
    return h('svg', {width:size, height:size, viewBox:'0 0 24 24', fill:name === 'play' ? 'currentColor' : 'none', stroke:'currentColor',
      strokeWidth:name === 'more' ? 3.5 : 1.8, strokeLinecap:'round', strokeLinejoin:'round', 'aria-hidden':true},
      h('path', {d:panelGlyphs[name]}));
  }

  function FocusMark({tone}) {
    return h('span', {className:'mt-focus-mark','data-tone':tone,'aria-hidden':true},
      h('svg', {viewBox:'0 0 32 32',width:26,height:26,fill:'currentColor'},
        h('path', {d:'M2 10.5 16 3l14 7.5L16 18z'}),
        h('path', {opacity:.65,d:'m2 16 4-2.1L16 19l10-5.1 4 2.1-14 7.5z'}),
        h('path', {opacity:.38,d:'m2 21.5 4-2.1 10 5.2 10-5.2 4 2.1L16 29z'})));
  }

  function FocusLead({focus}) {
    const title = focus.title;
    return h('section', {className:'mt-focus-lead', 'data-tone':focus.tone},
      h('h3', {title}, title),
      focus.detail ? h('p', {className:'mt-focus-detail'}, focus.detail) : null);
  }

