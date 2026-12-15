// Local completeness only. No transport checks or saved message templates are needed.
type Destination =
  | { type: 'qqBot'; appId: string; appSecret: string; userOpenid: string }
  | { type: 'customWebhook'; url: string };

export function isChannelConfigured(config: Destination): boolean {
  return config.type === 'qqBot'
    ? Boolean(config.appId.trim() && config.appSecret.trim() && config.userOpenid.trim())
    : Boolean(config.url.trim());
}

type WebhookFields = { url: string; body: string; headers: string };

function validHeaders(headers: string) {
  const seen = new Set<string>();
  for (const line of headers.split('\n')) {
    if (!line.trim()) continue;
    const separator = line.indexOf(':');
    if (separator < 1) return false;
    const name = line.slice(0, separator).trim().toLowerCase();
    const value = line.slice(separator + 1).trim();
    if (!/^[a-z0-9!#$%&'*+.^_`|~-]+$/.test(name) || seen.has(name)) return false;
    if (/[^\t\x20-\x7e]/.test(value)) return false;
    seen.add(name);
  }
  return true;
}

// As in maapetit-notification, placeholders belong in JSON string values only.
// No credentials or parser errors are returned to the view.
function validTemplate(template: string) {
  try {
    JSON.parse(template, (key, value) => {
      if (/\{(?:title|content|time)\}/.test(key)) throw new Error();
      return value;
    });
    return true;
  } catch {
    return false;
  }
}

type ChannelFields = Extract<Destination, { type: 'qqBot' }> | (WebhookFields & { type: 'customWebhook' });

export function inspectChannel(config: ChannelFields) {
  if (!isChannelConfigured(config)) return { issue: 'missing' } as const;
  if (config.type === 'qqBot') {
    return { summary: `AppID ${config.appId} · OpenID …${config.userOpenid.slice(-6)}` };
  }
  const url = config.url.trim();
  if (!/^https?:\/\//.test(url) || !URL.canParse(url)) return { issue: 'badUrl' } as const;
  if (!validHeaders(config.headers)) return { issue: 'badHeaders' } as const;
  if (!validTemplate(config.body)) return { issue: 'badBody' } as const;
  return { summary: new URL(url).origin };
}
