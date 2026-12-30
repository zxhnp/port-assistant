import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { createServer } from 'vite'

let server
let ReceiveTextDecoder

before(async () => {
  server = await createServer({
    configFile: false,
    root: fileURLToPath(new URL('../', import.meta.url)),
    server: { middlewareMode: true },
    appType: 'custom',
    logLevel: 'silent',
  })
  ;({ ReceiveTextDecoder } = await server.ssrLoadModule('/src/lib/bytes.ts'))
})

after(async () => { await server?.close() })

test('同一份串口字节可按 UTF-8 或 GBK 显示，原始字节保持不变', () => {
  const decoder = new ReceiveTextDecoder()
  const bytes = Uint8Array.of(0xc4, 0xe3, 0xba, 0xc3, 0xd1, 0xbd, 0xb9, 0xfe, 0xb9, 0xfe)
  const result = decoder.read(bytes, true)
  assert.equal(result.gbk, '你好呀哈哈')
  assert.notEqual(result['utf-8'], result.gbk)
  assert.deepEqual([...bytes], [0xc4, 0xe3, 0xba, 0xc3, 0xd1, 0xbd, 0xb9, 0xfe, 0xb9, 0xfe])
})

test('未分帧时保留跨读取的 UTF-8 和 GBK 字符', () => {
  const decoder = new ReceiveTextDecoder()
  assert.equal(decoder.read(Uint8Array.of(0xe4), true)['utf-8'], '')
  assert.equal(decoder.read(Uint8Array.of(0xbd), true)['utf-8'], '')
  assert.equal(decoder.read(Uint8Array.of(0xa0), true)['utf-8'], '你')

  decoder.reset()
  assert.equal(decoder.read(Uint8Array.of(0xc4), true).gbk, '')
  assert.equal(decoder.read(Uint8Array.of(0xe3), true).gbk, '你')
})

test('清空后不拼接旧字节，完整帧之间独立解码', () => {
  const decoder = new ReceiveTextDecoder()
  const utf8 = new TextEncoder()
  decoder.read(Uint8Array.of(0xc4), true)
  decoder.reset()
  assert.equal(decoder.read(Uint8Array.of(0xba, 0xc3), true).gbk, '好')

  decoder.read(Uint8Array.of(0xe4), true)
  assert.equal(decoder.read(utf8.encode('文'), false)['utf-8'], '文')
  decoder.read(Uint8Array.of(0xe4), false)
  assert.equal(decoder.read(utf8.encode('字'), false)['utf-8'], '字')
})
