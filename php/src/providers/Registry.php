<?php
declare(strict_types=1);

namespace Freellmapi\Providers;

/**
 * Platform → base-URL registry. Mirrors the registration table in
 * server/src/providers/index.ts closely enough that every platform present in
 * the seeded catalog resolves to a working adapter. A stored per-key base_url
 * (custom relay) always overrides the map.
 */
final class Registry
{
    /** @var array<string,array{name:string,baseUrl:string,keyless?:bool}> */
    private const PLATFORMS = [
        'google'      => ['name' => 'Google AI Studio', 'baseUrl' => 'https://generativelanguage.googleapis.com/v1beta/openai'],
        'groq'        => ['name' => 'Groq', 'baseUrl' => 'https://api.groq.com/openai/v1'],
        'cerebras'    => ['name' => 'Cerebras', 'baseUrl' => 'https://api.cerebras.ai/v1'],
        'sambanova'   => ['name' => 'SambaNova', 'baseUrl' => 'https://api.sambanova.ai/v1'],
        'bai'         => ['name' => 'B.ai', 'baseUrl' => 'https://api.b.ai/v1'],
        'anyapi'      => ['name' => 'AnyAPI', 'baseUrl' => 'https://api.anyapi.ai/v1'],
        'powertokens' => ['name' => 'PowerTokens', 'baseUrl' => 'https://api.powertokens.ai/v1'],
        'cheapllm'    => ['name' => 'CheapLLM', 'baseUrl' => 'https://cheapllm.shop/v1'],
        'tokenreply'  => ['name' => 'TokenReply', 'baseUrl' => 'https://api.tokenreply.com/v1'],
        'radeon'      => ['name' => 'Radeon', 'baseUrl' => 'https://developer.amd.com.cn/radeon/api/v1'],
        'nvidia'      => ['name' => 'NVIDIA NIM', 'baseUrl' => 'https://integrate.api.nvidia.com/v1'],
        'mistral'     => ['name' => 'Mistral', 'baseUrl' => 'https://api.mistral.ai/v1'],
        'openrouter'  => ['name' => 'OpenRouter', 'baseUrl' => 'https://openrouter.ai/api/v1'],
        'huggingface' => ['name' => 'Hugging Face', 'baseUrl' => 'https://router.huggingface.co/v1'],
        'ollama'      => ['name' => 'Ollama Cloud', 'baseUrl' => 'https://ollama.com/v1'],
        'kilo'        => ['name' => 'Kilo', 'baseUrl' => 'https://api.kilo.ai/api/gateway/v1', 'keyless' => true],
        'llm7'        => ['name' => 'LLM7', 'baseUrl' => 'https://api.llm7.io/v1'],
        'opencode'    => ['name' => 'OpenCode', 'baseUrl' => 'https://opencode.ai/zen/v1'],
        'ovh'         => ['name' => 'OVH', 'baseUrl' => 'https://oai.endpoints.kepler.ai.cloud.ovh.net/v1', 'keyless' => true],
        'agnes'       => ['name' => 'Agnes AI', 'baseUrl' => 'https://apihub.agnes-ai.com/v1'],
        'reka'        => ['name' => 'Reka', 'baseUrl' => 'https://api.reka.ai/v1'],
        'siliconflow' => ['name' => 'SiliconFlow', 'baseUrl' => 'https://api.siliconflow.com/v1'],
        'routeway'    => ['name' => 'Routeway', 'baseUrl' => 'https://api.routeway.ai/v1'],
        'bazaarlink'  => ['name' => 'BazarLink', 'baseUrl' => 'https://bazaarlink.ai/api/v1'],
        'ainative'    => ['name' => 'AINative', 'baseUrl' => 'https://api.ainative.studio/api/v1'],
        'aion'        => ['name' => 'Aion Labs', 'baseUrl' => 'https://api.aionlabs.ai/v1'],
        'requesty'    => ['name' => 'Requesty', 'baseUrl' => 'https://router.requesty.ai/v1'],
        'navy'        => ['name' => 'Navy', 'baseUrl' => 'https://api.navy/v1'],
        'nara'        => ['name' => 'Nara', 'baseUrl' => 'https://router.bynara.id/v1'],
        'sealion'     => ['name' => 'Sea Lion', 'baseUrl' => 'https://api.sea-lion.ai/v1'],
        'orcarouter'  => ['name' => 'OrcaRouter', 'baseUrl' => 'https://api.orcarouter.ai/v1'],
        'unorouter'   => ['name' => 'UnoRouter', 'baseUrl' => 'https://api.unorouter.com/v1'],
        'xkiro'       => ['name' => 'xKiro', 'baseUrl' => 'https://api.xkiro.com/v1'],
        'qianfan'     => ['name' => 'Qianfan', 'baseUrl' => 'https://qianfan.baidubce.com/v2'],
        'volcengine'  => ['name' => 'Volcengine', 'baseUrl' => 'https://ark.cn-beijing.volces.com/api/v3'],
        'longcat'     => ['name' => 'LongCat', 'baseUrl' => 'https://api.longcat.chat/openai/v1'],
        'xfyun'       => ['name' => 'xunfei', 'baseUrl' => 'https://spark-api-open.xf-yun.com/v1'],
        'cohere'      => ['name' => 'Cohere', 'baseUrl' => 'https://api.cohere.ai/compatibility/v1'],
        'zhipu'       => ['name' => 'Zhipu AI (Z.ai)', 'baseUrl' => 'https://open.bigmodel.cn/api/paas/v4'],
        'pollinations'=> ['name' => 'Pollinations', 'baseUrl' => 'https://gen.pollinations.ai/v1'],
        'modelscope'  => ['name' => 'ModelScope', 'baseUrl' => 'https://api-inference.modelscope.cn/v1'],
        // Cloudflare's endpoint is account-scoped; the key carries the account id.
        'cloudflare'  => ['name' => 'Cloudflare Workers AI', 'baseUrl' => 'https://api.cloudflare.com/client/v4/accounts/{account}/ai/v1'],
        'custom'      => ['name' => 'Custom', 'baseUrl' => ''],
    ];

    public static function isSupported(string $platform): bool
    {
        return isset(self::PLATFORMS[$platform]);
    }

    public static function isKeyless(string $platform): bool
    {
        return (self::PLATFORMS[$platform]['keyless'] ?? false) === true;
    }

    public static function baseUrl(string $platform): ?string
    {
        $url = self::PLATFORMS[$platform]['baseUrl'] ?? null;
        return ($url === null || $url === '') ? null : $url;
    }

    public static function displayName(string $platform): string
    {
        return self::PLATFORMS[$platform]['name'] ?? ucfirst($platform);
    }

    /** @return array<string,array{name:string,baseUrl:string,keyless:bool}> */
    public static function all(): array
    {
        $out = [];
        foreach (self::PLATFORMS as $platform => $meta) {
            if ($platform === 'custom') {
                continue;
            }
            $out[$platform] = [
                'name' => $meta['name'],
                'baseUrl' => $meta['baseUrl'],
                'keyless' => (bool) ($meta['keyless'] ?? false),
            ];
        }
        return $out;
    }

    /**
     * Build the provider for a platform. A stored per-key base_url (custom relay)
     * always wins. Returns null when neither the registry nor a base_url exists.
     */
    public static function providerFor(string $platform, ?string $keyBaseUrl = null): ?BaseProvider
    {
        if ($platform === 'cloudflare' && ($keyBaseUrl === null || $keyBaseUrl === '')) {
            return new CloudflareProvider(self::displayName($platform));
        }

        $baseUrl = ($keyBaseUrl !== null && $keyBaseUrl !== '')
            ? rtrim($keyBaseUrl, '/')
            : self::baseUrl($platform);
        if ($baseUrl === null || $baseUrl === '') {
            return null;
        }
        $name = self::displayName($platform);
        $keyless = self::isKeyless($platform);
        return new OpenAICompatProvider($platform, $name, $baseUrl, 60_000, $keyless);
    }
}
