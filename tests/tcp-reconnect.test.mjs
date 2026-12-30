import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { createServer } from 'vite'
import { createRenderer, h, nextTick } from 'vue'

const projectRoot = fileURLToPath(new URL('../', import.meta.url))
let server
let useWorkbench
let transport
let originalWindow

const renderer = createRenderer({
  createElement: type => ({ type, children: [] }),
  createText: text => ({ text }),
  createComment: text => ({ text }),
  setText: (node, text) => { node.text = text },
  setElementText: (node, text) => { node.text = text },
  parentNode: () => null,
  nextSibling: () => null,
  insert: (node, parent) => { parent.children.push(node) },
  remove: () => {},
  patchProp: () => {},
})

const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
const address = { kind: 'tcpClient', remote: { host: '127.0.0.1', port: 19381 } }

before(async () => {
  originalWindow = globalThis.window
  globalThis.window = globalThis
  server = await createServer({
    configFile: false,
    root: projectRoot,
    resolve: { alias: { '@': fileURLToPath(new URL('../src', import.meta.url)) } },
    server: { middlewareMode: true },
    appType: 'custom',
    logLevel: 'silent',
  })
  ;({ useWorkbench } = await server.ssrLoadModule('/src/composables/useWorkbench.ts'))
  ;({ transport } = await server.ssrLoadModule('/src/lib/transport.ts'))
  const { Message } = await server.ssrLoadModule('/src/lib/message.ts')
  Object.assign(Message, { error() {}, success() {}, dismiss() {} })
})

after(async () => {
  await server?.close()
  if (originalWindow === undefined) delete globalThis.window
  else globalThis.window = originalWindow
})

function createWorkbench() {
  let state
  const app = renderer.createApp({ setup() { state = useWorkbench(); return () => h('div') } })
  app.mount({ children: [] })
  return { state, unmount: () => app.unmount() }
}

test('TCP 自动重连在失败、恢复、断线和取消时保持状态一致', async () => {
  const original = { ...transport }
  let callback
  let attempts = 0
  let pending
  let blockAttempt = false
  Object.assign(transport, {
    async connect(_connection, _framing, events) {
      attempts++
      callback = events
      if (attempts === 1) throw new Error('连接失败')
      if (blockAttempt) await new Promise(resolve => { pending = resolve })
      events({ type: 'status', connected: true, endpoint: '127.0.0.1:19381', clients: [] })
    },
    async disconnect() { pending?.(); pending = undefined },
    async setFraming() {},
  })
  const { state, unmount } = createWorkbench()
  try {
    state.autoReconnect.value = true
    state.reconnectIntervalMs.value = 100
    await state.connect(address)
    assert.equal(state.reconnecting.value, true)
    await wait(250)
    assert.equal(state.connected.value, true)
    assert.equal(attempts, 2)

    state.running.value = true
    callback({ type: 'status', connected: false, endpoint: '', clients: [] })
    assert.equal(state.reconnecting.value, true)
    assert.equal(state.running.value, false)
    await wait(250)
    assert.equal(state.connected.value, true)
    assert.equal(state.running.value, false)

    blockAttempt = true
    callback({ type: 'status', connected: false, endpoint: '', clients: [] })
    await wait(150)
    assert.equal(state.busy.value, true)
    await state.disconnect()
    await nextTick()
    await wait(150)
    assert.equal(state.connected.value, false)
    assert.equal(state.reconnecting.value, false)
    const stopped = attempts
    await wait(150)
    assert.equal(attempts, stopped)
  } finally {
    unmount()
    Object.assign(transport, original)
  }
})

test('默认关闭自动重连时连接失败仅尝试一次', async () => {
  const original = { ...transport }
  let attempts = 0
  Object.assign(transport, {
    async connect() { attempts++; throw new Error('连接失败') },
    async disconnect() {},
  })
  const { state, unmount } = createWorkbench()
  try {
    state.reconnectIntervalMs.value = 100
    await state.connect(address)
    await wait(200)
    assert.equal(state.autoReconnect.value, false)
    assert.equal(state.reconnecting.value, false)
    assert.equal(attempts, 1)
  } finally {
    unmount()
    Object.assign(transport, original)
  }
})

test('TCP 按连接拼接文本，UDP 按各自的数据报解码', async () => {
  const original = { ...transport }
  const originalFrame = window.requestAnimationFrame
  const originalCancel = window.cancelAnimationFrame
  let callback
  let frame
  const first = { id: 1, address: '127.0.0.1:19501' }
  const second = { id: 2, address: '127.0.0.1:19502' }
  const listen = { host: '127.0.0.1', port: 19500 }
  const status = clients => callback({ type: 'status', connected: true, endpoint: '127.0.0.1:19500', clients })
  const receive = (peer, bytes, headerLen = 0, tailLen = 0) => callback({
    type: 'messages', rows: [{ direction: 'rx', timestamp: 0, peer, packet: { bytes, headerLen, tailLen } }],
  })
  window.requestAnimationFrame = update => { frame = update; return 1 }
  window.cancelAnimationFrame = () => { frame = undefined }
  Object.assign(transport, {
    async connect(connection, _framing, events) {
      callback = events
      status(connection.kind === 'tcpServer' ? [first, second] : [])
    },
    async disconnect() {},
    async setFraming() {},
  })
  const { state, unmount } = createWorkbench()
  const latest = () => {
    frame?.()
    frame = undefined
    return state.visible.value.at(-1)
  }
  try {
    await state.connect({ kind: 'tcpServer', local: listen })
    receive(first.address, [0xe4])
    assert.equal(latest().rxText.text['utf-8'], '')
    receive(second.address, [0xe5, 0xa5, 0xbd])
    assert.equal(latest().rxText.text['utf-8'], '好')
    receive(first.address, [0xbd, 0xa0])
    assert.equal(latest().rxText.text['utf-8'], '你')
    assert.equal(latest().hex, 'BD A0')

    receive(first.address, [0xe4])
    status([second])
    status([{ ...first, id: 3 }, second])
    receive(first.address, [0xe4, 0xbd, 0xa0])
    assert.equal(latest().rxText.text['utf-8'], '你')
    receive(first.address, [1, 0xc4, 0xe3, 4], 1, 1)
    assert.equal(latest().rxText.text.gbk, '你')
    assert.equal(latest().hex, '01 C4 E3 04')

    await state.disconnect()
    await state.connect(address)
    receive(address.remote.host, [0xc4])
    assert.equal(latest().rxText.text.gbk, '')
    receive(address.remote.host, [0xe3])
    assert.equal(latest().rxText.text.gbk, '你')

    await state.disconnect()
    await state.connect({ kind: 'udp', local: listen, mode: 'unicast' })
    receive(first.address, [0xe4])
    assert.equal(latest().rxText.text['utf-8'], '\uFFFD')
    receive(first.address, [0xbd, 0xa0])
    assert.equal(latest().rxText.text['utf-8'], '\uFFFD\uFFFD')
    receive(first.address, [0xc4, 0xe3])
    assert.equal(latest().rxText.protocol, 'udp')
    assert.equal(latest().rxText.text.gbk, '你')
  } finally {
    unmount()
    Object.assign(transport, original)
    window.requestAnimationFrame = originalFrame
    window.cancelAnimationFrame = originalCancel
  }
})
