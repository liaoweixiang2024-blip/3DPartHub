import pino from 'pino';

const isDev = process.env.NODE_ENV !== 'production';

// v6.2.2：全局字段脱敏。此前依赖各调用点自觉不打印敏感字段——新增代码随手
// logger.info({ req.body }) 就会把密码/令牌写进日志。redact 在序列化层统一拦截
// （只作用于嵌套对象字段，不影响普通消息文本）。
const REDACT_PATHS = [
  'req.headers.authorization',
  'req.headers.cookie',
  '*.password',
  '*.oldPassword',
  '*.newPassword',
  '*.passwordHash',
  '*.token',
  '*.accessToken',
  '*.refreshToken',
  '*.captchaText',
  '*.secret',
];

const logger = pino({
  level: process.env.LOG_LEVEL || (isDev ? 'debug' : 'info'),
  redact: { paths: REDACT_PATHS, censor: '[REDACTED]' },
  ...(isDev
    ? {
        transport: {
          target: 'pino-pretty',
          options: { colorize: true, translateTime: 'SYS:HH:MM:ss.l', ignore: 'pid,hostname' },
        },
      }
    : {
        formatters: {
          level(label) {
            return { level: label };
          },
        },
        timestamp: pino.stdTimeFunctions.isoTime,
      }),
});

export type Logger = typeof logger;

/** Create a child logger with persistent context (e.g. requestId, module). */
export function createLogger(context: Record<string, unknown>): Logger {
  return logger.child(context);
}

export { logger };
