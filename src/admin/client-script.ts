/**
 * 管理页的内联客户端脚本。
 *
 * ## 为什么单独成文件
 *
 * 它原本与 `renderPage` 在同一个 2310 行的文件里，占 1384 行（60%）。
 * 两者性质完全不同：`renderPage` 是**服务端**模板，这一段是**浏览器**
 * 里执行的脚本（以字符串形式注入页面）。放在一起时，任何一次 UI 改动
 * 都要在两千行里找位置，且这个字符串**不能含任何反引号**——一旦误写，
 * 整个模板字面量会被截断，报错点还落在别处（本项目历史上踩过 9 次）。
 *
 * 单独成文件后，这个约束更容易被发现和隔离。
 *
 * @module workbuddy-agent-gateway/admin/client-script
 */

/**
 * 切换分栏的客户端脚本。
 *
 * 40 行原生 JS 而不是引框架：这是静态只读页，需要的能力只有「点 tab 换显示」
 * 这一件事。脚本用 `querySelectorAll` 批量绑定，且**不修改任何服务端状态**。
 */
export const SCRIPT = `
(function(){
  var tabs = document.querySelectorAll('.gw-tab');
  var panels = document.querySelectorAll('.gw-panel');

  /**
   * 进入某个分栏时要执行的「副作用」。
   *
   * 日志需要每次进入都重新拉一次：它记的是**刚刚发生的事**，而页面打开之后
   * 网关还在继续写日志——不刷新就永远看到的是打开那一刻的快照。
   *
   * ## 为什么挂在这里，而不是给按钮单独加监听
   *
   * 第一版是给 journalTabBtn 单独加 click 监听。它只在**点击那个
   * 按钮**时生效，于是漏掉了其它进入日志分栏的路径：
   * - 直接改 URL hash（#journal）——实测 fetchCount 为 0，**没有刷新**；
   * - 前进/后退按钮；
   * - 带 hash 的链接从收藏夹打开。
   *
   * select() 是所有路径的**唯一汇合点**，放这里才不会有漏网的入口。
   */
  var panelEnterHooks = {
    journal: function(){
      /**
       * 每次进入日志分栏都**复位到默认状态**，而不是记住上次的筛选。
       *
       * 用户的要求：「默认状态为查询全部日志，每页显示 25 条，每次刷新当前界面、
       * 或者从其他 tab 切换过来，都需要回到默认状态」。
       *
       * 理由也站得住：日志是「看最近发生了什么」的工具，用户从别的分栏切回来
       * 时多半是想看最新全貌，而不是接着上次的筛选。记住筛选会让「怎么只有
       * 3 条」这种困惑反复出现。
       */
      if (journalKind) journalKind.value = '';
      if (journalPageSize) journalPageSize.value = '25';
      if (typeof loadJournal === 'function') loadJournal(true);
    },
  };

  function select(name){
    for (var i = 0; i < tabs.length; i++) {
      var on = tabs[i].getAttribute('data-tab') === name;
      tabs[i].classList.toggle('gw-tab-active', on);
      tabs[i].setAttribute('aria-selected', on ? 'true' : 'false');
    }
    for (var j = 0; j < panels.length; j++) {
      panels[j].hidden = panels[j].id !== 'gw-panel-' + name;
    }
    if (history.replaceState) history.replaceState(null, '', '#' + name);
    // 进入分栏的副作用（日志每次进入都重新拉取）。
    var hook = panelEnterHooks[name];
    if (hook) hook();
  }
  for (var k = 0; k < tabs.length; k++) {
    (function(tab){
      tab.addEventListener('click', function(){ select(tab.getAttribute('data-tab')); });
    })(tabs[k]);
  }
  /**
   * 首次进入的分栏。
   *
   * ## 为什么不在定义 select 之后立刻调用
   *
   * 这里踩过一个真实缺陷：原文在 select() 定义后马上执行
   * if (hash) select(hash)，而**日志分栏的钩子依赖 journalList 等变量**
   * （脚本靠后才赋值）。函数声明虽然提升，但 var 变量提升后是
   * undefined，于是 loadJournal 第一行的 if (!journalList) return 直接返回
   * ——页面停在日志分栏、状态显示「未加载」、表格空白。
   *
   * 症状正是用户报的「在日志界面刷新浏览器，未出现加载」。点击切换没问题，
   * 因为那时所有变量都已就绪；只有**首次进入**会撞上。
   *
   * 所以首屏的 select 被挪到脚本末尾（applyInitialTab），等所有分栏的
   * 变量都初始化完毕再跑。
   */
  function applyInitialTab(){
    var hash = (location.hash || '').replace('#', '');
    /**
     * 默认分栏。概览页已移除（用户要求），落到「账号」——它是最常看的
     * 一栏（账号状态、续期、签到都在这里）。
     */
    select(hash === '' ? 'accounts' : hash);
  }

  /**
   * 浏览器前进/后退、或手动改 hash 时，也走同一条路径。
   *
   * 注意空 hash：后退到最初的状态时 location.hash 是**空串**，而第一版写了
   * if (next !== '') select(next)，于是后退这一步被跳过——页面看起来停在
   * 日志分栏，实际上 select() 没跑，日志也没刷新。空 hash 应当回到默认分栏
   * （概览），而不是什么都不做。
   */
  window.addEventListener('hashchange', function(){
    var next = (location.hash || '').replace('#', '');
    select(next === '' ? 'accounts' : next);
  });

  /**
   * 统一弹框：替代 window.confirm / prompt / alert。
   *
   * 为什么不用原生弹框：它们是浏览器 UI，**不受页面样式控制**——字体、圆角、
   * 配色都与这个页面无关，而且会阻塞整个页面（用户还以为页面卡了）。
   * 在一个已经做了完整视觉的页面上，原生弹框是最突兀的那块。
   *
   * 设计要点（依据 ui-ux-pro-max）：
   * - **焦点管理**：打开时聚焦主按钮，关闭后焦点回到触发元素。
   * - **Esc 关闭** + 点遮罩关闭（可预期的退出路径）。
   * - **不用 innerHTML 拼用户输入**：值走 textContent / value，避免注入。
   * - **危险操作用红色主按钮**，让「确认删除」在视觉上就与「确认保存」不同。
   * - 尊重 prefers-reduced-motion（由 CSS 处理）。
   */
  var gwModalState = null;

  function gwModalHost(){
    var host = document.getElementById('gw-modal-host');
    if (host) return host;
    host = document.createElement('div');
    host.id = 'gw-modal-host';
    host.className = 'gw-modal-host';
    host.hidden = true;
    host.innerHTML =
      '<div class="gw-modal-backdrop" data-modal-dismiss></div>' +
      '<div class="gw-modal" role="dialog" aria-modal="true" aria-labelledby="gw-modal-title">' +
      '  <h3 class="gw-modal-title" id="gw-modal-title"></h3>' +
      '  <p class="gw-modal-text"></p>' +
      '  <input type="text" class="gw-input-wide gw-modal-input" hidden>' +
      '  <div class="gw-modal-actions">' +
      '    <button type="button" class="gw-btn gw-modal-cancel">取消</button>' +
      '    <button type="button" class="gw-btn gw-modal-ok">确定</button>' +
      '  </div>' +
      '</div>';
    document.body.appendChild(host);

    host.querySelector('[data-modal-dismiss]').addEventListener('click', function(){ gwModalClose(null); });
    host.querySelector('.gw-modal-cancel').addEventListener('click', function(){ gwModalClose(null); });
    host.querySelector('.gw-modal-ok').addEventListener('click', function(){
      var input = host.querySelector('.gw-modal-input');
      gwModalClose(input.hidden ? true : input.value);
    });
    host.querySelector('.gw-modal-input').addEventListener('keydown', function(e){
      if (e.key === 'Enter') { e.preventDefault(); host.querySelector('.gw-modal-ok').click(); }
    });
    document.addEventListener('keydown', function(e){
      if (gwModalState === null) return;
      if (e.key === 'Escape') { e.preventDefault(); gwModalClose(null); }
    });
    return host;
  }

  function gwModalClose(result){
    var host = document.getElementById('gw-modal-host');
    var state = gwModalState;
    gwModalState = null;
    if (host) host.hidden = true;
    // 焦点还给触发元素——否则键盘用户会被扔回页面顶部。
    if (state && state.returnFocus && state.returnFocus.focus) {
      try { state.returnFocus.focus(); } catch (e) { /* 元素可能已不在 DOM */ }
    }
    if (state && state.resolve) state.resolve(result);
  }

  /**
   * 打开一个弹框。
   * - mode confirm → resolve(true) / resolve(null)
   * - mode prompt  → resolve(输入值) / resolve(null)
   * - mode alert   → resolve(true)
   */
  function gwModal(options){
    return new Promise(function(resolve){
      var host = gwModalHost();
      var title = host.querySelector('.gw-modal-title');
      var text = host.querySelector('.gw-modal-text');
      var input = host.querySelector('.gw-modal-input');
      var ok = host.querySelector('.gw-modal-ok');
      var cancel = host.querySelector('.gw-modal-cancel');

      title.textContent = options.title || '';
      text.textContent = options.text || '';
      text.hidden = !options.text;

      if (options.mode === 'prompt') {
        input.hidden = false;
        input.value = options.value || '';
        input.placeholder = options.placeholder || '';
        cancel.textContent = '取消';
        ok.textContent = options.okText || '保存';
      } else if (options.mode === 'alert') {
        input.hidden = true;
        cancel.hidden = true;
        ok.textContent = options.okText || '知道了';
      } else {
        input.hidden = true;
        cancel.hidden = false;
        cancel.textContent = '取消';
        ok.textContent = options.okText || '确定';
      }

      // 危险操作用红色，让它在视觉上就不同于普通确认。
      ok.className = 'gw-btn gw-modal-ok' + (options.danger === true ? ' gw-btn-danger' : '');

      gwModalState = { resolve: resolve, returnFocus: document.activeElement };
      host.hidden = false;
      // 打开时把焦点放到主按钮；prompt 则放到输入框。
      setTimeout(function(){
        (options.mode === 'prompt' ? input : ok).focus();
      }, 20);
    });
  }

  /** 便捷封装。 */
  function gwConfirm(title, text, danger){ return gwModal({ mode: 'confirm', title: title, text: text, danger: danger === true, okText: danger === true ? '删除' : '确定' }); }
  function gwPrompt(title, text, value){ return gwModal({ mode: 'prompt', title: title, text: text, value: value }); }
  function gwAlert(title, text){ return gwModal({ mode: 'alert', title: title, text: text }); }

  /**
   * 把文本转义成可安全放进 innerHTML 的样子。
   *
   * 定义在所有使用者之前：虽然函数声明会提升，但读代码的人不该去数定义在哪。
   * 这里的输入可能来自上游（账号名），所以必须转义。
   */
  function escapeText(value){
    return String(value).replace(/[&<>"']/g, function(c){
      return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c];
    });
  }

  // ===== 模型配置的收集与保存 =====
  var table = document.getElementById('gw-model-table');
  var saveBtn = document.getElementById('gw-model-save');
  var resetBtn = document.getElementById('gw-model-reset');
  var status = document.getElementById('gw-model-status');
  if (!table || !saveBtn) return;

  var baseline = collect();

  /**
   * 从 DOM 收集当前表单状态。
   *
   * 靠 data-model-id / data-field 定位，不靠列顺序——改一次列顺序就静默错位
   * 是这类表单最常见的坏法。
   *
   * 三种字段的语义（与 save-models.ts 的服务端校验一致）：
   * - enabled：**空名单表示全部启用**。所以只有"取消勾选的"才进 disabled 名单？
   *   不——为了避免歧义，这里收集的是"被勾选的 id 集合"，服务端按"空 = 不限制"
   *   解释。但若用户取消了一个勾选，全集就变短了，这与"不限制"冲突。
   *   解决：只要有任何一个未勾选，就写出完整名单（只含勾选的）。
   *   全部勾选时写空数组（= 不限制），这样以后上游新增模型会自动出现。
   */
  function collect(){
    var rows = table.querySelectorAll('tbody tr[data-model-row]');
    var enabledIds = [];
    var imageIds = [];
    var efforts = {};
    var allEnabled = true;

    for (var i = 0; i < rows.length; i++){
      var row = rows[i];
      var id = row.getAttribute('data-model-row');
      var enabledBox = row.querySelector('[data-field="enabled"]');
      var imageBox = row.querySelector('[data-field="image"]');
      var effortSel = row.querySelector('[data-field="effort"]');

      if (enabledBox && enabledBox.checked) enabledIds.push(id); else allEnabled = false;
      if (imageBox && imageBox.checked) imageIds.push(id);
      if (effortSel && effortSel.value) efforts[id] = effortSel.value;
    }
    /**
     * 「空数组 = 不限制」与「用户全不选」冲突。
     *
     * 服务端把空名单解释为「全部启用」（那是安全默认：上游新增模型会自动出现）。
     * 但用户点「全不选」时表达的是相反的意思。两者不可能用同一个值表达，
     * 所以在全不选时提交一个**永不匹配任何模型**的哨兵 id，让服务端按"名单非空"
     * 处理——于是确实一个模型都不启用。
     *
     * 保存后页面上会显示 0 个已勾选、全部灰显，语义与用户的操作一致。
     */
    var NONE_SENTINEL = '__none__';
    var enabledModelIds;
    if (allEnabled) enabledModelIds = [];
    else if (enabledIds.length === 0) enabledModelIds = [NONE_SENTINEL];
    else enabledModelIds = enabledIds;

    return {
      enabledModelIds: enabledModelIds,
      imageModelIds: imageIds,
      defaultEfforts: efforts,
      /**
       * offModelIds **不再提交**。
       *
       * 它原来是「可关思考」复选框的白名单，但实测证明那个开关对上游没有任何
       * 影响（off 参数被接受但忽略）。服务端把「未提交」解释为「保持原样」，
       * 所以旧配置里的值会留着不碍事，也不会再被页面改写。
       */
    };
  }
  // contextBudgets 不在页面上编辑，但服务端是"读-改-写合并"，所以它不会被清空。

  function setStatus(text, kind){
    if (!status) return;
    status.textContent = text;
    status.className = 'gw-badge' + (kind ? ' gw-badge-' + kind : '');
  }
  function dirty(){
    return JSON.stringify(collect()) !== JSON.stringify(baseline);
  }
  function refreshDirty(){
    if (dirty()) setStatus('有未保存的修改', 'warn'); else setStatus('未修改');
  }
  table.addEventListener('change', function(){
    refreshDirty();
    resortRows();
    updateCounts();
  });
  updateCounts();

  if (resetBtn) resetBtn.addEventListener('click', function(){
    location.reload();
  });

  // ===== 全选 / 全不选 =====
  // 「全不选」必须真的能全不选：enabledModelIds 的语义是「空 = 不限制」，
  // 所以全不选时不能提交空数组（那等于全部启用）。这里用一个哨兵值让服务端
  // 无从误解——见下面的 collect()。
  var selectAllBtn = document.getElementById('gw-model-selectall');
  var selectNoneBtn = document.getElementById('gw-model-selectnone');
  var headAll = document.getElementById('gw-model-all');

  function setAll(checked){
    var boxes = table.querySelectorAll('tbody input[data-field="enabled"]');
    for (var i = 0; i < boxes.length; i++) boxes[i].checked = checked;
    refreshDirty();
    resortRows();
    updateCounts();
  }
  if (selectAllBtn) selectAllBtn.addEventListener('click', function(){ setAll(true); });
  if (selectNoneBtn) selectNoneBtn.addEventListener('click', function(){ setAll(false); });
  if (headAll) headAll.addEventListener('change', function(){ setAll(headAll.checked); });

  /**
   * 勾选的排前面。
   *
   * 保存前只是**视觉**重排（数据在 DOM 里，重排不丢状态）；刷新页面后服务端
   * 按同样规则排好，所以两者观感一致。
   */
  function resortRows(){
    var tbody = table.querySelector('tbody');
    var rows = Array.prototype.slice.call(tbody.querySelectorAll('tr[data-model-row]'));
    var on = rows.filter(function(r){ return r.querySelector('[data-field="enabled"]').checked; });
    var off = rows.filter(function(r){ return !r.querySelector('[data-field="enabled"]').checked; });
    on.concat(off).forEach(function(row, index){
      var enabled = index < on.length;
      row.setAttribute('data-enabled', enabled ? '1' : '0');
      row.classList.toggle('gw-model-off', !enabled);
      tbody.appendChild(row);
    });
  }

  /** 更新「已勾选 N 个」与表头的全选框状态。 */
  function updateCounts(){
    var boxes = Array.prototype.slice.call(table.querySelectorAll('tbody input[data-field="enabled"]'));
    var onCount = boxes.filter(function(b){ return b.checked; }).length;
    var onEl = document.getElementById('gw-count-on');
    if (onEl) onEl.textContent = String(onCount);
    if (headAll) {
      headAll.checked = onCount === boxes.length && boxes.length > 0;
      headAll.indeterminate = onCount > 0 && onCount < boxes.length;
    }
  }

  // ===== 从 WorkBuddy 刷新 =====
  // 直接 reload 就是刷新：服务端每次 collectDiagnostics 都会真实请求上游
  // （modelsComplete 无缓存）。不额外做接口，避免两套取数逻辑给出不同结果。
  var refreshBtn = document.getElementById('gw-model-refresh');
  if (refreshBtn) refreshBtn.addEventListener('click', function(){
    setBadge(document.getElementById('gw-model-status'), '正在从上游读取模型目录…');
    location.reload();
  });

  saveBtn.addEventListener('click', function(){
    var body = collect();
    saveBtn.disabled = true;
    setStatus('保存中…');
    fetch('/admin/models/save', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ models: body })
    }).then(function(response){
      return response.json().then(function(json){ return { ok: response.ok, json: json }; });
    }).then(function(result){
      saveBtn.disabled = false;
      if (result.ok && result.json.ok) {
        baseline = collect();
        setStatus('已保存，网关正在自动重启', 'good');
      } else {
        setStatus('保存失败：' + ((result.json && result.json.error) || '未知错误'), 'bad');
      }
    }).catch(function(error){
      saveBtn.disabled = false;
      setStatus('保存失败：' + String(error), 'bad');
    });
  });

  // ===== 日志 =====
  var journalKind = document.getElementById('gw-journal-kind');
  var journalPageSize = document.getElementById('gw-journal-pagesize');
  var journalRefresh = document.getElementById('gw-journal-refresh');
  var journalStatus = document.getElementById('gw-journal-status');
  var journalList = document.getElementById('gw-journal-list');
  var journalPager = null;
  var journalPage = 1;

  var JOURNAL_LEVEL_COLOR = { info: 'var(--gw-fg-3)', warn: 'var(--gw-warn)', error: 'var(--gw-bad)' };
  var JOURNAL_KIND_LABEL = {
    account: '账号', checkin: '签到', upstream: '上游', config: '配置',
    lifecycle: '生命周期', system: '系统',
  };

  /**
   * 加载日志。
   *
   * 三个决定：
   * 1. **默认读磁盘**：内存只留本次运行、重启即空，用户会以为日志坏了。
   * 2. **服务端分页**：响应里带 total/pageCount，页面不自己猜总数
   *    （它只看得到当前页）。
   * 3. **类型过滤**必须在服务端做：只在页面上隐藏行的话，分页会算错
   *    （一页 50 行里可能只有 3 行是你要的类型）。
   */
  function loadJournal(resetPage){
    if (!journalList) return;
    if (resetPage === true) journalPage = 1;
    setBadge(journalStatus, '加载中…');
    var size = journalPageSize ? Number(journalPageSize.value) : 50;
    var params = ['page=' + journalPage, 'pageSize=' + size, 'limit=500'];
    if (journalKind && journalKind.value) params.push('kind=' + encodeURIComponent(journalKind.value));
    fetch('/admin/journal?' + params.join('&')).then(function(r){ return readJsonResponse(r); }).then(function(j){
      if (!j.ok) { setBadge(journalStatus, '读取失败：' + (j.error || '未知'), 'bad'); return; }
      journalPage = j.page || 1;
      var entries = j.entries || [];
      setBadge(journalStatus,
        (j.total || 0) + ' 条' + (j.writeFailures ? '（有 ' + j.writeFailures + ' 次写盘失败）' : ''),
        j.writeFailures ? 'warn' : 'good');

      if (entries.length === 0) {
        journalList.innerHTML = '<p class="gw-section-hint">' +
          (journalKind && journalKind.value
            ? '这个类型下还没有记录。换一个类型，或选「全部类型」看看。'
            : '还没有日志。上面那些操作（加账号、签到、保存配置）一旦发生就会出现在这里。') +
          '</p>';
        renderPager(j);
        return;
      }

      // 列宽固定：时间与类型不随内容伸缩，内容吃掉剩余空间。
      var rows = entries.map(function(e){
        var d = new Date(e.atMs);
        var pad = function(n){ return String(n).padStart(2, '0'); };
        var time = pad(d.getMonth()+1) + '-' + pad(d.getDate()) + ' ' +
                   pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds());
        var kindLabel = JOURNAL_KIND_LABEL[e.kind] || e.kind;
        return '<tr>' +
          '<td class="gw-muted gw-journal-time" style="white-space:nowrap">' + time + '</td>' +
          '<td class="gw-journal-kind"><span class="gw-badge">' + escapeText(kindLabel) + '</span></td>' +
          '<td class="gw-journal-text" style="color:' + (JOURNAL_LEVEL_COLOR[e.level] || 'inherit') + '">' +
            escapeText(flattenJournalText(e.message)) +
            /**
             * 详情用**逗号**接在同一行，不换行。
             *
             * 用户要求「日志的内容，不要有换行符，可以用逗号隔开」。
             * 换行在日志表格里代价很大：一行日志被撑成两行，扫视时会断，
             * 而且行高不一致让整张表看起来参差。
             */
            (e.detail ? '<span class="gw-muted">，' + escapeText(flattenJournalText(e.detail)) + '</span>' : '') +
          '</td></tr>';
      }).join('');

      journalList.innerHTML =
        '<table class="gw-table gw-journal-table">' +
        '<colgroup><col style="width:112px"><col style="width:96px"><col></colgroup>' +
        '<thead><tr><th>时间</th><th>类型</th><th>内容</th></tr></thead>' +
        '<tbody>' + rows + '</tbody></table>';
      renderPager(j);
    }).catch(function(e){ setBadge(journalStatus, '读取失败：' + String(e), 'bad'); });
  }

  /**
   * 把一段日志文字压平成单行：换行/连续空白 → 逗号分隔。
   *
   * 为什么不是简单删掉换行：那样两句话会粘在一起（「保存成功正在重启」），
   * 读起来像一个新的词。用逗号既保住分隔，又不占多行。
   */
  function flattenJournalText(text){
    if (!text) return '';
    var raw = String(text);
    // 用字符码找换行，避免在模板字符串里写正则转义（那会被吞成真实换行）。
    var parts = [];
    var buffer = '';
    for (var i = 0; i < raw.length; i++) {
      var code = raw.charCodeAt(i);
      if (code === 10 || code === 13) {
        if (buffer !== '') { parts.push(buffer); buffer = ''; }
      } else {
        buffer += raw.charAt(i);
      }
    }
    if (buffer !== '') parts.push(buffer);
    return parts.map(function(p){ return p.trim() }).filter(function(p){ return p !== '' }).join('，');
  }

  /** 画分页控件；只有一页时不画。 */
  function renderPager(j){
    if (journalPager) { journalPager.remove(); journalPager = null; }
    if (!journalList || !j.pageCount || j.pageCount <= 1) return;
    var pager = document.createElement('div');
    pager.className = 'gw-actions gw-pager';
    pager.innerHTML =
      '<button type="button" class="gw-btn" data-page="prev"' + (j.page <= 1 ? ' disabled' : '') + '>上一页</button>' +
      '<span class="gw-pager-info">第 ' + j.page + ' / ' + j.pageCount + ' 页 · 共 ' + j.total + ' 条</span>' +
      '<button type="button" class="gw-btn" data-page="next"' + (j.page >= j.pageCount ? ' disabled' : '') + '>下一页</button>';
    journalList.appendChild(pager);
    journalPager = pager;
    var prev = pager.querySelector('[data-page="prev"]');
    var next = pager.querySelector('[data-page="next"]');
    if (prev) prev.addEventListener('click', function(){ if (journalPage > 1) { journalPage--; loadJournal(); } });
    if (next) next.addEventListener('click', function(){ if (journalPage < j.pageCount) { journalPage++; loadJournal(); } });
  }

  // 日志的默认状态：全部类型 + 每页 25 条（每次进入都复位）。
  if (journalKind) journalKind.value = '';
  if (journalPageSize) journalPageSize.value = '25';

  if (journalRefresh) journalRefresh.addEventListener('click', function(){ loadJournal(true); });
  // 类型或每页条数变化时回到第一页——否则会停在旧页码上，看起来像「没效果」。
  if (journalKind) journalKind.addEventListener('change', function(){ loadJournal(true); });
  if (journalPageSize) journalPageSize.addEventListener('change', function(){ loadJournal(true); });

  // ===== 接入 Key 的显示/复制 =====
  var accessKey = document.getElementById('gw-access-key');
  var accessKeyToggle = document.getElementById('gw-access-key-toggle');
  var accessKeyCopy = document.getElementById('gw-access-key-copy');
  var keyVisible = false;

  if (accessKeyToggle && accessKey) {
    accessKeyToggle.addEventListener('click', function(){
      keyVisible = !keyVisible;
      if (keyVisible) {
        accessKey.textContent = accessKey.getAttribute('data-value') || '';
        accessKeyToggle.textContent = '隐藏';
      } else {
        // 隐藏时回到打码值：明文不该长期留在 DOM 里。
        accessKey.textContent = (accessKey.getAttribute('data-masked') || '');
        accessKeyToggle.textContent = '显示';
      }
    });
  }

  if (accessKeyCopy && accessKey) {
    accessKeyCopy.addEventListener('click', function(){
      var value = accessKey.getAttribute('data-value') || '';
      if (!value) return;
      /**
       * 用共用的 gwCopyText（三级降级），不再自己判断 navigator.clipboard。
       *
       * 原来这里只有一步：if (navigator.clipboard) writeText(...) else 提示
       * 手动选中。服务器上是非安全上下文，writeText 必然被拒，于是永远
       * 走到「请手动选中」——而它连文本都没帮你选。
       *
       * 现在失败时**至少把 key 选中**，用户直接 Ctrl+C 就行。
       */
      gwCopyText(value).then(function(ok){
        if (ok) {
          accessKeyCopy.textContent = '已复制';
          setTimeout(function(){ accessKeyCopy.textContent = '复制'; }, 1500);
          return;
        }
        // 全部降级都失败：选中文本，给可操作的提示。
        try {
          var range = document.createRange();
          range.selectNodeContents(accessKey);
          var sel = window.getSelection();
          if (sel) { sel.removeAllRanges(); sel.addRange(range); }
        } catch { /* 选中失败也不影响提示 */ }
        accessKeyCopy.textContent = '已选中，按 Ctrl+C';
        setTimeout(function(){ accessKeyCopy.textContent = '复制'; }, 3000);
      });
    });
  }

  /**
   * 通用「复制」按钮。
   *
   * 用事件委托而不是逐个绑定：data-copy 的元素会出现在多个分栏
   * （Base URL、将来可能还有别处），逐个 querySelector 会在新增时漏掉。
   *
   * 复制成功把图标短暂变绿（服务端的 data-copy 不变），1.5 秒后复原
   * ——只改颜色不换文案，因为图标按钮换文案会撑动布局。
   */
  /**
   * 把 Base URL 里的 host 填成**当前访问的地址**。
   *
   * 监听 0.0.0.0 时服务端只知道 0.0.0.0:8099，那不是能连的地址。
   * 而浏览器里的 location.host 一定对——它就是用户此刻在用的地址。
   *
   * 同时把复制按钮的 data-copy 设成同一个串，避免复制到占位文本。
   */
  (function fillBaseUrls(){
    /**
     * Base URL 的 host 怎么定。
     *
     * ## 为什么 location.host 优先
     *
     * location.host 是**浏览器此刻实际连通的地址**——它一定可达，
     * 因为请求已经到达了。不管用户填的是内网 IP、域名还是经过反向代理，
     * 它都是对的。
     *
     * ## 服务端探测只在一个场景下有用
     *
     * 用户**在本机**用 127.0.0.1 打开页面时，location.host 是回环地址，
     * 复制给别人连不上。这时才需要服务端探测到的局域网地址。
     *
     * ## 曾经反过来优先服务端探测，结果选错了网卡
     *
     * 一台服务器上有多个网卡（ens18=10.11.139.143 与 Meta=28.0.0.1），
     * 服务端用 UDP 选路探到的是 28.0.0.1（策略路由把它当出口），
     * 而用户实际访问的是 10.11.139.143。页面上显示 http://28.0.0.1:8099
     * ——一个用户根本没在用、也不一定可达的地址。
     *
     * 所以现在的规则是：
     * 1. 当前访问地址**不是回环** → 就用它（最可信）
     * 2. 是回环 → 用服务端探测的局域网地址（本机开发场景）
     * 3. 两者都没有 → 退回当前访问地址
     */
    var host = window.location.host;
    var isLoopbackHost = (function(){
      var name = window.location.hostname;
      return name === 'localhost' || name === '127.0.0.1' || name === '[::1]' || name === '::1';
    })();
    var holders = document.querySelectorAll('.gw-copyable[data-path-suffix]');
    for (var i = 0; i < holders.length; i++) {
      var holder = holders[i];
      var suffix = holder.getAttribute('data-path-suffix') || '';
      var code = holder.querySelector('[data-base-url]');
      var served = holder.getAttribute('data-served-host') || '';
      var url;
      if (!isLoopbackHost) {
        // 非回环访问：当前地址就是最可信的。
        url = window.location.protocol + '//' + host + suffix;
      } else if (served !== '') {
        // 回环访问但服务端探测到了局域网地址：用它，别的机器才能连。
        url = window.location.protocol + '//' + served + suffix;
      } else {
        url = window.location.protocol + '//' + host + suffix;
      }
      if (code) code.textContent = url;
      var btn = holder.querySelector('[data-copy]');
      if (btn) {
        btn.setAttribute('data-copy', url);
        btn.setAttribute('aria-label', '复制 ' + url);
      }
    }
  })();

  /**
   * 在按钮旁边浮出一条提示（目前只用于「已复制」）。
   *
   * 复用一个全局节点而不是每次创建：连续点两次不会留下两个浮层。
   * 定位用 fixed + getBoundingClientRect，与柱状图 tooltip 同一套做法
   * ——放到 body 上可以避免被表格的 overflow 裁掉。
   */
  var copyToast = null;
  var copyToastTimer = null;
  function showCopyToast(anchorEl, text){
    if (!copyToast) {
      copyToast = document.createElement('div');
      copyToast.className = 'gw-copy-toast';
      copyToast.setAttribute('role', 'status');
      copyToast.setAttribute('aria-live', 'polite');
      document.body.appendChild(copyToast);
    }
    copyToast.textContent = text;
    copyToast.hidden = false;
    var rect = anchorEl.getBoundingClientRect();
    var toastRect = copyToast.getBoundingClientRect();
    var left = rect.left + rect.width / 2 - toastRect.width / 2;
    var margin = 8;
    if (left < margin) left = margin;
    var maxLeft = window.innerWidth - toastRect.width - margin;
    if (left > maxLeft) left = maxLeft;
    // 默认浮在按钮上方；上方空间不够就落到下方。
    var top = rect.top - toastRect.height - 6;
    if (top < margin) top = rect.bottom + 6;
    copyToast.style.left = left + 'px';
    copyToast.style.top = top + 'px';
    if (copyToastTimer) clearTimeout(copyToastTimer);
    copyToastTimer = setTimeout(function(){ copyToast.hidden = true; }, 1500);
  }

  /**
   * 把文本写进剪贴板，返回是否成功。**所有复制入口共用这一个函数。**
   *
   * ## 为什么必须共用
   *
   * 原来有两个互不相干的复制实现：
   * - 通用图标按钮（Base URL）：现代 API → execCommand → 选中文本
   * - API key 按钮：只有现代 API，失败就提示「请手动选中」或「复制失败」
   *
   * 于是服务器上（非安全上下文）只有前者能用，后者永远失败。用户报了
   * 「复制 apikey 的按钮点击后提示请手动选中」。
   *
   * 这类「同一件事写两遍、只修了一处」的缺陷，只有共用实现才能根治。
   */
  function gwExecCopy(text){
    try {
      var area = document.createElement('textarea');
      area.value = text;
      // 不能 display:none —— 那样它不可选中，execCommand 会失败。
      area.style.position = 'fixed';
      area.style.left = '-9999px';
      area.setAttribute('readonly', '');
      document.body.appendChild(area);
      area.select();
      area.setSelectionRange(0, text.length);
      var ok = document.execCommand('copy');
      document.body.removeChild(area);
      return ok;
    } catch {
      return false;
    }
  }

  /**
   * 复制文本，带三级降级；返回 Promise<boolean>。
   *
   * 1. navigator.clipboard（安全上下文才可用）
   * 2. execCommand('copy')（非安全上下文唯一可行）
   * 3. 全都失败 → 返回 false，由调用方给出**可操作**的提示
   */
  function gwCopyText(text){
    if (navigator.clipboard && navigator.clipboard.writeText) {
      return navigator.clipboard.writeText(text).then(function(){ return true; })
        .catch(function(){ return gwExecCopy(text); });
    }
    return Promise.resolve(gwExecCopy(text));
  }

  document.addEventListener('click', function(ev){
    var target = ev.target;
    // 点在 svg / path 上时 target 不是按钮，用 closest 往上找。
    var btn = target && target.closest ? target.closest('[data-copy]') : null;
    if (!btn) return;
    var value = btn.getAttribute('data-copy') || '';
    if (value === '') return;
    ev.preventDefault();
    var flash = function(){
      btn.classList.add('gw-copy-ok');
      setTimeout(function(){ btn.classList.remove('gw-copy-ok'); }, 1500);
    };

    /**
     * 复制成功的反馈：图标变绿 + 旁边浮出「已复制」。
     *
     * ## 为什么用浮层而不是把按钮文字换掉
     *
     * 换成「已复制」三个字会让按钮宽出约 36px，把 Base URL 这一列挤动——
     * 而它就贴在地址右边，挤动会让地址的省略号位置跳一下。
     * 浮层绝对定位、pointer-events:none，完全不参与布局。
     *
     * ## 为什么还要变绿
     *
     * 浮层 1.5 秒后消失；变绿给出一个「刚刚成功过」的静态回忆，
     * 让用户不必盯着看那 1.5 秒。
     */
    var copied = function(){
      flash();
      showCopyToast(btn, '已复制');
    };

    /**
     * 剪贴板不可用时的退路：**只选中地址那一段文字**。
     *
     * 注意必须选 code 元素而不是 btn.parentNode——后者是整个
     * .gw-copyable，里面含按钮和 SVG，选中后用户按 Ctrl+C 会连图标一起
     * 变成乱码。（第一版就是这么写的。）
     *
     * 选中后用 title 提示，否则用户点了图标「什么都没发生」，不知道下一步
     * 该按 Ctrl+C。
     */
    var manual = function(){
      var code = btn.parentNode ? btn.parentNode.querySelector('code') : null;
      if (!code) return;
      // 手动复制路径也给一条提示，否则用户不知道要按 Ctrl+C。
      showCopyToast(btn, '已选中，按 Ctrl+C');
      var range = document.createRange();
      range.selectNodeContents(code);
      var sel = window.getSelection();
      if (sel) { sel.removeAllRanges(); sel.addRange(range); }
      btn.setAttribute('data-copy-hint', '已选中，按 Ctrl+C');
      var previous = btn.getAttribute('title');
      btn.setAttribute('title', '已选中地址，请按 Ctrl+C 复制');
      setTimeout(function(){
        if (previous === null) btn.removeAttribute('title');
        else btn.setAttribute('title', previous);
      }, 2000);
    };

    /**
     * 纯 HTTP 下的兜底：document.execCommand('copy')。
     *
     * ## 为什么必须有这一层
     *
     * navigator.clipboard 只在**安全上下文**里可用（HTTPS 或
     * localhost）。而网关常以 http://<内网IP>:8099 访问——那是
     * **非安全上下文**，writeText() 必然抛 NotAllowedError。
     *
     * 于是部署到服务器后，复制按钮永远走 manual()（选中 + 让用户按
     * Ctrl+C）。用户报了这一点：「点击复制按钮不能自动复制，而是选中之后
     * 让我按 ctrl+c」。
     *
     * execCommand 虽然已废弃，但它是**非安全上下文里唯一**能真正写入
     * 剪贴板的方式，所有主流浏览器仍然支持。所以先用它，实在不行再退回
     * 选中文本。
     */
    // 顺序：现代 API → execCommand → 选中文本。
    var viaExec = function(){ return gwExecCopy(value) ? copied() : manual(); };
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(value).then(copied).catch(viaExec);
    } else {
      viaExec();
    }
  });

  // ===== 账号迁移（导出/导入）=====
  var acctExportOpen = document.getElementById('gw-acct-export-open');
  var acctFile = document.getElementById('gw-acct-file');
  var acctStatus = document.getElementById('gw-acct-status');
  var acctPreview = document.getElementById('gw-acct-preview');
  var pendingImportText = null;

  /**
   * 导出：POST 拿响应体，再在本地生成下载。
   *
   * 不用 GET + <a download> 的原因：凭据明文不该出现在 URL 里（会进历史、
   * 进代理日志、进 Referer）。所以内容由 POST 回来，这里用 Blob 落地。
   */
  function doExport(indexes){
    setBadge(acctStatus, '导出中…');
    fetch('/admin/accounts/export', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(indexes ? { indexes: indexes } : {})
    }).then(function(r){ return readJsonResponse(r); }).then(function(j){
      if (!j.ok) { setBadge(acctStatus, '导出失败：' + (j.error || '未知'), 'bad'); return; }
      var blob = new Blob([j.text], { type: 'application/json' });
      var url = URL.createObjectURL(blob);
      var a = document.createElement('a');
      a.href = url; a.download = j.filename;
      document.body.appendChild(a); a.click();
      document.body.removeChild(a);
      setTimeout(function(){ URL.revokeObjectURL(url); }, 5000);
      setBadge(acctStatus, '已导出 ' + j.count + ' 个账号', 'good');
      if (acctPreview) {
        acctPreview.innerHTML = '<p class="gw-section-hint" style="color:var(--gw-warn)">' +
          escapeText(j.warning) + '</p>';
      }
    }).catch(function(e){ setBadge(acctStatus, '导出失败：' + String(e), 'bad'); });
  }

  /**
   * 「导出账号…」→ 先在页面上列出全部账号让用户勾选，再导出勾中的。
   *
   * 之前是「导出全部 / 导出勾选的」两个按钮，其中「勾选的」借用的是入池那一列
   * 的选择——但入池勾选表达的是「允许花这个账号的积分」，与「我要导出它」
   * 是两件事。混用会让用户在两件事之间互相干扰，所以现在有一份独立的清单。
   */
  if (acctExportOpen) acctExportOpen.addEventListener('click', function(){
    var rows = null;
    try { rows = JSON.parse(acctExportOpen.getAttribute('data-accounts') || '[]'); } catch (e) { rows = null; }
    if (!rows || rows.length === 0) {
      // 兜底：从账号表里读行（它一定存在）。
      rows = [];
      var trs = document.querySelectorAll('#gw-panel-accounts tbody tr');
      for (var i = 0; i < trs.length; i++) {
        var strong = trs[i].querySelector('.gw-cell-strong');
        if (strong) {
          // 从 DOM 兜底时：名字是 strong 里第一个文本节点，备注在 .gw-alias 里。
          var aliasEl = strong.querySelector('.gw-alias');
          var aliasText = aliasEl ? aliasEl.textContent.replace(/[（）]/g, '') : '';
          var nameText = (strong.firstChild && strong.firstChild.textContent ? strong.firstChild.textContent : '').trim();
          rows.push(Object.assign({ index: i, name: nameText }, aliasText ? { alias: aliasText } : {}));
        }
      }
    }
    var boxes = rows.map(function(r){
      return '<label class="gw-check-label" style="display:flex;padding:3px 0">' +
        '<input type="checkbox" data-export-index="' + r.index + '" checked> ' +
        '<span>' + escapeText(r.name) +
        (r.alias ? '<span class="gw-alias">（' + escapeText(r.alias) + '）</span>' : '') +
        '</span></label>';
    }).join('');
    if (acctPreview) {
      acctPreview.innerHTML =
        '<div style="margin-top:12px;padding:10px 12px;border:1px solid var(--gw-border);border-radius:8px">' +
        '<p class="gw-section-hint" style="margin:0 0 8px">选择要导出的账号（共 ' + rows.length + ' 个）：</p>' +
        // 高度自适应：账号少时不要留一大片空白，多时才滚动。
        '<div style="max-height:min(50vh,420px);overflow:auto;padding-right:4px">' + boxes + '</div>' +
        '<div class="gw-actions" style="margin-top:10px">' +
        '<button type="button" class="gw-btn" id="gw-acct-export-all">全选</button>' +
        '<button type="button" class="gw-btn" id="gw-acct-export-none">全不选</button>' +
        '<button type="button" class="gw-btn" id="gw-acct-export-go">导出勾选的</button>' +
        '<button type="button" class="gw-btn" id="gw-acct-export-close">取消</button>' +
        '</div></div>';
    }
    var all = document.getElementById('gw-acct-export-all');
    var none = document.getElementById('gw-acct-export-none');
    var go = document.getElementById('gw-acct-export-go');
    var close = document.getElementById('gw-acct-export-close');
    function setAll(checked){
      var cb = document.querySelectorAll('input[data-export-index]');
      for (var k = 0; k < cb.length; k++) cb[k].checked = checked;
    }
    if (all) all.addEventListener('click', function(){ setAll(true); });
    if (none) none.addEventListener('click', function(){ setAll(false); });
    if (close) close.addEventListener('click', function(){ if (acctPreview) acctPreview.innerHTML = ''; });
    if (go) go.addEventListener('click', function(){
      var checked = document.querySelectorAll('input[data-export-index]:checked');
      if (checked.length === 0) { void gwAlert('没有勾选任何账号', '请至少勾选一个要导出的账号。'); return; }
      var indexes = [];
      for (var m = 0; m < checked.length; m++) indexes.push(Number(checked[m].getAttribute('data-export-index')));
      doExport(indexes);
    });
  });

  if (acctFile) acctFile.addEventListener('change', function(){
    var file = acctFile.files && acctFile.files[0];
    if (!file) return;
    var reader = new FileReader();
    reader.onload = function(){
      pendingImportText = String(reader.result || '');
      setBadge(acctStatus, '解析中…');
      fetch('/admin/accounts/preview', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: pendingImportText })
      }).then(function(r){ return readJsonResponse(r); }).then(function(j){
        if (!j.ok) { setBadge(acctStatus, '解析失败：' + (j.error || '未知'), 'bad'); return; }
        var rows = j.entries.map(function(e){
          var label = e.hasToken ? '可导入' : '会跳过';
          return '<tr><td>' + (e.index + 1) + '</td><td>' + escapeText(e.nickname || '(未命名)') +
            '</td><td class="gw-muted">' + escapeText(e.domain || '—') + '</td><td>' +
            (e.hasToken ? '<span class="gw-badge gw-badge-good">' + label + '</span>'
                        : '<span class="gw-badge gw-badge-warn">' + label + '</span>') + '</td></tr>';
        }).join('');
        var usable = j.entries.filter(function(e){ return e.hasToken; }).length;
        acctPreview.innerHTML =
          '<p class="gw-section-hint" style="margin:10px 0 6px">共 ' + j.total + ' 条，其中 <strong>' +
          usable + '</strong> 条可导入：</p>' +
          '<table class="gw-table"><thead><tr><th style="width:50px">#</th><th style="width:210px">账号</th><th>域名</th><th style="width:90px">状态</th></tr></thead><tbody>' +
          rows + '</tbody></table>' +
          '<div class="gw-actions" style="margin-top:10px">' +
          '<button type="button" class="gw-btn" id="gw-acct-confirm">确认导入 ' + usable + ' 个账号</button>' +
          '<button type="button" class="gw-btn" id="gw-acct-cancel">取消</button></div>';
        setBadge(acctStatus, '请确认导入', 'warn');
        var confirmBtn = document.getElementById('gw-acct-confirm');
        var cancelBtn = document.getElementById('gw-acct-cancel');
        if (cancelBtn) cancelBtn.addEventListener('click', function(){
          pendingImportText = null;
          acctPreview.innerHTML = '';
          setBadge(acctStatus, '已取消');
          if (acctFile) acctFile.value = '';
        });
        if (confirmBtn) confirmBtn.addEventListener('click', function(){
          confirmBtn.disabled = true;
          setBadge(acctStatus, '导入中…');
          fetch('/admin/accounts/import', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ text: pendingImportText })
          }).then(function(r){ return readJsonResponse(r); }).then(function(res2){
            if (!res2.ok) { setBadge(acctStatus, '导入失败：' + (res2.error || '未知'), 'bad'); confirmBtn.disabled = false; return; }
            setBadge(acctStatus, '新增 ' + res2.imported + ' · 刷新 ' + res2.refreshed + ' · 跳过 ' + res2.skipped, 'good');
            setTimeout(function(){ location.reload(); }, 1200);
          }).catch(function(e){
            setBadge(acctStatus, '导入失败：' + String(e), 'bad');
            confirmBtn.disabled = false;
          });
        });
      }).catch(function(e){ setBadge(acctStatus, '解析失败：' + String(e), 'bad'); });
    };
    reader.readAsText(file);
  });

  // ===== 探测可用性（真实花积分）=====
  var probeAll = document.getElementById('gw-probe-all');
  var probeStatus = document.getElementById('gw-probe-status');
  var probeModel = document.getElementById('gw-probe-model');

  /** 当前选择的探测模型（选择器为空时后端回退到配置值，再退回第一个模型）。 */
  function selectedProbeModel(){
    return probeModel && probeModel.value ? probeModel.value : '';
  }

  /**
   * 记住探测模型：**选中即保存**。
   *
   * 不要求用户再点一次「保存」——这个选择的意图很明确（我下次想用它探测），
   * 多一步确认只会让人忘记。保存走的仍是能力配置的接口，因为它是
   * upstream.probeModel，与能力 tab 同一块配置。
   */
  if (probeModel) {
    probeModel.addEventListener('change', function(){
      var value = probeModel.value;
      probeModel.disabled = true;
      fetch('/admin/capability/save', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ capability: { probeModel: value } })
      }).then(function(r){ return readJsonResponse(r); }).then(function(j){
        probeModel.disabled = false;
        if (!j.ok) { void gwAlert('保存探测模型失败', j.error || '未知错误'); return; }
        // 这个配置项不参与请求路由，所以**不需要重启**——与其它能力项不同。
        setBadge(probeStatus, '已记住探测模型：' + value, 'good');
      }).catch(function(e){
        probeModel.disabled = false;
        void gwAlert('保存探测模型失败', String(e));
      });
    });
  }

  /**
   * 调一次探测接口。
   *
   * 全部与单个走**同一个接口**，只是 indexes 不同——避免两条代码路径
   * （那样容易一条改了另一条忘改）。
   */
  function runProbe(indexes, onDone){
    var body = { confirm: true };
    if (indexes && indexes.length > 0) body.indexes = indexes;
    var model = selectedProbeModel();
    if (model !== '') body.model = model;
    return fetch('/admin/probe', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body)
    }).then(function(r){ return readJsonResponse(r); }).then(function(j){
      onDone(j);
      return j;
    });
  }

  /**
   * 页面加载时**自动复探「限流已到期」的账号**。
   *
   * ## 为什么只探这几个
   *
   * 限流的解除是**按时间**的（retryDue），池排序每轮都会重算——所以账号
   * 到点就自动回到轮换里，不需要探测。但**页面的显示**读的是探测仓库里的
   * 旧记录，不会自己变，于是出现「其实能用了，页面还标着限流中」。
   *
   * 服务端已经算出这个列表（snapshot.reprobeIndexes）：只含
   * rate-limited / model-busy 两种、且时间已过的账号。数量通常是个位数。
   *
   * ## 为什么值得主动花钱
   *
   * 替代方案是让用户自己点「探测可用性」——那会**探全部账号**，成本高得多，
   * 而且用户并不知道该什么时候点。这里只探那几个「大概率已经好了」的账号。
   *
   * ## 不做的事
   *
   * - 不弹确认框：单个账号约 25k token，而列表通常 1~3 个；再弹窗会烦
   * - 不探测积分耗尽 / 凭据失效：那两类时间解不开，探了也是白花
   * - 探测后刷新页面，让状态真正更新
   */
  /**
   * 把探测结果**就地**写进账号表的探测单元格，不刷新页面。
   *
   * ## 为什么不再 location.reload()
   *
   * 自动复探会在页面加载后马上跑一次，成功后原本是 reload——那会把用户
   * 踢回默认分栏（概览），并且整个页面闪一下。对一个「后台顺手做的检查」
   * 来说代价太大。
   *
   * ## 渲染规则与服务端保持一致
   *
   * 这里重写的 HTML 必须与 page.ts 的 probeCell() 视觉一致：结论徽标 +
   * 模型与探测时间（用 · 分隔）+ 恢复时间。**不追求逐字节相同**，但字段
   * 出现的有无、顺序、class 要对得上，否则刷新前后会看到两种样子。
   *
   * 时间用「刚刚」而不是精确到秒——这个函数只在探测后几秒内被调用。
   */
  function updateProbeCell(index, item){
    var cell = document.getElementById('gw-probe-cell-' + index);
    if (!cell) return;
    var html = '';
    var ok = item.outcome === 'ok';
    html += '<span class="gw-badge ' + (ok ? 'gw-badge-good">' : 'gw-badge-bad">') + escapeHtml(item.outcome) + '</span>';
    var modelId = item.modelId || '';
    if (modelId !== '') {
      html += '<br><span class="gw-probe-model">' + escapeHtml(modelId) + ' · 刚刚</span>';
    } else if (item.elapsedMs !== undefined) {
      html += '<br><span class="gw-muted">刚刚</span>';
    }
    if (item.retryAtMs !== undefined) {
      html += '<br><span class="gw-retry">' + escapeHtml(formatWhen(item.retryAtMs)) + ' 可再试</span>';
    }
    cell.innerHTML = html;
  }

  /** 把时间戳格式化成 HH:MM，与服务端 humanTime 的观感接近。 */
  function formatWhen(ms){
    var d = new Date(ms);
    var pad = function(n){ return n < 10 ? '0' + n : String(n); };
    return pad(d.getHours()) + ':' + pad(d.getMinutes());
  }

  /** 极简 HTML 转义（与页面其它地方同一套字符集）。 */
  function escapeHtml(text){
    return String(text).replace(/[&<>"']/g, function(c){
      return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c];
    });
  }

  /**
   * 探测完成后收尾：更新单元格 + 更新徽标，**不刷新**。
   */
  function applyProbeResults(j){
    if (!j || !Array.isArray(j.results)) return 0;
    j.results.forEach(function(item){
      if (typeof item.index === 'number' && item.index >= 0) {
        updateProbeCell(item.index, item);
      }
    });
    return j.results.length;
  }

  if (probeAll) {
    var reprobeRaw = probeAll.getAttribute('data-reprobe') || '';
    var reprobeIndexes = reprobeRaw === '' ? [] : reprobeRaw.split(',')
      .map(function(x){ return parseInt(x, 10); })
      .filter(function(x){ return isFinite(x) && x >= 0; });
    if (reprobeIndexes.length > 0) {
      /**
       * 用 sessionStorage 记一次，防止 F5 连点导致反复探测同一批账号。
       * 键里带上索引，这样「另一批账号到期了」仍会被探到。
       */
      var reprobeKey = 'gw-reprobe:' + reprobeIndexes.join(',');
      if (!sessionStorage.getItem(reprobeKey)) {
        sessionStorage.setItem(reprobeKey, String(Date.now()));
        setBadge(probeStatus, '有 ' + reprobeIndexes.length + ' 个账号的限流已到期，正在自动复探…');
        runProbe(reprobeIndexes, function(j){
          if (j && j.ok) {
            // 就地更新单元格，不再刷新页面（刷新会把人踢回概览分栏）。
            applyProbeResults(j);
            setBadge(probeStatus, '已复探 ' + j.probed + ' 个到期账号'
              + (j.creditSpent > 0 ? '（花 ' + j.creditSpent.toFixed(2) + ' 积分）' : ''), 'good');
          } else {
            setBadge(probeStatus, '自动复探失败：' + ((j && j.error) || '未知错误'), 'bad');
          }
        }).catch(function(e){
          setBadge(probeStatus, '自动复探失败：' + String(e), 'bad');
        });
      }
    }
  }

  if (probeAll) probeAll.addEventListener('click', function(){
    /**
     * 这个按钮可能花钱，所以走二次确认。
     *
     * 但**不写死金额**：探测模型可选，hy4flash-free（×0）完全不花钱，
     * 而 deepseek-v4-pro（×0.51）一轮就要十几积分。写一个固定数字
     * 会让选了免费模型的用户以为要花钱而不敢点。
     */
    gwConfirm('探测所有账号的可用性？',
      '网关会给每个账号发一次真实请求（约 25k token），用来测出它现在能不能用。'
      + '测试可能会有积分消耗。',
      false
    ).then(function(confirmed){
      if (confirmed !== true) return;
      probeAll.disabled = true;
      setBadge(probeStatus, '探测中…（可能要几十秒）');
      runProbe(null, function(j){
        probeAll.disabled = false;
        if (!j.ok) { setBadge(probeStatus, '探测失败：' + (j.error || '未知'), 'bad'); return; }
        var parts = Object.entries(j.summary || {}).map(function(kv){ return kv[0] + ' ' + kv[1]; });
        applyProbeResults(j);
        setBadge(probeStatus, '已测 ' + j.probed + ' 个：' + parts.join('、')
          + (j.creditSpent > 0 ? '（花 ' + j.creditSpent.toFixed(2) + ' 积分）' : ''), 'good');
      }).catch(function(e){
        probeAll.disabled = false;
        setBadge(probeStatus, '探测失败：' + String(e), 'bad');
      });
    });
  });

  // ===== 一键续期所有账号 =====
  var refreshAll = document.getElementById('gw-refresh-all');

  if (refreshAll) refreshAll.addEventListener('click', function(){
    gwConfirm('续期所有账号的 token？',
      '网关会给每个账号发一次上游 OAuth 请求，换一份新的 access / refresh token。'
      + '不消耗积分。续期会延长可用期，避免账号到期后忽然变成「凭据被拒」。',
      false
    ).then(function(confirmed){
      if (confirmed !== true) return;
      refreshAll.disabled = true;
      var original = refreshAll.textContent;
      refreshAll.textContent = '续期中…';
      fetch('/admin/refresh-tokens', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({})
      }).then(readJsonResponse).then(function(j){
        refreshAll.disabled = false;
        refreshAll.textContent = original;
        if (!j.ok) { void gwAlert('续期失败', j.error || '未知错误'); return; }
        var parts = ['成功 ' + j.refreshed];
        if (j.unchanged > 0) parts.push('无需续期 ' + j.unchanged);
        if (j.failed > 0) parts.push('失败 ' + j.failed);
        if (j.failed > 0) {
          var bad = (j.results || []).filter(function(r){ return !r.ok; });
          void gwAlert('续期完成，但有 ' + j.failed + ' 个失败',
            parts.join('，') + '。失败的账号通常需要去 WorkBuddy 桌面 App 重新登录：'
            + bad.map(function(r){ return r.name + '：' + (r.reason || '未知原因'); }).join('；'));
        } else {
          void gwAlert('续期完成', parts.join('，') + '。');
        }
        setTimeout(function(){ location.reload(); }, 900);
      }).catch(function(e){
        refreshAll.disabled = false;
        refreshAll.textContent = original;
        void gwAlert('续期失败', String(e));
      });
    });
  });

  /**
   * 行内「测试」：只测这一个账号。
   *
   * 它的成本远低于「全部探测」（1 个 vs 19 个账号），所以**不弹二次确认**——
   * 但按钮的 title 写明会花积分，且结果落在同一份探测文件里。
   */
  function bindProbeButtons(){
    var buttons = document.querySelectorAll('button[data-probe-index]');
    for (var i = 0; i < buttons.length; i++) {
      (function(btn){
        btn.addEventListener('click', function(){
          var index = Number(btn.getAttribute('data-probe-index'));
          var original = btn.textContent;
          btn.disabled = true;
          btn.textContent = '测试中…';
          runProbe([index], function(j){
            if (!j.ok) {
              btn.disabled = false;
              btn.textContent = original;
              void gwAlert('测试失败', j.error || '未知错误');
              return;
            }
            var result = (j.results || [])[0] || {};
            var label = result.outcome || '未知';
            var extra = result.retryAtMs !== undefined
              ? '（' + retryLabel(result.retryAtMs, Date.now()) + '）'
              : '';
            btn.textContent = label + extra;
            btn.disabled = false;
            /**
             * 就地更新那一行的探测单元格，不刷新页面。
             *
             * 原来这里是 location.reload()——单账号测试也会把整页刷掉，
             * 而用户此刻正看着那一行结果，刷完反而要重新找。
             */
            if (typeof result.index === 'number' && result.index >= 0) {
              updateProbeCell(result.index, result);
            }
          }).catch(function(e){
            btn.disabled = false;
            btn.textContent = original;
            void gwAlert('测试失败', String(e));
          });
        });
      })(buttons[i]);
    }
  }
  bindProbeButtons();

  // ===== 账号备注（别名）=====
  /**
   * 备注用**行序号**提交，不用账号 id——延续本页隐私约定。
   * 它只影响显示，所以不需要二次确认；但要立即刷新才看得到新样式。
   */
  function bindAliasButtons(){
    var buttons = document.querySelectorAll('button[data-alias-index]');
    for (var i = 0; i < buttons.length; i++) {
      (function(btn){
        btn.addEventListener('click', function(){
          var index = Number(btn.getAttribute('data-alias-index'));
          var current = btn.getAttribute('data-alias-value') || '';
          gwPrompt('给账号记一个备注',
            '例如「张三的号」。留空表示清除这条备注。它只影响显示，不参与任何判定。',
            current
          ).then(function(next){
          if (next === null) return;  // 用户取消
          btn.disabled = true;
          fetch('/admin/account/alias', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ index: index, alias: next.trim() })
          }).then(function(r){ return readJsonResponse(r); }).then(function(j){
            btn.disabled = false;
            if (j.ok) { location.reload(); }
            else { void gwAlert('保存备注失败', j.error || '未知错误'); }
          }).catch(function(e){
            btn.disabled = false;
            void gwAlert('保存备注失败', String(e));
          });
          });
        });
      })(buttons[i]);
    }
  }
  bindAliasButtons();

  // ===== 删除账号 =====
  /**
   * 删除是不可逆的，所以走「二次确认 + 名字回显」：
   * 用户必须在确认框里看到**要删的那个账号名**，服务端再核对这个名字
   * 确实对应那一行。只靠「确认」挡不住点错行。
   */
  function bindRemoveButtons(){
    var buttons = document.querySelectorAll('button[data-remove-index]');
    for (var i = 0; i < buttons.length; i++) {
      (function(btn){
        btn.addEventListener('click', function(){
          var name = btn.getAttribute('data-remove-name') || '';
          var index = Number(btn.getAttribute('data-remove-index'));
          // 注意：外层是 TS 模板字符串，换行转义必须写成双反斜杠，
          // 否则它会在生成 HTML 时变成真实换行，把 JS 字符串截断 →
          // 整个客户端脚本 SyntaxError → 所有 tab 点不动（真实缺陷）。
          gwConfirm('删除账号「' + name + '」',
            '这会从本机凭据库删掉它的登录凭据，不可撤销。桌面 App 自己的登录不受影响。',
            true
          ).then(function(confirmed){
          if (confirmed !== true) return;
          btn.disabled = true;
          btn.textContent = '删除中…';
          fetch('/admin/account/remove', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ confirm: true, index: index, expectName: name })
          }).then(function(r){ return readJsonResponse(r).then(function(j){ return { ok: r.ok, json: j }; }); }).then(function(result){
            if (result.ok && result.json.ok) {
              btn.textContent = '已删除';
              setTimeout(function(){ location.reload(); }, 700);
            } else {
              btn.disabled = false;
              btn.textContent = '删除';
              void gwAlert('删除失败', (result.json && result.json.error) || '未知错误');
            }
          }).catch(function(error){
            btn.disabled = false;
            btn.textContent = '删除';
            void gwAlert('删除失败', String(error));
          });
          });
        });
      })(buttons[i]);
    }
  }
  bindRemoveButtons();

  // ===== 扫码登录 =====
  var loginStart = document.getElementById('gw-login-start');
  var loginStatus = document.getElementById('gw-login-status');
  var loginBox = document.getElementById('gw-login-box');
  var loginUrlEl = document.getElementById('gw-login-url');
  var loginCountdown = document.getElementById('gw-login-countdown');
  var loginResult = document.getElementById('gw-login-result');
  var loginOpen = document.getElementById('gw-login-open');
  var loginCopy = document.getElementById('gw-login-copy');
  var loginCancel = document.getElementById('gw-login-cancel');
  var loginTimer = null;
  var loginCountdownTimer = null;
  var loginActive = null;

  function stopLoginTimers(){
    if (loginTimer) { clearTimeout(loginTimer); loginTimer = null; }
    if (loginCountdownTimer) { clearInterval(loginCountdownTimer); loginCountdownTimer = null; }
  }

  function startCountdown(expiresAtMs){
    if (loginCountdownTimer) clearInterval(loginCountdownTimer);
    function tick(){
      var left = Math.max(0, expiresAtMs - Date.now());
      var m = Math.floor(left / 60000);
      var sec = Math.floor((left % 60000) / 1000);
      if (loginCountdown) loginCountdown.textContent = m + ':' + String(sec).padStart(2, '0');
      if (left <= 0) { stopLoginTimers(); setBadge(loginStatus, '已超时', 'bad'); }
    }
    tick();
    loginCountdownTimer = setInterval(tick, 1000);
  }

  function pollLogin(loginId){
    loginTimer = setTimeout(function(){
      fetch('/admin/login/poll', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ loginId: loginId })
      }).then(function(r){ return readJsonResponse(r); }).then(function(j){
        if (!j.done) { pollLogin(loginId); return; }
        stopLoginTimers();
        if (j.ok) {
          setBadge(loginStatus, '登录成功：' + j.accountName, 'good');
          if (loginBox) loginBox.hidden = true;
          if (loginResult) {
            loginResult.innerHTML = '<p class="gw-section-hint" style="color:var(--gw-good)">' +
              '✓ 账号「' + escapeText(j.accountName) + '」已加入凭据库，正在刷新…</p>';
          }
          setTimeout(function(){ location.reload(); }, 1200);
        } else {
          setBadge(loginStatus, '登录失败：' + (j.error || '未知'), 'bad');
        }
      }).catch(function(){
        // 单次轮询失败就再来一次：网络抖动不该让整个登录作废。
        pollLogin(loginId);
      });
    }, 2000);
  }

  if (loginStart) loginStart.addEventListener('click', function(){
    loginStart.disabled = true;
    setBadge(loginStatus, '正在向登录服务申请…');
    if (loginResult) loginResult.innerHTML = '';
    fetch('/admin/login/start', { method: 'POST' }).then(function(r){ return readJsonResponse(r); }).then(function(j){
      loginStart.disabled = false;
      if (!j.ok) { setBadge(loginStatus, '发起失败：' + (j.error || '未知'), 'bad'); return; }
      loginActive = j.loginId;
      if (loginUrlEl) { loginUrlEl.textContent = j.loginUrl; loginUrlEl.href = j.loginUrl; }
      if (loginBox) loginBox.hidden = false;
      setBadge(loginStatus, '等待扫码授权…', 'warn');
      startCountdown(j.expiresAtMs);
      /**
       * 刻意**不自动跳转**。
       *
       * 早期版本这里会直接开新标签，但那是替用户做了一个
       * 它没要求过的动作：点「扫码登录」的意思是「给我一个登录入口」，
       * 不是「现在就把我带走」。用户可能想先确认区域对不对、想先复制链接
       * 到另一台设备、或者根本只是误点。
       *
       * 所以现在只把链接摆出来，由「打开登录页」按钮决定何时跳。
       */
      pollLogin(j.loginId);
    }).catch(function(error){
      loginStart.disabled = false;
      setBadge(loginStatus, '发起失败：' + String(error), 'bad');
    });
  });

  if (loginOpen) loginOpen.addEventListener('click', function(){
    if (loginUrlEl && loginUrlEl.href) window.open(loginUrlEl.href, '_blank', 'noopener');
  });
  if (loginCopy) loginCopy.addEventListener('click', function(){
    if (!loginUrlEl) return;
    var text = loginUrlEl.textContent || '';
    if (navigator.clipboard) navigator.clipboard.writeText(text).then(function(){
      setBadge(loginStatus, '链接已复制', 'good');
    }).catch(function(){ setBadge(loginStatus, '复制失败，请手动选中', 'bad'); });
    else setBadge(loginStatus, '此浏览器不支持自动复制，请手动选中', 'warn');
  });
  if (loginCancel) loginCancel.addEventListener('click', function(){
    stopLoginTimers();
    loginActive = null;
    if (loginBox) loginBox.hidden = true;
    setBadge(loginStatus, '已取消');
  });

  // ===== 能力 tab =====
  var capSave = document.getElementById('gw-cap-save');
  var capStatus = document.getElementById('gw-cap-status');
  function capValue(){
    var out = {};
    var boxes = document.querySelectorAll('input[data-cap]');
    for (var i = 0; i < boxes.length; i++) out[boxes[i].getAttribute('data-cap')] = boxes[i].checked;
    var pert = document.getElementById('gw-cap-perturbation');
    if (pert) out.channelPerturbation = pert.value;
    var cn = document.getElementById('gw-cap-cnbase');
    if (cn) out.cnBase = cn.value.trim();
    return out;
  }
  if (capSave) {
    var capInputs = document.querySelectorAll('input[data-cap], #gw-cap-perturbation, #gw-cap-cnbase');
    for (var ci = 0; ci < capInputs.length; ci++) {
      capInputs[ci].addEventListener('change', function(){
        setBadge(capStatus, '有未保存的修改', 'warn');
      });
    }
    capSave.addEventListener('click', function(){
      var body = capValue();
      capSave.disabled = true;
      setBadge(capStatus, '保存中…');
      fetch('/admin/capability/save', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ capability: body })
      }).then(function(r){ return readJsonResponse(r).then(function(j){ return { ok: r.ok, json: j }; }); }).then(function(result){
        capSave.disabled = false;
        if (result.ok && result.json.ok) setBadge(capStatus, '已保存，网关正在自动重启', 'good');
        else setBadge(capStatus, '保存失败：' + ((result.json && result.json.error) || '未知错误'), 'bad');
      }).catch(function(error){
        capSave.disabled = false;
        setBadge(capStatus, '保存失败：' + String(error), 'bad');
      });
    });
  }

  // ===== 签到 =====
  var checkinAllBtn = document.getElementById('gw-checkin-all');
  var checkinAuto = document.getElementById('gw-checkin-auto');
  var checkinSave = document.getElementById('gw-checkin-save');
  var checkinStatus = document.getElementById('gw-checkin-status');
  var checkinResult = document.getElementById('gw-checkin-result');

  if (checkinAllBtn) checkinAllBtn.addEventListener('click', function(){
    gwConfirm('一键签到所有账号',
      '这会向池内所有账号真实领取今日签到奖励。已签到的会自动跳过，不会重复领取。',
      false
    ).then(function(confirmed){
    if (confirmed !== true) return;
    checkinAllBtn.disabled = true;
    setBadge(checkinStatus, '签到中…');
    if (checkinResult) checkinResult.innerHTML = '';
    fetch('/admin/checkin', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ confirm: true })
    }).then(function(r){ return readJsonResponse(r).then(function(j){ return { ok: r.ok, json: j }; }); }).then(function(result){
      checkinAllBtn.disabled = false;
      if (!result.ok || !result.json.ok) {
        setBadge(checkinStatus, '签到失败：' + ((result.json && result.json.error) || '未知错误'), 'bad');
        return;
      }
      var s = result.json.summary;
      setBadge(checkinStatus, '领取 ' + s.claimed + ' · 已签 ' + s.already + ' · 跳过 ' + s.skipped + ' · 失败 ' + s.failed,
        s.failed > 0 ? 'warn' : 'good');
      if (checkinResult && Array.isArray(s.outcomes)) {
        checkinResult.innerHTML = '<table class="gw-table" style="margin-top:10px"><thead><tr><th style="width:210px">账号</th><th>结果</th><th>详情</th></tr></thead><tbody>' +
          s.outcomes.map(function(o){
            var label = { claimed: '已领取', already: '今日已签', 'skipped-enterprise': '跳过（企业/无活动）', failed: '失败' }[o.status] || o.status;
            var detail = o.status === 'claimed' ? ('+' + (o.credit !== undefined ? o.credit : '?') + ' 积分 · 连签 ' + (o.streakDays !== undefined ? o.streakDays : '?') + ' 天')
              : (o.status === 'already' ? ('连签 ' + (o.streakDays !== undefined ? o.streakDays : '?') + ' 天') : (o.error || '—'));
            return '<tr><td>' + escapeText(o.name) + '</td><td>' + escapeText(label) + '</td><td class="gw-muted">' + escapeText(detail) + '</td></tr>';
          }).join('') + '</tbody></table>';
      }
    }).catch(function(error){
      checkinAllBtn.disabled = false;
      setBadge(checkinStatus, '签到失败：' + String(error), 'bad');
    });
    });
  });

  if (checkinSave) checkinSave.addEventListener('click', function(){
    checkinSave.disabled = true;
    setBadge(checkinStatus, '保存中…');
    fetch('/admin/checkin/save', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ checkin: { enabled: checkinAuto ? checkinAuto.checked : false } })
    }).then(function(r){ return readJsonResponse(r).then(function(j){ return { ok: r.ok, json: j }; }); }).then(function(result){
      checkinSave.disabled = false;
      if (result.ok && result.json.ok) {
        setBadge(checkinStatus, '已保存，网关正在自动重启', 'good');
      } else {
        setBadge(checkinStatus, '保存失败：' + ((result.json && result.json.error) || '未知错误'), 'bad');
      }
    }).catch(function(error){
      checkinSave.disabled = false;
      setBadge(checkinStatus, '保存失败：' + String(error), 'bad');
    });
  });

  // ===== 账号池配置 =====
  var poolSave = document.getElementById('gw-pool-save');
  var poolEnabled = document.getElementById('gw-pool-enabled');
  var poolStatus = document.getElementById('gw-pool-status');

  /**
   * 收集被勾选的**行序号**，而不是账号 id。
   *
   * 这是隐私要求逼出来的设计：保存池成员必须指名是哪个账号，但页面**不能输出
   * 账号 id**（上游 docs/DESIGN.md:543：uin/uid 的哈希不进 HTTP 响应）。
   *
   * 所以页面只提交"第几行"，由服务端用当前账号表的下标映射回真实 id。
   * 代价是页面上看到的顺序必须与采集时的顺序一致——服务端每次采集都重新排序，
   * 所以这份映射只在同一次页面会话内有效，保存时用当次序号是对的。
   */
  function poolMemberIndexes(){
    var boxes = document.querySelectorAll('input[data-pool-index]');
    var out = [];
    for (var i = 0; i < boxes.length; i++) if (boxes[i].checked) out.push(Number(boxes[i].getAttribute('data-pool-index')));
    return out;
  }
  if (poolSave) poolSave.addEventListener('click', function(){
    var indexes = poolMemberIndexes();
    var total = document.querySelectorAll('input[data-pool-index]').length;
    poolSave.disabled = true;
    setBadge(poolStatus, '保存中…');
    fetch('/admin/account/save', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ account: {
        poolEnabled: poolEnabled ? poolEnabled.checked : false,
        // 全部勾选 → 提交空数组（= 不限制，与模型同一套语义）。
        // 全不选 → 也提交空数组是不可能的：poolMembers 的空数组语义是
        // 「全部账号参与」。两者冲突，所以全不选时提交一个永不匹配的哨兵 id，
        // 让服务端按「名单非空但都不匹配」处理，效果是一个成员都没有。
        poolMemberIndexes: indexes.length === total
          ? []
          : (indexes.length === 0 ? ['__none__'] : indexes),
      } })
    }).then(function(r){ return readJsonResponse(r).then(function(j){ return { ok: r.ok, json: j }; }); }).then(function(result){
      poolSave.disabled = false;
      if (result.ok && result.json.ok) {
        setBadge(poolStatus, '已保存，网关正在自动重启', 'good');
      } else {
        setBadge(poolStatus, '保存失败：' + ((result.json && result.json.error) || '未知错误'), 'bad');
      }
    }).catch(function(error){
      poolSave.disabled = false;
      setBadge(poolStatus, '保存失败：' + String(error), 'bad');
    });
  });

  // ===== 重启 =====
  var restartBtn = document.getElementById('gw-restart');
  var restartStatus = document.getElementById('gw-restart-status');
  if (restartBtn) {
    restartBtn.addEventListener('click', function(){
      restartBtn.disabled = true;
      setBadge(restartStatus, '正在重启…');
      fetch('/admin/restart', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ confirm: true })
      }).then(function(){
        // 服务端可能已经断开连接（重启中），所以不看响应体，直接开始轮询。
        return pollUntilBack(0);
      }).catch(function(){
        // 连接错误是**预期**的：响应发出后 server 就关了。同样进入轮询。
        return pollUntilBack(0);
      });
    });
  }

  /**
   * 把一次 fetch 的响应当 JSON 读，**读不到就给可读的错误**。
   *
   * ## 为什么需要它（来自一个真实故障）
   *
   * 保存备注的接口漏了路由分发，请求落到兜底的
   * if (req.method !== 'GET') 那段兜底会回纯文本，
   * 于是响应体是一段**纯文本**。前端直接 r.json() → 抛
   * SyntaxError: Unexpected token，弹框里给用户看的就是这行天书。
   *
   * 用户看不到「接口不存在」，只看到一句 JS 异常。这个包装把那种情况
   * 变成一个能读懂的错误：「服务端返回了非 JSON（HTTP 405）：管理面只支持 GET」。
   */
  function readJsonResponse(response){
    return response.text().then(function(text){
      try {
        return JSON.parse(text);
      } catch (error) {
        var preview = text.length > 120 ? text.slice(0, 120) + '…' : text;
        return {
          ok: false,
          error: '服务端返回了非 JSON（HTTP ' + response.status + '）：'
            + (preview === '' ? '（空响应）' : preview),
        };
      }
    });
  }

  function setBadge(el, text, kind){
    if (!el) return;
    el.textContent = text;
    el.className = 'gw-badge' + (kind ? ' gw-badge-' + kind : '');
  }

  /**
   * 轮询 /healthz 直到网关重新响应。
   *
   * 没有这个轮询，用户点完只看到按钮变灰，无法判断「重启成功」还是「重启失败」。
   * 上限 20 秒：超过就明确说失败并指向 restart.log，而不是永远转圈。
   */
  function pollUntilBack(attempt){
    if (attempt > 66) {
      setBadge(restartStatus, '重启超时，请查看 ~/.workbuddy-gateway/restart.log', 'bad');
      if (restartBtn) restartBtn.disabled = false;
      return null;
    }
    return new Promise(function(resolve){
      setTimeout(function(){
        fetch('/healthz', { cache: 'no-store' }).then(function(response){
          if (response.ok) {
            setBadge(restartStatus, '已恢复，正在刷新…', 'good');
            setTimeout(function(){ location.reload(); }, 400);
            resolve(true);
          } else {
            resolve(pollUntilBack(attempt + 1));
          }
        }).catch(function(){
          resolve(pollUntilBack(attempt + 1));
        });
      }, 300);
    });
  }
  /**
   * 统计柱状图的指标切换（积分 / Tokens）。
   *
   * ## 为什么不重新渲染
   *
   * 两套柱高已经都写在 DOM 里（各自 style.height 就位），切换只改容器上的
   * data-metric 属性——CSS 决定显示哪一个。这样切换是瞬时的，不会闪。
   *
   * 如果改成「切一次重算一次高度」，30 根柱子会有一帧空白，视觉上像卡了一下。
   */
  var chartBlock = document.getElementById('gw-chart-block');
  /**
   * 柱状图的悬停提示。
   *
   * ## 为什么自己画而不用 title
   *
   * 原生 title 有约 1 秒延迟、样式不可控、触屏完全不显示。这里用一个绝对
   * 定位的浮层：mouseenter 就显示（无延迟），内容是「日期 + 当日消耗」。
   *
   * ## 跟随当前指标
   *
   * 提示里的数值要跟图表显示的指标一致——看「积分」柱子时提示积分，
   * 切到「Tokens」时提示 token。所以每次显示时**现读** chartBlock 的
   * data-metric，而不是在 mouseenter 时缓存下来。
   *
   * ## 位置
   *
   * 浮层放在柱子正上方并水平居中，靠近窗口左右边缘时会被 CSS 的
   * translate 修正（见 .gw-chart-tip 的 transform）。用 getBoundingClientRect
   * 拿的是视口坐标，页面滚动后重新计算即可（鼠标移动会不断触发）。
   */
  var chartTip = null;
  if (chartBlock) {
    chartTip = document.createElement('div');
    chartTip.className = 'gw-chart-tip';
    chartTip.setAttribute('role', 'status');
    chartTip.hidden = true;
    document.body.appendChild(chartTip);
  }

  function showChartTip(bar) {
    if (!chartTip || !chartBlock) return;
    var metric = chartBlock.getAttribute('data-metric') || 'credit';
    var day = bar.getAttribute('data-day') || '';
    var label = bar.getAttribute(metric === 'tokens' ? 'data-tokens-label' : 'data-credit-label') || '';
    var requests = bar.getAttribute('data-requests') || '0';
    /**
     * 判断「这天有没有数据」不能只看 requests。
     *
     * 账本升级前的历史数据只有 credit，requests 补成 0——那种日子
     * 柱子是**有高度**的（按积分算），却说「无请求」就自相矛盾了。
     * 所以以「当前指标对应的数值」为准：有值就显示，真的全空才说无请求。
     */
    var hasValue = label !== '' && label.indexOf('0 积分') !== 0 && label.indexOf('0 token') !== 0;
    if (requests === '0' && !hasValue) {
      chartTip.textContent = day + ' · 无数据';
    } else {
      chartTip.textContent = day + ' · ' + label;
    }
    // 先显示再量尺寸：hidden 状态下量不到宽高。
    chartTip.hidden = false;
    var barRect = bar.getBoundingClientRect();
    var tipRect = chartTip.getBoundingClientRect();
    var left = barRect.left + barRect.width / 2 - tipRect.width / 2;
    // 不让它跑出视口左右边缘。
    var margin = 8;
    var maxLeft = window.innerWidth - tipRect.width - margin;
    if (left < margin) left = margin;
    if (left > maxLeft) left = maxLeft;

    /**
     * 纵向定位到**彩色柱子顶端**，而不是容器顶端。
     *
     * 柱子的容器是固定 180px 高的（为了给出百分比高度的参照），所以
     * barRect.top 是最高的那根柱子的顶。对一根矮柱子用它会导致提示飘在
     * 半空中、离柱子很远。
     *
     * 当前指标对应的 fill 才是视觉上的「柱子」，取它的 top。
     */
    var fill = bar.querySelector('.gw-chart-fill-' + (metric === 'tokens' ? 'tokens' : 'credit'));
    var anchorTop = fill ? Math.min(fill.getBoundingClientRect().top, barRect.bottom) : barRect.top;
    var top = anchorTop - tipRect.height - 8;
    // 太靠上（会撞图表标题或视口顶部）时改到柱子下方。
    if (top < margin) top = barRect.bottom + 8;
    chartTip.style.left = left + 'px';
    chartTip.style.top = top + 'px';
  }

  function hideChartTip() {
    if (chartTip) chartTip.hidden = true;
  }

  if (chartBlock) {
    var bars = chartBlock.querySelectorAll('.gw-chart-bar');
    for (var bi = 0; bi < bars.length; bi++) {
      (function (bar) {
        bar.addEventListener('mouseenter', function () { showChartTip(bar); });
        bar.addEventListener('mousemove', function () { showChartTip(bar); });
        bar.addEventListener('mouseleave', hideChartTip);
        /**
         * 触屏：tap 一下也能看到提示（原生 title 在触屏上完全无效）。
         * 用 mouseleave 之外的路径隐藏——点别处收起。
         */
        bar.addEventListener('touchstart', function (ev) {
          ev.preventDefault();
          showChartTip(bar);
        });
      })(bars[bi]);
    }
    document.addEventListener('click', function (ev) {
      if (!chartBlock.contains(ev.target)) hideChartTip();
    });
  }

  if (chartBlock) {
    var chartBtns = chartBlock.querySelectorAll('.gw-chart-switch-btn');
    for (var ci = 0; ci < chartBtns.length; ci++) {
      (function (btn) {
        btn.addEventListener('click', function () {
          var metric = btn.getAttribute('data-metric') || 'credit';
          chartBlock.setAttribute('data-metric', metric);
          // 提示若正开着，立刻换成新指标的数值（否则会显示旧指标的数）。
          if (chartTip && !chartTip.hidden) hideChartTip();
          for (var cj = 0; cj < chartBtns.length; cj++) {
            var other = chartBtns[cj];
            var active = other === btn;
            other.classList.toggle('gw-chart-switch-active', active);
            other.setAttribute('aria-pressed', active ? 'true' : 'false');
          }
        });
      })(chartBtns[ci]);
    }
  }

  /**
   * 首屏分栏：放在**脚本最后**调用。
   *
   * 必须等所有分栏的变量（journalList 等）都初始化完毕，否则 loadJournal
   * 会因为 if (!journalList) return 直接返回——页面停在日志分栏却显示
   * 「未加载」、表格空白。这正是「在日志界面刷新浏览器，未出现加载」的根因。
   */
  applyInitialTab();
})();
`
