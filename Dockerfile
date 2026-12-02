# Build : podman build -t copilot-gateway .   (ou BuildConfig OpenShift, voir README)
# Les images UBI sont basées sur glibc -> npm installe @microsoft/copilot-sdk-linux-x64 (runtime natif).
FROM registry.access.redhat.com/ubi9/nodejs-22 AS build
WORKDIR /opt/app-root/src
COPY --chown=1001:0 package.json package-lock.json tsconfig.json ./
RUN npm ci --no-audit --no-fund
COPY --chown=1001:0 src ./src
RUN npm run build && npm prune --omit=dev

FROM registry.access.redhat.com/ubi9/nodejs-22-minimal
# Si votre proxy d'entreprise fait de l'inspection TLS, ajoutez la CA interne au trust système :
# le runtime Copilot (natif) utilise le magasin de certificats de la plateforme.
#   USER 0
#   COPY ca-interne.pem /etc/pki/ca-trust/source/anchors/
#   RUN update-ca-trust
#   USER 1001
WORKDIR /opt/app-root/src
COPY --from=build /opt/app-root/src/node_modules ./node_modules
COPY --from=build /opt/app-root/src/dist ./dist
COPY --from=build /opt/app-root/src/package.json ./
# OpenShift lance le conteneur avec un UID arbitraire : tout l'état va dans /tmp (emptyDir).
ENV NODE_ENV=production HOME=/tmp GATEWAY_WORK_DIR=/tmp PORT=8080
EXPOSE 8080
USER 1001
CMD ["node", "dist/server.js"]
