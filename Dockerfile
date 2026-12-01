FROM node:20-alpine
WORKDIR /app
COPY package.json ./
# Every runtime module has to be listed here. The image copies named files rather
# than the whole folder, so a new require() that is not on this line fails at boot
# with MODULE_NOT_FOUND and the container crash loops.
COPY server.js recovery.js mailer.js graph-mailer.js whatsapp.js register-webhook.mjs ./
EXPOSE 3000
CMD ["node", "server.js"]
