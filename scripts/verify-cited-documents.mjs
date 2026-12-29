import { chromium } from 'playwright';
import assert from 'node:assert/strict';
import path from 'node:path';
import { existsSync } from 'node:fs';
const root = path.resolve(import.meta.dirname, '..');
const chrome = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const executablePath = process.env.TBEA_TEST_BROWSER || (process.platform === 'win32' && existsSync(chrome) ? chrome : undefined);
const browser = await chromium.launch({ executablePath });
try {
  const page = await browser.newPage({ viewport: { width: 500, height: 700 } });
  page.setDefaultTimeout(10000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.setContent('<!doctype html><base href="https://example.invalid/profile/"><div data-conversation-content data-conversation-session="session-1"><div id="app" style="height:540px;overflow:auto"></div></div>');
  for (const file of ['node_modules/react/umd/react.development.js','node_modules/react-dom/umd/react-dom.development.js']) await page.addScriptTag({ path: path.join(root, file) });
  await page.evaluate(() => {
    window.__ModuleLoader__ = { load: row => { window.plugin = row.factory(id => id === 'react' ? React : undefined); } };
  });
  await page.addScriptTag({ path: path.join(root, 'plugin/lib/client.js') });
  await page.evaluate(() => {
    const E = React.createElement;
    const event = (seq, type, data) => ({ type: 'event', event: { seq, type, data } });
    const view = (snapshotId, count) => ({ schema: 'tbea-view/v1', snapshotId, count });
    const manual = (seq, id) => event(seq, 'user/message', { source: { kind: 'tbea-knowledge-prefetch', view: view(id) } });
    const current = 'c0ffee00-current';
    const citationId = 'Kc0ffee00-1';
    const earlyEvents = [event(1, 'turn/start', { turn: 1 }), manual(2, 'earliest'), event(3, 'turn/end', { turn: 1 })];
    const lateEvents = [event(12, 'turn/start', { turn: 3 }),
      event(13, 'tool/call', { turn: 3, name: 'mcp__tbea__search_knowledge', callId: 'search' }),
      event(14, 'tool/result', { turn: 3, message: { source: { callId: 'search' } }, meta: view(current, 1) }),
      event(141, 'tool/call', { turn: 3, name: 'mcp__tbea__search_knowledge', callId: 'empty' }),
      event(142, 'tool/result', { turn: 3, message: { source: { callId: 'empty' } }, meta: view('empty', 0) }),
      event(15, 'assistant/message', { turn: 3, message: { content: [{ type: 'text', text: '[检修作业规范](Kc0ffee00-1)' }] } }),
      event(16, 'turn/end', { turn: 3 })];
    const deniedEvents = [event(5, 'turn/start', { turn: 2 }), manual(6, 'denied'), event(7, 'turn/end', { turn: 2 })];
    window.pages = 0;
    const listeners = new Set();
    let snapshot = { entries: lateEvents, hasMore: true };
    const eventSource = { getSnapshot: () => snapshot, subscribe: fn => { listeners.add(fn); return () => listeners.delete(fn); } };
    const session = {
      getSnapshot: () => ({ openState: 'open', loadingOlder: false }),
      async loadOlder() {
        await new Promise(resolve => setTimeout(resolve, 30));
        window.pages++;
        const start = window.pages === 1 ? deniedEvents : earlyEvents;
        snapshot = { entries: [...start, ...snapshot.entries], hasMore: window.pages < 2 };
        for (const fn of listeners) fn();
      }
    };
    const citation = (documentId, documentName) => ({ citationId: 'c-' + documentId, knowledgeBaseId: 'kb-a', knowledgeBaseName: '工程资料', documentId, documentName });
    const common = { ...citation('same', '检修作业规范.pdf'), citationId, chunkId: 'target-chunk', content: '命中的切片原文。', tables: [], images: [] };
    const earliest = citation('old', '首轮现场记录.pdf');
    window.requests = [];
    let selected = false;
    window.fetch = async (_url, options) => {
      const { endpoint, args } = JSON.parse(options.body);
      window.requests.push({ endpoint, args });
      if (endpoint === 'select') selected = args.selected;
      if (endpoint === 'selection' || endpoint === 'select') return Response.json({ ok: true, value: { selected, ...window.testKnowledgeProgress } });
      if (endpoint === 'review' && args.index!=null) return Response.json({ok:true,value:{citation:{...common,content:'## 内容\n\n计算公式 $x^2$ 暂定',tables:[{rows:[[{text:'参数'}]]}]}}});
      if (endpoint === 'review') return Response.json({ok:true,value:{
        libraries:[{key:'a',name:'工程资料'}],reasons:['sent'],total:1,matched:1,extra:0,sent:1,ms:900,
        requests:[{phase:'original',libraryId:'a',returned:1,added:1,top:10,ms:800}],stages:[{phase:'original',ms:800}],
        items:[{index:0,libraryName:'工程资料',name:'试验规范',text:'检查安装条件',score:0.9,reason:'sent'}]
      }});
      if (endpoint === 'snapshot') {
        if (args.snapshotId === 'denied') return Response.json({ ok: false, error: { message: '权限已变更' } });
        const citations = args.snapshotId === 'earliest' ? [common, earliest] : args.snapshotId === 'empty' ? [] : [common];
        return Response.json({ ok: true, value: { citations } });
      }
      if (endpoint === 'library-open') return Response.json({ ok: true, value: {
        previewId: 'preview', html: '<p>原文预览内容</p>'
      } });
      if (endpoint === 'library-preview-result') return Response.json({ ok: true, value: { recorded: true } });
      throw new Error(endpoint);
    };
    let entry, dock, accessory, tail, knowledgeCommand;
    const host = {
      inject: (_,fn)=>{window.enablePane=()=>fn(host)},
      sidebarRightTabs:{register:def=>{window.definition=def}},
      sidebarRight:{openTab:kind=>{window.openedKind=kind}},
      effect: callback => callback(),
      commandUi: { register(command) { knowledgeCommand = command; } },
      uiConversation: { events: { register() {} } },
      sessions: { binding: sessionId => ({ sessionId, session, eventSource }) },
      slots: { inject: (_name, callback) => callback(), register(spec, component) {
        if (spec.name === 'sidebar.right.pane.tab') {
          const pane=document.createElement('aside');
          document.body.appendChild(pane);
          ReactDOM.createRoot(pane).render(E(component,spec.inject('session-1')));
        }
        if (spec.name === 'conversation.view') entry = { spec, component };
        if (spec.name === 'conversation.input.dock') dock = { spec, component };
        if (spec.name === 'conversation.input.accessory') accessory = { spec, component };
        if (spec.name === 'conversation.chat.turnTail') tail = { spec, component };
      } }
    };
    plugin.apply(host);
    const injected = entry.spec.inject('session-1');
    const dockProps = dock.spec.inject('session-1');
    const accessoryProps = accessory.spec.inject('session-1');
    function App() {
      const [chat, setChat] = React.useState(false);
      const content = chat
        ? E('div', null, ...[1, 2, 3].map(turn => E('div', { key: turn, style: { height: '640px' }, 'data-chat-turn': turn,
          'data-chat-anchor-key': 'turn-' + turn, 'data-chat-flow-kind': 'input-message' }, '问题 ' + turn,
        E('div', { 'data-chat-turn': turn, 'data-chat-flow-kind': 'assistant-step', 'data-chat-group-part': 'response' },
          E('button', { title: citationId, onClick() { window.nativeFileOpened = true; } }, turn === 3 ? '正文链接' : '跨轮链接 ' + turn)),
        E(tail.component, { ...tail.spec.inject('session-1'), turn: { turn } }))))
        : E(entry.component, { ...injected, openView(id, focus) { window.jump = [id, focus]; setChat(true); } });
      return E(React.Fragment, null,
        E('div', { 'data-slot': 'conversation.session' }, E('div', { 'data-slot': 'conversation.view' }, content)),
        E('div', { 'data-composer-seat': '' },
          E(dock.component, dockProps),
          E('div', { 'aria-label': '输入框' },
            E(accessory.component, accessoryProps),
            E('textarea', { 'aria-label': '问题草稿', defaultValue: '青海省的产品有什么要求？' }),
            E('button', { type: 'button', onClick: () => knowledgeCommand.ui.run({ sessionId: 'session-1' }) }, knowledgeCommand.label()))));
    }
    ReactDOM.createRoot(document.getElementById('app')).render(E(App));
  });
  const composer = page.getByLabel('输入框', { exact: true });
  await composer.getByRole('button', { name: '公司知识库', exact: true }).click();
  await composer.getByText('/公司知识库', { exact: true }).waitFor();
  assert.equal(await page.getByText('/公司知识库', { exact: true }).count(), 1);
  assert.equal(await composer.getByRole('textbox', { name: '问题草稿' }).inputValue(), '青海省的产品有什么要求？');
  await page.evaluate(() => { window.testKnowledgeProgress = {phase:'searching',message:'已查询 3/5 个知识库'}; });
  const progress = page.locator('[data-composer-seat] .tbea-progress');
  await page.getByText('已查询 3/5 个知识库',{exact:true}).waitFor();
  assert.equal(await composer.locator('.tbea-progress').count(), 0);
  assert.ok((await progress.boundingBox()).y < (await composer.boundingBox()).y);
  await page.evaluate(() => { window.testKnowledgeProgress = {phase:'ready',message:'已找到 8 条相关资料',finishedAt:Date.now()}; });
  await page.getByText('已找到 8 条相关资料',{exact:true}).waitFor();
  await progress.waitFor({state:'detached',timeout:5500});
  await page.evaluate(() => { delete window.testKnowledgeProgress; });
  await composer.getByRole('button', { name: '取消公司知识库' }).click();
  await composer.getByText('/公司知识库', { exact: true }).waitFor({ state: 'detached' });
  const common = page.getByRole('button', { name: '检修作业规范.pdf' });
  await page.getByRole('button', { name: '首轮现场记录.pdf' }).waitFor();
  assert.equal(await common.count(), 1);
  await page.getByText('引用于 2 轮').waitFor();
  await page.getByText('正文已引用').waitFor();
  await page.getByText('部分参考来源暂时无法读取。').waitFor();
  await common.click();
  await page.getByLabel('文本原文预览').getByText('原文预览内容').waitFor();
  assert.deepEqual(await page.evaluate(() => requests.find(row => row.endpoint === 'library-open').args), { libraryId: 'kb-a', documentId: 'same' });
  await page.getByRole('button', { name: '返回引用文档' }).click();
  const row = page.locator('.tbea-cited-row', { has: common });
  await row.getByText('查看引用', { exact: true }).click();
  await row.getByRole('button', { name: '第 3 轮' }).click();
  await page.waitForFunction(() => document.activeElement?.getAttribute('data-chat-turn') === '3' && document.activeElement.getBoundingClientRect().top < 25);
  assert.deepEqual(await page.evaluate(() => window.jump), ['chat', 'turn:3']);
  const supplemental = page.getByRole('region', { name: '补充检索的参考来源' });
  await supplemental.getByRole('button', { name: /参考来源/ }).click();
  await supplemental.getByText('命中的切片原文。', { exact: true }).waitFor();
  assert.equal(await supplemental.getByRole('button', { name: /参考来源/ }).count(), 1);
  await supplemental.getByText('查看全部候选和检索详情', {exact:false}).click();
  const inspector = page.getByRole('region',{name:'检索详情'});
  await inspector.locator('.tbea-abstract').getByText('检查安装条件').waitFor();
  await inspector.getByText('查询过程').click();
  await inspector.getByText(/请求 10 条/).waitFor();
  await inspector.getByText('耗时',{exact:true}).click();
  await inspector.getByText(/900 毫秒/).waitFor();
  await inspector.getByText('关闭',{exact:true}).click();
  const opens = await page.evaluate(() => requests.filter(row => row.endpoint === 'library-open').length);
  await page.getByRole('button', { name: '正文链接' }).click();
  const dialog = page.getByRole('dialog', { name: '知识库引用' });
  await dialog.getByRole('heading', { name: '检修作业规范.pdf' }).waitFor();
  await dialog.getByLabel('命中切片').getByText('命中的切片原文。', { exact: true }).waitFor();
  assert.equal(await page.evaluate(() => requests.filter(row => row.endpoint === 'library-open').length), opens);
  await dialog.getByRole('button', { name: '查看原文' }).click();
  await dialog.getByLabel('文本原文预览').getByText('原文预览内容').waitFor();
  await dialog.getByRole('button', { name: '关闭引用' }).click();
  await page.getByRole('button', { name: '跨轮链接 1' }).click();
  await dialog.getByRole('alert').getByText('对应轮次没有可打开的知识库引用。').waitFor();
  assert.equal(await page.evaluate(() => window.nativeFileOpened), undefined);
  assert.equal(await page.evaluate(() => window.pages), 2);
  await page.keyboard.press('Escape');
  await page.evaluate(()=>window.enablePane());
  await supplemental.getByText('查看全部候选和检索详情',{exact:false}).click();
  const pane = page.locator('aside');
  await pane.locator('.tbea-abstract').click();
  await pane.locator('math msup').waitFor();
  await pane.getByText('参数',{exact:true}).waitFor();
  await pane.getByText('‹ 返回资料列表').click();
  await page.getByRole('button',{name:'正文链接'}).click();
  await pane.getByText('命中的切片原文。',{exact:true}).waitFor();
  assert.equal(await page.locator('dialog[open]').count(),0);
  assert.equal(await page.evaluate(()=>window.openedKind),'tbea-knowledge');
  assert.deepEqual(errors, []);
  console.log('Chrome 验证通过：输入框内选择和取消、历史翻页、权限校验、补充来源、正文切片定位、原文和轮次跳转。');
} finally { await browser.close(); }
