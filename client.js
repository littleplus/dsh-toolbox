/**
 * dsh-toolbox —— 浏览器半区（普通 ES 模块，由宿主模块表加载）。
 *
 * 三件事：
 * 1. 在左侧栏注册一个入口（`sidebar.panellist`），图标跟随宿主的 currentColor；
 * 2. 在中央主区注册同名 key 的整页（`main`）——分组列表 + 增删改 + 正则实时预览；
 * 3. 所有写入都交给宿主的 configEditor，本文件从不直接碰 YAML。
 *
 * 数据全部走本包自己的 Remote 命名空间（DSH 0.4 的 `remote:toolbox`）：
 * - `state()`       读快照；
 * - `saveGroup()`   新增/改写一组（previousId 用于改 id）；
 * - `deleteGroup()` 删一组；
 * - `preview()`     只算正则命中，不落盘。
 *
 * 这里不 import 任何宿主 Client 包（宿主明确禁止），样式只用 `--dsw-alias-*` 令牌，
 * 所以主题切换下自动跟随。Remote 描述符的**入参必须用 strict codec**：客户端的
 * `$mount` 只认 `mode: 'strict'`，`src-json` 仅对 result 有效。
 *
 * 新建会话页的 hero 选项额外挂到 `conversation.hero.options`，读写独立的
 * `remote:toolboxPrivacy`。读取/保存未确认或失败期间会用 `conversation.blocks`
 * 临时阻塞 composer（不覆盖其他插件已设置的阻塞），成功后解除，避免快速勾选后
 * 发送时按默认允许值放行。
 */
window.__ModuleLoader__.load({
  id: '@littleplus/dsh-toolbox',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    /** 客户端字典命名空间。 */
    const NS = 'toolbox'
    /** 侧栏行 id 与中央主区 key 必须一致。 */
    const PANEL_ID = 'toolbox'
    /** 宿主侧 Remote 命名空间（与插件行 id、service key 相同）。 */
    const REMOTE_NS = 'toolbox'
    /** 会话双开关的独立 Remote 命名空间（与面板命名空间分开）。 */
    const PRIVACY_NS = 'toolboxPrivacy'
    /** conversation.hero.options 里的列表项 id。 */
    const HERO_OPTIONS_ID = 'toolbox-privacy'
    /** 包名，用于 wire 描述符 id 与类型符号。 */
    const PACKAGE = '@littleplus/dsh-toolbox'

    /**
     * 读取 Remote 命名空间。DSH 0.4 起关联服务键为 `remote:<namespace>`；
     * 优先用新键，让移除点号兼容的版本仍可用；旧键回退保留 DSH 0.3 支持。
     */
    function remoteService(ctx, namespace) {
      for (const key of [`remote:${namespace}`, `remote.${namespace}`]) {
        try {
          const remote = ctx.get(key)
          if (remote !== null && typeof remote === 'object') return remote
        } catch {
          // 当前运行时可能没有这个关联键，继续尝试下一写法。
        }
      }
      return undefined
    }

    const STATUSES = ['open', 'close', 'request']
    const STATUS_LABEL = { open: 'statusOpen', close: 'statusClose', request: 'statusRequest' }

    // ── 字典 ────────────────────────────────────────────────────────────────
    const en = {
      nav: 'Toolbox',
      title: 'Toolbox',
      subtitle: 'Group the globally registered tools and decide what the model sees.',
      refresh: 'Refresh',
      back: 'Conversation',
      loading: 'Loading…',
      loadFailed: 'Could not read the snapshot.',
      writeFailed: 'Could not write the config.',
      saved: 'Saved.',
      deleted: 'Deleted.',
      empty: 'No groups yet. Add one to start.',
      add: 'Add group',
      save: 'Save',
      cancel: 'Cancel',
      edit: 'Edit',
      remove: 'Delete',
      confirmRemove: 'Confirm delete',
      moveUp: 'Move up',
      moveDown: 'Move down',
      shadowed: 'matched by an earlier group',
      groups: 'groups',
      hiddenTools: 'hidden tools',
      onDemandTools: 'on-demand tools',
      totalTools: 'registered tools',
      agents: 'live sessions',
      toolState: 'Tool state',
      stateActive: 'live',
      stateHidden: 'disabled',
      stateOnDemand: 'on demand',
      matches: 'matches',
      noMatch: 'no tool matches right now',
      matchCount: 'matched tools',
      gateway: 'gateway tool',
      fieldId: 'Group id',
      fieldIdHint: 'Also the gateway tool name for on-demand groups: letters, digits, _ and -, must start with a letter.',
      fieldRegex: 'Tools regex',
      fieldRegexHint: 'JavaScript regexp, matched with search semantics — add ^ or $ yourself.',
      fieldDescription: 'Description',
      fieldDescriptionHint: 'For on-demand groups this is the only text the model sees before calling the gateway tool.',
      fieldStatus: 'Status',
      statusOpen: 'On',
      statusClose: 'Off',
      statusRequest: 'On demand',
      statusHint: 'On: untouched. Off: removed from the tool list. On demand: hidden until the model calls the gateway tool.',
      preview: 'Preview',
      previewEmpty: 'Type a regexp to preview the matches.',
      requiredId: 'Group id is required.',
      requiredRegex: 'Tools regex is required.',
      editable: 'Changes are written back to the profile patch.',
      readOnlyTitle: 'Read-only: no editable config row yet',
      readOnlyBody: 'Add this row to your profile cordis.patch.yml, save it, then refresh this page. After that this page writes there directly.',
      copy: 'Copy',
      copied: 'Copied',
      errors: 'Config problems',
      warnings: 'Runtime notes',
      hint: 'Matches are computed against the live global tool registry; per-session visibility is applied after this page reads it.',
      priority: 'Top-down priority: a tool belongs to the first group that matches it. Later groups only get what is left — whether or not the statuses differ.',
      privacyGroup: 'New session options',
      disableOpenViking: 'Disable OpenViking',
      disableWebTools: 'Disable Web Tools',
      privacyMemoryUnavailable: 'Memory is not ready yet, so OpenViking cannot be disabled for this session.',
      privacyLoading: 'Loading options…',
      privacySaving: 'Saving…',
      privacySaved: 'Saved',
      privacyLoadFailed: 'Could not load options.',
      privacySaveFailed: 'Could not save options.',
      privacyRetry: 'Retry',
      privacyLocked: 'Locked after the first message',
      privacyChoiceNotApplied: 'The first message was already sent; options are now locked and your last change was not applied.',
      privacyBlockLoading: 'Loading session options; sending is paused…',
      privacyBlockSaving: 'Saving session options; sending is paused…',
      privacyBlockLoadFailed: 'Session options could not be loaded; sending is paused until retry succeeds.',
      privacyBlockSaveFailed: 'Session options could not be saved; sending is paused until retry succeeds.',
    }

    const zh = {
      nav: '工具箱',
      title: '工具箱',
      subtitle: '把全局注册的工具分组，决定模型能看到什么。',
      refresh: '刷新',
      back: '会话',
      loading: '加载中…',
      loadFailed: '读取快照失败。',
      writeFailed: '写入配置失败。',
      saved: '已保存。',
      deleted: '已删除。',
      empty: '还没有分组。新增一个开始。',
      add: '新增分组',
      save: '保存',
      cancel: '取消',
      edit: '编辑',
      remove: '删除',
      confirmRemove: '确认删除',
      moveUp: '上移',
      moveDown: '下移',
      shadowed: '个匹配已被上面更靠前的分组认领',
      groups: '分组',
      hiddenTools: '隐藏工具',
      onDemandTools: '按需工具',
      totalTools: '已注册工具',
      agents: '在线会话',
      toolState: '工具状态',
      stateActive: '生效',
      stateHidden: '已禁用',
      stateOnDemand: '按需',
      matches: '命中',
      noMatch: '当前没有命中任何工具',
      matchCount: '命中工具',
      gateway: '入口工具',
      fieldId: '分组 id',
      fieldIdHint: '按需模式下它同时是入口工具名：字母开头，可用字母、数字、下划线、短横线。',
      fieldRegex: '工具正则',
      fieldRegexHint: 'JavaScript 正则，按 search 语义匹配工具名——需要整串匹配请自己写 ^ 和 $。',
      fieldDescription: '描述',
      fieldDescriptionHint: '按需模式下，这是模型在调用入口工具前看到的唯一说明。',
      fieldStatus: '状态',
      statusOpen: '开启',
      statusClose: '关闭',
      statusRequest: '按需',
      statusHint: '开启：不处理。关闭：从工具列表里移除。按需：先隐藏，模型调用入口工具后才出现。',
      preview: '预览',
      previewEmpty: '输入正则后这里会实时显示命中的工具。',
      requiredId: '分组 id 不能为空。',
      requiredRegex: '工具正则不能为空。',
      editable: '改动会写回 profile 配置。',
      readOnlyTitle: '只读：没有可编辑的配置行',
      readOnlyBody: '把下面这行加进 profile 的 cordis.patch.yml，保存后刷新本页；之后本页就直接写那边了。',
      copy: '复制',
      copied: '已复制',
      errors: '配置问题',
      warnings: '运行时提示',
      hint: '命中结果按全局工具注册表实时计算；按会话生效的可见性在读取快照之后才施加。',
      priority: '从上到下优先：一个工具只归属第一个匹配它的分组，后面的分组只能捡剩下的——不管两者状态是否相同。',
      privacyGroup: '新会话选项',
      disableOpenViking: '禁用 OpenViking',
      disableWebTools: '禁用 Web Tools',
      privacyMemoryUnavailable: '记忆服务尚未就绪，此会话暂不能禁用 OpenViking。',
      privacyLoading: '正在读取选项…',
      privacySaving: '保存中…',
      privacySaved: '已保存',
      privacyLoadFailed: '选项读取失败。',
      privacySaveFailed: '选项保存失败。',
      privacyRetry: '重试',
      privacyLocked: '首次发送后已锁定',
      privacyChoiceNotApplied: '首条消息已发送，选项已锁定，刚才的更改未生效。',
      privacyBlockLoading: '正在读取会话选项，暂时无法发送…',
      privacyBlockSaving: '正在保存会话选项，暂时无法发送…',
      privacyBlockLoadFailed: '会话选项读取失败，重试成功前暂时无法发送。',
      privacyBlockSaveFailed: '会话选项保存失败，重试成功前暂时无法发送。',
    }

    // ── Remote 贡献 ─────────────────────────────────────────────────────────
    // 手写描述符（等同宿主生成的产物）。strict codec 的契约只有一句：
    // `create().parse(value)`；客户端不会在发送前调用它，宿主会用它做边界解码。
    const srcJson = () => ({ mode: 'src-json' })
    const strict = (typeSymbol, parse) => {
      let cached
      return {
        mode: 'strict',
        typeSymbol,
        create() {
          cached ??= { parse }
          return cached
        },
      }
    }
    const objectPayload = (label, fields) =>
      strict(`${PACKAGE}#${label}`, (value) => {
        if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new TypeError(`${label} 需要一个对象`)
        for (const field of fields) {
          if (typeof value[field] !== 'string') throw new TypeError(`${label}.${field} 必须是字符串`)
        }
        return value
      })
    const privacyGetPayload = strict(`${PACKAGE}#PrivacyGet`, (value) => {
      if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new TypeError('PrivacyGet 需要一个对象 { sessionId }')
      if (typeof value.sessionId !== 'string' || value.sessionId.trim() === '') throw new TypeError('PrivacyGet.sessionId 必须是非空字符串')
      return { sessionId: value.sessionId }
    })
    const privacySetPayload = strict(`${PACKAGE}#PrivacySet`, (value) => {
      if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new TypeError('PrivacySet 需要一个对象 { sessionId, disableOpenViking, disableWebTools }')
      if (typeof value.sessionId !== 'string' || value.sessionId.trim() === '') throw new TypeError('PrivacySet.sessionId 必须是非空字符串')
      if (typeof value.disableOpenViking !== 'boolean' || typeof value.disableWebTools !== 'boolean') {
        throw new TypeError('PrivacySet 的两个开关必须都是布尔值')
      }
      return { sessionId: value.sessionId, disableOpenViking: value.disableOpenViking, disableWebTools: value.disableWebTools }
    })
    const privacyConfirmPayload = strict(`${PACKAGE}#PrivacyConfirm`, (value) => {
      if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new TypeError('PrivacyConfirm 需要一个对象 { sessionId }')
      if (typeof value.sessionId !== 'string' || value.sessionId.trim() === '') throw new TypeError('PrivacyConfirm.sessionId 必须是非空字符串')
      return { sessionId: value.sessionId }
    })

    const CONTRIBUTION = {
      package: PACKAGE,
      descriptors: [
        {
          id: `${PACKAGE}#${REMOTE_NS}/state`,
          service: REMOTE_NS,
          namespace: REMOTE_NS,
          method: 'state',
          invocation: { kind: 'direct' },
          parameters: [],
          result: srcJson(),
        },
        {
          id: `${PACKAGE}#${REMOTE_NS}/saveGroup`,
          service: REMOTE_NS,
          namespace: REMOTE_NS,
          method: 'saveGroup',
          invocation: { kind: 'direct' },
          parameters: [
            {
              name: 'payload',
              wire: 'payload',
              source: 'json',
              codec: objectPayload('SaveGroupPayload', ['id', 'tools_regex', 'description', 'status', 'previousId']),
            },
          ],
          result: srcJson(),
        },
        {
          id: `${PACKAGE}#${REMOTE_NS}/deleteGroup`,
          service: REMOTE_NS,
          namespace: REMOTE_NS,
          method: 'deleteGroup',
          invocation: { kind: 'direct' },
          parameters: [
            { name: 'payload', wire: 'payload', source: 'json', codec: objectPayload('DeleteGroupPayload', ['id']) },
          ],
          result: srcJson(),
        },
        {
          id: `${PACKAGE}#${REMOTE_NS}/moveGroup`,
          service: REMOTE_NS,
          namespace: REMOTE_NS,
          method: 'moveGroup',
          invocation: { kind: 'direct' },
          parameters: [
            { name: 'payload', wire: 'payload', source: 'json', codec: objectPayload('MoveGroupPayload', ['id', 'direction']) },
          ],
          result: srcJson(),
        },
        {
          id: `${PACKAGE}#${REMOTE_NS}/preview`,
          service: REMOTE_NS,
          namespace: REMOTE_NS,
          method: 'preview',
          invocation: { kind: 'direct' },
          parameters: [
            {
              name: 'payload',
              wire: 'payload',
              source: 'json',
              codec: objectPayload('PreviewPayload', ['tools_regex', 'id', 'previousId']),
            },
          ],
          result: srcJson(),
        },
        {
          id: `${PACKAGE}#${PRIVACY_NS}/get`,
          service: PRIVACY_NS,
          namespace: PRIVACY_NS,
          method: 'get',
          invocation: { kind: 'direct' },
          parameters: [{ name: 'payload', wire: 'payload', source: 'json', codec: privacyGetPayload }],
          result: srcJson(),
        },
        {
          id: `${PACKAGE}#${PRIVACY_NS}/set`,
          service: PRIVACY_NS,
          namespace: PRIVACY_NS,
          method: 'set',
          invocation: { kind: 'direct' },
          parameters: [{ name: 'payload', wire: 'payload', source: 'json', codec: privacySetPayload }],
          result: srcJson(),
        },
        {
          id: `${PACKAGE}#${PRIVACY_NS}/confirm`,
          service: PRIVACY_NS,
          namespace: PRIVACY_NS,
          method: 'confirm',
          invocation: { kind: 'direct' },
          parameters: [{ name: 'payload', wire: 'payload', source: 'json', codec: privacyConfirmPayload }],
          result: srcJson(),
        },
      ],
    }

    // ── 样式 ────────────────────────────────────────────────────────────────
    // 只用主题令牌：令牌改名最坏是外观退化，不会破坏渲染。
    // 注意：这里引用的每个 --dsw-* 都必须真实存在（见 test/client.test.mjs 的令牌断言）。
    // 踩过的坑：曾经用 --dsw-alias-label-inverse 给主按钮上反色文字，宿主根本没这个令牌，
    // 于是文字颜色回退成正文色 —— 深色底 + 深色字，按钮看起来"只有黑色没有文字"。
    const CSS = `
.TB_page { height:100%; overflow:auto; padding:26px 30px 44px; background:var(--dsw-alias-bg-base); color:var(--dsw-alias-label-primary); font-size:13px; line-height:1.5; box-sizing:border-box; }
.TB_inner { max-width:980px; margin:0 auto; }
.TB_head { display:flex; align-items:flex-start; justify-content:space-between; gap:16px; margin-bottom:14px; }
.TB_headLeft { min-width:0; }
.TB_back { appearance:none; border:0; background:transparent; color:var(--dsw-alias-label-secondary); font-size:12px; padding:0 0 6px; cursor:pointer; display:inline-flex; align-items:center; gap:5px; }
.TB_back:hover { color:var(--dsw-alias-label-primary); }
.TB_title { margin:0; font-size:19px; font-weight:600; letter-spacing:.01em; }
.TB_sub { margin:6px 0 0; color:var(--dsw-alias-label-secondary); font-size:12.5px; }
.TB_actions { display:flex; gap:8px; flex:none; }
.TB_btn { appearance:none; border:1px solid var(--dsw-alias-border-l1); background:var(--dsw-alias-bg-layer-1); color:var(--dsw-alias-label-primary); border-radius:8px; padding:6px 12px; font-size:12.5px; cursor:pointer; }
.TB_btn:hover { border-color:var(--dsw-alias-border-l2); }
.TB_btn:disabled { opacity:.55; cursor:default; }
.TB_btnPrimary { color:var(--dsw-alias-brand-primary); border-color:var(--dsw-alias-brand-primary); background:var(--dsw-alias-bg-layer-1); font-weight:600; }
.TB_btnPrimary:hover { border-color:var(--dsw-alias-brand-primary); background:var(--dsw-alias-bg-layer-2); }
.TB_btnDanger { color:var(--dsw-alias-state-error-primary); border-color:var(--dsw-alias-border-l1); }
.TB_btnDanger:hover { border-color:var(--dsw-alias-state-error-primary); }
.TB_btnSmall { padding:4px 10px; font-size:11.5px; }
.TB_stats { display:flex; flex-wrap:wrap; gap:8px; margin:0 0 16px; }
.TB_stat { border:1px solid var(--dsw-alias-border-l1); background:var(--dsw-alias-bg-layer-1); border-radius:999px; padding:4px 11px; font-size:11.5px; color:var(--dsw-alias-label-secondary); }
.TB_stat b { color:var(--dsw-alias-label-primary); font-weight:600; margin-right:4px; }
.TB_banner { border:1px solid var(--dsw-alias-border-l1); background:var(--dsw-alias-bg-layer-2); border-radius:10px; padding:12px 14px; margin-bottom:16px; }
.TB_banner[data-tone="error"] { border-color:var(--dsw-alias-state-error-primary); }
.TB_banner[data-tone="ok"] { border-color:var(--dsw-alias-state-success-primary); }
.TB_bannerTitle { margin:0 0 4px; font-weight:600; font-size:12.5px; }
.TB_bannerBody { margin:0; color:var(--dsw-alias-label-secondary); font-size:12px; }
.TB_list { margin:6px 0 0; padding-left:18px; color:var(--dsw-alias-label-secondary); font-size:12px; }
.TB_snippetWrap { position:relative; margin-top:10px; }
.TB_snippet { margin:0; padding:10px 12px; border-radius:8px; background:var(--dsw-alias-bg-base); border:1px solid var(--dsw-alias-border-l1); font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace; font-size:11.5px; line-height:1.65; overflow:auto; white-space:pre; color:var(--dsw-alias-label-primary); }
.TB_copy { position:absolute; top:8px; right:8px; }
.TB_cards { display:grid; gap:10px; }
.TB_card { border:1px solid var(--dsw-alias-border-l1); background:var(--dsw-alias-bg-layer-1); border-radius:10px; padding:13px 15px; }
.TB_cardTop { display:flex; align-items:center; justify-content:space-between; gap:12px; }
.TB_idRow { display:inline-flex; align-items:center; min-width:0; gap:8px; }
.TB_order { flex:none; min-width:14px; font-size:11px; color:var(--dsw-alias-label-secondary); font-variant-numeric:tabular-nums; }
.TB_dot { width:7px; height:7px; border-radius:999px; flex:none; }
.TB_dot[data-status="open"] { background:var(--dsw-alias-state-success-primary); }
.TB_dot[data-status="close"] { background:var(--dsw-alias-state-idle-primary); }
.TB_dot[data-status="request"] { background:var(--dsw-alias-state-warn-primary); }
.TB_id { font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace; font-size:12.5px; font-weight:600; }
.TB_rowActions { display:inline-flex; align-items:center; gap:6px; flex:none; }
.TB_select { border:1px solid var(--dsw-alias-border-l1); background:var(--dsw-alias-bg-layer-2); color:var(--dsw-alias-label-primary); border-radius:8px; padding:4px 9px; font-size:11.5px; cursor:pointer; }
.TB_desc { margin:8px 0 0; color:var(--dsw-alias-label-secondary); font-size:12.5px; }
.TB_meta { margin-top:9px; display:flex; flex-wrap:wrap; align-items:center; gap:8px; font-size:11.5px; color:var(--dsw-alias-label-secondary); }
.TB_regex { font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace; padding:2px 6px; border-radius:6px; background:var(--dsw-alias-bg-layer-2); color:var(--dsw-alias-label-primary); }
.TB_chips { margin-top:9px; display:flex; flex-wrap:wrap; gap:6px; }
.TB_chip { font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace; font-size:11px; padding:2px 7px; border-radius:6px; border:1px solid var(--dsw-alias-border-l1); color:var(--dsw-alias-label-secondary); background:var(--dsw-alias-bg-base); }
.TB_chip[data-tool="true"] { color:var(--dsw-alias-label-primary); border-color:var(--dsw-alias-border-l2); }
.TB_note { margin-top:9px; font-size:11.5px; color:var(--dsw-alias-state-warn-primary); }
.TB_form { margin-top:12px; border-top:1px solid var(--dsw-alias-border-l1); padding-top:12px; display:grid; gap:10px; }
.TB_field { display:grid; gap:4px; }
.TB_label { font-size:11.5px; font-weight:600; color:var(--dsw-alias-label-primary); }
.TB_input, .TB_area { appearance:none; width:100%; box-sizing:border-box; border:1px solid var(--dsw-alias-border-l1); background:var(--dsw-alias-bg-base); color:var(--dsw-alias-label-primary); border-radius:8px; padding:7px 10px; font-size:12.5px; font-family:inherit; }
.TB_input:focus, .TB_area:focus { outline:none; border-color:var(--dsw-alias-brand-primary); }
.TB_input[data-mono="true"] { font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace; }
.TB_area { min-height:62px; resize:vertical; line-height:1.55; }
.TB_hintText { font-size:11px; color:var(--dsw-alias-label-secondary); }
.TB_formRow { display:flex; align-items:center; justify-content:space-between; gap:12px; }
.TB_formButtons { display:flex; gap:8px; justify-content:flex-end; }
.TB_previewBox { border:1px solid var(--dsw-alias-border-l1); border-radius:8px; padding:8px 10px; background:var(--dsw-alias-bg-layer-2); }
.TB_previewHead { font-size:11px; color:var(--dsw-alias-label-secondary); margin-bottom:6px; }
.TB_previewError { color:var(--dsw-alias-state-error-primary); font-size:11.5px; }
.TB_empty { color:var(--dsw-alias-label-secondary); border:1px dashed var(--dsw-alias-border-l1); border-radius:10px; padding:22px; text-align:center; font-size:12.5px; }
.TB_toolBar { margin:0 0 16px; padding:10px 12px; border:1px solid var(--dsw-alias-border-l1); border-radius:10px; background:var(--dsw-alias-bg-layer-1); }
.TB_toolHead { display:flex; align-items:center; flex-wrap:wrap; gap:12px; margin-bottom:8px; }
.TB_toolHead b { font-size:11.5px; font-weight:600; color:var(--dsw-alias-label-primary); }
.TB_legend { display:inline-flex; align-items:center; gap:5px; font-size:10.5px; color:var(--dsw-alias-label-secondary); }
.TB_legend i { width:7px; height:7px; border-radius:2px; border:1px solid var(--dsw-alias-border-l2); background:var(--dsw-alias-label-primary); }
.TB_legend i[data-state="hidden"] { background:transparent; border-style:dashed; }
.TB_legend i[data-state="ondemand"] { background:transparent; border-color:var(--dsw-alias-state-warn-primary); }
.TB_toolGrid { display:flex; flex-wrap:wrap; gap:4px; }
.TB_tool { font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace; font-size:10.5px; line-height:1.5; padding:1px 5px; border-radius:4px; border:1px solid var(--dsw-alias-border-l1); background:var(--dsw-alias-bg-base); color:var(--dsw-alias-label-primary); white-space:nowrap; }
.TB_tool[data-state="hidden"] { color:var(--dsw-alias-label-secondary); opacity:.45; text-decoration:line-through; }
.TB_tool[data-state="ondemand"] { color:var(--dsw-alias-label-secondary); opacity:.8; border-style:dashed; }
.TB_error { color:var(--dsw-alias-state-error-primary); font-size:12px; }
.TB_hint { margin:18px 0 0; color:var(--dsw-alias-label-secondary); font-size:11.5px; }
.TB_loading { color:var(--dsw-alias-label-secondary); font-size:12.5px; padding:20px 0; }
/* 新对话的双开关：标签 + 滑动轨道；外层浅色分组让它们看起来是一组设置，而不是两个并列按钮。 */
.TB_privacy { display:inline-flex; align-items:center; justify-content:flex-end; flex-wrap:wrap; gap:4px 8px; margin-left:auto; min-width:0; font-size:12px; line-height:18px; color:var(--dsw-alias-label-secondary); }
/* 控件永远靠右：状态文字出现或消失时只在其左侧伸缩，避免点击后整个开关组横向跳动。 */
.TB_privacyControls { order:2; display:inline-flex; align-items:center; gap:2px; padding:3px; border:1px solid var(--dsw-alias-border-l1); border-radius:12px; background:var(--dsw-alias-bg-layer-1); }
.TB_privacy > :not(.TB_privacyControls) { order:1; }
.TB_privacyOpt { appearance:none; -webkit-appearance:none; display:inline-flex; align-items:center; gap:8px; margin:0; padding:3px 6px 3px 8px; border:0; border-radius:9px; background:transparent; color:var(--dsw-alias-label-primary); font:inherit; font-size:12px; font-weight:500; line-height:18px; white-space:nowrap; cursor:pointer; user-select:none; -webkit-tap-highlight-color:transparent; transition:background-color .15s ease; }
.TB_privacyOpt:hover:not(:disabled) { background:var(--dsw-alias-bg-layer-2); }
.TB_privacyOpt:focus-visible { outline:2px solid var(--dsw-alias-brand-primary); outline-offset:0; }
.TB_privacyOpt:disabled { opacity:.5; cursor:not-allowed; }
.TB_privacyTrack { position:relative; display:inline-flex; align-items:center; flex:none; box-sizing:border-box; width:34px; height:20px; padding:2px; border-radius:999px; background:var(--dsw-alias-border-l2); transition:background-color .18s ease, opacity .18s ease; }
.TB_privacyThumb { display:block; width:16px; height:16px; flex:none; border-radius:50%; background:#fff; box-shadow:0 1px 2px rgba(15,23,42,.24), 0 0 0 .5px rgba(15,23,42,.06); transition:transform .18s cubic-bezier(.2,.8,.2,1); }
.TB_privacyOpt[data-checked="true"] .TB_privacyTrack { background:var(--dsw-alias-brand-primary); }
.TB_privacyOpt[data-checked="true"] .TB_privacyThumb { transform:translateX(14px); }
/* 保存期间滑块仍停在 Host 已确认的一侧；用呼吸效果表示请求在途，避免把未确认值画成已生效。 */
.TB_privacyOpt[data-pending="true"] .TB_privacyTrack { animation:TB_privacyPulse 1.1s ease-in-out infinite; }
@keyframes TB_privacyPulse { 0%,100% { opacity:1; } 50% { opacity:.5; } }
@media (prefers-reduced-motion: reduce) { .TB_privacyOpt,.TB_privacyTrack,.TB_privacyThumb { transition:none; } .TB_privacyOpt[data-pending="true"] .TB_privacyTrack { animation:none; opacity:.6; } }
.TB_privacyHint { color:var(--dsw-alias-label-secondary); font-size:11px; }
.TB_privacyStatus { color:var(--dsw-alias-label-secondary); font-size:11px; }
.TB_privacyStatus[data-tone="error"] { color:var(--dsw-alias-state-error-primary); }
.TB_privacyStatus[data-tone="ok"] { color:var(--dsw-alias-state-success-primary); }
.TB_privacyStatus[data-tone="saving"] { color:var(--dsw-alias-state-warn-primary); }
.TB_privacyRetry { appearance:none; border:1px solid var(--dsw-alias-border-l1); background:var(--dsw-alias-bg-layer-1); color:var(--dsw-alias-label-primary); border-radius:6px; padding:1px 7px; font-size:11px; cursor:pointer; }
.TB_privacyRetry:hover { border-color:var(--dsw-alias-border-l2); }
`

    // ── 图标 ────────────────────────────────────────────────────────────────
    /** 侧栏图标：两条滑杆 + 两个圆点，尺寸由宿主给。 */
    function PanelIcon(props) {
      const size = typeof props?.size === 'number' ? props.size : 18
      return h(
        'svg',
        {
          width: size,
          height: size,
          viewBox: '0 0 24 24',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.7,
          strokeLinecap: 'round',
          'aria-hidden': true,
        },
        h('line', { x1: 4, y1: 8, x2: 20, y2: 8 }),
        h('circle', { cx: 9, cy: 8, r: 2.4, fill: 'currentColor', stroke: 'none' }),
        h('line', { x1: 4, y1: 16, x2: 20, y2: 16 }),
        h('circle', { cx: 15, cy: 16, r: 2.4, fill: 'currentColor', stroke: 'none' }),
      )
    }

    // ── 小组件 ──────────────────────────────────────────────────────────────
    function Chip(props) {
      return h('span', { className: 'TB_chip', 'data-tool': String(props.tool === true) }, props.children)
    }

    function Banner(props) {
      return h(
        'div',
        { className: 'TB_banner', 'data-tone': props.tone ?? 'plain' },
        props.title === undefined || props.title === null
          ? null
          : h('p', { className: 'TB_bannerTitle' }, props.title),
        props.children,
      )
    }

    function MatchChips(props) {
      const { t, matches } = props
      if (matches === null || matches === undefined) {
        return h('p', { className: 'TB_hintText' }, t('previewEmpty'))
      }
      if (matches.length === 0) {
        return h('p', { className: 'TB_hintText' }, t('noMatch'))
      }
      return h(
        'div',
        { className: 'TB_chips' },
        matches.map((name) => h(Chip, { key: name, tool: true }, name)),
      )
    }

    /**
     * 分组编辑/新增表单。新增与编辑共用一个组件：`initial.id === null` 表示新增。
     * 正则改动会防抖后请宿主算命中，所以输入时就能看到效果。
     */
    function GroupForm(props) {
      const { t, initial, busy, onSubmit, onCancel, preview } = props
      const [id, setId] = React.useState(initial.id ?? '')
      const [regex, setRegex] = React.useState(initial.tools_regex ?? '')
      const [description, setDescription] = React.useState(initial.description ?? '')
      const [status, setStatus] = React.useState(initial.status ?? 'open')
      const [matches, setMatches] = React.useState(null)
      const [shadowed, setShadowed] = React.useState(0)
      const [previewError, setPreviewError] = React.useState(null)
      const [formError, setFormError] = React.useState(null)

      // 预览要按优先级模拟：编辑=替换原位置，新增=末尾，所以把 previousId 一起带上。
      const previousId = initial.previousId ?? ''
      React.useEffect(() => {
        const source = regex.trim()
        if (source === '') {
          setMatches(null)
          setShadowed(0)
          setPreviewError(null)
          return undefined
        }
        let live = true
        const timer = setTimeout(() => {
          Promise.resolve()
            .then(() => preview({ tools_regex: source, id: id.trim(), previousId }))
            .then((result) => {
              if (!live) return
              setMatches(Array.isArray(result?.matches) ? result.matches : [])
              setShadowed(typeof result?.shadowed === 'number' ? result.shadowed : 0)
              setPreviewError(result?.error ?? null)
            })
            .catch((cause) => {
              if (!live) return
              setMatches(null)
              setShadowed(0)
              setPreviewError(String(cause?.message ?? cause))
            })
        }, 220)
        return () => {
          live = false
          clearTimeout(timer)
        }
      }, [regex, id, previousId, preview])

      const submit = () => {
        if (id.trim() === '') return setFormError(t('requiredId'))
        if (regex.trim() === '') return setFormError(t('requiredRegex'))
        setFormError(null)
        onSubmit({ id: id.trim(), tools_regex: regex.trim(), description: description.trim(), status })
      }

      return h(
        'div',
        { className: 'TB_form' },
        h(
          'div',
          { className: 'TB_field' },
          h('label', { className: 'TB_label' }, t('fieldId')),
          h('input', {
            className: 'TB_input',
            'data-mono': 'true',
            value: id,
            spellCheck: false,
            onChange: (event) => setId(event.target.value),
          }),
          h('span', { className: 'TB_hintText' }, t('fieldIdHint')),
        ),
        h(
          'div',
          { className: 'TB_field' },
          h('label', { className: 'TB_label' }, t('fieldRegex')),
          h('input', {
            className: 'TB_input',
            'data-mono': 'true',
            value: regex,
            spellCheck: false,
            placeholder: '^mcp__openviking__',
            onChange: (event) => setRegex(event.target.value),
          }),
          h('span', { className: 'TB_hintText' }, t('fieldRegexHint')),
        ),
        h(
          'div',
          { className: 'TB_previewBox' },
          h('div', { className: 'TB_previewHead' }, `${t('preview')} · ${t('matchCount')}`),
          previewError === null
            ? h(MatchChips, { t, matches })
            : h('div', { className: 'TB_previewError' }, previewError),
          shadowed > 0 ? h('div', { className: 'TB_previewHead' }, `${shadowed} ${t('shadowed')}`) : null,
        ),
        h(
          'div',
          { className: 'TB_field' },
          h('label', { className: 'TB_label' }, t('fieldDescription')),
          h('textarea', {
            className: 'TB_area',
            value: description,
            onChange: (event) => setDescription(event.target.value),
          }),
          h('span', { className: 'TB_hintText' }, t('fieldDescriptionHint')),
        ),
        h(
          'div',
          { className: 'TB_field' },
          h('label', { className: 'TB_label' }, t('fieldStatus')),
          h(
            'select',
            {
              className: 'TB_select',
              value: status,
              onChange: (event) => setStatus(event.target.value),
            },
            STATUSES.map((value) => h('option', { key: value, value }, t(STATUS_LABEL[value]))),
          ),
          h('span', { className: 'TB_hintText' }, t('statusHint')),
        ),
        formError === null ? null : h('div', { className: 'TB_error' }, formError),
        h(
          'div',
          { className: 'TB_formButtons' },
          h(
            'button',
            { className: 'TB_btn', onClick: onCancel, disabled: busy === true, type: 'button' },
            t('cancel'),
          ),
          h(
            'button',
            { className: 'TB_btn TB_btnPrimary', onClick: submit, disabled: busy === true, type: 'button' },
            t('save'),
          ),
        ),
      )
    }

    /**
     * 一张分组卡片：默认展示 + 状态下拉框 + 编辑/删除；编辑时就地展开表单。
     * 删除是两步（再点一次确认），避免误触把整组配置写掉。
     */
    function GroupCard(props) {
      const { group, t, editable, busy, onSave, onDelete, onMove, index, count, preview } = props
      const [editing, setEditing] = React.useState(false)
      const [confirming, setConfirming] = React.useState(false)

      const changeStatus = (status) => {
        if (status === group.status) return
        onSave({
          id: group.id,
          previousId: group.id,
          tools_regex: group.regex,
          description: group.description,
          status,
        })
      }

      return h(
        'div',
        { className: 'TB_card' },
        h(
          'div',
          { className: 'TB_cardTop' },
          h(
            'div',
            { className: 'TB_idRow' },
            h('span', { className: 'TB_order' }, String(index + 1)),
            h('span', { className: 'TB_dot', 'data-status': group.status }),
            h('span', { className: 'TB_id' }, group.id),
            group.tool === null ? null : h('span', { className: 'TB_hintText' }, `· ${t('gateway')} ${group.tool}`),
          ),
          h(
            'div',
            { className: 'TB_rowActions' },
            editable
              ? h(
                  'button',
                  {
                    className: 'TB_btn TB_btnSmall',
                    type: 'button',
                    title: t('moveUp'),
                    disabled: busy || index === 0,
                    onClick: () => onMove(group.id, 'up'),
                  },
                  '↑',
                )
              : null,
            editable
              ? h(
                  'button',
                  {
                    className: 'TB_btn TB_btnSmall',
                    type: 'button',
                    title: t('moveDown'),
                    disabled: busy || index === count - 1,
                    onClick: () => onMove(group.id, 'down'),
                  },
                  '↓',
                )
              : null,
            editable
              ? h(
                  'select',
                  {
                    className: 'TB_select',
                    value: group.status,
                    disabled: busy,
                    onChange: (event) => changeStatus(event.target.value),
                  },
                  STATUSES.map((value) => h('option', { key: value, value }, t(STATUS_LABEL[value]))),
                )
              : h('span', { className: 'TB_hintText' }, t(STATUS_LABEL[group.status])),
            editable
              ? h(
                  'button',
                  {
                    className: 'TB_btn TB_btnSmall',
                    type: 'button',
                    disabled: busy,
                    onClick: () => {
                      setEditing((value) => !value)
                      setConfirming(false)
                    },
                  },
                  editing ? t('cancel') : t('edit'),
                )
              : null,
            editable
              ? h(
                  'button',
                  {
                    className: 'TB_btn TB_btnSmall TB_btnDanger',
                    type: 'button',
                    disabled: busy,
                    onClick: () => {
                      if (!confirming) {
                        setConfirming(true)
                        return
                      }
                      setConfirming(false)
                      onDelete(group.id)
                    },
                    onBlur: () => setConfirming(false),
                  },
                  confirming ? t('confirmRemove') : t('remove'),
                )
              : null,
          ),
        ),
        group.description === '' ? null : h('p', { className: 'TB_desc' }, group.description),
        h(
          'div',
          { className: 'TB_meta' },
          h('span', { className: 'TB_regex' }, group.regex),
          h('span', {}, `${t('matches')} ${group.matched.length}`),
          group.shadowed > 0
            ? h('span', { className: 'TB_hintText' }, `${group.shadowed} ${t('shadowed')}`)
            : null,
        ),
        h(
          'div',
          { className: 'TB_chips' },
          group.matched.length === 0
            ? h('span', { className: 'TB_hintText' }, t('noMatch'))
            : group.matched.map((name) => h(Chip, { key: name, tool: true }, name)),
        ),
        group.note === null || group.note === undefined
          ? null
          : h('p', { className: 'TB_note' }, group.note),
        editing
          ? h(GroupForm, {
              key: `edit:${group.id}`,
              t,
              busy,
              preview,
              initial: {
                id: group.id,
                tools_regex: group.regex,
                description: group.description,
                status: group.status,
                // 预览要按"这一行留在原位"模拟优先级；缺了它会被当成新行排到末尾。
                previousId: group.id,
              },
              onCancel: () => setEditing(false),
              onSubmit: (draft) => {
                // 写成功后收起表单；失败则留在原地，错误显示在页面顶部。
                Promise.resolve(onSave({ ...draft, previousId: group.id })).then((ok) => {
                  if (ok === true) setEditing(false)
                })
              },
            })
          : null,
      )
    }

    /** 全部工具一张密集的图：一眼看清哪些生效、哪些被禁用、哪些还得按需展开。 */
    function ToolGrid(props) {
      const { t, tools } = props
      if (!Array.isArray(tools) || tools.length === 0) return null
      const rows = [...tools].sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0))
      return h(
        'div',
        { className: 'TB_toolBar' },
        h(
          'div',
          { className: 'TB_toolHead' },
          h('b', {}, `${t('toolState')} · ${rows.length}`),
          h('span', { className: 'TB_legend' }, h('i', { 'data-state': 'active' }), t('stateActive')),
          h('span', { className: 'TB_legend' }, h('i', { 'data-state': 'hidden' }), t('stateHidden')),
          h('span', { className: 'TB_legend' }, h('i', { 'data-state': 'ondemand' }), t('stateOnDemand')),
        ),
        h(
          'div',
          { className: 'TB_toolGrid' },
          rows.map((tool) =>
            h(
              'span',
              {
                key: tool.name,
                className: 'TB_tool',
                'data-state': tool.state,
                // 悬停能看到它归哪个分组管，省得挨张卡片去翻。
                title: tool.group === null ? tool.name : `${tool.name} ← ${tool.group}`,
              },
              tool.name,
            ),
          ),
        ),
      )
    }

    // ── 页面 ────────────────────────────────────────────────────────────────
    function PanelPage(props) {
      const { t, call, goConversation } = props
      const [snap, setSnap] = React.useState(null)
      const [error, setError] = React.useState(null)
      const [notice, setNotice] = React.useState(null)
      const [busy, setBusy] = React.useState(null)
      const [adding, setAdding] = React.useState(false)
      const [copied, setCopied] = React.useState(false)

      const load = React.useCallback(async () => {
        try {
          const value = await call('state')
          setSnap(value)
          setError(null)
        } catch (cause) {
          setError(String(cause?.message ?? cause))
        }
      }, [call])

      React.useEffect(() => {
        load()
      }, [load])

      /** 写入会让宿主重启本插件，服务在几百毫秒内可能短暂不可用，所以重试若干次。 */
      const refreshAfterWrite = React.useCallback(
        async (attempts) => {
          let lastError
          for (let attempt = 0; attempt < attempts; attempt++) {
            await new Promise((resolve) => setTimeout(resolve, 180))
            try {
              const value = await call('state')
              setSnap(value)
              setError(null)
              return
            } catch (cause) {
              lastError = cause
            }
          }
          throw lastError ?? new Error('state unavailable')
        },
        [call],
      )

      const run = React.useCallback(
        (key, action, done) => {
          setBusy(key)
          setError(null)
          setNotice(null)
          return Promise.resolve()
            .then(action)
            .then(() => refreshAfterWrite(8))
            .then(() => {
              setNotice(done)
              return true
            })
            .catch((cause) => {
              setError(`${t('writeFailed')} ${String(cause?.message ?? cause)}`)
              return false
            })
            .finally(() => setBusy(null))
        },
        [refreshAfterWrite, t],
      )

      const preview = React.useCallback((payload) => call('preview', payload), [call])

      /** 保存一组；解析为 true 表示写成功（表单据此收起）。 */
      const save = React.useCallback(
        (draft) => {
          const isAdd = draft.previousId === undefined || draft.previousId === ''
          return run(
            isAdd ? 'add' : `save:${draft.previousId}`,
            () => call('saveGroup', draft),
            t('saved'),
          ).then((ok) => {
            if (ok && isAdd) setAdding(false)
            return ok
          })
        },
        [call, run, t],
      )

      const remove = React.useCallback(
        (id) => {
          run(`delete:${id}`, () => call('deleteGroup', { id }), t('deleted'))
        },
        [call, run, t],
      )

      /** 上移/下移：顺序就是优先级，所以这会改变谁先认领工具。 */
      const move = React.useCallback(
        (id, direction) => {
          run(`move:${id}`, () => call('moveGroup', { id, direction }), t('saved'))
        },
        [call, run, t],
      )

      const copySnippet = React.useCallback(() => {
        const text = snap?.snippet ?? ''
        Promise.resolve(navigator?.clipboard?.writeText(text))
          .then(() => {
            setCopied(true)
            setTimeout(() => setCopied(false), 1400)
          })
          .catch(() => setError(String(t('writeFailed'))))
      }, [snap, t])

      const groups = Array.isArray(snap?.groups) ? snap.groups : []
      const editable = snap?.editable === true
      const stats =
        snap === null
          ? []
          : [
              [t('groups'), groups.length],
              [t('totalTools'), snap.toolTotal],
              [t('hiddenTools'), snap.hidden],
              [t('onDemandTools'), snap.onDemand],
              [t('agents'), snap.agents],
            ]

      return h(
        'div',
        { className: 'TB_page' },
        h('style', {}, CSS),
        h(
          'div',
          { className: 'TB_inner' },
          h(
            'div',
            { className: 'TB_head' },
            h(
              'div',
              { className: 'TB_headLeft' },
              h('button', { className: 'TB_back', type: 'button', onClick: goConversation }, `← ${t('back')}`),
              h('h1', { className: 'TB_title' }, t('title')),
              h('p', { className: 'TB_sub' }, t('subtitle')),
            ),
            h(
              'div',
              { className: 'TB_actions' },
              h('button', { className: 'TB_btn', type: 'button', onClick: () => load() }, t('refresh')),
              editable
                ? h(
                    'button',
                    {
                      className: 'TB_btn TB_btnPrimary',
                      type: 'button',
                      disabled: busy !== null,
                      onClick: () => {
                        setAdding(true)
                        setNotice(null)
                      },
                    },
                    t('add'),
                  )
                : null,
            ),
          ),
          error === null ? null : h(Banner, { tone: 'error', title: t('loadFailed') }, h('p', { className: 'TB_bannerBody' }, error)),
          notice === null ? null : h(Banner, { tone: 'ok' }, h('p', { className: 'TB_bannerBody' }, notice)),
          stats.length === 0
            ? null
            : h(
                'div',
                { className: 'TB_stats' },
                stats.map(([label, value]) =>
                  h('span', { className: 'TB_stat', key: label }, h('b', {}, String(value)), label),
                ),
              ),
          snap === null
            ? h('div', { className: 'TB_loading' }, t('loading'))
            : h(
                'div',
                {},
                // 默认视图就是这张工具状态表：生效的白色，禁用的灰色。
                h(ToolGrid, { t, tools: snap.tools }),
                snap.editable
                  ? null
                  : h(
                      Banner,
                      { title: t('readOnlyTitle') },
                      h('p', { className: 'TB_bannerBody' }, t('readOnlyBody')),
                      h(
                        'div',
                        { className: 'TB_snippetWrap' },
                        h('pre', { className: 'TB_snippet' }, snap.snippet ?? ''),
                        h(
                          'button',
                          { className: 'TB_btn TB_btnSmall TB_copy', type: 'button', onClick: copySnippet },
                          copied ? t('copied') : t('copy'),
                        ),
                      ),
                    ),
                Array.isArray(snap.errors) && snap.errors.length > 0
                  ? h(
                      Banner,
                      { tone: 'error', title: t('errors') },
                      h(
                        'ul',
                        { className: 'TB_list' },
                        snap.errors.map((row, index) =>
                          h('li', { key: index }, `${row.where}: ${row.message}`),
                        ),
                      ),
                    )
                  : null,
                Array.isArray(snap.warnings) && snap.warnings.length > 0
                  ? h(
                      Banner,
                      { title: t('warnings') },
                      h(
                        'ul',
                        { className: 'TB_list' },
                        snap.warnings.map((line, index) => h('li', { key: index }, line)),
                      ),
                    )
                  : null,
                adding && editable
                  ? h(
                      'div',
                      { className: 'TB_card' },
                      h('div', { className: 'TB_cardTop' }, h('span', { className: 'TB_id' }, t('add'))),
                      h(GroupForm, {
                        key: 'add',
                        t,
                        busy: busy === 'add',
                        preview,
                        initial: { id: '', tools_regex: '', description: '', status: 'request' },
                        onCancel: () => setAdding(false),
                        onSubmit: (draft) => save(draft),
                      }),
                    )
                  : null,
                groups.length === 0
                  ? h('p', { className: 'TB_empty' }, t('empty'))
                  : h(
                      'div',
                      { className: 'TB_cards' },
                      groups.map((group, index) =>
                        h(GroupCard, {
                          key: group.id,
                          group,
                          t,
                          editable,
                          preview,
                          index,
                          count: groups.length,
                          busy:
                            busy === `save:${group.id}` ||
                            busy === `delete:${group.id}` ||
                            busy === `move:${group.id}`,
                          onSave: save,
                          onDelete: remove,
                          onMove: move,
                        }),
                      ),
                    ),
                h('p', { className: 'TB_hint' }, t('priority')),
                h('p', { className: 'TB_hint' }, t('hint')),
              ),
        ),
      )
    }

    // ── 会话双开关（新建页 hero 选项） ──────────────────────────────────────
    /** 校验 Host 返回的快照；字段不全或类型不对一律视为读取失败，不采用默认值。 */
    function normalizePrivacySnapshot(value) {
      if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        throw new TypeError('privacy snapshot 必须是一个对象')
      }
      const { disableOpenViking, disableWebTools, locked, memoryReady } = value
      if (
        typeof disableOpenViking !== 'boolean'
        || typeof disableWebTools !== 'boolean'
        || typeof locked !== 'boolean'
        || typeof memoryReady !== 'boolean'
      ) {
        throw new TypeError('privacy snapshot 字段不完整')
      }
      return { disableOpenViking, disableWebTools, locked, memoryReady }
    }

    const PRIVACY_FLAGS = Object.freeze({ disableOpenViking: false, disableWebTools: false })
    const flagsOf = (snapshot) => ({ disableOpenViking: snapshot.disableOpenViking, disableWebTools: snapshot.disableWebTools })
    const sameFlags = (left, right) => left.disableOpenViking === right.disableOpenViking && left.disableWebTools === right.disableWebTools

    function initialPrivacyUi(sessionId) {
      return {
        sessionId,
        phase: 'loading',
        confirmed: null,
        desired: { ...PRIVACY_FLAGS },
        saving: false,
        loadError: null,
        saveError: null,
        savedNotice: false,
        notApplied: false,
      }
    }

    function createPrivacyRuntime() {
      return {
        epoch: 0,
        sessionId: undefined,
        loaded: false,
        confirmed: null,
        desired: { ...PRIVACY_FLAGS },
        saving: false,
        loadError: null,
        saveError: null,
        savedNotice: false,
        notApplied: false,
        block: {
          sessionId: undefined,
          desiredReason: null,
          ownedReason: null,
          registry: null,
          store: null,
          unsubscribe: null,
          syncing: false,
        },
      }
    }

    function privacyUiOf(runtime) {
      return {
        sessionId: runtime.sessionId,
        phase: runtime.loaded ? 'ready' : runtime.loadError !== null ? 'load-error' : 'loading',
        confirmed: runtime.confirmed,
        desired: { ...runtime.desired },
        saving: runtime.saving,
        loadError: runtime.loadError,
        saveError: runtime.saveError,
        savedNotice: runtime.savedNotice,
        notApplied: runtime.notApplied,
      }
    }

    /**
     * 新建页的两个开关。状态只有 Host 确认后才更新为"已生效"；在途写入串行排队，
     * 最新意图最后落地。读取/保存/失败期间通过 conversation.blocks 暂停发送，
     * 但绝不覆盖或清除其他插件持有的阻塞原因。
     */
    function createHeroOptions(deps) {
      const { t, ctx, privacy } = deps
      return function HeroOptions(props) {
        const sessionId = typeof props?.sessionId === 'string' && props.sessionId !== '' ? props.sessionId : undefined
        const rt = React.useRef(null)
        if (rt.current === null) rt.current = createPrivacyRuntime()
        const [ui, setUi] = React.useState(() => initialPrivacyUi(sessionId))
        const runtime = rt.current
        const commit = () => setUi(privacyUiOf(runtime))

        /** 把当前阻塞需求同步到宿主 registry；只有自己写下的原因才会被自己清掉。 */
        const syncBlock = () => {
          const block = runtime.block
          if (block.syncing) return
          block.syncing = true
          try {
            const registry = block.registry
            if (registry === null || typeof registry.set !== 'function') return
            const store = block.store
            const current = store !== null && typeof store.getSnapshot === 'function' ? store.getSnapshot() : undefined
            if (block.desiredReason === null) {
              if (block.ownedReason !== null && current !== null && current !== undefined && current.reason === block.ownedReason) {
                registry.set(block.sessionId, undefined)
              }
              block.ownedReason = null
              return
            }
            const mine = current !== null && current !== undefined && block.ownedReason !== null && current.reason === block.ownedReason
            if (current === undefined || current === null || mine) {
              registry.set(block.sessionId, { reason: block.desiredReason })
              block.ownedReason = block.desiredReason
            } else {
              // 其他插件已经持有阻塞：发送本就被挡住，不抢它的文案。
              block.ownedReason = null
            }
          } finally {
            block.syncing = false
          }
        }

        const attachBlock = (sid) => {
          const block = runtime.block
          if (block.unsubscribe !== null) {
            block.unsubscribe()
            block.unsubscribe = null
          }
          block.sessionId = sid
          block.desiredReason = null
          block.ownedReason = null
          block.registry = null
          block.store = null
          let conversation
          try {
            conversation = ctx.get('conversation')
          } catch {
            conversation = undefined
          }
          if (conversation === null || conversation === undefined || conversation.blocks === null || conversation.blocks === undefined) {
            try {
              const sessions = ctx.get('sessions')
              const scope = typeof sessions?.scope === 'function' ? sessions.scope(sid) : undefined
              conversation = typeof scope?.get === 'function' ? scope.get('conversation') : undefined
            } catch {
              conversation = undefined
            }
          }
          const registry = conversation?.blocks
          if (registry !== null && registry !== undefined && typeof registry.set === 'function') {
            block.registry = registry
            if (typeof registry.storeFor === 'function') {
              const store = registry.storeFor(sid)
              block.store = store ?? null
              if (store !== null && store !== undefined && typeof store.subscribe === 'function') {
                // 对方释放阻塞时，若我们仍在读取/保存/失败态，立即补上自己的阻塞。
                block.unsubscribe = store.subscribe(() => {
                  const current = runtime.block
                  if (current.syncing || current.desiredReason === null) return
                  const snapshot = typeof current.store?.getSnapshot === 'function' ? current.store.getSnapshot() : undefined
                  if (snapshot !== undefined && snapshot !== null) return
                  syncBlock()
                })
              }
            }
          }
        }

        const setBlockReason = (reason) => {
          runtime.block.desiredReason = reason
          syncBlock()
        }

        const detachBlock = (sid) => {
          const block = runtime.block
          if (block.sessionId !== sid) return
          block.desiredReason = null
          syncBlock()
          if (block.unsubscribe !== null) {
            block.unsubscribe()
            block.unsubscribe = null
          }
          block.store = null
          block.registry = null
          block.ownedReason = null
          block.sessionId = undefined
        }

        const beginLoad = async (epoch, sid) => {
          setBlockReason(t('privacyBlockLoading'))
          try {
            let snapshot = await privacy.get({ sessionId: sid })
            if (runtime.epoch !== epoch) return
            // Host 门禁：未锁定的空白会话（包括默认 false/false）在首次 pre-step 前
            // 必须显式 set 或 confirm 过策略。这里只对当前权威策略做原样确认，
            // 不带本地开关值，因此不会覆盖另一个标签页刚写入的更改；确认返回的
            // 权威快照（可能已被另一标签页修改或锁定）才是界面采用的最终值。
            if (snapshot.locked !== true) {
              snapshot = await privacy.confirm({ sessionId: sid })
              if (runtime.epoch !== epoch) return
            }
            runtime.loaded = true
            runtime.loadError = null
            runtime.confirmed = snapshot
            runtime.desired = flagsOf(snapshot)
            runtime.saving = false
            runtime.saveError = null
            runtime.savedNotice = false
            runtime.notApplied = false
            if (runtime.block.desiredReason !== null) setBlockReason(null)
            commit()
          } catch (cause) {
            if (runtime.epoch !== epoch) return
            runtime.loaded = false
            runtime.loadError = String(cause?.message ?? cause ?? 'unknown error')
            runtime.confirmed = null
            runtime.desired = { ...PRIVACY_FLAGS }
            runtime.saving = false
            runtime.saveError = null
            runtime.savedNotice = false
            runtime.notApplied = false
            setBlockReason(t('privacyBlockLoadFailed'))
            commit()
          }
        }

        const sendLatest = async (epoch) => {
          if (runtime.epoch !== epoch) return
          if (!runtime.loaded || runtime.confirmed === null || runtime.confirmed.locked) return
          runtime.saving = true
          runtime.saveError = null
          runtime.savedNotice = false
          runtime.notApplied = false
          setBlockReason(t('privacyBlockSaving'))
          commit()
          const payload = {
            sessionId: runtime.sessionId,
            disableOpenViking: runtime.desired.disableOpenViking,
            disableWebTools: runtime.desired.disableWebTools,
          }
          const sent = { disableOpenViking: payload.disableOpenViking, disableWebTools: payload.disableWebTools }
          let snapshot
          try {
            snapshot = await privacy.set(payload)
          } catch (cause) {
            if (runtime.epoch !== epoch) return
            // set 可能恰好撞上并发首发：Host 已锁定并在 set 之前拒绝了修改。
            // 先复查真实快照；只有确认已锁定才收敛为锁定并解除阻塞，
            // 同时明确提示刚才的选择没有生效。未锁定或复查失败都保持真正的
            // 保存失败状态与阻塞，不能把失败当成成功或锁定放行。
            const failure = String(cause?.message ?? cause ?? 'unknown error')
            let actual = null
            try {
              actual = await privacy.get({ sessionId: runtime.sessionId })
            } catch {
              actual = null
            }
            if (runtime.epoch !== epoch) return
            if (actual !== null && actual.locked === true) {
              runtime.confirmed = actual
              runtime.desired = flagsOf(actual)
              runtime.saving = false
              runtime.saveError = null
              runtime.savedNotice = false
              runtime.notApplied = true
              setBlockReason(null)
              commit()
              return
            }
            runtime.saving = false
            runtime.saveError = failure
            runtime.savedNotice = false
            runtime.notApplied = false
            setBlockReason(t('privacyBlockSaveFailed'))
            commit()
            return
          }
          if (runtime.epoch !== epoch) return
          runtime.confirmed = snapshot
          if (snapshot.memoryReady === false) {
            runtime.desired = { ...runtime.desired, disableOpenViking: snapshot.disableOpenViking }
          }
          const serverApplied = sameFlags(snapshot, sent)
          // 在途期间用户又改了勾选：按最新 desired 继续串行写，直到确认值追上意图。
          if (!snapshot.locked && serverApplied && !sameFlags(runtime.desired, flagsOf(snapshot))) {
            void sendLatest(epoch)
            return
          }
          if (!serverApplied || snapshot.locked) runtime.desired = flagsOf(snapshot)
          runtime.saving = false
          runtime.saveError = null
          runtime.savedNotice = true
          runtime.notApplied = false
          setBlockReason(null)
          commit()
        }

        const toggle = (field) => {
          if (runtime.sessionId !== sessionId) return
          if (!runtime.loaded || runtime.confirmed === null || runtime.confirmed.locked) return
          if (field === 'disableOpenViking' && runtime.confirmed.memoryReady === false) return
          if (field !== 'disableOpenViking' && field !== 'disableWebTools') return
          const epoch = runtime.epoch
          runtime.desired = { ...runtime.desired, [field]: !runtime.desired[field] }
          runtime.saveError = null
          runtime.savedNotice = false
          runtime.notApplied = false
          if (runtime.saving) {
            // 已有 set 在途：只更新意图，由完成回调决定是否补写，绝不并发。
            commit()
            return
          }
          void sendLatest(epoch)
        }

        const retryLoad = () => {
          if (runtime.sessionId !== sessionId) return
          const epoch = runtime.epoch + 1
          runtime.epoch = epoch
          runtime.loaded = false
          runtime.loadError = null
          runtime.confirmed = null
          runtime.desired = { ...PRIVACY_FLAGS }
          runtime.saving = false
          runtime.saveError = null
          runtime.savedNotice = false
          runtime.notApplied = false
          commit()
          void beginLoad(epoch, sessionId)
        }

        const retrySave = () => {
          if (runtime.sessionId !== sessionId) return
          if (!runtime.loaded || runtime.confirmed === null || runtime.confirmed.locked || runtime.saving) return
          runtime.saveError = null
          void sendLatest(runtime.epoch)
        }

        React.useEffect(() => {
          const r = rt.current
          const epoch = r.epoch + 1
          r.epoch = epoch
          r.sessionId = sessionId
          r.loaded = false
          r.confirmed = null
          r.desired = { ...PRIVACY_FLAGS }
          r.saving = false
          r.loadError = null
          r.saveError = null
          r.savedNotice = false
          r.notApplied = false
          setUi(initialPrivacyUi(sessionId))
          if (sessionId === undefined) return undefined
          attachBlock(sessionId)
          void beginLoad(epoch, sessionId)
          return () => {
            if (r.epoch === epoch) r.epoch += 1
            detachBlock(sessionId)
          }
        }, [sessionId])

        if (sessionId === undefined) return null
        const display = ui.sessionId === sessionId ? ui : initialPrivacyUi(sessionId)
        const confirmed = display.confirmed
        const loaded = display.phase === 'ready' && confirmed !== null
        const locked = loaded && confirmed.locked === true
        const confirmedFlags = loaded ? flagsOf(confirmed) : PRIVACY_FLAGS
        const desired = display.desired ?? confirmedFlags
        const pendingOpen = loaded && desired.disableOpenViking !== confirmedFlags.disableOpenViking
        const pendingWeb = loaded && desired.disableWebTools !== confirmedFlags.disableWebTools
        const memoryUnavailable = loaded && confirmed.memoryReady === false
        const saving = display.saving === true
        const saveError = display.saveError
        const loadError = display.loadError

        let viewState = 'ready'
        if (display.phase === 'loading') viewState = 'loading'
        else if (display.phase === 'load-error') viewState = 'load-error'
        else if (saving) viewState = 'saving'
        else if (saveError !== null && saveError !== undefined) viewState = 'save-error'
        else if (locked) viewState = 'locked'
        else if (display.savedNotice === true) viewState = 'saved'

        let statusText = null
        let statusTone = 'muted'
        let retry = null
        if (viewState === 'loading') {
          statusText = t('privacyLoading')
        } else if (viewState === 'load-error') {
          statusText = `${t('privacyLoadFailed')} ${loadError ?? ''}`.trim()
          statusTone = 'error'
          retry = retryLoad
        } else if (viewState === 'saving') {
          const pendingNames = []
          if (pendingOpen) pendingNames.push(t('disableOpenViking'))
          if (pendingWeb) pendingNames.push(t('disableWebTools'))
          statusText = pendingNames.length > 0 ? `${t('privacySaving')} · ${pendingNames.join(' / ')}` : t('privacySaving')
          statusTone = 'saving'
        } else if (viewState === 'save-error') {
          statusText = `${t('privacySaveFailed')} ${saveError ?? ''}`.trim()
          statusTone = 'error'
          retry = retrySave
        } else if (viewState === 'locked') {
          statusText = display.notApplied === true ? t('privacyChoiceNotApplied') : t('privacyLocked')
          statusTone = display.notApplied === true ? 'error' : 'muted'
        } else if (viewState === 'saved') {
          statusText = t('privacySaved')
          statusTone = 'ok'
        }

        const openDisabled = !loaded || locked || memoryUnavailable
        const webDisabled = !loaded || locked
        const switchButton = (field, label, checked, pending, disabled, title) =>
          h(
            'button',
            {
              type: 'button',
              role: 'switch',
              className: 'TB_privacyOpt',
              'data-field': field,
              'data-checked': checked ? 'true' : 'false',
              'data-pending': pending ? 'true' : 'false',
              'aria-checked': checked,
              'aria-busy': saving && pending ? 'true' : 'false',
              disabled,
              title,
              onClick: () => toggle(field),
            },
            h('span', { className: 'TB_privacyLabel' }, label),
            h('span', { className: 'TB_privacyTrack', 'aria-hidden': true }, h('span', { className: 'TB_privacyThumb' })),
          )

        return h(
          'div',
          {
            className: 'TB_privacy',
            role: 'group',
            'aria-label': t('privacyGroup'),
            'data-privacy-state': viewState,
            'data-not-applied': display.notApplied === true ? 'true' : 'false',
          },
          // 面板组件只在打开工具箱页面时挂载；新对话页单独渲染时也必须自带样式。
          h('style', {}, CSS),
          h(
            'div',
            { className: 'TB_privacyControls' },
            switchButton(
              'disableOpenViking',
              t('disableOpenViking'),
              confirmedFlags.disableOpenViking,
              pendingOpen,
              openDisabled,
              memoryUnavailable ? t('privacyMemoryUnavailable') : locked ? t('privacyLocked') : undefined,
            ),
            switchButton(
              'disableWebTools',
              t('disableWebTools'),
              confirmedFlags.disableWebTools,
              pendingWeb,
              webDisabled,
              locked ? t('privacyLocked') : undefined,
            ),
          ),
          memoryUnavailable
            ? h('span', { className: 'TB_privacyHint', role: 'note', 'data-role': 'memory-unavailable' }, t('privacyMemoryUnavailable'))
            : null,
          statusText === null
            ? null
            : h(
                'span',
                { className: 'TB_privacyStatus', role: 'status', 'data-status': viewState, 'data-tone': statusTone },
                statusText,
              ),
          retry === null
            ? null
            : h(
                'button',
                { type: 'button', className: 'TB_privacyRetry', 'data-action': 'retry', onClick: retry },
                t('privacyRetry'),
              ),
        )
      }
    }

    // ── 插件体 ──────────────────────────────────────────────────────────────
    return {
      inject: ['slots', 'locale', 'remote', 'layout'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'toolbox: dictionaries')
        const t = ctx.locale.bind(NS)
        const mount = ctx.remote.$mount(CONTRIBUTION)
        let privacyMounted = mount === undefined || mount === null
        if (mount !== undefined && mount !== null && typeof mount.then === 'function') {
          mount.then(() => { privacyMounted = true }, () => {})
        }

        /** 统一的 Remote 调用：异常与 { ok:false } 都收敛成 throw。 */
        const call = async (method, ...args) => {
          await mount
          const remote = remoteService(ctx, REMOTE_NS)
          if (remote === null || typeof remote !== 'object' || typeof remote[method] !== 'function') {
            throw new Error(`remote:${REMOTE_NS}.${method} is unavailable`)
          }
          const result = await remote[method](...args)
          if (result === null || typeof result !== 'object') throw new Error(`${method}: malformed remote result`)
          if (!result.ok) {
            const detail = result.error ?? {}
            throw new Error(`${method}: ${detail.code ?? 'unknown'} ${detail.message ?? ''}`.trim())
          }
          return result.value
        }

        /**
         * 独立的 toolboxPrivacy Remote。真实网关返回 `{ ok, value }`；
         * 同时兼容直接返回业务快照的替身（对象上没有布尔 ok 字段时）。
         */
        const callPrivacy = async (method, payload) => {
          if (!privacyMounted) await mount
          const remote = remoteService(ctx, PRIVACY_NS)
          if (remote === null || typeof remote !== 'object' || typeof remote[method] !== 'function') {
            throw new Error(`remote:${PRIVACY_NS}.${method} is unavailable`)
          }
          const result = await remote[method](payload)
          if (result === null || typeof result !== 'object') throw new Error(`${method}: malformed remote result`)
          if (typeof result.ok === 'boolean') {
            if (!result.ok) {
              const detail = result.error ?? {}
              throw new Error(`${method}: ${detail.code ?? 'unknown'} ${detail.message ?? ''}`.trim())
            }
            return normalizePrivacySnapshot(result.value)
          }
          return normalizePrivacySnapshot(result)
        }

        const HeroOptions = createHeroOptions({
          t,
          ctx,
          privacy: {
            get: (payload) => callPrivacy('get', payload),
            set: (payload) => callPrivacy('set', payload),
            confirm: (payload) => callPrivacy('confirm', payload),
          },
        })

        const goConversation = () => {
          const layout = ctx.get('layout')
          if (layout !== null && typeof layout === 'object' && typeof layout.selectPanel === 'function') {
            layout.selectPanel(null)
          }
        }

        // 左侧栏入口：order 6 排在宿主自带条目之后，不抢它们的位置。
        ctx.slots.inject('sidebar.panellist', () =>
          ctx.slots.register(
            {
              name: 'sidebar.panellist',
              id: PANEL_ID,
              order: 6,
              label: () => t('nav'),
              locale: NS,
            },
            PanelIcon,
          ),
        )

        // 中央主区整页：key 必须与上面的行 id 相同，否则宿主选中时找不到页面。
        ctx.slots.inject('main', () =>
          ctx.slots.register(
            {
              name: 'main',
              key: PANEL_ID,
              locale: NS,
              inject: () => ({ t, call, goConversation }),
            },
            PanelPage,
          ),
        )

        // 新建会话页 hero 行尾的两个选项；只在有 Session 的空白页渲染。
        ctx.slots.inject('conversation.hero.options', () =>
          ctx.slots.register(
            {
              name: 'conversation.hero.options',
              id: HERO_OPTIONS_ID,
              order: 10,
            },
            HeroOptions,
          ),
        )
      },
    }
  },
})
