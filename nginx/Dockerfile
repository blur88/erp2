FROM nginx:1.30.8-alpine3.24-slim
RUN apk upgrade --no-cache
# Alpine nginx packages use this runtime PID directory.
RUN mkdir -p /run/nginx
COPY nginx.conf /etc/nginx/nginx.conf
