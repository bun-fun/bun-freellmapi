<?php
declare(strict_types=1);

namespace Freellmapi\Routes;

use Freellmapi\Db\Db;
use Freellmapi\Lib\Crypto;
use Freellmapi\Providers\ProviderError;
use Freellmapi\Providers\Registry;
use Freellmapi\Services\RateLimit;
use Freellmapi\Services\Route;
use Freellmapi\Services\Router;

/**
 * OpenAI-compatible proxy surface: GET /v1/models and POST /v1/chat/completions
 * (streaming + non-streaming), with the provider fallback loop. Mirrors the core
 * of server/src/routes/bun/proxy.ts.
 */
final class ProxyRoutes
{
    private const MAX_RETRIES = 20;
    private const COOLDOWN_MS = 120_000;

    private Router $router;
    private RateLimit $rl;

    public function __construct(private readonly Db $db)
    {
        $this->rl = new RateLimit($db);
        $this->router = new Router($db, $this->rl);
    }

    // ── /v1/models ────────────────────────────────────────────────────────────
    public function models(): array
    {
        $rows = $this->db->prepare(
            'SELECT platform, model_id, display_name, context_window
             FROM models WHERE enabled = 1 ORDER BY intelligence_rank ASC, id ASC'
        )->all();

        $groups = [];
        foreach ($rows as $r) {
            $key = self::normalizeGroupKey((string) $r['display_name']);
            if (!isset($groups[$key])) {
                $groups[$key] = [
                    'label' => self::stripProviderSuffix((string) $r['display_name']),
                    'members' => [],
                ];
            }
            $groups[$key]['members'][] = $r;
        }

        $used = [];
        foreach ($groups as &$g) {
            $base = self::slugify($g['label']);
            $slug = $base;
            $n = 2;
            while (in_array($slug, $used, true)) {
                $slug = $base . '-' . $n++;
            }
            $used[] = $slug;
            $g['id'] = $slug;
        }
        unset($g);

        $data = [];
        foreach ($groups as $g) {
            $data[] = [
                'id' => $g['id'],
                'object' => 'model',
                'created' => 0,
                'owned_by' => 'freellmapi',
                'name' => $g['label'],
            ];
        }
        return ['object' => 'list', 'data' => $data];
    }

    // ── /v1/chat/completions ─────────────────────────────────────────────────
    /** @return array{0:Response1,1:null}|array{0:null,1:string} internal */
    public function chatCompletions(array $body, string $rawBody, bool $stream): array
    {
        $messages = $body['messages'] ?? [];
        $requestedModel = isset($body['model']) ? (string) $body['model'] : null;
        $maxTokens = isset($body['max_tokens']) ? (int) $body['max_tokens'] : 1000;

        $estimatedInput = 0;
        foreach ($messages as $m) {
            if (is_string($m['content'] ?? null)) {
                $estimatedInput += (int) ceil(strlen($m['content']) / 4);
            }
        }
        $estimatedTotal = $estimatedInput + $maxTokens;

        // Resolve explicit model → its model_db_id (best enabled row).
        $preferredModelDbId = null;
        if ($requestedModel !== null && $requestedModel !== '' && strtolower($requestedModel) !== 'auto') {
            $row = $this->resolveModelId($requestedModel);
            if ($row === null) {
                return [null, "Model '{$requestedModel}' is not in the catalog or is disabled."];
            }
            $preferredModelDbId = (int) $row['id'];
        }

        $skipKeys = [];
        $skipModels = [];
        $lastError = null;

        for ($attempt = 0; $attempt < self::MAX_RETRIES; $attempt++) {
            $route = $this->router->routeRequest($estimatedTotal, $skipKeys, $preferredModelDbId, $skipModels);
            if ($route === null) {
                if ($lastError !== null) {
                    return [null, 'All models rate-limited. Last error: ' . $lastError, 429];
                }
                return [null, 'No routable model: enable a model in the Fallback Chain and configure an API key.', 503];
            }

            $provider = Registry::providerFor($route->platform, $route->baseUrl);
            if ($provider === null) {
                $skipModels[$route->modelDbId] = true;
                $lastError = "platform '{$route->platform}' has no known base URL";
                continue;
            }

            $opts = [
                'temperature' => $body['temperature'] ?? null,
                'top_p' => $body['top_p'] ?? null,
                'max_tokens' => $body['max_tokens'] ?? null,
                'tools' => $body['tools'] ?? null,
                'tool_choice' => $body['tool_choice'] ?? null,
                'parallel_tool_calls' => $body['parallel_tool_calls'] ?? null,
                'stop' => $body['stop'] ?? null,
                'response_format' => $body['response_format'] ?? null,
            ];
            $opts = array_filter($opts, static fn ($v) => $v !== null);

            $this->rl->recordRequest($route->platform, $route->modelId, $route->keyId);

            try {
                if ($stream) {
                    // Prime the stream inside the loop: the first frame proves the
                    // upstream is healthy before any byte reaches the client.
                    $gen = $provider->streamChatCompletion($route->apiKey, $messages, $route->modelId, $opts);
                    $gen->rewind();
                    $first = $gen->valid() ? $gen->current() : null;
                    if ($first === null) {
                        throw new \RuntimeException('empty completion stream');
                    }
                    $this->logRequest($route, 'success', $estimatedInput, 0, 0);
                    return [['stream' => $gen, 'route' => $route, 'first' => $first], null];
                }

                $result = $provider->chatCompletion($route->apiKey, $messages, $route->modelId, $opts);
                $usage = $result['usage'] ?? [];
                $this->rl->recordTokens($route->platform, $route->modelId, $route->keyId, (int) ($usage['total_tokens'] ?? 0));
                $this->logRequest(
                    $route,
                    'success',
                    (int) ($usage['prompt_tokens'] ?? $estimatedInput),
                    (int) ($usage['completion_tokens'] ?? 0),
                    0
                );
                return [['body' => $result, 'route' => $route], null];
            } catch (ProviderError $e) {
                $this->logRequest($route, 'error', $estimatedInput, 0, 0, $e->getMessage());
                if ($this->isRetryable($e->status)) {
                    $skipKeys[RateLimit::keyId($route->platform, $route->modelId, $route->keyId)] = true;
                    $this->rl->setCooldown($route->platform, $route->modelId, $route->keyId, self::COOLDOWN_MS);
                    $lastError = $e->getMessage();
                    continue;
                }
                return [null, "Provider error ({$route->displayName}): " . $e->getMessage(), 502];
            } catch (\Throwable $e) {
                $this->logRequest($route, 'error', $estimatedInput, 0, 0, $e->getMessage());
                $skipKeys[RateLimit::keyId($route->platform, $route->modelId, $route->keyId)] = true;
                $this->rl->setCooldown($route->platform, $route->modelId, $route->keyId, self::COOLDOWN_MS);
                $lastError = $e->getMessage();
                continue;
            }
        }

        return [null, 'All models rate-limited after ' . self::MAX_RETRIES . ' attempts. Last: ' . ($lastError ?? 'unknown'), 429];
    }

    private function resolveModelId(string $requested): ?array
    {
        // Exact per-provider id first, then a canonical slug match.
        $row = $this->db->prepare(
            'SELECT id FROM models WHERE model_id = ? AND enabled = 1 ORDER BY intelligence_rank ASC, id ASC LIMIT 1'
        )->get($requested);
        if ($row) {
            return $row;
        }
        $slug = self::slugify(self::stripProviderSuffix($requested));
        foreach ($this->db->prepare('SELECT id, display_name FROM models WHERE enabled = 1')->all() as $m) {
            if (self::slugify(self::stripProviderSuffix((string) $m['display_name'])) === $slug
                || self::slugify((string) $m['display_name']) === $slug) {
                return $m;
            }
        }
        return null;
    }

    private function isRetryable(int $status): bool
    {
        return in_array($status, [408, 409, 425, 429, 500, 502, 503, 504, 529], true) || $status === 0;
    }

    private function logRequest(Route $route, string $status, int $inputTokens, int $outputTokens, int $latencyMs, ?string $error = null): void
    {
        try {
            $this->db->prepare(
                'INSERT INTO requests (platform, model_id, key_id, status, input_tokens, output_tokens, latency_ms, error)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
            )->run($route->platform, $route->modelId, $route->keyId, $status, $inputTokens, $outputTokens, $latencyMs, $error);
        } catch (\Throwable) {
            // never fail a request over logging
        }
    }

    // ── grouping helpers (mirror services/model-groups.ts) ───────────────────
    public static function stripProviderSuffix(string $name): string
    {
        $s = trim($name);
        do {
            $prev = $s;
            $s = trim((string) preg_replace('/\s*\([^()]*\)\s*$/', '', $s));
            $s = trim((string) preg_replace('/\s+free$/i', '', $s));
        } while ($s !== $prev);
        return $s;
    }

    public static function normalizeGroupKey(string $name): string
    {
        return trim(strtolower((string) preg_replace('/[\s\-_]+/', ' ', self::stripProviderSuffix($name))));
    }

    public static function slugify(string $label): string
    {
        // Lowercase FIRST — stripping on the original would delete capital
        // letters (D/S/V/P…) that aren't in the [a-z0-9] allowlist.
        $slug = strtolower($label);
        $slug = (string) preg_replace('/[^a-z0-9.\s-]/', '', $slug);
        $slug = trim((string) preg_replace('/\s+/', '-', $slug));
        $slug = (string) preg_replace('/-+/', '-', $slug);
        $slug = trim($slug, '-');
        return $slug !== '' ? $slug : 'model';
    }
}
