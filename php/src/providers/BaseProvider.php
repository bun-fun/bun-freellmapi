<?php
declare(strict_types=1);

namespace Freellmapi\Providers;

/**
 * Provider abstraction. The OpenAI-compatible implementation covers all 35
 * gateway platforms registered in Registry; specialized adapters (Google,
 * Cloudflare, Cohere, ...) can subclass BaseProvider later without touching
 * the router or the proxy route.
 */
abstract class BaseProvider
{
    public function __construct(
        public readonly string $platform,
        public readonly string $name,
        public readonly string $baseUrl,
    ) {
    }

    /**
     * @param array<int,array<string,mixed>> $messages
     * @param array<string,mixed>            $options
     * @return array<string,mixed> decoded OpenAI-style chat completion response
     */
    abstract public function chatCompletion(string $apiKey, array $messages, string $modelId, array $options = []): array;

    /**
     * @return \Generator<int,array<string,mixed>> decoded SSE chunk arrays
     */
    abstract public function streamChatCompletion(string $apiKey, array $messages, string $modelId, array $options = []): \Generator;

    /** Lightweight key check; returns true/false (or throws on inconclusive). */
    public function validateKey(string $apiKey): bool
    {
        return $apiKey !== '';
    }
}

/**
 * Generic OpenAI-compatible provider (Groq, Cerebras, NVIDIA, Mistral,
 * OpenRouter, HuggingFace, Ollama, OpenCode, and every relay in Registry).
 */
final class OpenAICompatProvider extends BaseProvider
{
    public function __construct(
        string $platform,
        string $name,
        string $baseUrl,
        private readonly int $timeoutMs = 60_000,
    ) {
        parent::__construct($platform, $name, rtrim($baseUrl, '/'));
    }

    public function chatCompletion(string $apiKey, array $messages, string $modelId, array $options = []): array
    {
        $payload = $this->buildPayload($messages, $modelId, $options, false);
        [$status, $body, $err] = $this->request($apiKey, '/chat/completions', $payload);
        if ($status < 200 || $status >= 300) {
            throw $this->httpError($status, $body, $err);
        }
        $decoded = json_decode($body, true);
        if (!is_array($decoded)) {
            throw $this->providerError(502, 'invalid JSON from upstream');
        }
        return $decoded;
    }

    public function streamChatCompletion(string $apiKey, array $messages, string $modelId, array $options = []): \Generator
    {
        $payload = $this->buildPayload($messages, $modelId, $options, true);
        $url = $this->baseUrl . '/chat/completions';
        $headers = $this->headers($apiKey) + ['Accept' => 'text/event-stream'];

        $ch = curl_init($url);
        curl_setopt_array($ch, [
            CURLOPT_POST => true,
            CURLOPT_POSTFIELDS => json_encode($payload, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES),
            CURLOPT_HTTPHEADER => $headers,
            CURLOPT_RETURNTRANSFER => false,
            CURLOPT_TIMEOUT => (int) ceil($this->timeoutMs / 1000),
            CURLOPT_CONNECTTIMEOUT => 20,
        ]);

        $buffer = '';
        $status = 0;
        curl_setopt($ch, CURLOPT_WRITEFUNCTION, function ($ch, $chunk) use (&$buffer, &$status) {
            $status = curl_getinfo($ch, CURLINFO_RESPONSE_CODE);
            $buffer .= $chunk;
            return strlen($chunk);
        });
        $ok = curl_exec($ch);
        $err = curl_error($ch);
        $status = $status ?: (int) curl_getinfo($ch, CURLINFO_RESPONSE_CODE);
        curl_close($ch);

        if ($ok === false) {
            throw $this->providerError(502, 'upstream request failed: ' . $err);
        }
        if ($status < 200 || $status >= 300) {
            throw $this->httpError($status, $buffer, $err);
        }

        // Parse the accumulated SSE body into individual data frames.
        foreach (preg_split("/\r?\n/", $buffer) as $line) {
            $line = trim($line);
            if ($line === '' || !str_starts_with($line, 'data:')) {
                continue;
            }
            $data = trim(substr($line, 5));
            if ($data === '' || $data === '[DONE]') {
                continue;
            }
            $decoded = json_decode($data, true);
            if (is_array($decoded)) {
                yield $decoded;
            }
        }
    }

    /** @return array{0:int,1:string,2:string} [status, body, curlError] */
    private function request(string $apiKey, string $path, array $payload): array
    {
        $ch = curl_init($this->baseUrl . $path);
        curl_setopt_array($ch, [
            CURLOPT_POST => true,
            CURLOPT_POSTFIELDS => json_encode($payload, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES),
            CURLOPT_HTTPHEADER => $this->headers($apiKey),
            CURLOPT_RETURNTRANSFER => true,
            CURLOPT_TIMEOUT => (int) ceil($this->timeoutMs / 1000),
            CURLOPT_CONNECTTIMEOUT => 20,
        ]);
        $body = curl_exec($ch);
        $err = curl_error($ch);
        $status = (int) curl_getinfo($ch, CURLINFO_RESPONSE_CODE);
        curl_close($ch);
        if ($body === false) {
            return [0, '', $err];
        }
        return [$status, (string) $body, $err];
    }

    private function headers(string $apiKey): array
    {
        return [
            'Content-Type: application/json',
            'Authorization: Bearer ' . $apiKey,
        ];
    }

    private function buildPayload(array $messages, string $modelId, array $options, bool $stream): array
    {
        $payload = [
            'model' => $modelId,
            'messages' => $messages,
        ];
        if ($stream) {
            $payload['stream'] = true;
        }
        foreach (['temperature', 'top_p', 'max_tokens', 'tools', 'tool_choice', 'parallel_tool_calls', 'stop', 'response_format', 'reasoning_effort'] as $k) {
            $value = $options[$k] ?? null;
            if ($value !== null) {
                $payload[$k] = $value;
            }
        }
        return $payload;
    }

    private function httpError(int $status, string $body, string $err): ProviderError
    {
        $msg = $body !== '' ? $body : ('HTTP ' . $status . ($err ? ' ' . $err : ''));
        return new ProviderError($status, $this->platform, $msg);
    }

    private function providerError(int $status, string $msg): ProviderError
    {
        return new ProviderError($status, $this->platform, $msg);
    }
}

/** Carries the upstream HTTP status so the fallback loop can classify it. */
class ProviderError extends \RuntimeException
{
    public function __construct(
        public readonly int $status,
        public readonly string $platform,
        string $message,
    ) {
        parent::__construct($message, $status);
    }
}
