import { SessionRegistrationError } from '../../ports/session-store.js';

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

export function normalizeEngineOrigin(input: string, portalOrigin = location.origin): string {
  const endpoint = input.trim();
  if (!endpoint) return '';

  let url: URL;
  try {
    const portal = new URL(portalOrigin);
    url = new URL(endpoint.includes('://') ? endpoint : `https://${endpoint}`);
    if (!endpoint.includes('://') && url.host === portal.host) {
      url.protocol = portal.protocol;
    }
  } catch {
    throw new SessionRegistrationError('engineUrl', '请输入有效的引擎地址');
  }

  if (url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new SessionRegistrationError('engineUrl', '引擎地址只应包含协议、主机和端口');
  }
  const secure = url.protocol === 'https:';
  const localHttp = url.protocol === 'http:' && LOOPBACK.has(url.hostname);
  if (!secure && !localHttp) {
    throw new SessionRegistrationError(
      'engineUrl',
      '引擎地址需使用 HTTPS，本机回环地址可使用 HTTP',
    );
  }
  return url.origin === portalOrigin ? '' : url.origin;
}
