FROM node:24-bookworm-slim AS build
WORKDIR /app
RUN npm install --global pnpm@11.25.0 --ignore-scripts
COPY package.json pnpm-lock.yaml ./
# Optional native-package downloads can fail without a nonzero pnpm exit.
# Verify native loading before accepting the install layer, then again after prune.
RUN pnpm install --frozen-lockfile --ignore-scripts --fetch-retries=4 --fetch-retry-mintimeout=5000 --fetch-retry-maxtimeout=20000 \
    && node -e "require('sharp')"
COPY tsconfig.json ./
COPY src ./src
COPY database ./database
RUN pnpm run build && pnpm prune --prod --ignore-scripts && node -e "require('sharp')"

FROM node:24-bookworm-slim
ARG GIT_COMMIT=development
WORKDIR /app
ENV NODE_ENV=production HOST=0.0.0.0 PORT=8080
ENV GIT_COMMIT=$GIT_COMMIT
LABEL org.opencontainers.image.source="https://github.com/42task/maya-server" \
      org.opencontainers.image.revision=$GIT_COMMIT
COPY --from=build --chown=node:node /app/package.json ./
COPY --from=build --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/dist ./dist
COPY --from=build --chown=node:node /app/database ./database
USER node
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 CMD node -e "fetch('http://127.0.0.1:8080/health',{signal:AbortSignal.timeout(3000)}).then(r=>{if(!r.ok)process.exit(1)}).catch(()=>process.exit(1))"
CMD ["sh", "-c", "node dist/migrate.js && exec node dist/main.js"]
