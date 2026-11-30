# Wain's site and account server, deployed by the infra repo's deploy-wain.sh.
# Built from the repository root: pnpm needs the workspace, and the changelog page
# reads ../desktop/CHANGELOG.md. The root .dockerignore lets in only what this needs.
FROM node:22-alpine
RUN corepack enable
WORKDIR /repo
COPY . .
RUN pnpm install --frozen-lockfile --filter @wain/web

# All read by next build and baked in, the docs origin into the /docs rewrite;
# Coolify passes them as --build-arg. Without the PostHog key the site counts nothing.
ARG NEXT_PUBLIC_SITE_URL
ARG DOCS_ORIGIN
ARG NEXT_PUBLIC_POSTHOG_KEY
ENV NEXT_PUBLIC_SITE_URL=$NEXT_PUBLIC_SITE_URL DOCS_ORIGIN=$DOCS_ORIGIN \
    NEXT_PUBLIC_POSTHOG_KEY=$NEXT_PUBLIC_POSTHOG_KEY NEXT_TELEMETRY_DISABLED=1
WORKDIR /repo/apps/web
RUN pnpm build

ENV NODE_ENV=production PORT=3000
EXPOSE 3000
# Better Auth's tables first, so a new auth plugin's tables land on deploy.
CMD ["sh", "-c", "pnpm db:migrate && exec pnpm start"]
