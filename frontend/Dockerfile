# Build stage
FROM node:26.13.1-alpine3.24 AS builder

# Set working directory
WORKDIR /app

# Copy package files
COPY package*.json ./

# Install all dependencies (including dev for build)
RUN npm ci
# Fix Rollup native dependency issue in Alpine Linux
RUN npm install @rollup/rollup-linux-x64-musl --save-optional

# Copy source code
COPY . .

# Build arguments
ARG VITE_API_BASE_URL
ARG VITE_SOCKET_URL
ARG VITE_APP_VERSION

ENV VITE_API_BASE_URL=$VITE_API_BASE_URL
ENV VITE_SOCKET_URL=$VITE_SOCKET_URL
ENV VITE_APP_VERSION=$VITE_APP_VERSION

# Build the application
RUN npm run build

# Production stage
FROM nginx:1.30.8-alpine3.24-slim AS production

# Update Alpine packages and install curl for health checks
RUN cp /etc/nginx/nginx.conf /tmp/nginx.conf
RUN apk upgrade --no-cache && \
    apk add --no-cache curl && \
    mv /tmp/nginx.conf /etc/nginx/nginx.conf
# Keep upgraded NGINX temporary files on the existing writable cache mount.
RUN sed -i '/http {/a\    client_body_temp_path /var/cache/nginx/client_temp;\n    proxy_temp_path /var/cache/nginx/proxy_temp;\n    fastcgi_temp_path /var/cache/nginx/fastcgi_temp;\n    uwsgi_temp_path /var/cache/nginx/uwsgi_temp;\n    scgi_temp_path /var/cache/nginx/scgi_temp;' /etc/nginx/nginx.conf

# Copy custom nginx configuration
COPY nginx.conf /etc/nginx/conf.d/default.conf

# Copy built application from builder stage
COPY --from=builder /app/dist /usr/share/nginx/html

# Copy environment configuration script
COPY docker-entrypoint.sh /docker-entrypoint.sh
RUN chmod +x /docker-entrypoint.sh

# Expose port
EXPOSE 80

# Health check
HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
  CMD curl -f http://localhost/health || exit 1

# Start nginx with custom entrypoint
ENTRYPOINT ["/docker-entrypoint.sh"]
CMD ["nginx", "-g", "daemon off;"]
