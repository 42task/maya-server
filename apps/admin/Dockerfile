FROM nginxinc/nginx-unprivileged:stable-alpine
ARG GIT_COMMIT=development
LABEL org.opencontainers.image.source="https://github.com/42task/maya-server" \
      org.opencontainers.image.revision=$GIT_COMMIT
COPY --chown=nginx:nginx nginx.conf /etc/nginx/conf.d/default.conf
COPY --chown=nginx:nginx public /usr/share/nginx/html
USER root
RUN case "$GIT_COMMIT" in development) ;; *) test ${#GIT_COMMIT} -eq 40 && test -z "$(printf '%s' "$GIT_COMMIT" | tr -d '0-9a-f')" || exit 1 ;; esac \
    && printf '{"gitCommit":"%s"}\n' "$GIT_COMMIT" > /usr/share/nginx/html/version.json
USER nginx
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 CMD wget -q -O /dev/null http://127.0.0.1:8080/health || exit 1
