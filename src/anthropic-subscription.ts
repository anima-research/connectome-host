import type { AnthropicAdapterConfig } from '@animalabs/membrane';
import { AnthropicOAuthCredentials, type AnthropicCredentialsConfig } from './anthropic-credentials.js';
import { AnswerQuotaMeter, behindGateway, parseAnthropicRateLimitHeaders } from './answer-quota-meter.js';
import { parseAnthropicUsage } from './quota-meter.js';

/** A Claude subscription credential, the quota meter its answers feed, and
 *  the adapter options that join them. */
export function anthropicSubscription(config: Omit<AnthropicCredentialsConfig, 'onReplaced' | 'onUsage'>): {
  credentials: AnthropicOAuthCredentials;
  quotaMeter: AnswerQuotaMeter;
  adapter: Pick<AnthropicAdapterConfig, 'authToken' | 'credentials' | 'onRateLimitHeaders'>;
} {
  const credentials = new AnthropicOAuthCredentials({
    ...config,
    onReplaced: () => quotaMeter.forget(),
    onUsage: (body, tag) => quotaMeter.observe(parseAnthropicUsage(body), tag, false),
  });
  const quotaMeter = new AnswerQuotaMeter({
    credentialTag: () => credentials.tag(),
    gateway: behindGateway(config.baseURL),
    ...(config.now ? { now: config.now } : {}),
  });
  return {
    credentials,
    quotaMeter,
    adapter: {
      // membrane sends what `credentials` resolves; LoggingAnthropicAdapter
      // reads from `authToken` that this is a subscription.
      authToken: credentials.tokenResolver(),
      credentials: credentials.resolver(),
      onRateLimitHeaders: ({ headers, status, credentialTag, model }) =>
        quotaMeter.observe(parseAnthropicRateLimitHeaders(headers), credentialTag, status >= 200 && status < 300, model),
    },
  };
}
