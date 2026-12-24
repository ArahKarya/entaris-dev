/**
 * Order of the layers in index.ts, read from its source: importing it starts the server. The gates
 * depend on this order (PR-13.G1): /mcp authenticates itself in front of the /api stack, unknown
 * `/.well-known` paths must not reach the SPA page, and the audit trail runs before idempotency.
 */
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const LAYERS = [
  "app.set('trust proxy', 1);",
  'app.use(cookieParser());',
  'app.use(helmet({',
  'cors({',
  "app.use('/mcp', mcpRouter);",
  "app.use('/.well-known', oauthDiscovery);",
  "app.use('/oauth', oauthEndpoints);",
  "app.use('/.well-known', wellKnownNotFound);",
  "app.use(express.json({ limit: '5mb' }));",
  "app.use('/api', responseLanguage);",
  "app.use('/api', apiRateLimit);",
  "app.use('/api/auth', authRoutes);",
  "app.use('/api/public', publicRoutes);",
  "app.use('/api', authMiddleware);",
  "app.use('/api', auditTrailMiddleware);",
  "app.use('/api', idempotencyMiddleware);",
  "app.use('/api/coa',",
  "app.use('/api/ai/mcp', requirePerm('settings'), aiMcpAdminRoutes);",
  "app.use('/api/oauth', oauthConsentRoutes);",
  "app.use('/uploads',",
  'app.use(express.static(clientDist,',
  "app.get('*path',",
  'app.use((err: any,',
];

describe('index.ts layers', () => {
  const lines = fs.readFileSync(path.resolve(__dirname, '../index.ts'), 'utf8').split('\n').map((l) => l.trim());
  const linesOf = (layer: string) => lines.flatMap((l, i) => (l.startsWith(layer) ? [i] : []));

  it.each(LAYERS)('%s is mounted exactly once', (layer) => {
    expect(linesOf(layer)).toHaveLength(1);
  });

  it('are mounted in this order', () => {
    const at = LAYERS.map((layer) => ({ layer, line: linesOf(layer)[0] }));
    expect([...at].sort((a, b) => a.line - b.line).map((x) => x.layer)).toEqual(LAYERS);
  });
});
