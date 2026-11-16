# Headless Chrome for the trending-ads scanner (scan.mjs). The Playwright image ships the browser;
# the npm package version must match the image tag.
FROM mcr.microsoft.com/playwright:v1.48.2-jammy
WORKDIR /scanner
RUN npm init -y >/dev/null && npm install --omit=dev playwright@1.48.2 >/dev/null
COPY scan.mjs .
ENV NODE_ENV=production
CMD ["node", "scan.mjs"]
