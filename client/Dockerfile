FROM node:24-alpine AS build

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci

COPY . .
ARG VITE_SENTRY_DSN=""
ARG VITE_APP_VERSION=""
ENV VITE_SENTRY_DSN=$VITE_SENTRY_DSN
ENV VITE_APP_VERSION=$VITE_APP_VERSION
RUN npm run build

# Pre-compress static assets for gzip_static. Keep the runtime image on the
# official nginx base so release builds do not depend on third-party tags.
RUN find /app/dist -type f \( -name "*.js" -o -name "*.css" -o -name "*.html" -o -name "*.svg" -o -name "*.json" \) \
    -exec gzip -k -9 {} \;

FROM nginx:1.29-alpine

COPY --from=build /app/dist /usr/share/nginx/html
COPY nginx-main.conf /etc/nginx/nginx.conf
COPY nginx.conf /etc/nginx/conf.d/default.conf
# CSP 内联脚本 hash 清单（vite 构建期从 index.html 计算）替换进 conf；hash 缺失即构建失败
# （fail-closed：带占位符的 conf 上线等于 script-src 全拦内联，白屏比放宽更该被挡下）
COPY --from=build /app/dist/csp-inline-hashes.txt /tmp/csp-inline-hashes.txt
RUN sed -i "s@__CSP_INLINE_HASHES__@$(cat /tmp/csp-inline-hashes.txt)@" /etc/nginx/conf.d/default.conf && \
    grep -q 'sha256-' /etc/nginx/conf.d/default.conf

RUN chown -R nginx:nginx /usr/share/nginx/html && \
    chown -R nginx:nginx /var/cache/nginx && \
    mkdir -p /var/log/nginx && chown -R nginx:nginx /var/log/nginx && \
    touch /var/run/nginx.pid && chown nginx:nginx /var/run/nginx.pid

EXPOSE 80

CMD ["nginx", "-g", "daemon off;"]
