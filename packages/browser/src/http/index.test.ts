import { HttpClient } from './index'
import { createMultipartUploadV1Task } from '../index'
import { HttpFormData, isSuccessResult } from '../@internal'
import { UploadFile } from '../file'

type RecordedRequest = {
  method: string
  url: string
  headers: Record<string, string>
  body: any
}

type FakeResponse = {
  status: number
  responseText?: string
  headers?: Record<string, string>
}

/**
 * 确定性的 XMLHttpRequest 替身：记录每次请求的 method / url / headers / body，
 * 并以 setTimeout(0) 异步完成请求，模拟真实浏览器的异步行为。
 * 不发起任何真实网络请求，因此不依赖七牛测试空间或上传 Token。
 */
class FakeXMLHttpRequest {
  static requests: RecordedRequest[] = []
  static responder: ((req: RecordedRequest) => FakeResponse) | null = null

  static reset(responder?: (req: RecordedRequest) => FakeResponse) {
    FakeXMLHttpRequest.requests = []
    FakeXMLHttpRequest.responder = responder || null
  }

  public method = ''
  public url = ''
  public requestHeaders: Record<string, string> = {}
  public readyState = 0
  public status = 0
  public responseText = ''
  public onreadystatechange: (() => void) | null = null
  public upload = { addEventListener: () => undefined }

  open(method: string, url: string) {
    this.method = method
    this.url = url
    this.readyState = 1
  }

  setRequestHeader(key: string, value: string) {
    this.requestHeaders[key] = value
  }

  getResponseHeader() {
    return null
  }

  abort() {
    // noop
  }

  send(body: any) {
    const req: RecordedRequest = {
      method: this.method,
      url: this.url,
      headers: this.requestHeaders,
      body
    }
    FakeXMLHttpRequest.requests.push(req)

    const response = FakeXMLHttpRequest.responder
      ? FakeXMLHttpRequest.responder(req)
      : { status: 200, responseText: '' }

    setTimeout(() => {
      this.readyState = 4
      this.status = response.status
      this.responseText = response.responseText ?? ''
      this.onreadystatechange?.()
    }, 0)
  }
}

const originalXMLHttpRequest = (global as any).XMLHttpRequest

function post(body: unknown, headers?: Record<string, string>) {
  const client = new HttpClient()
  return client.post('https://upload.example.com/test', { headers, body })
}

function lastRequest(): RecordedRequest {
  return FakeXMLHttpRequest.requests[FakeXMLHttpRequest.requests.length - 1]
}

/** 构造一个能被 parsePutPolicy 正确解析的假上传 Token（不用于任何真实服务） */
function makeUploadToken(scope = 'bucket:test'): string {
  const policy = btoa(JSON.stringify({
    scope,
    deadline: Math.floor(Date.now() / 1000) + 3600
  }))
  // 形如 assessKey:base64Policy，parsePutPolicy 会解析最后一段
  return `fake-access-key:${policy}`
}

const ctxExpiredAt = () => Math.floor(Date.now() / 1000) + 3600

beforeEach(() => {
  FakeXMLHttpRequest.reset()
  ;(global as any).XMLHttpRequest = FakeXMLHttpRequest
})

afterEach(() => {
  ;(global as any).XMLHttpRequest = originalXMLHttpRequest
  FakeXMLHttpRequest.reset()
})

describe('browser HttpClient normalizeBody (issue #706)', () => {
  test('sends plain string body verbatim without JSON quoting (regression: ctx list)', async () => {
    await post('ctx1,ctx2')

    // 修复前：normalizeBody 会对字符串执行 JSON.stringify，实际发送 "\"ctx1,ctx2\""。
    // 修复后：字符串按原样发送。
    expect(lastRequest().body).toBe('ctx1,ctx2')
  })

  test('sends empty string body verbatim', async () => {
    await post('')

    expect(lastRequest().body).toBe('')
  })

  test('sends strings containing quotes and backslashes byte-for-byte unchanged', async () => {
    const body = 'a"b\\c\'d\n"quoted"\\path\\'
    await post(body)

    expect(lastRequest().body).toBe(body)
  })

  test('still JSON-serializes plain objects', async () => {
    const body = { key: 'value', count: 2, nested: { ok: true } }
    await post(body)

    expect(lastRequest().body).toBe(JSON.stringify(body))
  })

  test('still sends HttpFormData as FormData and drops content-type header', async () => {
    const form = new HttpFormData()
    form.set('token', 'fake-token')
    form.set('key', 'demo.txt')

    await post(form, { 'content-type': 'multipart/form-data' })

    const request = lastRequest()
    expect(request.body instanceof FormData).toBe(true)
    expect((request.body as FormData).get('token')).toBe('fake-token')
    expect((request.body as FormData).get('key')).toBe('demo.txt')
    // FormData 需要浏览器自动填充 content-type
    expect(request.headers['content-type']).toBeUndefined()
  })

  test('still sends File body through unchanged', async () => {
    const file = new File(['hello'], 'a.txt', { type: 'text/plain' })
    const uploadFile = new UploadFile({ type: 'file', data: file })

    await post(uploadFile)

    const body = lastRequest().body
    expect(body instanceof File).toBe(true)
    expect(body).toBe(file)
  })

  test('still sends Blob body through unchanged', async () => {
    const file = new File(['hello world'], 'a.bin')
    const uploadFile = new UploadFile({ type: 'file', data: file })
    const sliceResult = await uploadFile.slice(4)
    if (!isSuccessResult(sliceResult)) throw new Error('slice failed')
    const blob = sliceResult.result[0]

    await post(blob)

    const body = lastRequest().body
    expect(body instanceof Blob).toBe(true)
    expect(body instanceof File).toBe(false)
    expect(body.size).toBe(4)
  })
})

describe('V1 multipart upload mkfile body (issue #706)', () => {
  function mockV1UploadServer(ctxs: string[]) {
    let mkblkCount = 0
    FakeXMLHttpRequest.reset(req => {
      if (req.url.includes('/mkblk/')) {
        const ctx = ctxs[mkblkCount]
        mkblkCount += 1
        return {
          status: 200,
          responseText: JSON.stringify({
            ctx,
            checksum: 'fake-checksum',
            crc32: 1,
            offset: 0,
            host: 'upload.example.com',
            expired_at: ctxExpiredAt()
          })
        }
      }
      if (req.url.includes('/mkfile/')) {
        return { status: 200, responseText: JSON.stringify({ hash: 'fake-hash', key: 'demo.txt' }) }
      }
      return { status: 200, responseText: '' }
    })
  }

  test('single-part: mkfile sends the single ctx verbatim', async () => {
    mockV1UploadServer(['ctx-single'])
    const file = new File([new Uint8Array(1120)], 'repro.txt', { type: 'text/plain' })

    const task = createMultipartUploadV1Task(
      { type: 'file', data: file, key: 'repro.txt' },
      { tokenProvider: async () => makeUploadToken(), uploadHosts: ['upload.example.com'] }
    )
    await task.start()

    const mkblkRequests = FakeXMLHttpRequest.requests.filter(r => r.url.includes('/mkblk/'))
    const mkfileRequests = FakeXMLHttpRequest.requests.filter(r => r.url.includes('/mkfile/'))

    expect(mkblkRequests).toHaveLength(1)
    // 分片二进制必须仍然按 Blob 发送，未被字符串化
    expect(mkblkRequests[0].body instanceof Blob).toBe(true)

    expect(mkfileRequests).toHaveLength(1)
    expect(mkfileRequests[0].url).toContain('/mkfile/1120')
    expect(mkfileRequests[0].headers['content-type']).toBe('text/plain')
    expect(mkfileRequests[0].body).toBe('ctx-single')
  })

  test('multi-part: mkfile joins ctx in block order and sends verbatim', async () => {
    mockV1UploadServer(['ctxA', 'ctxB'])
    // 4 MiB 分片 + 剩余一小片 => 2 个分片
    const size = 4 * 1024 * 1024 + 1024
    const file = new File([new Uint8Array(size)], 'big.bin', { type: 'application/octet-stream' })

    const task = createMultipartUploadV1Task(
      { type: 'file', data: file, key: 'big.bin' },
      { tokenProvider: async () => makeUploadToken(), uploadHosts: ['upload.example.com'] }
    )
    await task.start()

    const mkblkRequests = FakeXMLHttpRequest.requests.filter(r => r.url.includes('/mkblk/'))
    const mkfileRequests = FakeXMLHttpRequest.requests.filter(r => r.url.includes('/mkfile/'))

    expect(mkblkRequests).toHaveLength(2)
    expect(mkfileRequests).toHaveLength(1)
    expect(mkfileRequests[0].url).toContain(`/mkfile/${size}`)
    expect(mkfileRequests[0].headers['content-type']).toBe('text/plain')
    // ctx 顺序必须与分片顺序一致，且完全按原文本发送（无首尾引号）
    expect(mkfileRequests[0].body).toBe('ctxA,ctxB')
  })
})
