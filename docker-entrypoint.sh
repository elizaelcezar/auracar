#!/bin/sh
set -e

# API de imagens em segundo plano; Nginx serve a web e faz proxy de /car-api
node /app/car-image/server.js &

exec nginx -g 'daemon off;'
