  const BAR_OPEN_KEY = "dsh-mentor:bar-open";
  const barOpenState = {
    open: true,
    trigger: null,
    listeners: new Set(),
    read() {
      try {
        const v =
          typeof localStorage !== "undefined" ? localStorage.getItem(BAR_OPEN_KEY) : null;
        // 没存过 → 默认开（保持「有任务就显示」的原行为，开关只是多一个关闭手段）
        return v === null ? true : v === "1";
      } catch (e) {
        return true;
      }
    },
    set(v) {
      this.open = Boolean(v);
      try {
        if (typeof localStorage !== "undefined") {
          localStorage.setItem(BAR_OPEN_KEY, this.open ? "1" : "0");
        }
      } catch (e) {}
      for (const fn of Array.from(this.listeners)) {
        try {
          fn(this.open);
        } catch (e) {}
      }
    },
    toggle(trigger) {
      if (trigger?.isConnected) this.trigger = trigger;
      this.set(!this.open);
      return this.open;
    },
    subscribe(fn) {
      this.listeners.add(fn);
      return () => this.listeners.delete(fn);
    },
  };
  barOpenState.open = barOpenState.read();

  /**
   * 从状态条根节点枚举「真实进了 DOM 的区块」。
   *
   * 输入必须是**挂载后的真实 DOM 元素**，不是渲染输入。这一点很关键：
   * 2026-11-04 的 s2 版本曾用 `collapsed ? [...] : [...]` 拼出一个应然清单塞进 diag，
   * 再拿它当"证据"断言渲染结果 —— 循环自证，什么也没证明（s2 审查指出）。
   * 现在遍历真实子节点，diag 与渲染树一致。
   *
   * @param {Element|null} root 状态条根节点（.mt-p）
   * @returns {string[]} 区块 class 列表，如 ["mt-p-bar","mt-p-collapsed-line"]
   */
  function collectBarSections(root) {
    if (!root || typeof root !== "object" || !root.children) return [];
    const pick = (el) => {
      const cn = el && typeof el.className === "string" ? el.className : "";
      // 不限定 mt-p- 前缀：DAG 区块用的是 mt-dag-canvas / mt-dag-svg，
      // 若只认 mt-p-* 会把整块 DAG 漏掉，「八段齐全」就断言不出来。
      const m = cn.match(/\bmt-[a-z][a-z0-9-]*\b/);
      return m ? m[0] : null;
    };
    const out = [];
    for (const child of Array.from(root.children)) {
      const name = pick(child);
      if (!name) continue;
      out.push(name);
      // 展开区再多走一层，收叶子区块（进度 / 指标 / 解释 / DAG / 任务原话 / 参与）
      if (name === "mt-p-inner") {
        for (const leaf of Array.from(child.children || [])) {
          const sub = pick(leaf);
          if (sub && sub !== name) out.push(sub);
        }
      }
    }
    return out;
  }

  /**
   * 读状态条顶栏的真实文本（折叠空白、去首尾）。
   * 从 DOM 读而不是拼字符串 —— 只有真实文本才能证明「没有 ui:vN 角标 / 没有重复字符」。
   *
   * @param {Element|null} root 状态条根节点
   * @returns {string|null}
   */
  function readBarText(root) {
    if (!root || typeof root.querySelector !== "function") return null;
    const bar = root.querySelector(".mt-p-bar");
    if (!bar || typeof bar.textContent !== "string") return null;
    return bar.textContent.replace(/\s+/g, " ").trim();
  }

  /**
   * 输入框上方的状态条。
   *
   * 挂在 DSH 官方 slot `conversation.composer.dock`（位于输入框上方），
   * 顶部入口控制显隐；任务详情在输入框上方展开。
   *
   * 数据策略：共享任务快照；按运行状态自适应轮询，无任务时低频发现新任务。
   */

  // Header and dashboard subscribe to one ordered snapshot, including controls.
  const liveState = { value: {task:null,tasks:[],loaded:false,error:null,controlError:null,controlErrorCode:null,controlErrorAt:0,staleNotice:false,undoArchive:null,pendingOperation:null,busy:false,updatedAt:0}, listeners:new Set(), ctx:null, timer:null, pending:null, epoch:0, stopped:true, taskId:null };
  function publishLive(patch) {
    liveState.value={...liveState.value,...patch};
    for(const fn of Array.from(liveState.listeners)) {
      try { fn(liveState.value); } catch {}
    }
  }
  function scheduleLive() {
    if(liveState.stopped) return;
    clearTimeout(liveState.timer);
    const t=liveState.value.task;
    // 2026-11-24（Round 5a）：participants 里出现空洞时（旧夹具/掉字段的历史状态）
    // `p.streaming` 会抛 TypeError，而这段跑在 setTimeout 里 —— 一次异常就让轮询链
    // 永久停摆、面板再也不刷新。同文件 isTaskLive 一直是有 `p&&` 保护的，这里补齐。
    const running=t && (t.participants||[]).some(p=>p&&(p.streaming || ['running','streaming','executing','queued'].includes(p.status)));
    const hidden=typeof document!=='undefined' && document.visibilityState==='hidden';
    liveState.timer=setTimeout(refreshLive,hidden?15000:running?1200:t&&!['completed','archived'].includes(t.phase)?2500:10000);
  }
  /**
   * 按 operationId 从 state 快照附带的服务端台账取回操作结果。
   * 没有台账记录（命令未执行/未登记）或状态非 done 时绝不确认。
   */
  function findOperationEntry(value, operationId) {
    if(!operationId||!value||typeof value!=='object') return null;
    const maps=[];
    if(value.operations&&typeof value.operations==='object') maps.push(value.operations);
    if(value.task&&value.task.operations&&typeof value.task.operations==='object') maps.push(value.task.operations);
    if(Array.isArray(value.tasks)){
      for(const t of value.tasks){
        if(t&&t.operations&&typeof t.operations==='object') maps.push(t.operations);
      }
    }
    for(const ops of maps){
      if(Object.prototype.hasOwnProperty.call(ops,operationId)) return ops[operationId];
    }
    return null;
  }
  /**
   * 超时操作只能「待确认」：后台没被撤销，不能直接报失败。
   * 只接受服务端台账结果：
   *   · done 且任务快照与台账结果（任务 id / resultRevision / clear-restore 的 phase 约束）一致 → confirmed；
   *   · failed → failed 终态（提示并结束待确认）；
   *   · 台账记录不存在或长期 pending 超过保留窗口 → expired 终态（不再长期滞留 pending）。
   * 不再靠本地 revision 前进或 phase 猜测。
   */
  const OPERATION_LEDGER_TTL_MS=5*60*1000;
  function confirmedOperationPatch(next, env) {
    const pending=liveState.value.pendingOperation;
    if(!pending||pending.status!=='pending'||!pending.id) return null;
    const entry=findOperationEntry(env?.value,pending.id);
    const startedAt=Number(pending.at);
    const aged=Number.isFinite(startedAt)&&startedAt>0&&(Date.now()-startedAt)>OPERATION_LEDGER_TTL_MS;
    const expiredPatch=()=>({pendingOperation:{...pending,status:'expired',expiredAt:Date.now(),expiredBy:'operation-ledger'}});
    if(!entry){
      // 台账已查不到该操作（重启丢失/被历史窗口淘汰）：超过窗口后结束 pending。
      return aged?expiredPatch():null;
    }
    const actionMismatch=Boolean(entry.action&&pending.action&&entry.action!==pending.action);
    const taskMismatch=Boolean(entry.taskId&&pending.taskId&&entry.taskId!==pending.taskId);
    if(actionMismatch||taskMismatch){
      // P2-4：台账记录与本轮请求不一致是确定性冲突，立即落 mismatch 终态，
      // 不再 return null 让待确认永久滞留；任务列表由 refreshLive 照常恢复。
      return {pendingOperation:{...pending,status:'mismatch',mismatchAt:Date.now(),mismatchBy:'operation-ledger',mismatchField:actionMismatch&&taskMismatch?'action+taskId':(actionMismatch?'action':'taskId'),ledgerAction:entry.action??null,ledgerTaskId:entry.taskId??null}};
    }
    if(entry.status==='failed'){
      return {pendingOperation:{...pending,status:'failed',failedAt:Date.now(),error:entry.error||null,failedBy:'operation-ledger'}};
    }
    if(entry.status!=='done') return aged?expiredPatch():null;
    const nextId=next&&(next.taskId||next.id);
    if(!next||!nextId||nextId!==pending.taskId) return aged?expiredPatch():null;
    const taskRev=Number(next.revision);
    const ledgerRev=Number(entry.resultRevision);
    const baseRev=Number(pending.revision);
    if(!Number.isFinite(taskRev)||!Number.isFinite(ledgerRev)) return aged?expiredPatch():null;
    // 任务快照必须已到达服务端台账记录的结果 revision，不能是任意并发推进。
    if(taskRev<ledgerRev) return aged?expiredPatch():null;
    if(pending.action==='mentor_task_clear'){
      if(next.phase!=='archived') return aged?expiredPatch():null;
    } else if(pending.action==='mentor_task_restore'){
      if(next.phase==='archived') return aged?expiredPatch():null;
      if(!Number.isFinite(baseRev)||taskRev<=baseRev) return aged?expiredPatch():null;
    } else if(Number.isFinite(baseRev)&&taskRev<baseRev){
      return aged?expiredPatch():null;
    }
    return {pendingOperation:{...pending,status:'confirmed',confirmedAt:Date.now(),confirmedRevision:taskRev,confirmedBy:'operation-ledger'}};
  }
  function pendingOperationText(v) {
    const p=v&&v.pendingOperation;
    if(!p)return '';
    const id=p.id?'（操作 ID '+p.id+'）':'';
    if(p.status==='confirmed')return '操作已确认完成'+id;
    if(p.status==='failed')return '操作执行失败'+id+(p.error?'：'+p.error:'')+'；已恢复任务列表，请核对后重试';
    if(p.status==='missing')return '目标任务已不存在或已切换'+id+'；已恢复任务列表，请重新选择任务';
    if(p.status==='mismatch')return '操作台账记录与本次请求不一致'+id+'；已恢复任务列表，请核对后重新操作';
    if(p.status==='expired')return '操作台账已过期，无法确认结果'+id+'；已恢复任务列表，请核对后重新操作';
    return '操作结果待确认'+id+'：请求超时，后台可能仍在执行，请刷新核对';
  }
  function refreshLive() {
    if(!liveState.ctx||liveState.stopped) return Promise.resolve();
    if(liveState.pending) return liveState.pending;
    const epoch=liveState.epoch;
    const pending=liveState.value.pendingOperation;
    const selection={};
    if(liveState.taskId) selection.taskId=liveState.taskId;
    if(pending&&pending.status==='pending'){
      // 超时后按 operationId 查询台账；clear 后任务已归档时仍需显式 taskId 取回任务快照。
      if(pending.taskId&&!selection.taskId) selection.taskId=pending.taskId;
      if(pending.id) selection.operationId=pending.id;
    }
    liveState.pending=fetchState(liveState.ctx,selection).then(env=>{
      if(liveState.stopped||epoch!==liveState.epoch) return;
      if(!env?.ok) {
        // 明确「任务不存在」：之前手动选的 A 已被同会话的 B 替换时，
        // 不能一直轮询旧 ID；清掉失效选项并立刻重取当前会话任务列表。
        // P2-4：即使没有手动选择、只是 pending.taskId 在临时占位，也要进入清理，
        // 并把待确认操作落 missing 终态，避免下一轮又把旧 taskId 补回来。
        // 普通网络错误仍保留旧任务与旧选择，走既有重试。
        if(isTaskNotFoundError(env)) {
          const pendingNow=liveState.value.pendingOperation;
          const staleIds=new Set();
          if(liveState.taskId) staleIds.add(liveState.taskId);
          if(pendingNow&&pendingNow.status==='pending'&&pendingNow.taskId) staleIds.add(pendingNow.taskId);
          if(staleIds.size>0) {
            liveState.taskId=null;
            liveState.epoch++;
            const tasks=(liveState.value.tasks||[]).filter(t=>t&&!staleIds.has(t.taskId));
            const missingPatch=pendingNow&&pendingNow.status==='pending'&&pendingNow.taskId&&staleIds.has(pendingNow.taskId)
              ? {pendingOperation:{...pendingNow,status:'missing',missingAt:Date.now(),missingTaskId:pendingNow.taskId,missingBy:'task-not-found'}}
              : {};
            publishLive({task:null,tasks,loaded:true,error:null,...missingPatch});
            return;
          }
        }
        publishLive({loaded:true,error:env?.error?.message||'暂时无法更新任务，正在重连'}); return;
      }
      const next=env.value?.task??null,old=liveState.value.task;
      if(old&&next&&(old.taskId||old.id)===(next.taskId||next.id)&&Number(next.revision)<Number(old.revision))return;
      const serverUndo=env.value?.recentUndoArchive&&env.value.recentUndoArchive.until>Date.now()?env.value.recentUndoArchive:null;
      const keptUndo=liveState.value.undoArchive&&liveState.value.undoArchive.until>Date.now()?liveState.value.undoArchive:null;
      const pendingPatch=confirmedOperationPatch(next,env);
      const patch={task:next,tasks:env.value?.tasks||next?.tasks||[],loaded:true,error:null,updatedAt:Date.now(),undoArchive:serverUndo||keptUndo,...(pendingPatch||{})};
      // clear 确认后按既有行为隐藏归档任务，不因显式 taskId 查询把已归档任务重新挂回面板。
      // P2-4：只有 confirmed 终态才隐藏；failed/expired 时任务列表照常恢复展示。
      if(pendingPatch&&pendingPatch.pendingOperation.status==='confirmed'&&pendingPatch.pendingOperation.action==='mentor_task_clear'&&next&&next.phase==='archived') patch.task=null;
      publishLive(patch);
    }).catch(err=>{if(epoch===liveState.epoch)publishLive({error:String(err?.message||err)});}).finally(()=>{
      liveState.pending=null;
      if(!liveState.stopped&&epoch!==liveState.epoch)refreshLive();else scheduleLive();
    });
    return liveState.pending;
  }
  function startLive(ctx) {
    liveState.ctx=ctx;liveState.stopped=false;refreshLive();
    const visible=()=>{if(document.visibilityState!=='hidden')refreshLive();};
    if(typeof document!=='undefined')document.addEventListener('visibilitychange',visible);
    return ()=>{liveState.stopped=true;liveState.epoch++;clearTimeout(liveState.timer);if(typeof document!=='undefined')document.removeEventListener('visibilitychange',visible);};
  }
  function useLiveState() {
    const [state,setState]=React.useState(liveState.value);
    React.useEffect(()=>{liveState.listeners.add(setState);setState(liveState.value);return()=>liveState.listeners.delete(setState);},[]);
    return state;
  }
  function selectTask(taskId) {
    liveState.taskId=taskId||null;liveState.epoch++;
    publishLive({task:null,loaded:false,error:null,controlError:null,controlErrorAt:0,staleNotice:false,pendingOperation:null});refreshLive();
  }
  const STALE_CODES = new Set(['E_STALE_REVISION', 'E_STALE_TASK']);
  const STALE_TEXT = '状态已更新，请核对后再次操作';
  const CONTROL_ERROR_TTL_MS = 8000;
  // A stale revision means the request did not run. The UI refreshes, keeps the
  // user's draft and asks for a deliberate second click; it never replays a write.
  async function runControl(action,params={},opts={}) {
    const t=liveState.value.task;
    const explicitRestore=action==='mentor_task_restore'&&params.taskId&&params.revision!==undefined;
    if((!t&&!explicitRestore)||liveState.value.busy)return{ok:false,error:{message:'任务暂不可操作'}};
    const targetTaskId=explicitRestore?params.taskId:(t.taskId||t.id);
    const targetRevision=explicitRestore?params.revision:t.revision;
    liveState.epoch++;publishLive({busy:true,action,controlError:null,controlErrorCode:null,controlErrorAt:0,staleNotice:false});
    try {
      const result=await callCommand(liveState.ctx,action,{...params,taskId:targetTaskId,revision:targetRevision});
      if(result?.pending===true||result?.error?.code==='E_COMMAND_TIMEOUT'){
        // 超时不等于失败：记录操作 ID，后续状态刷新按 revision/phase 确认实际结果。
        publishLive({pendingOperation:{id:result.operationId||result?.error?.operationId||null,action,taskId:targetTaskId,revision:targetRevision,at:Date.now(),status:'pending'},controlError:null,controlErrorCode:null,controlErrorAt:0});
      }
      else if(!result?.ok){
        const code=result?.error?.code||null;
        if(!opts.inline){
          if(STALE_CODES.has(code))publishLive({staleNotice:true});
          else publishLive({controlError:result?.error?.message||'操作未成功，请刷新后重试',controlErrorCode:code,controlErrorAt:Date.now()});
        }
      }
      else if(action==='mentor_task_clear'){
        const until=result.value?.archivedUndoUntil||0;
        const nextRev=typeof result.value?.revision==='number'?result.value.revision:((t?.revision??0)+1);
        const undoArchive=until>Date.now()?{taskId:result.value?.taskId||targetTaskId,revision:nextRev,objective:t?.objective||'导师任务',until}:null;
        publishLive({task:t?{...t,phase:'archived',revision:nextRev,archivedUndoUntil:until||undefined,live:false}:null,undoArchive});
      }
      else if(action==='mentor_task_restore'){
        liveState.taskId=result.value?.taskId||targetTaskId||null;
        publishLive({undoArchive:null});
      }
      return result;
    }finally{publishLive({busy:false,action:null});liveState.epoch++;refreshLive();}
  }
  /** Control errors leave the status line after a short while; the operation area keeps details. */
  function activeControlError(v, now = Date.now()) {
    if (!v || !v.controlError) return null;
    return !v.controlErrorAt || now - v.controlErrorAt < CONTROL_ERROR_TTL_MS ? v.controlError : null;
  }
  const STATUS_TEXT={planning:'规划中',active:'执行中',reviewing:'待审查','awaiting-approval':'等待批准',paused:'已暂停',completed:'已完成',archived:'已归档',running:'运行中',streaming:'正在回复',executing:'执行工具',queued:'排队中',pending:'待开始',provisional:'待定审阅',reported:'待审查',accepted:'已通过',done:'已结束',failed:'失败',error:'错误',stopped:'已停止',cancelled:'已取消',escalated:'已升档复审',settled:'已结束',dispatched:'已派发',idle:'待命',rework:'待返工',rejected:'需修订',pass:'通过',revise:'需修订',open:'待处理',responded:'待复核',closed:'已关闭','needs-user':'需补充信息',blocked:'受阻',unavailable:'会话不可用','awaiting-integration':'待核对'};
  const h=React.createElement;
  const useIsoLayoutEffect = (fn, deps) => (typeof React.useLayoutEffect === 'function' ? React.useLayoutEffect(fn, deps) : React.useEffect(fn, deps));
  function labelStatus(v){return (typeof v==='string'&&Object.prototype.hasOwnProperty.call(STATUS_TEXT,v))?STATUS_TEXT[v]:(typeof v==='string'&&v?v:'未报告状态');}
  function clockText(at, withSec = false){if(!at)return'';const d=new Date(at);return Number.isNaN(d.getTime())?'':d.toLocaleTimeString([],withSec?{hour:'2-digit',minute:'2-digit',second:'2-digit'}:{hour:'2-digit',minute:'2-digit'});}
  function empty(text){return h('p',{className:'mt-work-empty'},text);}
  function stateBadge(status, live){return h('span',{className:'mt-work-badge','data-status':status,...(live?{'data-live':'1'}:{})},labelStatus(status));}
  function textValue(v){return typeof v==='string'?v:v?.text||v?.message||v?.reason||v?.summary||'';}
  function focusLater(id){setTimeout(()=>{try{document.getElementById(id)?.focus({preventScroll:true});}catch{}},0);}
  function slidersIcon(){return h('svg',{width:13,height:13,viewBox:'0 0 16 16',fill:'none','aria-hidden':true},
    h('path',{d:'M2.5 4h11M2.5 8h11M2.5 12h11',stroke:'currentColor',strokeWidth:'1.4',strokeLinecap:'round'}),
    h('circle',{cx:5.5,cy:4,r:1.7,fill:'rgb(var(--mt-panel-rgb))',stroke:'currentColor',strokeWidth:'1.3'}),
    h('circle',{cx:10.5,cy:8,r:1.7,fill:'rgb(var(--mt-panel-rgb))',stroke:'currentColor',strokeWidth:'1.3'}),
    h('circle',{cx:6.5,cy:12,r:1.7,fill:'rgb(var(--mt-panel-rgb))',stroke:'currentColor',strokeWidth:'1.3'}));}
  function refreshIcon(){return h('svg',{width:14,height:14,viewBox:'0 0 16 16',fill:'none','aria-hidden':true},
    h('path',{d:'M13 8a5 5 0 1 1-1.46-3.54',stroke:'currentColor',strokeWidth:'1.4',strokeLinecap:'round'}),
    h('path',{d:'M13 2.5v3h-3',stroke:'currentColor',strokeWidth:'1.4',strokeLinecap:'round',strokeLinejoin:'round'}));}
  function refreshButton(){return h('button',{type:'button',className:'mt-work-link mt-icon-btn',onClick:refreshLive,'aria-label':'刷新任务状态',title:'刷新'},refreshIcon());}

  /* ---- Pure rules (exported for tests) ---- */
  const RUNNING_STATUSES=new Set(['running','streaming','executing']);
  /** Breathing is reserved for work that is actually executing or being reviewed. */
  function isTaskLive(task){
    if(!task)return false;
    return (task.participants||[]).some(p=>p&&(p.streaming||RUNNING_STATUSES.has(p.status)))||
      Boolean(task.activeReview&&RUNNING_STATUSES.has(task.activeReview.status));
  }
  const STREAM_FOLLOW_PX=24;
  function shouldFollowStream({scrollTop=0,clientHeight=0,scrollHeight=0,hasSelection=false}={}){
    return !hasSelection&&scrollHeight-scrollTop-clientHeight<=STREAM_FOLLOW_PX;
  }
  const COMPACT_ENTER_PX=240, COMPACT_EXIT_PX=256;
  /** Hysteresis keeps the layout from flickering around the threshold. */
  function nextCompact(prev, available){
    if(!Number.isFinite(available))return Boolean(prev);
    return prev?available<COMPACT_EXIT_PX:available<COMPACT_ENTER_PX;
  }
  function tabKeyTarget(ids, current, key){
    const i=ids.indexOf(current);
    if(i<0||!ids.length)return null;
    if(key==='ArrowRight')return ids[(i+1)%ids.length];
    if(key==='ArrowLeft')return ids[(i-1+ids.length)%ids.length];
    if(key==='Home')return ids[0];
    if(key==='End')return ids[ids.length-1];
    return null;
  }
  /** Esc leaves the innermost layer first: popover → editor (draft kept) → details. */
  function escapeLayer({showAppearance,closingId,expanded}={}){
    if(showAppearance)return 'appearance';
    if(closingId)return 'editor';
    if(expanded)return 'collapse';
    return null;
  }
  function visibleIssues(items, showClosed){
    const list=Array.isArray(items)?items.filter(Boolean):[];
    const open=list.filter(f=>f.status!=='closed'), closed=list.filter(f=>f.status==='closed');
    return {open,closed,shown:showClosed?[...open,...closed]:open};
  }
  function canSubmitClose(reason, pending){return !pending&&typeof reason==='string'&&reason.trim().length>=1;}

  /** Streaming text follows the tail only while the reader is already at the bottom. */
  function StreamOutput({text, streamKey, label, live}) {
    const ref=React.useRef(null);
    const follow=React.useRef(true);
    const [behind,setBehind]=React.useState(false);
    const selectionInside=()=>{
      try{
        const sel=typeof window!=='undefined'&&window.getSelection?window.getSelection():null;
        const el=ref.current;
        return Boolean(sel&&!sel.isCollapsed&&el&&sel.anchorNode&&el.contains(sel.anchorNode));
      }catch{return false;}
    };
    const measure=()=>{
      const el=ref.current;if(!el)return;
      follow.current=shouldFollowStream({scrollTop:el.scrollTop,clientHeight:el.clientHeight,scrollHeight:el.scrollHeight,hasSelection:selectionInside()});
      if(follow.current)setBehind(false);
    };
    useIsoLayoutEffect(()=>{follow.current=true;setBehind(false);const el=ref.current;if(el)el.scrollTop=el.scrollHeight;},[streamKey]);
    useIsoLayoutEffect(()=>{
      const el=ref.current;if(!el)return;
      if(follow.current&&!selectionInside()){el.scrollTop=el.scrollHeight;setBehind(false);}
      else setBehind(true);
    },[text]);
    const jump=()=>{const el=ref.current;follow.current=true;setBehind(false);if(el)el.scrollTop=el.scrollHeight;};
    return h('div',{className:'mt-stream'},
      h('pre',{ref,className:'mt-work-output'+(live?' mt-work-stream':''),'aria-label':label,'aria-live':'off',onScroll:measure},text),
      behind?h('button',{type:'button',className:'mt-stream-latest',onClick:jump},'↓ 查看最新'):null);
  }

  function ParticipantCards({task}) {
    const ps=(Array.isArray(task.participants)?task.participants:[]).filter(Boolean);
    if(!ps.length)return empty('暂无智能体活动记录');
    return h('div',{className:'mt-work-records'},ps.map((p,i)=>{
      const live=Boolean(p.streaming||RUNNING_STATUSES.has(p.status));
      const key=p.id||p.sessionId||String(i);
      return h('article',{className:'mt-work-agent mt-record','data-role':p.role,key},
        h('div',{className:'mt-record-head'},
          h('span',{className:'mt-work-avatar','aria-hidden':true},panelIcon(p.role==='reviewer'?'reviews':p.role==='worker'?'agents':'branch',17)),
          h('span',{className:'mt-record-title'},p.name||({main:'主智能体',worker:'执行助手',reviewer:'独立审查'}[p.role])||'智能体'),
          p.stageId?h('span',{className:'mt-tag'},p.stageId):null,
          p.worktree?.branch?h('span',{className:'mt-tag',title:'Worktree 分支：'+p.worktree.branch+(p.worktree.preservedPath?' · 保留目录：'+p.worktree.preservedPath:'')},'wt:'+({active:'隔离中',captured:'待合并',merged:'已合并','no-changes':'无改动',conflict:'合并冲突','head-drifted':'HEAD漂移','skipped-after-conflict':'冲突暂停','aborted-task-inactive':'任务已停',preserved:'成果已保留'}[p.worktree.status]||p.worktree.status||'active')):null,
          stateBadge(p.status,live),
          p.updatedAt?h('span',{className:'mt-record-time'},clockText(p.updatedAt)):null),
        p.worktree?.detail?h('p',{className:'mt-record-sub'},'Worktree：'+textValue(p.worktree.detail)):null,
        p.worktree?.preservedPath?h('p',{className:'mt-record-sub'},'保留目录：'+p.worktree.preservedPath):null,
        textValue(p.activity)?h('p',{className:'mt-record-sub'},textValue(p.activity)):null,
        p.outputText?h(StreamOutput,{text:p.outputText,streamKey:key,label:'智能体输出',live}):null,
        p.error?h('p',{className:'mt-work-error'},textValue(p.error)):null);
    }));
  }

  /**
   * v2.4 · 待人拍板收件箱（OpenHands ResolutionJudge 思想）：
   * 严格区分“技术验证进展”与“是否真需要人类此刻介入”；count === 0 表示可放心托管无需干等。
   */
  function computeHumanAttentionInbox(task) {
    if (!task || typeof task !== 'object' || ['completed', 'archived'].includes(task.phase)) {
      return { needsHuman: false, count: 0, items: [] };
    }
    const items = [];
    if (task.enabled === false) {
      items.push({ kind: 'disabled', label: '导师监督已停用，需手动开启', action: 'mentor_task_on', actionLabel: '开启监督' });
    }
    if (task.phase === 'awaiting-approval') {
      items.push({ kind: 'approval', label: '计划待人工批准', action: 'mentor_task_approve', actionLabel: '批准计划' });
    }
    if (task.phase === 'paused' && task.enabled !== false) {
      items.push({
        kind: 'paused',
        label: task.continuation?.kind === 'rework-circuit-breaker' ? '连续返工触发熔断，需人工介入' : '任务已暂停，待恢复',
        action: 'mentor_task_resume',
        actionLabel: '恢复继续',
      });
    }
    if (task.continuation?.kind === 'stuck-detected') {
      items.push({ kind: 'stuck', label: '检测到无进展死循环，需人工介入', action: 'mentor_task_continue', actionLabel: '介入继续' });
    } else if (task.continuation?.status === 'needs-attention' && task.phase !== 'paused' && task.nextStep?.code !== 'REVIEW_FAILED') {
      items.push({ kind: 'needs-attention', label: textValue(task.continuation.reason) || '存在待人工处理的异常状态', action: 'mentor_task_continue', actionLabel: '继续处理' });
    }
    if (task.nextStep?.code === 'REVIEW_FAILED') {
      items.push({ kind: 'review-failed', label: '独立审查失败，可重试或 /mentor waive', action: 'mentor_review_retry', actionLabel: '重试审查' });
    }
    if (task.ambiguityReport?.blocking === true) {
      items.push({ kind: 'ambiguity', label: '存在阻断级需求歧义待澄清（/mentor clarify）', action: null, actionLabel: null });
    }
    return { needsHuman: items.length > 0, count: items.length, items };
  }

  function formatReviewerXRay(active, now = Date.now()) {
    if (!active || typeof active !== 'object') return null;
    const isRunning = RUNNING_STATUSES.has(active.status);
    const isLive = isRunning || active.status === 'queued';
    const rawElapsed = isLive && Number.isFinite(active.startedAt)
      ? Math.max(0, now - active.startedAt)
      : (Number.isFinite(active.elapsedMs) ? active.elapsedMs : null);
    const elapsedSec = rawElapsed != null ? Math.round(rawElapsed / 1000) : null;
    const modelName = active.modelRoute?.model || null;
    const routeTag = modelName ? (active.modelRoute?.fastTriage ? '⚡ ' + modelName : modelName) : null;
    const phaseMap = { 'waiting-ttft': '等待首 Token', reasoning: '深度思考', streaming: '生成回复', running: '执行中', queued: '排队中' };
    const phaseLabel = typeof active.livePhase === 'string' && active.livePhase.startsWith('tool:')
      ? '调用 ' + active.livePhase.slice(5)
      : (typeof active.livePhase === 'string' && Object.prototype.hasOwnProperty.call(phaseMap, active.livePhase) ? phaseMap[active.livePhase] : null);
    const ttftText = Number.isFinite(active.ttftMs) ? ('TTFT ' + (active.ttftMs >= 1000 ? (active.ttftMs / 1000).toFixed(1) + 's' : active.ttftMs + 'ms')) : null;
    const tokTotal = (Number(active.telemetry?.promptTokens) || 0) + (Number(active.telemetry?.completionTokens) || 0);
    const tokText = tokTotal > 0 ? (tokTotal >= 1000 ? (tokTotal / 1000).toFixed(1) + 'k tok' : tokTotal + ' tok') : null;
    const cov = active.coverageLedger;
    const covText = cov && Number.isFinite(cov.coveragePct) && ((cov.scopeFiles?.length || 0) > 0 || cov.denominatorTruncated)
      ? (cov.denominatorTruncated
          ? ('覆盖 ' + cov.coveragePct + '%（分母截断·未知）')
          : cov.coverageUnknown
            ? ('覆盖 ' + cov.coveragePct + '%（含未知回执）')
            : ('覆盖 ' + cov.coveragePct + '%'))
      : (cov?.coverageUnknown ? '覆盖未知' : null);
    const pills = [
      routeTag,
      active.inlineEligible === true ? '1-Turn 内联' : null,
      elapsedSec != null ? ('已耗时 ' + elapsedSec + 's') : null,
      isLive ? phaseLabel : null,
      ttftText,
      tokText,
      covText,
    ].filter(Boolean);
    // 排队阶段不误报长思考，仅真实运行态触发
    const spiralWarning = Boolean(isRunning && (active.thinkingSpiral === true || (elapsedSec != null && elapsedSec >= 45 && !active.activities?.length && !active.text && !active.outputText)));
    return { pills, elapsedSec, spiralWarning };
  }

  function ReviewContent({task, busy = false}) {
    const active=task.activeReview, reviews=(Array.isArray(task.reviews)?task.reviews:task.lastReview?[task.lastReview]:[]).filter(Boolean);
    const scopeLabel=(kind,stageId)=>(stageId&&stageId!=='__plan__'&&stageId!=='__completion__')?stageId:({plan:'计划审查',completion:'整体验收'}[kind]||'阶段审查');
    const activeLive=Boolean(active&&(RUNNING_STATUSES.has(active.status)||active.status==='queued'));
    const [nowMs,setNowMs]=React.useState(()=>Date.now());
    React.useEffect(()=>{
      if(!activeLive)return undefined;
      setNowMs(Date.now());
      const timer=setInterval(()=>setNowMs(Date.now()),1000);
      return ()=>clearInterval(timer);
    },[activeLive,active?.id]);
    const xray=active?formatReviewerXRay(active,nowMs):null;
    const activeJobId = active?.id || active?.reviewJobId || null;
    const canFastRetry = Boolean(active && active.status === 'failed' && task.enabled !== false && !['paused','completed','archived'].includes(task.phase));
    const activeActivities = Array.isArray(active?.activities) ? active.activities.filter(Boolean) : [];
    return h('div',{className:'mt-work-records'},
      active?h('article',{className:'mt-work-review mt-record'},
        h('div',{className:'mt-record-head'},
          h('span',{className:'mt-record-title'},scopeLabel(active.kind,active.stageId)),
          stateBadge(active.status,activeLive)),
        xray?.pills?.length
          ?h('div',{className:'mt-review-xray',style:{display:'flex',flexWrap:'wrap',gap:'6px',margin:'4px 0 6px',fontSize:'11px',opacity:0.86}},
              xray.pills.slice(0,7).map((txt,idx)=>h('span',{key:idx,className:'mt-tag'},txt)))
          :null,
        xray?.spiralWarning
          ?h('div',{className:'mt-work-error',role:'status',style:{display:'flex',alignItems:'center',gap:'8px',flexWrap:'wrap'}},
              h('span',null,'⚠ 独立审查已持续超过 45 秒尚无正文或工具进展，可能陷入长思考'),
              h('button',{type:'button',className:'mt-btn-link',disabled:busy,onClick:()=>runControl('mentor_task_pause',{reason:'user'})},'暂停审查'))
          :null,
        canFastRetry
          ?h('div',{style:{margin:'4px 0'}},
              h('button',{type:'button',className:'mt-btn-link',disabled:busy,onClick:()=>runControl('mentor_review_retry',{...(activeJobId?{reviewJobId:activeJobId}:{}),fastTriage:true})},'⚡ 切快模型重跑审查'))
          :null,
        active.text||active.outputText
          ?h(StreamOutput,{text:active.text||active.outputText,streamKey:activeJobId||'active',label:'导师当前回复',live:activeLive})
          :h('p',{className:'mt-record-sub'},activeLive?'审查进行中，等待回复…':active.status==='failed'?'审查失败且未返回正文':'暂无正文输出'),
        activeActivities.length
          ?h('details',{className:'mt-fold'},
              h('summary',null,'活动记录 · '+activeActivities.length),
              h('div',{className:'mt-fold-body'},
                h('ul',{className:'mt-work-events'},activeActivities.slice(-15).map((v,i)=>h('li',{key:v.id||i},clockText(v.at||v.time,true),' ',v.name||v.type||'',' ',textValue(v))))))
          :null,
        active.error?h('p',{className:'mt-work-error'},textValue(active.error)):null):null,
      reviews.slice().reverse().map((r,i)=>{
        const rFindings=(Array.isArray(r.findings)?r.findings:[]).filter(Boolean);
        const rSummary=textValue(r.summary||r.finding||r.text);
        return h('article',{className:'mt-work-review mt-record',key:r.id||i},
          h('details',{className:'mt-fold',open:i===0&&(!active||['completed','failed','cancelled'].includes(active.status))},
            h('summary',null,
              h('span',null,scopeLabel(r.scope?.kind||r.kind,r.scope?.stageId||r.stageId)),
              stateBadge(r.verdict),
              r.at?h('span',{className:'mt-record-time'},clockText(r.at)):null),
            h('div',{className:'mt-fold-body'},
              rSummary?h('p',null,rSummary):null,
              rFindings.map((f,n)=>h('p',{key:f.id||n},textValue(f))),
              (r.existingFindingIds||[]).map(id=>h('p',{key:'existing-'+id,className:'mt-record-sub'},'沿用问题：',textValue((task.findings||[]).find(f=>f&&f.id===id))||id)),
              !rFindings.length&&!(r.existingFindingIds||[]).length&&!rSummary?h('p',{className:'mt-record-sub'},'已记录裁决'):null)));
      }),
      !active&&!reviews.length?empty('暂无审查记录'):null);
  }

  /** Issues: open items by default, one inline close editor at a time, closed items behind a count. */
  function IssueContent({task, busy, closingId, setClosingId, draftsRef, showClosed, setShowClosed}) {
    const items=Array.isArray(task.findings)?task.findings:task.unresolved?.items||[];
    const [,force]=React.useState(0);
    const [pending,setPending]=React.useState(null);
    const [errors,setErrors]=React.useState({});
    // 2026-11-24（Round 5a）：draftsRef 缺省时原来每次渲染都新建 Map，
    // 关闭编辑区 / 按 Esc 后草稿会凭空消失。退化成组件内 ref，保证草稿一定留住。
    const localDrafts=React.useRef(new Map());
    const drafts=draftsRef?.current||localDrafts.current;
    const taskKey=task.taskId||task.id||'';
    const dKey=id=>taskKey?taskKey+':'+id:id;
    const readDraft=id=>drafts.has(dKey(id))?drafts.get(dKey(id)):(drafts.get(id)||'');
    if(!items.length)return empty('暂无待处理问题');
    const {open,closed,shown}=visibleIssues(items,showClosed);
    const writable=task.enabled!==false&&!['archived','completed','paused'].includes(task.phase);
    const stopEditing=id=>{setClosingId?.(null);focusLater('mt-close-'+id);};
    const submit=async f=>{
      const k=dKey(f.id);
      const submittedTaskKey=taskKey;
      const reason=readDraft(f.id).trim();
      if(!canSubmitClose(reason,pending))return;
      setPending(k);setErrors(e=>({...e,[k]:null}));
      let r;
      try{r=await runControl('mentor_finding_close',{findingId:f.id,reason},{inline:true});}
      finally{setPending(p=>p===k?null:p);}
      const currentTaskKey=liveState.value.task?.taskId||liveState.value.task?.id||'';
      if(currentTaskKey&&submittedTaskKey&&currentTaskKey!==submittedTaskKey){
        if(r?.ok){drafts.delete(k);}
        return;
      }
      if(r?.ok){drafts.delete(k);drafts.delete(f.id);setClosingId?.(null);}
      else setErrors(e=>({...e,[k]:STALE_CODES.has(r?.error?.code)?STALE_TEXT:(r?.error?.message||'关闭未成功，请重试')}));
    };
    return h('div',{className:'mt-work-records'},
      !open.length?h('p',{className:'mt-work-empty'},'没有未关闭的问题'):null,
      shown.map(f=>{
        const isOpen=f.status!=='closed', blocking=f.severity==='blocking'&&isOpen, editing=closingId===f.id;
        const k=dKey(f.id), draft=readDraft(f.id), mine=pending===k;
        return h('article',{className:'mt-work-issue mt-record',key:f.id,'data-status':f.status,'data-blocking':blocking?'1':'0'},
          h('div',{className:'mt-record-head'},
            stateBadge(f.status),
            f.stageId&&!['__plan__','__completion__'].includes(f.stageId)?h('span',{className:'mt-tag'},f.stageId):null,
            blocking?h('span',{className:'mt-issue-blocking'},'阻断验收'):null,
            isOpen&&writable&&!editing?h('button',{type:'button',id:'mt-close-'+f.id,className:'mt-inline-action',
              disabled:busy||Boolean(pending)||Boolean(closingId),'aria-label':'人工关闭问题 '+f.id,
              onClick:()=>setClosingId?.(f.id)},'关闭'):null),
          h('p',{className:'mt-record-body'},textValue(f.text||f.finding||f)),
          !isOpen&&f.closeReason?h('p',{className:'mt-record-sub'},'关闭理由：'+f.closeReason):null,
          editing?h('div',{className:'mt-close-editor',role:'group','aria-label':'人工关闭问题'},
            h('textarea',{rows:2,maxLength:500,value:draft,disabled:mine,autoFocus:true,
              placeholder:'关闭理由（必填，会记入记录）','aria-label':'关闭理由',
              onChange:e=>{
                const val=e.target.value;
                if(!val){drafts.delete(k);}else{
                  drafts.delete(k);drafts.set(k,val);
                  while(drafts.size>64){const oldest=drafts.keys().next().value;if(oldest===undefined)break;drafts.delete(oldest);}
                }
                force(v=>v+1);
              }}),
            errors[k]?h('p',{className:'mt-work-error',role:'alert'},errors[k]):null,
            h('div',{className:'mt-close-actions'},
              h('button',{type:'button',className:'mt-btn-text',disabled:mine,onClick:()=>stopEditing(f.id)},'取消'),
              h('button',{type:'button',className:'mt-btn-primary',disabled:busy||!canSubmitClose(draft,mine),onClick:()=>submit(f)},mine?'提交中…':'确认关闭'))):null,
          f.responses?.length
            ?h('details',{className:'mt-fold'},
                h('summary',null,'处理记录 · '+f.responses.length),
                h('div',{className:'mt-fold-body'},f.responses.map((r,n)=>h('p',{key:n,className:'mt-record-sub'},r.text||r.response||r.summary||'已记录响应'))))
            :null);
      }),
      closed.length?h('button',{type:'button',className:'mt-closed-toggle','aria-expanded':Boolean(showClosed),
        onClick:()=>setShowClosed?.(v=>!v)},(showClosed?'⌄ ':'› ')+'已关闭 '+closed.length):null);
  }

  function TeamSection({task}) {
    const [stageId, selectStage] = React.useState('');
    const [text, setText] = React.useState('');
    const overview = task.team;
    if (!overview) return null;
    const steps = overview.steps || [];
    const adjustable = steps.filter(step => !['accepted','reported'].includes(step.status));
    const changed = async hold => {
      if (!stageId || !text.trim()) return;
      const result = await runControl('mentor_team_direction', { stageId, direction: text.trim(), hold });
      if (result?.ok) setText('');
    };
    const canAdjust = adjustable.length && !['archived','completed'].includes(task.phase);
    if (!overview.attention && !overview.issue && !overview.hypotheses?.length && !overview.notes?.length && !canAdjust) return null;
    return h('section', {className:'mt-work-team'},
      overview.attention ? h('p', {className:overview.issue ? 'mt-work-error' : 'mt-work-muted', style:{margin:0}}, overview.attention.text)
        : overview.issue ? h('p', {className:'mt-work-error', style:{margin:0}}, overview.issue) : null,
      overview.hypotheses?.length ? h('details', {className:'mt-fold', open:overview.mode === 'diagnosis'},
        h('summary', null, '诊断假设 · '+overview.hypotheses.length),
        h('div', {className:'mt-fold-body'},
          h('ul', {className:'mt-work-stages'}, (overview.hypotheses || []).filter(Boolean).map((item, idx) => h('li', {key:item.id || idx},
            h('div', null, textValue(item.text)),
            h('small', {className:'mt-work-muted'}, (({unconfirmed:'待核对',supports:'有证据支持',refutes:'已被推翻',conflicting:'证据冲突'})[item.status] || labelStatus(item.status)) + (item.nextCheck ? ' · ' + item.nextCheck : ''))))))) : null,
      overview.notes?.length ? h('details', {className:'mt-fold'},
        h('summary', null, '协作记录 · '+overview.notes.length),
        h('div', {className:'mt-fold-body'},
          h('ul', {className:'mt-work-stages'}, [...overview.notes].reverse().map(note =>
            h('li', {key:note.id}, h('div', null, note.text),
              note.evidence ? h('small', {className:'mt-work-muted'}, note.evidence) : null))))) : null,
      canAdjust
        ? h('details', {className:'mt-fold'},
            h('summary', null, '调整阶段方向'),
            h('div', {className:'mt-fold-body'},
              h('div', {className:'mt-work-team-input'},
                h('select', {className:'mt-work-picker', value:stageId, 'aria-label':'调整阶段', onChange:event=>selectStage(event.target.value)},
                  h('option', {value:''}, '选择要调整的阶段…'),
                  adjustable.map(step => h('option', {key:step.id,value:step.id},step.title))),
                h('textarea', {value:text, 'aria-label':'新的执行方向', placeholder:'说明新方向或依据', maxLength:1200, onChange:event=>setText(event.target.value)}),
                h('div', {className:'mt-work-controls'},
                  h('button', {type:'button',className:'mt-ctrl-primary',disabled:!stageId || !text.trim(),onClick:()=>changed(false)}, '应用并继续'),
                  h('button', {type:'button',disabled:!stageId || !text.trim(),onClick:()=>changed(true)}, '暂缓该阶段'))))) : null);
  }

  function renderProofItem(b, key) {
    if (!b || typeof b !== 'object') return null;
    if (b.receipt) {
      const outcome = ({success:'成功',error:'错误',unavailable:'未提供'})[b.receipt.outcome] || b.receipt.outcome;
      return h('div', {className:'mt-proof-chip', key},
        h('strong', null, b.receipt.tool + ' · ' + outcome),
        b.receipt.target ? ' · ' + b.receipt.target : '',
        b.receipt.error ? ' · ' + b.receipt.error : '',
        b.receipt.sha256 ? h('code', {title:'SHA-256: ' + b.receipt.sha256}, ' · #' + b.receipt.sha256.slice(0, 8)) : null);
    }
    if (b.file) {
      return h('div', {className:'mt-proof-chip', key},
        h('strong', null, b.file.file),
        b.file.line ? ' · L' + b.file.line : ' · 全文',
        b.file.snippet ? h('pre', null, b.file.snippet) : null);
    }
    if (b.recheck) {
      return h('div', {className:'mt-proof-chip', key},
        h('strong', null, '自动返工回执'),
        ' · 重开 ' + (b.recheck.reopenedStages || []).join('、'));
    }
    if (b.handoff) {
      return h('div', {className:'mt-proof-chip', key},
        h('strong', null, '助手交接'),
        ' · ',
        (b.handoff.inputs || []).map(x => x.stageId + '/' + x.criterionId).join('、'));
    }
    if (b.check) {
      return h('div', {className:'mt-proof-chip', key},
        h('strong', null, b.check.source || '审查核验'),
        b.check.observation ? ' · ' + b.check.observation : '');
    }
    return h('div', {className:'mt-proof-chip', key}, '已记录验收依据');
  }

  function OverviewContent({task, busy, onSwitchTab, footerAction}) {
    const [viewChoice, setStageView] = React.useState(null);
    const [narrow, setNarrow] = React.useState(false);
    const overview = React.useRef(null);
    useIsoLayoutEffect(() => {
      const el = overview.current;
      if (!el || typeof ResizeObserver !== 'function') return;
      const measure = () => {
        if (el.clientWidth) setNarrow(el.clientWidth < 480);
      };
      measure();
      const observer = new ResizeObserver(measure);
      observer.observe(el);
      return () => observer.disconnect();
    }, []);
    const stageView = viewChoice || (narrow ? 'list' : 'mindmap');
    const [copyState, setCopyState] = React.useState('idle');
    const [lessonPending, setLessonPending] = React.useState(null);
    const [rollbackPreview, setRollbackPreview] = React.useState(null);
    const [rollbackBusy, setRollbackBusy] = React.useState(false);
    const [receiptPreview, setReceiptPreview] = React.useState(null);
    const [exportNotice, setExportNotice] = React.useState('');
    const taskIdKey = task.taskId || task.id || '';
    const activeTaskKeyRef = React.useRef(taskIdKey);
    activeTaskKeyRef.current = taskIdKey;
    const copyTimerRef = React.useRef(null);
    React.useEffect(() => () => {
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    }, []);
    React.useEffect(() => { setRollbackPreview(null); setReceiptPreview(null); setExportNotice(''); }, [taskIdKey]);
    const stages = (task.stages || []).filter(Boolean);
    const runs = currentStageRuns(task);
    const progress = task.progress;
    const stepById = new Map((progress?.steps || []).filter(Boolean).map(s => [s.id, s]));
    const running = stages.filter(stage =>
      ['running', 'in_progress', 'executing'].includes(visibleStageStatus(task, runs.get(stage.id)))).length;
    const taskId = task.taskId || task.id || '';
    const takeoverCmd = taskId ? '/mentor takeover ' + taskId : '';
    const showHandoff = Boolean(taskId && stages.length > 0 && !['archived', 'completed'].includes(task.phase));
    const projectLessons = task.projectLessons || null;
    const candidateLessons = Array.isArray(projectLessons?.candidates) ? projectLessons.candidates : [];
    const acceptedLessons = Array.isArray(projectLessons?.accepted) ? projectLessons.accepted : [];
    const lessonTotal = candidateLessons.length + acceptedLessons.length;
    const rigorInfo = task.rigor || null;
    const rigorLabel = rigorInfo?.tier === 'express' ? '快速' : rigorInfo?.tier === 'strict' ? '严格' : rigorInfo?.tier === 'standard' ? '标准' : null;
    const diffAudits = task.lastDiffAudits && typeof task.lastDiffAudits === 'object' ? Object.entries(task.lastDiffAudits) : [];
    const diffTotals = diffAudits.reduce((acc, [, a]) => {
      acc.files += a?.totalChangedFiles || 0;
      acc.added += a?.totalAddedLines || 0;
      acc.removed += a?.totalRemovedLines || 0;
      acc.undeclared += a?.undeclaredFiles?.length ?? a?.undeclaredCount ?? 0;
      acc.warnings += a?.tamperScan?.warnings?.length ?? a?.tamperWarnings ?? 0;
      return acc;
    }, { files: 0, added: 0, removed: 0, undeclared: 0, warnings: 0 });
    const checkpoints = task.stageCheckpoints && typeof task.stageCheckpoints === 'object' ? task.stageCheckpoints : null;
    const previewRollback = async (stageId) => {
      if (rollbackBusy || busy) return;
      const submittedKey = activeTaskKeyRef.current;
      setRollbackBusy(true);
      try {
        const res = await runControl('mentor_stage_rollback', { stageId, dryRun: true });
        if (activeTaskKeyRef.current === submittedKey && res && res.ok !== false) setRollbackPreview(res.value || res);
      } finally {
        setRollbackBusy(false);
      }
    };
    const confirmRollback = async (stageId, force = false, previewToken = null) => {
      if (rollbackBusy || busy) return;
      const submittedKey = activeTaskKeyRef.current;
      setRollbackBusy(true);
      try {
        const res = await runControl('mentor_stage_rollback', {
          stageId,
          dryRun: false,
          ...(force ? { force: true } : {}),
          ...(previewToken ? { previewToken } : {}),
        });
        if (activeTaskKeyRef.current === submittedKey && res && res.ok === true) setRollbackPreview(null);
      } finally {
        setRollbackBusy(false);
      }
    };
    const scheduleCopyReset = () => {
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => {
        copyTimerRef.current = null;
        setCopyState('idle');
      }, 2500);
    };
    const copyTakeover = async () => {
      if (!takeoverCmd) return;
      if (!navigator?.clipboard?.writeText) {
        setCopyState('failed');
        scheduleCopyReset();
        return;
      }
      try {
        await navigator.clipboard.writeText(takeoverCmd);
        setCopyState('copied');
      } catch {
        setCopyState('failed');
      }
      scheduleCopyReset();
    };
    const handleLesson = async (action, fingerprint) => {
      if (!fingerprint || lessonPending || busy) return;
      setLessonPending(fingerprint);
      try { await runControl(action, { fingerprint }); }
      finally { setLessonPending(null); }
    };
    const copyReceipt = async () => {
      if (busy) return;
      const submittedKey = activeTaskKeyRef.current;
      const res = await runControl('mentor_receipt_build');
      if (activeTaskKeyRef.current !== submittedKey) return;
      const md = res?.value?.markdown || '';
      if (!md) { setExportNotice(res?.error?.message || '生成收据失败'); return; }
      setReceiptPreview(md);
      try {
        if (navigator?.clipboard?.writeText) {
          await navigator.clipboard.writeText(md);
          if (activeTaskKeyRef.current === submittedKey) setExportNotice('已复制 PR 验证收据');
          return;
        }
      } catch {}
      if (activeTaskKeyRef.current === submittedKey) setExportNotice('已生成 PR 验证收据（可在下方复制）');
    };
    const exportPassport = async () => {
      if (busy) return;
      const submittedKey = activeTaskKeyRef.current;
      const res = await runControl('mentor_passport_export');
      if (activeTaskKeyRef.current !== submittedKey) return;
      if (res?.ok && res.value) {
        setExportNotice('已导出任务护照 ' + String(res.value.integrityDigest || '').slice(0, 12));
      } else {
        setExportNotice(res?.error?.message || '导出任务护照失败');
      }
    };
    const exportTrace = async () => {
      if (busy) return;
      const submittedKey = activeTaskKeyRef.current;
      const res = await runControl('mentor_trace_export');
      if (activeTaskKeyRef.current !== submittedKey) return;
      if (res?.ok && res.value) {
        setExportNotice('已导出 ' + (res.value.schemaVersion || 'ATIF') + ' 轨迹');
      } else {
        setExportNotice(res?.error?.message || '导出轨迹失败');
      }
    };
    const stuckAlert = task.continuation?.kind === 'stuck-detected' ? task.continuation : null;
    const ambiguityReport = task.ambiguityReport?.hasAmbiguity && task.ambiguityReport?.questions?.length ? task.ambiguityReport : null;
    const mcpAlerts = Array.isArray(task.mcpSchemaAlerts) && task.mcpSchemaAlerts.length ? task.mcpSchemaAlerts : null;
    const claims = progress?.claims?.length
      ? progress.claims
      : (task.criteria || []).map(c => {
          const st = stages.find(s => (s.criterionIds || []).includes(c.id));
          return { stageId: st ? st.id : '__completion__', id: c.id, title: c.text || c.id, proofs: [], expected: null };
        });
    const provenCount = claims.filter(c => c.proofs && c.proofs.length > 0).length;
    const stageIconChar = tone => tone === 'ok' ? panelIcon('check',14) : tone === 'warn' ? '!' : null;
    const stageSub = (stage, run, status, tone) => {
      const pre = run?.lastPrecheck || task.lastPrechecks?.[stage.id];
      if (pre && pre.ok === false) return '前置硬检查未通过（' + pre.failed + '/' + pre.total + ' 失败）';
      const step = stepById.get(stage.id);
      if (step?.recheck) return step.recheck.reason + ' · 复核 ' + (step.recheck.criterionIds || []).join('、');
      if (tone === 'ok') return '';
      if (status === 'paused' || status === 'stopped') return labelStatus(status);
      if (step?.detail) return step.detail;
      if (status !== 'pending') return labelStatus(status);
      return stage.dependsOn?.length ? '等待 ' + stage.dependsOn.join('、') : '';
    };
    const breaker = task.continuation?.kind === 'rework-circuit-breaker' ? task.continuation : null;
    const hasAlerts = Boolean(breaker || progress?.decisions?.length || stuckAlert || ambiguityReport || mcpAlerts || task.lastPersistError);
    const v21 = task.v21 || null;
    const v21RiskLabel = v21?.riskTier === 'ship' ? 'Ship 极速' : v21?.riskTier === 'show' ? 'Show 异步' : v21?.riskTier === 'ask' ? 'Ask 严审' : null;
    const v21Metrics = v21?.metrics || null;
    const v21Chips = v21 ? [
      v21RiskLabel ? ('轨道 ' + v21RiskLabel) : null,
      v21Metrics?.reviewsTotal > 0 ? ('1-Turn ' + v21Metrics.inlineHitRatePct + '%') : null,
      v21Metrics?.completionFused ? '终审证复用' : null,
      v21Metrics?.shipCount > 0 ? ('Ship 直通 ' + v21Metrics.shipCount) : null,
      v21Metrics?.precheckCacheHits > 0 ? ('CAS 缓存 ' + v21Metrics.precheckCacheHits) : null,
      v21Metrics?.reviewTimePct != null ? ('审阅占 ' + v21Metrics.reviewTimePct + '%') : null,
      v21Metrics?.slowestReview && v21Metrics.slowestReview.durationMs >= 1000
        ? ('瓶颈 ' + (v21Metrics.slowestReview.kind === 'stage' ? v21Metrics.slowestReview.stageId : v21Metrics.slowestReview.kind) + ' ' + (v21Metrics.slowestReview.durationMs / 1000).toFixed(0) + 's')
        : null,
      v21Metrics?.estimatedSavedRoundTrips > 0 ? ('省 ' + v21Metrics.estimatedSavedRoundTrips + ' 轮') : null,
      v21.trustBattery ? ('信任 ' + v21.trustBattery.level + '% · 预算 ' + v21.trustBattery.errorBudgetRemaining + '/' + v21.trustBattery.maxErrorBudget) : null,
      v21.contractWave0?.lockedFilesCount ? ('Wave0 锁 ' + v21.contractWave0.lockedFilesCount + ' 契约') : null,
      v21.provisionalCount > 0 ? ('待定审阅 ' + v21.provisionalCount) : null,
      v21.speculationDisabled ? '推测已熔断' : null,
    ].filter(Boolean) : [];
    const MAX_V21_CHIPS = 4;
    const visibleV21Chips = v21Chips.slice(0, MAX_V21_CHIPS);
    const hiddenV21Count = Math.max(0, v21Chips.length - visibleV21Chips.length);
    const [showMetrics, setShowMetrics] = React.useState(false);
    const humanInbox = computeHumanAttentionInbox(task);
    const attention = humanInbox.items.filter(item =>
      !(['paused','approval','disabled'].includes(item.kind) && item.action === footerAction));

    return h('div', {className:'mt-overview', ref:overview},
      attention.length > 0
        ? h('div', {className:'mt-callout', 'data-human-inbox':String(attention.length), role:'status', style:{margin:'0 0 8px'}},
            h('div', {className:'mt-callout-row'},
              h('span', {className:'mt-callout-text'}, '需要你确认（' + attention.length + '）：' + attention.map(x => x.label).join('；')),
              h('span', {className:'mt-callout-actions'},
                attention.filter(x => x.action && x.action !== footerAction).slice(0, 2).map(x =>
                  h('button', {key:x.kind, type:'button', className:'mt-btn-link', disabled:busy, onClick:()=>runControl(x.action)}, x.actionLabel || x.label)))))
        : null,
      hasAlerts
        ? h('div', {className:'mt-alerts'},
            breaker
              ? h('div', {className:'mt-callout mt-callout-err', role:'alert'},
                  h('div', {className:'mt-callout-row'},
                    h('span', {className:'mt-callout-text'}, breaker.summary || ('阶段 ' + (breaker.stageId || '') + ' 连续返工已触发熔断暂停')),
                    h('span', {className:'mt-callout-actions'},
                      checkpoints && (checkpoints[breaker.stageId] || checkpoints.__task__)
                        ? h('button', {type:'button', className:'mt-btn-link', disabled:busy||rollbackBusy, onClick:()=>previewRollback(checkpoints[breaker.stageId] ? breaker.stageId : '__task__')}, rollbackBusy?'预览中…':(checkpoints[breaker.stageId] ? '从上一快照重来' : '回滚到任务基线'))
                        : null,
                      onSwitchTab ? h('button', {type:'button', className:'mt-btn-link', disabled:busy, onClick:()=>onSwitchTab('issues')}, '查看问题') : null,
                      footerAction === 'mentor_task_resume' ? null : h('button', {type:'button', className:'mt-btn-link', disabled:busy, onClick:()=>runControl('mentor_task_resume')}, '恢复继续'))),
                  (breaker.recentFindings || []).slice(0, 3).map((f, i) =>
                    h('p', {key:f.id || i, className:'mt-record-sub', style:{margin:0}}, '· ' + textValue(f))))
              : null,
            progress?.decisions?.length
              ? h('div', {className:'mt-callout'},
                  progress.decisions.map(d => h('div', {className:'mt-callout-row', key:d.label},
                    h('span', {className:'mt-callout-text'}, d.effect),
                    h('button', {type:'button', className:'mt-btn-link', disabled:busy, onClick:()=>runControl(d.action, d.params)}, d.label))))
              : null,
            stuckAlert
              ? h('div', {className:'mt-callout mt-callout-err', role:'alert', 'data-stuck-alert':'1'},
                  h('div', {className:'mt-callout-row'},
                    h('span', {className:'mt-callout-text'}, '循环卡死拦截（' + (stuckAlert.pattern || 'STUCK') + '）：' + textValue(stuckAlert.reason || '检测到无进展循环')),
                    h('button', {type:'button', className:'mt-btn-link', disabled:busy, onClick:()=>runControl('mentor_task_continue')}, '介入后继续')))
              : null,
            ambiguityReport
              ? h('div', {className:'mt-callout', role:'region', 'data-clarify-banner':'1'},
                  h('div', {className:'mt-callout-row'},
                    h('span', {className:'mt-callout-text'}, '待澄清边界（' + ambiguityReport.questions.length + ' 项）：' + textValue(ambiguityReport.summary || ''))),
                  ambiguityReport.questions.slice(0, 3).map(q =>
                    h('div', {key:q.id, style:{marginTop:'4px'}},
                      h('div', {className:'mt-record-sub'}, (q.severity === 'blocking' ? '[阻断] ' : '') + q.question),
                      h('div', {style:{display:'flex',flexWrap:'wrap',gap:'6px',marginTop:'4px'}},
                        (q.options || []).slice(0, 3).map((opt, idx) =>
                          h('button', {key:idx, type:'button', className:'mt-btn-link', disabled:busy, onClick:()=>runControl('mentor_clarify_answer', {questionId:q.id, answer:opt})}, opt))))))
              : null,
            mcpAlerts
              ? h('div', {className:'mt-callout mt-callout-err', role:'alert', 'data-mcp-alert':'1'},
                  h('span', {className:'mt-callout-text'}, '⚠ 外部 MCP 工具安全告警（' + mcpAlerts.length + ' 项）：' + mcpAlerts.slice(0, 2).map(a => a.summary || a.toolName).join('；')))
              : null,
            task.lastPersistError
              ? h('div', {className:'mt-callout mt-callout-err'},
                  h('span', {className:'mt-callout-text'}, '任务保存失败：' + textValue(task.lastPersistError)))
              : null)
        : null,
      rollbackPreview
        ? (() => {
            const rbHardBlocked = Boolean(
              rollbackPreview.truncated ||
              rollbackPreview.incomplete ||
              rollbackPreview.missingBackups?.length ||
              rollbackPreview.oversizedBackups?.length ||
              rollbackPreview.siblingConflicts?.length
            );
            const rbNeedsForce = Boolean(rollbackPreview.externalConflicts?.length || rollbackPreview.externalCheckWarning);
            const rbReasons = [];
            if (rollbackPreview.truncated) rbReasons.push('⛔ 快照已截断，禁止自动回滚');
            else if (rollbackPreview.incomplete) rbReasons.push('⛔ 快照存在不可读文件，禁止自动回滚');
            if (rollbackPreview.siblingConflicts?.length) rbReasons.push('⛔ 涉及并行兄弟阶段产物（' + rollbackPreview.siblingConflicts.slice(0, 3).join('、') + '）');
            if (rollbackPreview.oversizedBackups?.length) rbReasons.push('⛔ 超大对象无法自动恢复（' + rollbackPreview.oversizedBackups.length + ' 个）');
            if (rollbackPreview.missingBackups?.length) rbReasons.push('⛔ 缺少 ' + rollbackPreview.missingBackups.length + ' 个文件备份（' + rollbackPreview.missingBackups.slice(0, 3).join('、') + '）');
            if (rollbackPreview.externalConflicts?.length) rbReasons.push('⚠ 有外部改动冲突');
            else if (rollbackPreview.externalCheckWarning) rbReasons.push('⚠ ' + rollbackPreview.externalCheckWarning);
            const rbReasonText = rbReasons.length ? '（' + rbReasons.join('；') + '）' : '';
            return h('div', {className:'mt-callout' + (rbHardBlocked ? ' mt-callout-err' : ''), style:{marginBottom:'10px'}, 'data-rollback-preview':'1'},
              h('div', {className:'mt-callout-row'},
                h('span', {className:'mt-callout-text'}, '回滚预览（' + (rollbackPreview.stageId || '') + '）：将恢复 ' + (rollbackPreview.toRestore?.length || 0) + ' 个文件、删除 ' + (rollbackPreview.toDelete?.length || 0) + ' 个新建文件' + rbReasonText),
                h('span', {className:'mt-callout-actions'},
                  h('button', {type:'button', className:'mt-btn-link', disabled:busy||rollbackBusy||rbHardBlocked, onClick:()=>confirmRollback(rollbackPreview.stageId, rbNeedsForce, rollbackPreview.previewToken || null)}, rbHardBlocked ? '不可自动回滚' : (rbNeedsForce ? '强制覆盖回滚' : '确认回滚')),
                  h('button', {type:'button', className:'mt-btn-text', onClick:()=>setRollbackPreview(null)}, '取消'))));
          })()
        : null,
      stages.length
        ? h(React.Fragment, null,
            h('div', {className:'mt-sec-head'},
              h('span', {className:'mt-sec-title'},
                '执行阶段',
                running > 0 ? h('span', {className:'mt-sec-meta mt-num',title:task.parallelism?.limit ? '并行上限 ' + task.parallelism.limit : undefined},
                  running > 1 ? running + ' 项并行' : '1 项进行中') : null),
              h('div', {className:'mt-seg-mini', role:'group', 'aria-label':'阶段展示方式'},
                h('button', {type:'button', className:stageView==='mindmap'?'selected':'', 'aria-pressed':stageView==='mindmap', onClick:()=>setStageView('mindmap'),title:'导图','aria-label':'导图'}, panelIcon('map',16)),
                h('button', {type:'button', className:stageView==='list'?'selected':'', 'aria-pressed':stageView==='list', onClick:()=>setStageView('list'),title:'列表','aria-label':'列表'}, panelIcon('list',16)))),
            stageView === 'mindmap'
              ? h(MindMapView, {task, claims, checkpoints, busy, rollbackBusy, footerAction, onPreviewRollback:previewRollback})
              : h('ul', {className:'mt-stage-list'}, stages.map(stage => {
                  const run = runs.get(stage.id);
                  const status = visibleStageStatus(task, run);
                  const tone = dagNodeTone(status);
                  const sub = stageSub(stage, run, status, tone);
                  return h('li', {className:'mt-stage-row', key:stage.id, 'data-tone':tone, 'data-status':status},
                    h('span', {className:'mt-stage-icon', 'data-tone':tone, 'aria-hidden':true, title:labelStatus(status)}, stageIconChar(tone)),
                    h('div', {className:'mt-stage-main'},
                      h('div', {className:'mt-stage-head'},
                        h('span', {className:'mt-stage-title'}, stage.title || stage.id),
                        h('span', {className:'mt-tag'}, stage.id),
                        run?.attempt > 1 ? h('span', {className:'mt-stage-attempt'}, '第' + run.attempt + '轮') : null,
                        h('span', {className:'mt-sr-only'}, labelStatus(status))),
                      sub ? h('div', {className:'mt-stage-sub'}, sub) : null));
                })))
        : empty('正在整理计划与依赖，就绪后将显示执行阶段。'),
      h('details', {className:'mt-focus-disclosure mt-fold', key:taskId},
        h('summary', null, panelIcon('reviews',16), '执行详情',
          claims.length ? h('span', {className:'mt-sec-meta mt-num'}, '证据 ' + provenCount + ' / ' + claims.length) : null),
      v21Chips.length || rigorLabel
        ? h('div', {className:'mt-v21-strip', 'data-v21-strip':'1'},
            rigorLabel ? h('span', {className:'mt-chip', 'data-rigor':rigorInfo.tier, title:(rigorInfo.reasons || []).join('；')}, '严格度：' + rigorLabel) : null,
            (showMetrics ? v21Chips : visibleV21Chips).map((chip, idx) => h('span', {key:idx, className:'mt-chip'}, chip)),
            hiddenV21Count > 0 ? h('button', {type:'button', className:'mt-chip', 'data-v21-overflow':hiddenV21Count,
              'aria-expanded':showMetrics, title:v21Chips.slice(MAX_V21_CHIPS).join(' · '), onClick:()=>setShowMetrics(v=>!v)},
              showMetrics ? '收起指标' : '+' + hiddenV21Count) : null)
        : null,
      claims.length
        ? h('details', {className:'mt-fold'},
            h('summary', null,
              '验收标准 · ' + claims.length,
              provenCount > 0 ? h('span', {className:'mt-sec-meta mt-num'}, '已绑定 ' + provenCount + '/' + claims.length) : null),
            h('div', {className:'mt-fold-body'},
              h('div', {className:'mt-crit-list'}, claims.map(c =>
                h('div', {className:'mt-crit-item', key:c.stageId + '/' + c.id},
                  h('div', {className:'mt-crit-head'},
                    h('span', {className:'mt-crit-mark', 'data-done':c.proofs?.length?'1':'0', 'aria-hidden':true}, c.proofs?.length ? '✓' : '○'),
                    h('span', {className:'mt-crit-text'}, c.title),
                    h('span', {className:'mt-tag'}, c.stageId === '__completion__' ? '整体验收' : c.stageId)),
                  c.proofs?.length ? h('div', {className:'mt-crit-proofs'}, c.proofs.map((b, i) => renderProofItem(b, i))) : null)))))
        : null,
      diffAudits.length > 0
        ? h('details', {className:'mt-fold', 'data-diff-receipt':'1'},
            h('summary', null,
              '变更收据 · ' + diffTotals.files + ' 文件 (+' + diffTotals.added + '/-' + diffTotals.removed + ')',
              h('span', {className:'mt-sec-meta mt-num'},
                (diffTotals.undeclared > 0 ? '未声明 ' + diffTotals.undeclared : '0 未声明') +
                (diffTotals.warnings > 0 ? ' · 测试提示 ' + diffTotals.warnings : ''))),
            h('div', {className:'mt-fold-body'},
              diffAudits.map(([sid, audit]) => h('div', {key:sid, style:{marginBottom:'6px'}},
                h('div', {className:'mt-record-sub'}, sid + '（' + (audit?.mode || 'diff') + '）：' + (audit?.changedFiles || []).filter(Boolean).map(f => typeof f === 'string' ? f : ((f.path || '?') + ' (+' + (f.addedLines || 0) + '/-' + (f.removedLines || 0) + ')')).join('、')),
                audit?.undeclaredFiles?.length
                  ? h('div', {className:'mt-record-sub'}, '未声明改动：' + audit.undeclaredFiles.join('、'))
                  : null,
                (audit?.tamperScan?.warnings || []).slice(0, 4).map((w, idx) =>
                  h('div', {key:idx, className:'mt-record-sub'}, '· [' + w.rule + '] ' + w.file + (w.line ? ':' + w.line : '') + ' ' + w.summary))))))
        : null,
      h(TeamSection, {task}),
      lessonTotal > 0
        ? h('details', {className:'mt-fold', 'data-lessons-fold':'1'},
            h('summary', null,
              '经验沉淀 · ' + lessonTotal,
              candidateLessons.length > 0
                ? h('span', {className:'mt-sec-meta mt-num'}, '待确认 ' + candidateLessons.length)
                : h('span', {className:'mt-sec-meta mt-num'}, '已采纳 ' + acceptedLessons.length)),
            h('div', {className:'mt-fold-body'},
              candidateLessons.map(item => {
                const labelText = item.lesson || item.rule || '';
                return h('div', {className:'mt-lesson-row', key:item.fingerprint, 'data-lesson-status':'candidate'},
                  h('span', null, labelText),
                  h('span', {className:'mt-lesson-ops'},
                    h('button', {type:'button', className:'mt-btn-link', 'aria-label':'采纳经验：' + labelText, disabled:busy||Boolean(lessonPending), onClick:()=>handleLesson('mentor_lesson_accept', item.fingerprint)}, lessonPending===item.fingerprint?'处理中…':'采纳'),
                    h('button', {type:'button', className:'mt-btn-text', 'aria-label':'忽略经验：' + labelText, disabled:busy||Boolean(lessonPending), onClick:()=>handleLesson('mentor_lesson_dismiss', item.fingerprint)}, '忽略')));
              }),
              acceptedLessons.map(item => h('div', {className:'mt-lesson-row', key:item.fingerprint, 'data-lesson-status':'accepted'},
                h('span', null, '✓ ' + (item.lesson || item.rule)),
                h('span', {className:'mt-lesson-ops'},
                  item.helpful > 0 ? h('span', {className:'mt-tag'}, '已帮省 ' + item.helpful + ' 次') : null,
                  item.fileMatch?.length ? h('span', {className:'mt-tag', title:item.fileMatch.join(', ')}, item.fileMatch[0]) : null,
                  item.occurrences > 1 ? h('span', {className:'mt-tag'}, '×' + item.occurrences) : null)))))
        : null,
      showHandoff || diffAudits.length > 0 || task.phase === 'completed'
        ? h('details', {className:'mt-fold', 'data-handoff-fold':'1'},
            h('summary', null, '交付收据 · 护照与轨迹'),
            h('div', {className:'mt-fold-body'},
              h('div', {className:'mt-fold-actions'},
                h('button', {type:'button', className:'mt-chip-btn', 'data-receipt-btn':'1', disabled:busy, onClick:copyReceipt}, '复制 PR 收据'),
                h('button', {type:'button', className:'mt-chip-btn', 'data-passport-btn':'1', disabled:busy, onClick:exportPassport}, '导出任务护照'),
                h('button', {type:'button', className:'mt-chip-btn', 'data-trace-btn':'1', disabled:busy, onClick:exportTrace}, '导出 ATIF 轨迹')),
              exportNotice ? h('p', {className:'mt-record-sub', role:'status', 'data-export-notice':'1', style:{margin:'0 0 6px'}}, exportNotice) : null,
              receiptPreview ? h('pre', {className:'mt-record-sub', 'data-receipt-preview':'1', style:{margin:'0 0 6px',whiteSpace:'pre-wrap',maxHeight:'180px',overflow:'auto'}}, receiptPreview) : null,
              showHandoff ? h(React.Fragment, null,
                h('p', {className:'mt-record-sub', style:{margin:'0 0 6px'}}, '长对话上下文快满时，在新会话中发送以下命令即可无损接管当前任务：'),
                h('div', {className:'mt-handoff-cmd'},
                  h('code', null, takeoverCmd),
                  h('button', {type:'button', className:'mt-btn-link', onClick:copyTakeover}, copyState === 'copied' ? '已复制' : copyState === 'failed' ? '复制失败，请手动选中' : '复制接班命令'))) : null))
        : null,
      progress?.history?.groups && typeof progress.history.groups === 'object'
        ? h('details', {className:'mt-fold'},
            h('summary', null, '同类任务参考 · ' + (progress.history.workClass || '')),
            h('div', {className:'mt-fold-body'},
              Object.entries(progress.history.groups).map(([mode, g]) => h('p', {key:mode, className:'mt-work-muted'},
                (mode === 'parallel' ? '并行' : '串行') + ' · ' + (g?.samples || 0) + ' 次' +
                (g?.samples ? ' · 中位耗时 ' + Math.round((g.elapsedMs || 0) / 1000) + 's · 返工 ' + (g.reworks || 0) : '')))))
        : null));
  }
  // Measure the card belonging to this slot. Render outside the host's clipped dock.
