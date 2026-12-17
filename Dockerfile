# IT Mission Control: one Node process, SQLite on a volume. No build step.
FROM node:22-slim

# iputils-ping lets the "ping" driver run ICMP checks; ca-certificates for outbound HTTPS.
RUN apt-get update \
 && apt-get install -y --no-install-recommends iputils-ping ca-certificates \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY src ./src
COPY catalog ./catalog
COPY connectors ./connectors
COPY prototype ./prototype
COPY docs ./docs

# data/ holds the database and the credential key. Mount a volume here and back it up.
ENV IMC_DB=/data/imc.db \
    IMC_SECRET_KEY_FILE=/data/secret.key \
    IMC_PORT=8080 \
    NODE_ENV=production
RUN mkdir -p /data && chown node:node /data
VOLUME /data
USER node
EXPOSE 8080
CMD ["node", "--disable-warning=ExperimentalWarning", "src/main.ts"]
