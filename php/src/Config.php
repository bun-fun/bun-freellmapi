<?php
declare(strict_types=1);

/**
 * Immutable runtime configuration resolved once at boot from environment
 * variables and the repo layout. Mirrors server/src/env.ts + lib/config.ts.
 */
final class Config
{
    public readonly string $root;
    public readonly string $repoRoot;
    public readonly string $dataDir;
    public readonly string $dbPath;
    public readonly string $webDir;
    public readonly bool $dev;

    public function __construct(string $phpRoot)
    {
        $this->root = $phpRoot;                       // .../php
        $this->repoRoot = dirname($phpRoot);          // .../bun-freellmapi
        $this->dev = self::env('NODE_ENV') !== 'production';

        $this->dataDir = self::env('FREEAPI_DATA_DIR')
            ?? $this->repoRoot . '/server/src/data';
        $this->dbPath = self::env('FREEAPI_DB_PATH')
            ?: ($this->dataDir . '/freeapi.db');

        // Built SPA (bun run build → server/dist/web). Overridable for caddy/nginx.
        $this->webDir = self::env('FREELLMAPI_WEB_DIR')
            ?: ($this->repoRoot . '/server/dist/web');
    }

    private static function env(string $key): ?string
    {
        $v = getenv($key);
        return ($v === false || $v === '') ? null : $v;
    }
}
