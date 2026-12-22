  function ComposerBar() {
    const live=useLiveState(), task=live.task;
    const [open,setOpen]=React.useState(barOpenState.open);
    const [expanded,setExpanded]=React.useState(()=>{try{return localStorage.getItem('dsh-mentor:collapsed')!=='closed';}catch{return false;}});
    const [tab,selectTab]=React.useState('overview');
    const [savedAppearance,setAppearance]=React.useState(readPanelAppearance);
    const reducedTransparency = useReducedTransparency();
    const appearance = reducedTransparency && savedAppearance.followSystemTransparency
      ? {...savedAppearance, transparency:0, blur:0} : savedAppearance;
    const [showAppearance,setShowAppearance]=React.useState(false);
    const setTab = target => { setShowAppearance(false); selectTab(target); };
    const [closingId,setClosingId]=React.useState(null);
    const [showClosed,setShowClosed]=React.useState(false);
    const drafts=React.useRef(new Map());
    const [,forceExpire]=React.useState(0);
    const updateAppearance=value=>{
      setAppearance(value);
      try{localStorage.setItem(PANEL_APPEARANCE_KEY,JSON.stringify(value));}catch{}
    };
    const appearanceButton=h('button',{type:'button',id:'mt-appearance-btn',className:'mt-work-appearance-button','aria-label':'任务面板外观设置','aria-expanded':showAppearance,title:'调整面板透明度与主题',onClick:()=>setShowAppearance(v=>!v)},slidersIcon(),'外观');
    const appearanceSettings=showAppearance?h(PanelAppearanceSettings,{value:savedAppearance,transparency:appearance.transparency,blur:appearance.blur,onChange:updateAppearance,onClose:()=>{setShowAppearance(false);focusLater('mt-appearance-btn');}}):null;
    React.useEffect(()=>barOpenState.subscribe(setOpen),[]);
    const hasTask=!!task, taskKey=task?.taskId||task?.id||null;
    React.useEffect(()=>{setClosingId(null);setShowClosed(false);},[taskKey]);
    React.useEffect(()=>{
      if(!live.controlError||!live.controlErrorAt)return undefined;
      const left=CONTROL_ERROR_TTL_MS-(Date.now()-live.controlErrorAt);
      if(left<=0)return undefined;
      const timer=setTimeout(()=>forceExpire(v=>v+1),left+20);
      return ()=>clearTimeout(timer);
    },[live.controlError,live.controlErrorAt]);
    const undoArchive = (() => {
      const now = Date.now();
      if (live.undoArchive && live.undoArchive.until > now) return live.undoArchive;
      if (task?.phase === 'archived' && task?.archivedUndoUntil > now) {
        return { taskId: task.taskId || task.id, revision: task.revision, objective: task.objective || '导师任务', until: task.archivedUndoUntil };
      }
      return null;
    })();
    React.useEffect(()=>{
      if(!undoArchive?.until)return undefined;
      const left=undoArchive.until-Date.now();
      if(left<=0)return undefined;
      const timer=setTimeout(()=>{
        if(liveState.value.undoArchive && liveState.value.undoArchive.until<=Date.now()) publishLive({undoArchive:null});
        forceExpire(v=>v+1);
      },left+30);
      return ()=>clearTimeout(timer);
    },[undoArchive?.taskId,undoArchive?.until]);
    const undoBanner = undoArchive
      ? h('div',{className:'mt-callout',role:'status','data-undo-archive':'1'},
          h('div',{className:'mt-callout-row'},
            h('span',{className:'mt-callout-text'},'已归档「'+(undoArchive.objective||undoArchive.taskId)+'」'),
            h('button',{type:'button',className:'mt-btn-link',disabled:live.busy,onClick:async()=>{const r=await runControl('mentor_task_restore',{taskId:undoArchive.taskId,revision:undoArchive.revision,enforceUndoWindow:true});if(r?.ok)focusLater('mt-work-expand');}},'撤销归档')))
      : null;
    const pendingNotice = live.pendingOperation
      ? h('div',{className:'mt-stale-notice','data-pending-op':live.pendingOperation.id||'1',role:'status'},
          h('span',null,pendingOperationText(live)),
          h('button',{type:'button',className:'mt-btn-text',onClick:refreshLive},'刷新确认'),
          h('button',{type:'button',className:'mt-btn-text',onClick:()=>publishLive({pendingOperation:null})},'知道了'))
      : null;
    React.useEffect(()=>{try{
      document.documentElement.setAttribute('data-mt-bar',open?'rendered':'hidden');
      globalThis.__mtDiag={...(globalThis.__mtDiag||{}),bar:open?'rendered':'hidden',taskId:task?.taskId||null,phase:task?.phase||null,revision:task?.revision??null,uiBuild:'20261125-v9-pro'};
    }catch{}},[hasTask,open,live.loaded,task?.taskId,task?.revision,task?.phase]);
    const collapse=()=>{setExpanded(false);setShowAppearance(false);try{localStorage.setItem('dsh-mentor:collapsed','closed');}catch{}};
    const onPanelKey=event=>{
      if(event?.key!=='Escape')return;
      const layer=escapeLayer({showAppearance,closingId,expanded});
      if(!layer)return;
      event.preventDefault?.();event.stopPropagation?.();
      if(layer==='appearance'){setShowAppearance(false);focusLater('mt-appearance-btn');}
      else if(layer==='editor'){const id=closingId;setClosingId(null);focusLater('mt-close-'+id);}
      else {collapse();focusLater('mt-work-expand');}
    };
    if(!hasTask)return h(ComposerSurface,{className:'mt-work mt-work-empty-card','aria-label':'导师任务',appearance,open,onKeyDown:onPanelKey},
      h('div',{className:'mt-work-top'},
        h(FocusMark,{tone:live.error?'error':'normal'}),
        h('strong',{className:'mt-work-title'},'导师任务'),
        h(TaskPicker,{live,minCount:1}),
        h('div',{className:'mt-work-empty-tools'},refreshButton(),appearanceButton)),
      appearanceSettings,
      undoBanner,
      pendingNotice,
      h('div',{className:'mt-start',role:live.error?'alert':'status'},
        live.error ? h('p',{className:'mt-work-error'},'读取任务失败：'+live.error)
          : live.loaded ? h(React.Fragment,null,
              h('strong',null,'暂无导师任务'),
              h('p',null,'在下方输入目标，在这里跟进计划和进度。'))
            : h('p',null,'正在读取任务…')));
    const toggle=()=>{const next=!expanded;if(!next){collapse();return;}setExpanded(true);try{localStorage.setItem('dsh-mentor:collapsed','open');}catch{}};
    const allowed=task.nextStep?.allowedActions||[];
    const canContinue=task.enabled!==false && ['active','planning','reviewing'].includes(task.phase) && !['REVIEW_FAILED','REVIEW_IN_PROGRESS','WORK_IN_PROGRESS'].includes(task.nextStep?.code);
    const controls=[['mentor_task_approve','批准计划'],['mentor_task_resume','恢复'],['mentor_review_retry','重试审查'],['mentor_task_continue','继续任务'],['mentor_task_on','启用导师'],['mentor_task_pause','暂停'],['mentor_task_off','关闭导师']].filter(([a])=>a==='mentor_task_continue'?canContinue:a==='mentor_task_on'?task.enabled===false&&!['completed','archived'].includes(task.phase):a==='mentor_task_off'?task.enabled!==false&&!['completed','archived'].includes(task.phase):allowed.includes(a));
    if (!task.team?.enabled && task.enabled !== false && ['active','reviewing'].includes(task.phase) && !task.pendingCheckpoint) {
      const offAt=controls.findIndex(([a])=>a==='mentor_task_off');
      controls.splice(offAt>=0?offAt:controls.length, 0, ['mentor_team_start','团队接力']);
    }
    // Exactly one visual primary action.
    const primaryAction=controls.find(([a])=>PRIMARY_ACTIONS.has(a))?.[0]||null;
    const reviewLive=Boolean(task.activeReview&&RUNNING_STATUSES.has(task.activeReview.status));
    const issueTotal=task.unresolved?.total||0;
    const agentCount=(task.participants||[]).length;
    const tabs=[
      {id:'overview', label:'概览'},
      {id:'reviews', label:'审查', dot:reviewLive, count:!reviewLive&&task.reviews?.length?task.reviews.length:0},
      {id:'issues', label:'问题', count:issueTotal, warn:issueTotal>0},
      {id:'agents', label:'智能体', count:agentCount},
    ];
    const tabIds=tabs.map(t=>t.id);
    const onTabKey=event=>{
      const target=tabKeyTarget(tabIds,tab,event?.key);
      if(!target)return;
      event.preventDefault?.();
      setTab(target);focusLater('mt-tab-'+target);
    };
    const statusError=live.error||activeControlError(live);
    const focus = mentorFocus(task, statusError);
    const objective = task.objective || '导师任务';
    const bodyKey = (taskKey || 'task') + ':' + tab;
    const currentProfile = task.v21?.efficiencyProfile ||
      ({strict:'strict', express:'turbo'}[task.rigor?.tier] || 'balanced');
    const actionButton = ([action, title]) => h('button', {
      key:action, type:'button', disabled:live.busy,
      className:!showIssues && action === primaryAction ? 'mt-ctrl-primary' : action === 'mentor_task_off' ? 'mt-ctrl-subtle' : undefined,
      onClick:() => runControl(action),
    }, action === primaryAction && !showIssues ? panelIcon('play',14) : null, title);
    const showIssues = focus.showIssues && tab !== 'issues';
    const primary = showIssues ? null : controls.find(([a]) => a === primaryAction);
    const secondary = controls.filter(([a]) => !primary || a !== primary[0]);
    return h(ComposerSurface,{className:'mt-work mt-focus','aria-label':'导师任务','data-phase':task.phase,appearance,open,onKeyDown:onPanelKey},
      h('div',{className:'mt-mast','data-tone':focus.tone},
        h('div',{className:'mt-work-top'},
        h('button',{type:'button',id:'mt-work-expand',className:'mt-work-expand',onClick:toggle,'aria-expanded':expanded,title:[objective,focus.detail].filter(Boolean).join(' · '),
          'aria-label':(expanded?'收起任务详情':'展开任务详情')+' · '+objective+' · '+focus.title},
          h(FocusMark,{tone:focus.tone}),
          h('span',{className:'mt-work-title'},expanded ? (objective === focus.title ? '导师任务' : objective) : focus.title),
          expanded ? h('span',{className:'mt-phase-label'},focus.label) : null,
          !expanded && objective !== focus.title ? h('span',{className:'mt-focus-sr'},objective) : null,
          focus.total ? h('span',{className:'mt-work-count','aria-label':'已完成 '+focus.done+' 个阶段，共 '+focus.total+' 个阶段'},
            h('span',{className:'mt-progress-ring','aria-hidden':true,style:{'--mt-done':(100*focus.done/focus.total)+'%'}}),
            focus.done+'/'+focus.total) : null,
          h('span',{className:'mt-work-chev','aria-hidden':true}))),
      expanded ? h(FocusLead,{focus}) : null),
      h('div',{className:'mt-work-next mt-focus-sr',role:'status'},
        h('span',null,focus.label+' · '+focus.title)),
      undoBanner,
      pendingNotice,
      expanded?h(React.Fragment,null,
        h('nav',{className:'mt-work-tabs','aria-label':'任务视图'},
          h('div',{className:'mt-work-tablist',role:'tablist','aria-label':'任务视图',onKeyDown:onTabKey},tabs.map(t=>h('button',{
            key:t.id,id:'mt-tab-'+t.id,type:'button',role:'tab',
            className:tab===t.id?'selected':'','aria-selected':tab===t.id,'aria-controls':'mt-tabpanel',
            tabIndex:tab===t.id?0:-1,onClick:()=>setTab(t.id)},
            panelIcon(t.id,15),t.label,
            t.dot?h('span',{className:'mt-tab-dot','aria-hidden':true}):null,
            t.count?h('span',{className:'mt-tab-n'+(t.warn?' mt-tab-n-warn':'')},t.count):null))),
          h(TaskPicker,{live,minCount:2})),
        h('div',{className:'mt-work-body',id:'mt-tabpanel',role:'tabpanel','aria-labelledby':'mt-tab-'+tab,tabIndex:0,key:bodyKey,
          ref:el=>{if(el&&!el.__mtRestored){el.__mtRestored=true;el.scrollTop=scrollMemory.get(bodyKey)||0;}},
          onScroll:event=>{
            const el=event?.currentTarget;
            if(el){
              scrollMemory.delete(bodyKey);
              scrollMemory.set(bodyKey,el.scrollTop);
              while(scrollMemory.size>64){const oldest=scrollMemory.keys().next().value;if(oldest===undefined)break;scrollMemory.delete(oldest);}
            }
          }},
          tab==='agents'?h(ParticipantCards,{task})
            :tab==='reviews'?h(ReviewContent,{task,busy:live.busy})
            :tab==='issues'?h(IssueContent,{task,busy:live.busy,closingId,setClosingId,draftsRef:drafts,showClosed,setShowClosed})
            :h(OverviewContent,{task,busy:live.busy,onSwitchTab:setTab,footerAction:primary?.[0]})),
        appearanceSettings,
        h('footer',{className:'mt-work-footer'},
          live.staleNotice?h('div',{className:'mt-stale-notice',role:'status'},
            h('span',null,STALE_TEXT),
            h('button',{type:'button',className:'mt-btn-text',onClick:()=>publishLive({staleNotice:false})},'知道了')):null,
          h('div',{className:'mt-work-foot-row'},
            h('div',{className:'mt-focus-tools'},
              appearanceButton, refreshButton(),
              taskKey && !['archived','completed'].includes(task.phase)
                ? h('label',{className:'mt-v21-profile-switch','data-v21-profile':currentProfile},
                    panelIcon('speed',16),
                    h('select', {value:currentProfile, disabled:live.busy, 'aria-label':'执行模式',
                      onChange:event=>runControl('mentor_profile_set',{profile:event.target.value})},
                      h('option',{value:'balanced'},'平衡'),
                      h('option',{value:'turbo'},'极速'),
                      h('option',{value:'strict'},'严格')),
                    panelIcon('down',12))
                : null,
              live.busy ? h('span',{className:'mt-work-muted',role:'status'},'处理中…') : null),
            h('div',{className:'mt-work-controls'},
              showIssues ? h('button',{type:'button',className:'mt-ctrl-primary',onClick:()=>{setTab('issues');focusLater('mt-tab-issues');}},'查看问题') : primary ? actionButton(primary) : null,
              secondary.length ? h('details',{className:'mt-focus-secondary'},
                h('summary',{'aria-label':'更多操作',title:'更多操作'},panelIcon('more',18)),
                h('div',null,secondary.map(actionButton))) : null)))):null);
  }

  function MentorToggle() {
    // 2026-11-04 第四轮：这个按钮改成状态条的开关（原来打开一个全屏面板，
    // 面板已按用户要求删除，按钮差点变成摆设）。
    const [open, setLocalOpen] = React.useState(barOpenState.open);
    React.useEffect(() => barOpenState.subscribe(setLocalOpen), []);
    return React.createElement(
      "button",
      {
        type: "button",
        className: "mt-toggle" + (open ? " mt-toggle-on" : ""),
        "aria-label": open ? "隐藏导师状态条" : "显示导师状态条",
        "aria-pressed": open ? "true" : "false",
        title: open ? "点一下收起输入框上方的状态条" : "点一下显示输入框上方的状态条",
        'data-mentor-toggle': '',
        'aria-expanded': open,
        onClick: event => barOpenState.toggle(event.currentTarget),
      },
      "导师模式",
    );
  }

  /**
   * 顶部工具条的任务刷新间隔。
   * 抽成可改的对象是为了单测能把它调到 10ms —— 否则「挂载后才出现的任务
   * 要让 Clear 变亮」这条断言得等 15 秒。
   */
  const HEADER_POLL = { ms: 15000 };

  /**
   * 顶部工具条：`[导师模式] [Clear]`。
   *
   * 2026-11-04（用户要求「在UI里面加上Clear按钮我要随时能Clear」+ 审查打回
   * 「Clear 放 .mt-p-ops 里，折叠/关闭后够不着」）：
   *
   * Clear 放在**会话头部工具槽**，不放状态条里。理由是可达性：
   *   · 状态条展开 → 能点
   *   · 状态条收起（只留一行）→ 能点
   *   · 用「导师模式」把状态条整个关掉 → 还能点
   *   · 导师被 task_off 关掉 → 还能点（归档是本地数据操作，不需要导师开着）
   * 放状态条操作栏里做不到第一条之外的任何一种。
   *
   * 防误触：点第一次变成「确认归档?」，3 秒内再点才执行，否则自动复位。
   * 归档不可逆，不能一下误触就没了。
   */

  function MentorHeaderActions() {
    const live=useLiveState(),task=live.task;
    const [open,setOpen]=React.useState(barOpenState.open),[confirming,setConfirming]=React.useState(false),[notice,setNotice]=React.useState('');
    React.useEffect(()=>barOpenState.subscribe(setOpen),[]);
    React.useEffect(()=>{setConfirming(false);},[task?.taskId||task?.id]);
    React.useEffect(()=>{if(!confirming)return;const timer=setTimeout(()=>setConfirming(false),5000);return()=>clearTimeout(timer);},[confirming]);
    React.useEffect(()=>{if(!notice)return;const timer=setTimeout(()=>setNotice(''),4500);return()=>clearTimeout(timer);},[notice]);
    const clear=async()=>{
      if(!task||live.busy)return;
      if(!confirming){setConfirming(true);return;}
      setConfirming(false);const r=await runControl('mentor_task_clear',{reason:'user-clear'});
      setNotice(r?.ok?'已归档任务':r?.error?.message||'归档失败');
    };
    return h('span',{className:'mt-header-actions'},
      h('button',{type:'button',className:'mt-toggle'+(open?' mt-toggle-on':''),'aria-label':open?'隐藏导师任务面板':'显示导师任务面板','aria-pressed':open,'aria-expanded':open,'data-mentor-toggle':'',onClick:event=>barOpenState.toggle(event.currentTarget)},panelIcon('branch',16),'导师模式'),
      h('button',{type:'button',className:'mt-toggle mt-clear'+(confirming?' mt-clear-confirm':''),disabled:!task||task.phase==='archived'||live.busy,'aria-label':confirming?'确认归档当前导师任务':'归档当前导师任务',title:task?'归档当前选中任务，保留记录':'没有可归档任务',onClick:clear},live.action==='mentor_task_clear'?'归档中…':confirming?'确认归档？':panelIcon('archive',15)),
      notice||pendingOperationText(live)||activeControlError(live)||live.error?h('span',{className:'mt-toast',role:'status'},notice||pendingOperationText(live)||activeControlError(live)||live.error):null);
  }

  /**
   * s3 L3：把「面板里到底有没有内容」算成可读数字。
   * 纯函数，供 MentorPanel 渲染时回报 + 单测直接断言。
   *
   * @param {object|null} task mentor_task_status 返回的 value.task
   * @returns {{task:boolean, taskId:string|null, phase:string|null, revision:number|null,
   *            dagNodes:number, criteria:number, findings:number, nodeRuns:number}}
   */
  function summarizePanelSections(task) {
    const empty = {
      task: false,
      taskId: null,
      phase: null,
      revision: null,
      dagNodes: 0,
      criteria: 0,
      findings: 0,
      nodeRuns: 0,
    };
    if (!task || typeof task !== "object") return empty;

    const stages = Array.isArray(task.stages) ? task.stages : [];
    const criteria = Array.isArray(task.criteria) ? task.criteria : [];
    const nodeRuns = Array.isArray(task.nodeRuns) ? task.nodeRuns : [];
    const taskFindings = Array.isArray(task.findings) ? task.findings : [];
    const runFindings = nodeRuns.reduce(
      (n, r) => n + (r && Array.isArray(r.findings) ? r.findings.length : 0),
      0,
    );

    return {
      task: true,
      taskId: typeof task.id === "string" ? task.id : (task.taskId ?? null),
      phase: typeof task.phase === "string" ? task.phase : null,
      revision: typeof task.revision === "number" ? task.revision : null,
      dagNodes: stages.length,
      criteria: criteria.length,
      findings: taskFindings.length + runFindings,
      nodeRuns: nodeRuns.length,
    };
  }

  /** 把 sections + rect 写进 diag（selfcheck 会带它上行落盘） */
  function reportPanelObservation(task) {
    try {
      const g = globalThis;
      if (!g.__mtDiag) return;
      g.__mtDiag.sections = summarizePanelSections(task);
      g.__mtDiag.panelDataAt = Date.now();
      g.__mtDiag.tabActive = panelState.open === true;
      try {
        const node = g.document ? g.document.querySelector("[data-mt-pane]") : null;
        if (node && typeof node.getBoundingClientRect === "function") {
          const r = node.getBoundingClientRect();
          g.__mtDiag.rect = { w: Math.round(r.width), h: Math.round(r.height) };
        }
      } catch {}
    } catch {}
  }

  function MentorPanel() {
    const [open, setLocalOpen] = React.useState(panelState.open);
    React.useEffect(() => subscribe(() => setLocalOpen(panelState.open)), []);

    const [data, setData] = React.useState(null);
    const [loading, setLoading] = React.useState(false);
    const [error, setError] = React.useState(null);
    const [tick, setTick] = React.useState(0);

    // 请求序号守卫：面板打开后会周期性取数，慢请求可能晚于快请求返回。
    // 没有守卫时「谁最后 resolve 谁说了算」，界面会退回到旧数据。
    // 2026-11-03 修：此前 C1 用例把这个缺陷当成既定行为记录下来了。
    //
    // 2026-11-03 二次修（真机 CDP 注入发现）：守卫只该保护**数据**（防旧数据覆盖新数据），
    // 不能连**错误**一起吞。原实现在 then/catch/finally 里都判 my !== dataSeq.current，
    // 于是「每 5s 一次周期刷新 + 8s 超时」的组合下，每个超时错误都属于旧序号，
    // 被后面的请求顶掉 —— 错误永远不显示、loading 永远不复位、刷新按钮永久 disabled。
    // 真机复现：Network.emulateNetworkConditions latency=9000 后，面板停在「…」且
    // refreshDisabled=true，11s 后仍无任何错误文案。
    const dataSeq = React.useRef(0);

    /**
     * @param {{silent?: boolean}} [opts] silent=后台轮询：不动 loading，避免和用户手动刷新抢状态。
     */
    const refresh = React.useCallback((opts) => {
      const silent = Boolean(opts && opts.silent);
      const my = ++dataSeq.current;
      if (!silent) setLoading(true);
      fetchState(pluginCtx)
        .then((env) => {
          if (env && env.ok) {
            // 数据仍然只允许「最新请求」写，防止旧响应覆盖新数据
            if (my === dataSeq.current) {
              setData(env.value);
              // s3 L3：面板真的拿到了数据 —— 把 sections/rect 写进 diag 供落盘判定
              reportPanelObservation(env.value && env.value.task);
              setError(null);
            }
          } else {
            // 失败信息如实呈现，不因序号落后就丢弃
            const msg =
              (env && env.error && env.error.message) || "取数失败";
            setError(msg);
          }
        })
        .catch((err) => {
          // 兜底：任何未预期异常都要让人看见，不让面板静默卡住
          setError(String((err && err.message) ?? err));
        })
        .finally(() => {
          // 只有非静默请求负责关 loading，且只关自己那一次
          if (!silent) setLoading(false);
        });
    }, []);

    React.useEffect(() => {
      if (!open) return undefined;
      refresh();
      // 面板开着就周期刷新：任务在别处推进（revision 变了）时不用手动点刷新。
      // 用 silent，避免后台轮询把 loading / 错误状态搅乱。
      const t = setInterval(() => refresh({ silent: true }), 5000);
      return () => clearInterval(t);
    }, [open, tick, refresh]);

    if (!open) return null;

    // 同 ComposerBar：fetchState 返回 { ok, value: { task } }，state 里存的是 value，
    // 取 task 必须再下一层。此前这里也写成 `data`，导致面板显示 rev undefined、
    // phase/objective/stages 全空（与状态条同一个 bug 的第二处）。
    const task = data && data.task !== null ? data.task : null;
    const isEmpty = data && data.task === null;

    const head = React.createElement(
      "div",
      { className: "mt-head" },
      React.createElement("div", { className: "mt-title" }, "导师模式"),
      task
        ? React.createElement(
            "span",
            {
              className:
                "mt-badge " + (PHASE_CLASS[task.phase] || ""),
            },
            task.phase,
          )
        : null,
      task
        ? React.createElement(
            "span",
            { className: "mt-badge" },
            "rev " + task.revision,
          )
        : null,
      React.createElement("div", { className: "mt-spacer" }),
      React.createElement(
        "button",
        {
          type: "button",
          className: "mt-btn",
          "aria-label": "刷新",
          title: "刷新",
          disabled: loading,
          onClick: () => setTick((v) => v + 1),
        },
        loading ? "…" : "刷新",
      ),
      React.createElement(
        "button",
        {
          type: "button",
          className: "mt-btn",
          "aria-label": "关闭",
          title: "关闭",
          onClick: () => setOpen(false),
        },
        "✕",
      ),
    );

    let body;
    // 顺序有讲究：**有任务就优先显示任务**。取数异常只在顶部加一条降级提示，
    // 不能像旧实现那样把已经渲染出来的任务整块换成错误页 —— 那等于一次瞬时
    // 失败就把人正在看的东西藏起来（与 ComposerBar 同一性质的缺陷）。
    if (task) {
      const unfinished = (task.unresolved && task.unresolved.items) || [];
      body = React.createElement(
        "div",
        { className: "mt-body" },
        error
          ? React.createElement(
              "div",
              { className: "mt-error", style: { marginTop: "8px" } },
              "取数异常（以下为上次成功的数据）：" + error,
            )
          : null,
        React.createElement(
          "div",
          { className: "mt-meta", style: { marginTop: "10px" } },
          task.objective || "",
        ),
        SectionTitle("验收项", (task.criteria || []).length),
        CriteriaBlock(task.criteria, task.stages),
        SectionTitle("阶段", (task.stages || []).length),
        StagesBlock(task.stages, task.nodeRuns),
        SectionTitle("未关闭问题", unfinished.length),
        FindingsBlock(task.unresolved),
      );
    } else if (error) {
      body = React.createElement(
        "div",
        { className: "mt-body" },
        React.createElement("div", { className: "mt-error" }, "取数失败：" + error),
        React.createElement(
          "div",
          { className: "mt-meta", style: { padding: "0 8px" } },
          "点右上角刷新重试",
        ),
      );
    } else if (isEmpty) {
      body = React.createElement(
        "div",
        { className: "mt-body" },
        React.createElement(
          "div",
          { className: "mt-empty" },
          "当前没有督导任务。",
          React.createElement("br"),
          "用 mentor_task_create 开一个。",
        ),
      );
    } else {
      body = React.createElement(
        "div",
        { className: "mt-body" },
        React.createElement("div", { className: "mt-empty" }, loading ? "加载中…" : "点击刷新取数"),
      );
    }

    return React.createElement(
      "div",
      { className: "mt-panel", role: "complementary", "aria-label": "导师模式督导面板", "data-mt-pane": "1" },
      head,
      body,
      React.createElement(
        "div",
        { className: "mt-foot" },
        React.createElement("span", null, "dsh-mentor 0.1.0"),
        task
          ? React.createElement(
              "span",
              null,
              "ready: " + ((task.readyNodes || []).join(", ") || "无"),
            )
          : null,
      ),
    );
  }

  /* ================================================================== *
   * 插件定义
   * ================================================================== */

  // 诊断层 1：client.js 被浏览器加载并执行到 factory 体。
  // 这条不依赖 DSH 调用任何导出函数，只要文件被加载就会出现。
  try {
    document.documentElement.setAttribute("data-mt-load", "1");
  } catch {}

  // cordis 服务依赖声明。
  //
  // 2026-11-04 第三轮（c7，用户裁定「我不需要这个右侧面板」）：
  // 侧栏相关注册全部删除，因此 `sidebarRight` / `sidebarRightTabs` /
  // `uiConversation` 三个强依赖也一并撤回 —— 留着一个用不上的强依赖，
  // 会让「服务缺失 → 插件不加载 → 连状态条都没了」成为一个真实风险。
  // 插件现在只依赖 slots（挂载 UI）与 connection（RPC 取数）。
  const inject = ["slots", "connection"];

  /* ================================================================== *
   * 自更新：宿主不会向页面推送 client-plugin 变更
   *
   * 2026-11-03 实测（隔离实例，CDP 观察 + 端点探测）：
   *   - 页面只有一条 WebSocket（/api/remote.mux），消息全是
   *     {type:"item",streamId:...} 的会话流，**没有任何 plugin rev 推送**；
   *   - /api/client-modules 在当前版本返回 404；
   *   - 唯一可靠的「宿主当前 serve 的版本」来源是 index HTML 里的
   *     `plugins/??dsh-mentor/client.js&rev=<digest>`。
   * 所以只能轮询：60s 拉一次 index（约 39KB），rev 变了就提示并自动重载，
   * 免得每次改插件都要求使用者手动按 Ctrl+R。
   *
   * 重要限制：这段代码本身也是插件代码 —— **它上线后的第一次仍需手动刷新一次**，
   * 之后再有改动才会自动生效。
   * ================================================================== */

  const UPDATER = {
    stateKey: "dsh-mentor-loaded-rev",
    optOutKey: "mt-auto-reload", // 置为 "0" 可关闭自动重载
    pollMs: 60000,
    countdownSec: 3,
  };

  /** 从 index HTML 里取宿主当前 serve 的 dsh-mentor bundle rev */
  function parseServedRev(html) {
    if (typeof html !== "string") return null;
    const m = html.match(/dsh-mentor\/client\.js&rev=([A-Za-z0-9_-]+)/);
    return m ? m[1] : null;
  }

  /** 本页面实际加载的 rev（来自 boot manifest） */
  function loadedRev() {
    try {
      const boot = typeof window !== "undefined" ? window.__DSH_BOOT__ : null;
      const entry = ((boot && boot.entries) || []).find(
        (e) => e && e.id === "dsh-mentor",
      );
      return entry && entry.rev ? String(entry.rev) : null;
    } catch {
      return null;
    }
  }

  /** 带倒计时的重载提示；可点「稍后」取消本次 */

  function showReloadHint(onReload) {
    try {
      const el=document.createElement('div');el.className='mt-reload';el.setAttribute('role','status');
      const label=document.createElement('span');label.textContent='导师界面有更新，当前对话不会自动刷新。';
      const apply=document.createElement('button');apply.type='button';apply.textContent='更新界面';
      const later=document.createElement('button');later.type='button';later.textContent='稍后';
      apply.addEventListener('click',()=>{el.remove();onReload();});later.addEventListener('click',()=>el.remove());
      el.append(label,apply,later);(document.body||document.documentElement).appendChild(el);return el;
    } catch { return null; }
  }

  /**
   * 轮询宿主 serve 的 bundle rev，发现变化就提示 + 自动重载。
   * @returns {(() => void)|null} dispose
   */
  function watchForUpdates() {
    if (typeof window === "undefined" || typeof document === "undefined") {
      return null;
    }
    let ls = null;
    try {
      ls = window.localStorage;
    } catch {
      ls = null;
    }
    if (ls && ls.getItem(UPDATER.optOutKey) === "0") return null;

    let baseline = loadedRev();
    let stopped = false;
    let hinted = false;

    const check = async () => {
      if (stopped || hinted) return;
      try {
        const r = await fetch("/", { cache: "no-store" });
        if (!r || !r.ok) return;
        const served = parseServedRev(await r.text());
        if (!served) return;
        if (!baseline) { baseline = served; return; }
        if (served === baseline) return;
        // 已经为这个版本重载过就别再刷，避免宿主每次给新 digest 时死循环
        let seen = null;
        try {
          seen = ls ? ls.getItem(UPDATER.stateKey) : null;
        } catch {}
        if (seen === served) return;
        try {
          if (ls) ls.setItem(UPDATER.stateKey, served);
        } catch {}
        hinted = true;
        showReloadHint(() => {
          try {
            window.location.reload();
          } catch {}
        });
      } catch {}
    };

    // 2026-11-03 追加：光靠 60s 轮询，改完代码最多要等一分钟才被发现。
    // 切回窗口 / 页面重新可见 时立刻查一次，把发现延迟压到「切回来即查」。
    // 3s 节流，避免来回切窗口时把 index 请求打爆。
    let lastCheck = 0;
    const triggerCheck = () => {
      const now = Date.now();
      if (now - lastCheck < 3000) return;
      lastCheck = now;
      check();
    };
    const onVisibility = () => {
      try {
        if (document.visibilityState === "visible") triggerCheck();
      } catch {}
    };

    try {
      document.addEventListener("visibilitychange", onVisibility);
      window.addEventListener("focus", triggerCheck);
    } catch {}

    const kick = setTimeout(check, 8000); // 启动后先查一次，不必等满 60s
    const interval = setInterval(check, UPDATER.pollMs);
    return () => {
      stopped = true;
      clearTimeout(kick);
      clearInterval(interval);
      try {
        document.removeEventListener("visibilitychange", onVisibility);
        window.removeEventListener("focus", triggerCheck);
      } catch {}
    };
  }

  function apply(ctx) {
    // 诊断层 2：DSH 真的调用了 apply(ctx)。
    try {
      document.documentElement.setAttribute("data-mt-apply", "1");
    } catch {}

    pluginCtx = ctx;

    // 诊断：把关键事实写到 documentElement 的 data 属性上，便于真机排查
    // （浏览器 console 在某些嵌入场景抓不到，DOM 属性一定读得到）
    const diag = {};
    // s3：把诊断挂到全局，selfcheck 每 30s 随请求体上报 → 插件写进
    // mentor-observation.json 的 reports[].diag，agent 读文件就能判定挂载情况。
    try {
      globalThis.__mtDiag = diag;
    } catch {}

    // 2026-11-04 修 D3/D4：取宿主服务的统一入口。
    // 改前三处一律 ctx.get("sidebarRight")，结果全部 undefined，表现为：
    //   registeredTab=false / tabErr「sidebarRightTabs / sidebarRight 均不可用」
    //   openTabErr「sidebarRight.openTab 不可用」
    //   registeredEvents=false / eventsErr「uiConversation.events 不可用」
    // 根因不在服务名，而在 package.json 的 dsh.client.inject：原来只声明了 4 个包，
    // 缺 dsh-client-ui-sidebar-right（sidebarRight / sidebarRightTabs 的提供方）
    // 与 dsh-client-ui-chat（uiConversation 的提供方），这两个服务在客户端运行时
    // 里根本没被加载。对照 dsh-task-supervisor 的 inject 声明可见差异，已补齐。
    // 另把「属性注入」与「ctx.get 反射」两种取法都试：cordis 声明 inject 后服务
    // 是 ctx 上的属性，而 ctx.get 走服务注册表，真机上不一定两者同时可用。
    const service = (name) => {
      try {
        const viaProp = ctx ? ctx[name] : undefined;
        if (viaProp !== undefined && viaProp !== null) return viaProp;
      } catch (e) {
        /* 属性访问被 getter 挡住时退回 ctx.get */
      }
      try {
        return typeof ctx.get === "function" ? ctx.get(name) : undefined;
      } catch (e) {
        return undefined;
      }
    };
    // 记录每个服务的两条取法结果，供真机排查（属性有 / 反射有 / 都没有）
    try {
      diag.serviceProbe = {};
      for (const name of ["slots", "sidebarRight", "sidebarRightTabs", "uiConversation"]) {
        const viaProp = ctx ? ctx[name] : undefined;
        const viaGet = typeof ctx.get === "function" ? ctx.get(name) : undefined;
        diag.serviceProbe[name] = {
          prop: viaProp === undefined || viaProp === null ? "none" : typeof viaProp,
          get: viaGet === undefined || viaGet === null ? "none" : typeof viaGet,
        };
      }
    } catch (e) {
      diag.serviceProbeErr = String((e && e.message) ?? e);
    }

    // 2026-11-04 修 P2-1：挂载失败原来只写内存 diag —— 页面刷新就没了；
    // ensureStyle 抛错还会把后面所有诊断一起带走（走不到末尾那次落 DOM）。
    // 现在统一走这两个函数：diag 字段 + DOM 属性（面板一眼可见）+ console.warn。
    const flushDiag = () => writeDiagAttr(diag);
    const reportMountFailure = (key, err) => {
      const msg = recordMountFailure(diag, key, err);
      if (typeof console !== "undefined") {
        console.warn("[dsh-mentor] 挂载失败 " + key + ": " + msg);
      }
    };
    try {
      diag.hasGet = typeof ctx.get === "function";
      diag.ctxKeys = Object.keys(ctx).slice(0, 40);
    } catch (e) {
      diag.ctxKeysErr = String((e && e.message) ?? e);
    }
    try {
      const s = typeof ctx.get === "function" ? ctx.get("slots") : "no-get";
      diag.slotsKind = typeof s;
      diag.slotsIsUndef = s === undefined;
      if (s && typeof s === "object") {
        diag.slotsKeys = Object.keys(s).slice(0, 20);
      }
    } catch (e) {
      diag.slotsErr = String((e && e.message) ?? e);
    }

    try {
      ensureStyle();
    } catch (e) {
      reportMountFailure("style", e);
    }

    const slots = service("slots");

    if (slots === undefined) {
      diag.result = "slots-undefined";
      flushDiag();
      if (typeof console !== "undefined") {
        console.warn("[dsh-mentor] slots 服务不可用，面板未挂载");
      }
      return;
    }

    liveDispose?.();
    liveDispose = startLive(ctx);
    for (const fn of slotDisposers.splice(0)) {
      try { fn?.(); } catch {}
    }

    diag.hasInject = typeof slots.inject === "function";
    diag.hasRegister = typeof slots.register === "function";

    try {
      // 会话头部的工具条：导师模式开关 + Clear（Clear 必须随时可点，
      // 所以放这里而不是状态条操作栏里 —— 后者折叠时整块不渲染）
      const offToggle = slots.inject("conversation.session.header.utilities", () =>
        slots.register(
          {
            name: "conversation.session.header.utilities",
            id: "mentor-toggle",
            order: 90,
            label: () => "导师模式",
          },
          makeHotSlot("MentorHeaderActions", (props) =>
            React.createElement(MentorHeaderActions, { ...props, ctx }),
          ),
        ),
      );
      if (typeof offToggle === "function") slotDisposers.push(offToggle);
      diag.registeredToggle = true;
    } catch (e) {
      reportMountFailure("toggle", e);
    }

    // 2026-11-04 第三轮（c7，用户裁定「我不需要这个右侧面板」）：
    // `shell.overlay` 的全屏浮层面板注册已删除。
    // 它是 `shell.overlay` 而不是侧栏，一旦 panelState.open 就是整屏覆盖 ——
    // 这正是「UI 太大遮住对话」的结构性来源。用户只需要输入框上方那条。
    // 组件 MentorPanel 定义暂时保留（不注册即不渲染），便于将来需要时快速接回。
    diag.registeredPanel = false;
    diag.panelDisabledReason = "removed-by-user-request";

    try {
      // 输入框区域的挂载点。DSH 该区域有 12 个 slot，实测：
      //   conversation.composer.dock → 可注册、组件会被调用（activity pill 所在 dock）
      //   conversation.composer.bar  → 注册后整个 dsh-client-ui-conversation 包加载失败，不可用
      const offBar = slots.inject("conversation.composer.dock", () =>
        slots.register(
          {
            name: "conversation.composer.dock",
            id: "mentor-bar",
            order: 10,
            label: () => "导师模式",
          },
          makeHotSlot("ComposerBar", ComposerBar),
        ),
      );
      if (typeof offBar === "function") slotDisposers.push(offBar);
      diag.registeredBar = true;
    } catch (e) {
      reportMountFailure("bar", e);
    }

    // ---- s3：右侧栏面板（对照 dsh-task-supervisor/patched/lib/client.js:8421-8440）----

    // ① tab 内容槽。只 openTab 没它，tab 打开就是空白。
    // 2026-11-04 第三轮（c7）：侧栏相关的四处注册全部删除 ——
    //   ① `sidebar.right.pane.tab` 内容槽
    //   ② `sidebarRightTabs` / `sidebarRight` 的 tab 注册
    //   ③ `openTab` 触发器（`globalThis.__mtOpenTab`）
    //   ④ `uiConversation.events` 的 review/milestone 订阅
    // 用户明确说「我不需要这个右侧面板」。删掉后也顺带消除了两类噪音：
    // 真机 diag 里长期为 false 的 registeredTab / registeredEvents，
    // 以及 `sidebarRight` / `uiConversation` 服务缺失时的报错路径。
    // 状态条（conversation.composer.dock）与顶部入口（…session.header.utilities）
    // 不依赖这些服务，删除不影响它们。
    diag.registeredPaneTab = false;
    diag.registeredTab = false;
    diag.registeredEvents = false;
    diag.sidebarRemovedReason = "removed-by-user-request";

    // 薄壳热更新：UI 由远端模块提供，改 lib/hot-ui.js 不用刷新页面（重入 apply 时先释放旧定时器）
    try {
      hotUiDispose?.();
      hotUiDispose = startHotUi();
      diag.hotUi = true;
    } catch (e) {
      diag.hotUi = false;
      diag.hotUiErr = String((e && e.message) ?? e);
    }

    // 版本自检：把「页面加载的是哪一版」渲染成可见读数
    try {
      selfCheckDispose?.();
      selfCheckDispose = startSelfCheck();
      diag.selfCheck = true;
    } catch (e) {
      diag.selfCheck = false;
      diag.selfCheckErr = String((e && e.message) ?? e);
    }

    // 自更新轮询：宿主不推送 plugin 变更，只能自己发现新 bundle。
    try {
      updaterDispose?.();
      updaterDispose = watchForUpdates();
      diag.updater = typeof updaterDispose === "function";
    } catch (e) {
      diag.updater = false;
      diag.updaterErr = String((e && e.message) ?? e);
    }

    diag.result = "done";
    flushDiag();
    return () => {
      liveDispose?.(); liveDispose = null;
      for (const fn of slotDisposers.splice(0)) {
        try { fn?.(); } catch {}
      }
      updaterDispose?.(); updaterDispose = null;
      hotUiDispose?.(); hotUiDispose = null;
      selfCheckDispose?.(); selfCheckDispose = null;
    };
  }

  exports.inject = inject;
  exports.apply = apply;
  // 测试出口：让 node --test 能直接驱动这些纯函数 / 组件，不必启动浏览器。
  // 约定：__test 只被 test/client.test.mjs 使用，不应出现在任何运行时代码路径里。
  // panelState 暴露出来是为了让测试能把面板置为「打开」态驱动 MentorPanel。
  exports.__test = {
    fetchState,
    // s3 L3：面板内容统计（纯函数，直接断言 sections 字段）
    summarizePanelSections,
    writeDiagAttr,
    recordMountFailure,
    // 自采度量（纯函数：输入真实 DOM 元素，输出区块/文本读数）
    // 单测直接打这两个函数，不必依赖 mini React runtime 造出真 DOM。
    collectBarSections,
    readBarText,
    // 状态条显隐开关（顶部「导师模式」按钮控制）
    barOpenState,
    // 顶部工具条（导师模式开关 + Clear），Clear 的可达性在这里保证
    MentorHeaderActions,
    // 只为单测：把工具条的轮询间隔调到毫秒级
    setHeaderPollMs: (ms) => {
      HEADER_POLL.ms = ms;
    },
    getHeaderPollMs: () => HEADER_POLL.ms,
    callCommand,
    ComposerBar,
    MentorToggle,
    MentorPanel,
    panelState,
    // 只为单测：把 8s 超时调小，测「请求挂起 → 超时后 loading 复位」
    setFetchTimeout: (ms) => {
      FETCH_TIMEOUT.ms = ms;
    },
    getFetchTimeout: () => FETCH_TIMEOUT.ms,
    // 自更新相关（纯函数，便于单测）
    parseServedRev,
    loadedRev,
    watchForUpdates,
    // 薄壳热更新（便于单测：求值、回退、切换）
    evalHotUi,
    refreshHotUi,
    makeHotSlot,
    hotUiState: hotUi,
    // 版本自检（便于单测：读数成功 / 降级 unknown）
    refreshSelfCheck,
    VersionChip,
    selfCheckState: selfCheck,
    selfCheckListeners,
    // Round 4 rules (pure) and components
    mentorFocus,
    shouldFollowStream,
    nextCompact,
    tabKeyTarget,
    escapeLayer,
    visibleIssues,
    canSubmitClose,
    activeControlError,
    isTaskLive,
    readPanelAppearance,
    DEFAULT_PANEL_APPEARANCE,
    runControl,
    selectTask,
    refreshLive,
    isTaskNotFoundError,
    pendingOperationText,
    getLiveState: () => liveState.value,
    IssueContent,
    OverviewContent,
    MindMapView,
    layoutMindMap,
    mindMapFocusSet,
    mindMapSemanticLod,
    mindMapKeyboardNav,
    computeTraceWaterfall,
    formatReviewerXRay,
    computeHumanAttentionInbox,
    suggestNextPromptChip,
    buildOfflineHtmlAuditExport,
    ensureStyle,
    StreamOutput,
    DASHBOARD_CSS,
  };
