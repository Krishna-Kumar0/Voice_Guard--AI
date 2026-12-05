# Official Debian Bookworm slim Node.js 24.13.0 runtime (matches @google/genai >=22.0.0)
FROM node:24.13.0-slim

WORKDIR /app

# Install strictly pinned dependencies from package-lock.json
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

# Copy application source, policies, sample/evaluation datasets, benchmarks, and tests
COPY src ./src
COPY policies ./policies
COPY data ./data
COPY scripts ./scripts
COPY benchmarks ./benchmarks
COPY tests ./tests
COPY .env.example ./

# Default to offline deterministic+state audit mode (no API key or outbound network needed)
ENV NODE_ENV=production
ENV AUDIT_MODE=offline
ENV PORT=3000

EXPOSE 3000

# Default reproducibility routine: run offline 20-call sample audit demonstration and exit 0.
# Override for REST API server mode: docker run --rm -p 3000:3000 voiceguard-ai npm start
CMD ["npm", "run", "demo"]
