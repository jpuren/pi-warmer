// Notification channels: how an alert reaches a person. Every sender is a plain
// HTTPS POST, so nothing needs installing and no SMTP server is required.
import { rawRequest } from './pihole.js';

// Field definitions drive both validation here and the form in the UI.
// `secret` fields (URLs that embed tokens, access tokens) are never sent back to the browser.
export const CHANNEL_TYPES = {
  ntfy: {
    label: 'ntfy',
    hint: 'Push notifications to your phone via ntfy.sh or your own ntfy server.',
    fields: [
      { key: 'server', label: 'Server', placeholder: 'https://ntfy.sh', default: 'https://ntfy.sh', url: true },
      { key: 'topic', label: 'Topic', placeholder: 'pi-warmer-alerts', required: true },
      { key: 'token', label: 'Access token (optional)', secret: true },
    ],
  },
  discord: {
    label: 'Discord',
    hint: 'Channel settings → Integrations → Webhooks → New webhook → Copy URL.',
    fields: [{ key: 'url', label: 'Webhook URL', secret: true, required: true, url: true, placeholder: 'https://discord.com/api/webhooks/…' }],
  },
  slack: {
    label: 'Slack / Mattermost',
    hint: 'An incoming-webhook URL (Slack, Mattermost, Rocket.Chat and others accept the same payload).',
    fields: [{ key: 'url', label: 'Webhook URL', secret: true, required: true, url: true, placeholder: 'https://hooks.slack.com/services/…' }],
  },
  teams: {
    label: 'Microsoft Teams',
    hint: 'A Teams Workflows webhook URL (Channel → Workflows → "Post to a channel when a webhook request is received"). Sent as an Adaptive Card.',
    fields: [{ key: 'url', label: 'Webhook URL', secret: true, required: true, url: true, placeholder: 'https://prod-00.westus.logic.azure.com/workflows/…' }],
  },
  webhook: {
    label: 'Generic webhook',
    hint: 'POSTs a JSON body: { event, state, severity, kind, title, detail, instance, cluster, at }.',
    fields: [
      { key: 'url', label: 'URL', secret: true, required: true, url: true, placeholder: 'https://example.com/hook' },
      { key: 'token', label: 'Bearer token (optional)', secret: true },
    ],
  },
};

const COLORS = { critical: 0xff3860, warning: 0xffb020, info: 0x00c8ff, resolved: 0x39ff88 };
const ICON = { critical: '🔴', warning: '🟠', info: '🔵', resolved: '✅', test: '🧪' };
const ascii = (s) => String(s ?? '').replace(/[^\x20-\x7e]/g, '').slice(0, 250); // HTTP header values

const verb = (e) => (e.state === 'resolved' ? 'Resolved' : e.state === 'test' ? 'Test' : e.severity === 'critical' ? 'Critical' : e.severity === 'warning' ? 'Warning' : 'Notice');
const headline = (e) => `${verb(e)}: ${e.title}`;
const bodyText = (e) => [e.detail, e.state === 'resolved' && e.durationMs ? `Lasted ${fmtDuration(e.durationMs)}.` : null].filter(Boolean).join('\n') || ' ';

export function fmtDuration(ms) {
  const m = Math.round(ms / 60000);
  if (m < 1) return 'under a minute';
  if (m < 60) return `${m} min`;
  if (m < 1440) return `${Math.floor(m / 60)} h ${m % 60} min`;
  return `${Math.floor(m / 1440)} d ${Math.floor((m % 1440) / 60)} h`;
}

async function post(url, { headers = {}, body, json } = {}) {
  const payload = json !== undefined ? JSON.stringify(json) : body;
  const h = { 'User-Agent': 'pi-warmer', ...headers };
  if (json !== undefined) h['Content-Type'] = 'application/json';
  h['Content-Length'] = Buffer.byteLength(payload);
  const res = await rawRequest(url, { method: 'POST', headers: h, body: payload, timeout: 10000 });
  if (res.status >= 300) {
    const text = res.body.toString('utf8').slice(0, 160).replace(/\s+/g, ' ').trim();
    throw new Error(`HTTP ${res.status}${text ? `: ${text}` : ''}`);
  }
}

const SENDERS = {
  ntfy(cfg, e) {
    const base = String(cfg.server || 'https://ntfy.sh').replace(/\/+$/, '');
    const state = e.state === 'resolved' || e.state === 'test' ? e.state : e.severity;
    return post(`${base}/${encodeURIComponent(cfg.topic)}`, {
      body: bodyText(e),
      headers: {
        Title: ascii(headline(e)),
        Priority: { critical: 'high', warning: 'default', info: 'low', resolved: 'low', test: 'default' }[state] || 'default',
        Tags: { critical: 'rotating_light', warning: 'warning', info: 'information_source', resolved: 'white_check_mark', test: 'test_tube' }[state] || 'bell',
        ...(cfg.token ? { Authorization: `Bearer ${ascii(cfg.token)}` } : {}),
      },
    });
  },
  discord(cfg, e) {
    return post(cfg.url, {
      json: {
        username: 'pi-warmer',
        embeds: [{
          title: `${ICON[e.state === 'firing' ? e.severity : e.state] || ''} ${headline(e)}`.trim().slice(0, 250),
          description: bodyText(e).slice(0, 2000),
          color: e.state === 'resolved' ? COLORS.resolved : COLORS[e.severity] || COLORS.info,
          timestamp: new Date(e.at).toISOString(),
          footer: { text: [e.cluster, e.instance].filter(Boolean).join(' · ') || 'pi-warmer' },
        }],
      },
    });
  },
  slack(cfg, e) {
    return post(cfg.url, { json: { text: `${ICON[e.state === 'firing' ? e.severity : e.state] || ''} *${headline(e)}*\n${bodyText(e)}`.trim() } });
  },
  teams(cfg, e) {
    const state = e.state === 'firing' ? e.severity : e.state;
    const color = { critical: 'Attention', warning: 'Warning', resolved: 'Good', info: 'Accent', test: 'Accent' }[state] || 'Default';
    const footer = [e.cluster, e.instance].filter(Boolean).join(' · ') || 'pi-warmer';
    return post(cfg.url, {
      json: {
        type: 'message',
        attachments: [{
          contentType: 'application/vnd.microsoft.card.adaptive',
          contentUrl: null,
          content: {
            $schema: 'http://adaptivecards.io/schemas/adaptive-card.json',
            type: 'AdaptiveCard',
            version: '1.4',
            body: [
              { type: 'TextBlock', text: `${ICON[state] || ''} ${headline(e)}`.trim(), weight: 'Bolder', size: 'Medium', wrap: true, color },
              { type: 'TextBlock', text: bodyText(e), wrap: true },
              { type: 'TextBlock', text: `${footer} · ${new Date(e.at).toISOString()}`, wrap: true, isSubtle: true, size: 'Small', spacing: 'Medium' },
            ],
          },
        }],
      },
    });
  },
  webhook(cfg, e) {
    return post(cfg.url, {
      headers: cfg.token ? { Authorization: `Bearer ${cfg.token}` } : {},
      json: {
        event: 'pi-warmer.alert', state: e.state, severity: e.severity, kind: e.kind, title: e.title, detail: e.detail || null,
        instance: e.instance || null, cluster: e.cluster || null, at: new Date(e.at).toISOString(),
        durationMs: e.durationMs ?? null,
      },
    });
  },
};

export function sendNotification(type, cfg, event) {
  const fn = SENDERS[type];
  if (!fn) return Promise.reject(new Error(`Unknown channel type ${type}`));
  return fn(cfg, event);
}
