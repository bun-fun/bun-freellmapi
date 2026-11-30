<?php
declare(strict_types=1);

/**
 * FreeLLMAPI PHP — bootstrap.
 *
 * Mirrors the role of server/src/env.ts + server/src/server.ts top-level setup:
 * load .env, register the autoloader, expose configuration constants.
 */

$ROOT = dirname(__DIR__);

// ---- .env loading (no dotenv dependency; parse it the same way env.ts does) ----
static function loadEnvFile(string $file): void
{
    if (!is_file($file)) {
        return;
    }
    foreach (file($file, FILE_IGNORE_NEW_LINES | FILE_SKIP_EMPTY_LINES) ?: [] as $line) {
        $line = trim($line);
        if ($line === '' || $line[0] === '#') {
            continue;
        }
        $eq = strpos($line, '=');
        if ($eq === false) {
            continue;
        }
        $key = trim(substr($line, 0, $eq));
        $value = trim(substr($line, $eq + 1));
        // Strip one layer of matching quotes, like dotenv does.
        if (strlen($value) >= 2) {
            $first = $value[0];
            $last = $value[strlen($value) - 1];
            if (($first === '"' && $last === '"') || ($first === "'" && $last === "'")) {
                $value = substr($value, 1, -1);
            }
        }
        if (getenv($key) === false) {
            putenv("{$key}={$value}");
            $_ENV[$key] = $value;
        }
    }
}

loadEnvFile("{$ROOT}/../.env");
loadEnvFile("{$ROOT}/.env");

// ---- PSR-4-ish autoloader under the Freellmapi\ namespace ----
spl_autoload_register(static function (string $class): void {
    $prefix = 'Freellmapi\\';
    if (!str_starts_with($class, $prefix)) {
        return;
    }
    $relative = substr($class, strlen($prefix));
    $path = __DIR__ . '/' . str_replace('\\', '/', $relative) . '.php';
    if (is_file($path)) {
        require $path;
    }
});

/**
 * Env accessor mirroring server/src/lib/config.ts readEnv().
 */
function env(string $key, ?string $default = null): ?string
{
    $value = getenv($key);
    if ($value === false || $value === '') {
        return $default;
    }
    return $value;
}

function envInt(string $key, int $default): int
{
    $value = env($key);
    return $value === null ? $default : (int) $value;
}

function envBool(string $key, bool $default): bool
{
    $value = env($key);
    if ($value === null) {
        return $default;
    }
    return !in_array(strtolower($value), ['0', 'false', 'no', 'off'], true);
}

define('FREELLMAPI_PORT', envInt('PORT', 3001));
define('FREELLMAPI_HOST', env('HOST', '0.0.0.0'));
define('FREELLMAPI_DATA_DIR', env('FREEAPI_DATA_DIR') ?? (dirname($ROOT) . '/server/src/data'));
define('FREELLMAPI_DB_PATH', env('FREEAPI_DB_PATH') ?: (FREELLMAPI_DATA_DIR . '/freeapi.db'));
define('FREELLMAPI_WEB_DIR', env('FREELLMAPI_WEB_DIR') ?: ($ROOT . '/../server/dist/web'));

if (!is_dir(FREELLMAPI_DATA_DIR)) {
    mkdir(FREELLMAPI_DATA_DIR, 0700, true);
}
