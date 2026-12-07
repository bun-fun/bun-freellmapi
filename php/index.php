<?php
declare(strict_types=1);

/**
 * FreeLLMAPI PHP front controller.
 *
 * Single entry point for caddy/nginx + php-fpm (or php-cgi): serves the built
 * SPA from the web dir, and dispatches the API surface to the route handlers.
 * The app can be mounted at the web root or under a prefix such as
 * /php-freellmapi — a forwarded prefix is stripped before routing.
 */

require_once __DIR__ . '/src/bootstrap.php';

use Freellmapi\Lib\Auth;
use Freellmapi\Lib\HttpError;
use Freellmapi\Lib\Request;
use Freellmapi\Routes\AuthRoutes;
use Freellmapi\Routes\GeminiRoutes;
use Freellmapi\Routes\ProxyRoutes;
use function Freellmapi\Routes\apply_cors;
use function Freellmapi\Routes\error_response;
use function Freellmapi\Routes\json_response;
use function Freellmapi\Routes\stream_sse;

$db = $GLOBALS['DB'];
$configuredWebDir = cfg()->webDir;

$req = Request::fromGlobals();
$method = $req->method;
$path = normalize_path($req);
if ($path !== $req->path) {
    $req = $req->withPath($path);
}

// ── CORS preflight ───────────────────────────────────────────────────────────
if ($method === 'OPTIONS') {
    apply_cors();
    http_response_code(204);
    return;
}

// ── Static assets + SPA fallback ─────────────────────────────────────────────
// Serve a real file from the web dir when present; otherwise, for non-API GET
// routes without an extension, fall back to index.html (client-side routing).
if ($method === 'GET' && !is_api_path($path)) {
    $webRoot = realpath($configuredWebDir);
    if ($webRoot !== false) {
        $rel = ltrim($path, '/');
        $candidate = $rel === '' ? $webRoot . '/index.html' : $webRoot . '/' . $rel;
        $realCandidate = realpath($candidate);
        if ($realCandidate !== false
            && is_file($realCandidate)
            && str_starts_with($realCandidate, $webRoot . DIRECTORY_SEPARATOR)
            && is_servable_static(substr(str_replace('\\', '/', $realCandidate), strlen($webRoot)))
        ) {
            serve_static($realCandidate);
            return;
        }
        // SPA fallback for extension-less routes.
        if (!str_contains(basename($path), '.')) {
            $index = $webRoot . '/index.html';
            if (is_file($index)) {
                serve_static($index);
                return;
            }
        }
    }
}

// ── API / proxy routes ───────────────────────────────────────────────────────
try {
    apply_cors();
    route_api($db, $method, $path, $req);
} catch (HttpError $e) {
    error_response($e->getMessage(), $e->type, $e->status, $e->errorCode);
} catch (\Throwable $e) {
    error_response('Internal error: ' . $e->getMessage(), 'server_error', 500);
}

// ─────────────────────────────────────────────────────────────────────────────

/** Strip a forwarded mount prefix (e.g. /php-freellmapi) from REQUEST_URI. */
function normalize_path(Request $req): string
{
    $path = $req->path;

    // FastCGI keeps the original REQUEST_URI when Caddy's handle_path /
    // strip_prefix rewrites the path, so collect every prefix we could be
    // mounted under and strip the first match.
    $prefixes = [];
    $forwarded = trim((string) ($_SERVER['HTTP_X_FORWARDED_PREFIX'] ?? ''), '/');
    if ($forwarded !== '') {
        $prefixes[] = '/' . $forwarded;
    }
    $script = str_replace('\\', '/', (string) ($_SERVER['SCRIPT_NAME'] ?? ''));
    $scriptMount = rtrim(str_replace('\\', '/', dirname($script)), '/');
    if ($scriptMount !== '' && $scriptMount !== '.' && $scriptMount !== '/') {
        $prefixes[] = $scriptMount;
    }
    // The app directory name is the mount point in the common
    // <site-root>/<app>/index.php layout (e.g. /php-freellmapi).
    $prefixes[] = '/' . basename(__DIR__);

    foreach (array_unique($prefixes) as $mount) {
        if ($mount !== '/' && ($path === $mount || str_starts_with($path, $mount . '/'))) {
            $path = substr($path, strlen($mount));
            break;
        }
    }
    return $path === '' ? '/' : $path;
}

/**
 * The PHP app root also holds .env, the SQLite database and the PHP sources, so
 * only expose the built SPA payload (plus its precompressed siblings).
 */
function is_servable_static(string $relative): bool
{
    if (in_array($relative, ['/index.html', '/index.html.br', '/index.html.gz'], true)) {
        return true;
    }
    if (preg_match('#^/(favicon|icons)\.svg(\.(br|gz))?$#', $relative) === 1) {
        return true;
    }
    return str_starts_with($relative, '/assets/');
}

/** True for every request that must reach route_api(), never the SPA fallback. */
function is_api_path(string $path): bool
{
    return $path === '/api' || str_starts_with($path, '/api/')
        || $path === '/v1' || str_starts_with($path, '/v1/')
        || $path === '/v1beta' || str_starts_with($path, '/v1beta/')
        || str_starts_with($path, '/v1messages')
        || $path === '/mcp' || str_starts_with($path, '/mcp/')
        || in_array($path, ['/livez', '/readyz', '/ping'], true);
}

function route_api(\Freellmapi\Db\Db $db, string $method, string $path, Request $req): void
{
    // Health / debug (no auth)
    if ($path === '/api/ping' || $path === '/ping') {
        json_response(['status' => 'ok', 'timestamp' => gmdate('c')]);
        return;
    }
    if ($path === '/api/health' || $path === '/livez' || $path === '/readyz') {
        json_response(['status' => 'ok']);
        return;
    }

    // Dashboard auth routes (no session required — this IS the auth surface).
    if (str_starts_with($path, '/api/auth/')) {
        (new AuthRoutes($db))->handle($req)->send();
        return;
    }

    // Gemini CLI / native Gemini wire surface.
    if ($path === '/v1beta' || str_starts_with($path, '/v1beta/')) {
        (new GeminiRoutes($db, new ProxyRoutes($db)))->handle($req);
        return;
    }

    // Inference credential gate for /v1/* (Bearer key, client profile, loopback).
    if (str_starts_with($path, '/v1/') || $path === '/v1') {
        $cred = Auth::resolveInference($db, $req);
        if ($cred === null) {
            error_response('Invalid API key', 'authentication_error', 401);
            return;
        }
        $req = $cred['systemPrompt'] !== null
            ? $req->withHeader('x-freellmapi-system-prompt', $cred['systemPrompt'])
            : $req;

        if ($path === '/v1/models' && $method === 'GET') {
            json_response((new ProxyRoutes($db))->models());
            return;
        }

        if ($path === '/v1/chat/completions' && $method === 'POST') {
            $raw = $req->raw();
            $body = json_decode($raw, true);
            if (!is_array($body) || !isset($body['messages']) || !is_array($body['messages']) || count($body['messages']) === 0) {
                error_response("Invalid request: 'messages' must be a non-empty array");
                return;
            }
            if ($cred['systemPrompt'] !== null) {
                $body['messages'] = Auth::applySystemPrompt($body['messages'], $cred['systemPrompt']);
            }
            $stream = ($body['stream'] ?? false) === true;

            $result = (new ProxyRoutes($db))->chatCompletions($body, $raw, $stream);
            $outcome = $result[0];
            $error = $result[1] ?? null;
            $statusFlag = $result[2] ?? null;
            if ($error !== null) {
                $status = is_int($statusFlag) ? $statusFlag : 502;
                error_response($error, $status === 429 ? 'rate_limit_error' : 'provider_error', $status);
                return;
            }
            if (isset($outcome['stream'])) {
                stream_sse($outcome['stream'], $outcome['first'], [
                    'platform' => $outcome['route']->platform,
                    'modelId' => $outcome['route']->modelId,
                ]);
                return;
            }
            header('X-Routed-Via: ' . $outcome['route']->platform . '/' . $outcome['route']->modelId);
            json_response($outcome['body']);
            return;
        }
    }

    error_response('Not found', 'not_found', 404);
}

function serve_static(string $file): void
{
    $ext = strtolower(pathinfo($file, PATHINFO_EXTENSION));
    $mime = [
        'html' => 'text/html; charset=utf-8',
        'js' => 'application/javascript; charset=utf-8',
        'mjs' => 'application/javascript; charset=utf-8',
        'css' => 'text/css; charset=utf-8',
        'json' => 'application/json; charset=utf-8',
        'svg' => 'image/svg+xml',
        'png' => 'image/png',
        'jpg' => 'image/jpeg',
        'jpeg' => 'image/jpeg',
        'gif' => 'image/gif',
        'webp' => 'image/webp',
        'ico' => 'image/x-icon',
        'woff' => 'font/woff',
        'woff2' => 'font/woff2',
        'ttf' => 'font/ttf',
        'map' => 'application/json',
        'txt' => 'text/plain; charset=utf-8',
    ][$ext] ?? 'application/octet-stream';

    header('Content-Type: ' . $mime);
    if ($ext === 'html') {
        header('Cache-Control: no-cache');
    }
    header('Content-Length: ' . (string) filesize($file));
    readfile($file);
}
