import { strict as assert } from 'node:assert';
import { afterEach, describe, it } from 'node:test';
import axios from 'axios';
import { i18n } from '../i18n';
import { getErrorMessage, httpErrorMessage, httpStatusText, toDisplayableErrorText } from './errorNotifications';

// 被测模块会把报错原文打进 console 便于线上排查，在测试输出里是噪音
console.info = () => {};

const SERVER_ERROR = 'Server error. Please try again later';
const SERVICE_UNAVAILABLE = 'Service is temporarily unavailable. Please try again later';

const NGINX_ERROR_PAGE =
  '<html><head><title>502 Bad Gateway</title></head><body><center><h1>502 Bad Gateway</h1></center><hr><center>nginx</center></body></html>';

function httpError(status: number, data: unknown, headers: Record<string, string> = {}) {
  return new axios.AxiosError(`Request failed with status code ${status}`, 'ERR_BAD_RESPONSE', undefined, undefined, {
    status,
    statusText: '',
    data,
    headers,
    config: { headers: new axios.AxiosHeaders() },
  });
}

describe('toDisplayableErrorText', () => {
  const originalLanguage = i18n.language;

  afterEach(() => {
    i18n.language = originalLanguage;
  });

  it('网关整页 HTML 错误页不取其文字', () => {
    assert.equal(toDisplayableErrorText(NGINX_ERROR_PAGE, '兜底'), '兜底');
  });

  it('HTTP 状态行、网关签名、JS 异常、堆栈、errno 一律换成兜底', () => {
    for (const raw of [
      '502 Bad Gateway nginx',
      '504 Gateway Time-out',
      'HTTP/1.1 503 Service Temporarily Unavailable',
      '503',
      'TypeError: Cannot read properties of undefined (reading "foo")',
      'InvalidStateError: The object is in an invalid state.',
      "Can't find end of central directory : is this a zip file ?",
      'Error: connect ECONNREFUSED 127.0.0.1:5432',
      'Failed to fetch',
      'timeout of 120000ms exceeded',
      'Request failed with status code 400',
      '    at Object.<anonymous> (/app/dist/routes/list.js:88:19)',
      '[object Object]',
      'undefined',
    ]) {
      assert.equal(toDisplayableErrorText(raw, '兜底'), '兜底', raw);
    }
  });

  it('中文业务提示原样展示', () => {
    assert.equal(toDisplayableErrorText('搜索失败', '兜底'), '搜索失败');
    assert.equal(toDisplayableErrorText('型号 P2024 已存在，请勿重复添加', '兜底'), '型号 P2024 已存在，请勿重复添加');
  });

  it('英/德界面无法按文字判定，英文业务提示照常展示', () => {
    i18n.language = 'en-US';
    assert.equal(toDisplayableErrorText('File too large', '兜底'), 'File too large');
  });

  it('中文界面下纯英文的报错原文（服务端英文兜底 / 第三方库）换成兜底', () => {
    for (const language of ['zh-CN', 'zh-TW', 'ja-JP', 'ko-KR']) {
      i18n.language = language;
      assert.equal(toDisplayableErrorText('Failed to list models', '兜底'), '兜底', language);
      assert.equal(toDisplayableErrorText("Can't find end of central directory", '兜底'), '兜底', language);
    }
  });

  it('带技术类名的错误实例不看原文', () => {
    assert.equal(toDisplayableErrorText('文件已损坏', '兜底', 'TypeError'), '兜底');
    assert.equal(toDisplayableErrorText('文件已损坏', '兜底', 'Error'), '文件已损坏');
  });

  it('已知技术性长文换成一句话：Prisma / 内存不足 / 上传超限', () => {
    assert.equal(
      toDisplayableErrorText('Invalid `prisma.model.findMany()` invocation in\n/app/dist/routes.js:12:3', '兜底'),
      '数据服务异常，请稍后重试；持续出现请联系管理员',
    );
    assert.equal(
      toDisplayableErrorText('convert: heap out of memory SIGABRT, source 2.1GB, container limit 4GB', '兜底'),
      '服务器内存不足，转换失败：大文件请拆分上传，或联系管理员调大服务器内存配置',
    );
    assert.equal(
      toDisplayableErrorText('PayloadTooLargeError: request entity too large', '兜底'),
      '文件过大，超出服务器上传限制',
    );
  });

  it('空文案与非字符串回落兜底', () => {
    assert.equal(toDisplayableErrorText('', '兜底'), '兜底');
    assert.equal(toDisplayableErrorText('   ', '兜底'), '兜底');
    assert.equal(toDisplayableErrorText({ message: 'x' }, '兜底'), '兜底');
    assert.equal(toDisplayableErrorText(undefined, '兜底'), '兜底');
  });

  it('长文案截到首句', () => {
    const long = '服务器返回了一段非常非常长的说明文字，里面没有任何句读符号'.repeat(6);
    const shown = toDisplayableErrorText(long, '兜底');
    assert.ok(shown.length < long.length && shown.endsWith('…'));
  });
});

describe('getErrorMessage', () => {
  const originalLanguage = i18n.language;

  afterEach(() => {
    i18n.language = originalLanguage;
  });

  it('5xx 整页 HTML 错误页 → 按状态码的固定文案（不再出现 502 Bad Gateway nginx）', () => {
    assert.equal(getErrorMessage(httpError(502, NGINX_ERROR_PAGE)), SERVICE_UNAVAILABLE);
    assert.equal(getErrorMessage(httpError(503, NGINX_ERROR_PAGE), '操作失败'), SERVICE_UNAVAILABLE);
    assert.equal(getErrorMessage(httpError(504, 'Bad Gateway')), SERVICE_UNAVAILABLE);
    assert.equal(getErrorMessage(httpError(404, 'Not Found'), '兜底'), 'The requested resource does not exist');
    assert.equal(
      getErrorMessage(httpError(413, 'Request Entity Too Large'), '上传失败'),
      '文件过大，超出服务器上传限制',
    );
  });

  it('服务端中文提示照常展示，英文开发原文换成固定文案', () => {
    assert.equal(getErrorMessage(httpError(500, { detail: '搜索失败' }), '兜底'), '搜索失败');
    i18n.language = 'zh-CN';
    assert.equal(getErrorMessage(httpError(500, { detail: 'Failed to list models' }), '兜底'), SERVER_ERROR);
  });

  it('响应没有文案时不再漏出 axios 原文，回落到调用方兜底', () => {
    assert.equal(getErrorMessage(httpError(400, ''), '导入失败'), '导入失败');
    assert.equal(getErrorMessage(httpError(409, {}), '导入失败'), '导入失败');
    assert.equal(getErrorMessage(httpError(404, ''), '兜底'), 'The requested resource does not exist');
  });

  it('超时 / 断网 / 主动取消', () => {
    const timeout = new axios.AxiosError('timeout of 120000ms exceeded', 'ECONNABORTED');
    assert.equal(getErrorMessage(timeout, '兜底'), 'The request timed out. Please try again later');
    const offline = new axios.AxiosError('Network Error', 'ERR_NETWORK');
    assert.equal(getErrorMessage(offline, '兜底'), 'Network connection failed. Check the server or network');
    const canceled = new axios.CanceledError('canceled');
    assert.equal(getErrorMessage(canceled, '已取消的操作'), '已取消的操作');
  });

  it('429 带上等待时间，服务端文案保持可读', () => {
    const message = getErrorMessage(
      httpError(429, { success: false, message: '搜索请求过于频繁，请稍后再试' }, { 'retry-after': '120' }),
    );
    assert.equal(message, '搜索请求过于频繁. Please try again after 2 minutes');
  });

  it('非 axios 错误：自己的中文文案展示，第三方库英文异常与脱敏错误换成兜底', () => {
    assert.equal(getErrorMessage(new Error('仅支持 xlsx / csv 文件'), '兜底'), '仅支持 xlsx / csv 文件');
    assert.equal(getErrorMessage(new TypeError("undefined is not a function (near '...')"), '兜底'), '兜底');
    assert.equal(getErrorMessage(new Error('Script error.'), '页面运行出错'), '页面运行出错');
    assert.equal(getErrorMessage('Script error.', '页面运行出错'), '页面运行出错');
    assert.equal(getErrorMessage(undefined, '操作失败'), '操作失败');
  });
});

describe('httpErrorMessage / httpStatusText', () => {
  it('fetch / XHR 非 2xx：JSON 业务提示照用，HTML 错误页与空响应体按状态码给文案', () => {
    assert.equal(httpErrorMessage(409, '{"detail":"已有任务在运行"}', '保存失败'), '已有任务在运行');
    assert.equal(httpErrorMessage(502, NGINX_ERROR_PAGE, '保存失败'), SERVICE_UNAVAILABLE);
    assert.equal(httpErrorMessage(413, '', '保存失败'), 'Uploaded content is too large');
    assert.equal(httpErrorMessage(502, null, '保存失败'), SERVICE_UNAVAILABLE);
    assert.equal(httpErrorMessage(422, '{"detail":"备份文件校验未通过"}', '保存失败'), '备份文件校验未通过');
  });

  it('有固定文案的状态用固定文案，其余回落调用方兜底', () => {
    assert.equal(httpStatusText(404, '模型加载失败'), 'The requested resource does not exist');
    assert.equal(httpStatusText(503, '模型加载失败'), SERVICE_UNAVAILABLE);
    assert.equal(httpStatusText(400, '模型加载失败'), '模型加载失败');
    assert.equal(httpStatusText(null, '模型加载失败'), '模型加载失败');
  });
});
