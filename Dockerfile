FROM node:20-alpine AS builder

WORKDIR /app

COPY package*.json ./
RUN npm install

COPY . .
RUN rm -rf dist *.tsbuildinfo && npm run build

FROM node:20-alpine

WORKDIR /app

COPY package*.json ./
RUN npm install --omit=dev && npm install --no-save --omit=dev --os=linux --libc=musl --cpu=x64 sharp

COPY --from=builder /app/dist ./dist

EXPOSE 3000

CMD ["sh", "-c", "node dist/database/run-migrations.js && exec node dist/main"]
